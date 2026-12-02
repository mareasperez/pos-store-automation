import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { config } from '@config';
import { expect, serialDescribe, test } from '@fixtures';
import { assertConfiguredTarget } from '../../support/flows/target.flow';
import { buildApiHeaders } from '../../utils/apiHeaders';

interface Method {
  id: number;
  name: string;
  type: string;
  active: boolean;
  currency: string;
  requiresShiftCount: boolean;
}

interface Shift {
  id: number;
  status: string;
  cashMovements: {
    id: number;
    type: string;
    amount: number;
    reason: string;
    paymentMethodId: number;
    currency: string;
    sourceType: string | null;
    sourceReferenceId: number | null;
  }[];
  paymentReconciliations: { paymentMethodId: number; expectedAmount: number }[];
}

interface Receipt {
  id: number;
  receiptNumber: string;
  type: string;
  status: string;
  totalAmount: number;
  paymentMethods: { id: number; paymentMethodId: number; amount: number }[];
}

async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(`${config.apiRoot}${path}`, {
    headers: { ...(await buildApiHeaders(page)), 'Cache-Control': 'no-cache' },
    maxRedirects: 0,
  });
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200);
  return (await response.json()) as T;
}

async function activeShift(page: Page): Promise<Shift> {
  const shift = await get<Shift>(page, '/shifts/active?includeExpectations=true');
  expect(shift.status, 'An already-open shift is required; this suite never opens one').toBe(
    'OPEN'
  );
  expect(shift.cashMovements).toBeInstanceOf(Array);
  expect(shift.paymentReconciliations).toBeInstanceOf(Array);
  return shift;
}

function addedMovements(before: Shift, after: Shift): Shift['cashMovements'] {
  const previous = new Set(before.cashMovements.map((movement) => movement.id));
  return after.cashMovements.filter((movement) => !previous.has(movement.id));
}

function expectedCents(shift: Shift, methodId: number): number {
  const row = shift.paymentReconciliations.find((item) => item.paymentMethodId === methodId);
  expect(row, `A reconciliation for payment method ${methodId} is required`).toBeTruthy();
  return Math.round(Number(row!.expectedAmount) * 100);
}

function assertReceiptShift(
  before: Shift,
  after: Shift,
  method: Method,
  receipt: Receipt,
  counted: boolean
): void {
  expect(after.id).toBe(before.id);
  const added = addedMovements(before, after);
  if (counted) {
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      type: 'IN',
      paymentMethodId: method.id,
      currency: method.currency,
      reason: `Cash receipt #${receipt.id} receipt #${receipt.receiptNumber}`,
      sourceType: 'CASH_RECEIPT_PAYMENT_METHOD',
      sourceReferenceId: receipt.paymentMethods[0].id,
    });
    expect(Number(added[0].amount)).toBe(13.25);
    expect(expectedCents(after, method.id) - expectedCents(before, method.id)).toBe(1325);
  } else {
    expect(added).toEqual([]);
    expect(after.paymentReconciliations).toEqual(before.paymentReconciliations);
  }
}

async function voidCountedReceipt(
  page: Page,
  receipt: Receipt,
  method: Method,
  currency: string,
  counted: boolean
): Promise<void> {
  if (!counted) return;
  const beforeVoid = await activeShift(page);
  const voidResponse = await page.request.post(
    `${config.apiRoot}/cash-receipts/${receipt.id}/void`,
    {
      headers: await buildApiHeaders(page),
      data: { reason: `E2E void ${randomUUID()}` },
      maxRedirects: 0,
    }
  );
  expect(voidResponse.status(), await voidResponse.text()).toBe(200);
  const voided = (await voidResponse.json()) as Receipt;
  expect(voided).toMatchObject({ id: receipt.id, status: 'VOIDED' });
  const afterVoid = await activeShift(page);
  const added = addedMovements(beforeVoid, afterVoid);
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({
    type: 'OUT',
    paymentMethodId: method.id,
    currency,
    sourceType: 'CASH_RECEIPT_PAYMENT_METHOD_VOID',
    sourceReferenceId: receipt.paymentMethods[0].id,
  });
  expect(Number(added[0].amount)).toBe(13.25);
  expect(expectedCents(afterVoid, method.id) - expectedCents(beforeVoid, method.id)).toBe(-1325);
}

async function preflight(page: Page, permissions: string[]) {
  expect(test.info().config.workers, 'Run this shared-shift suite with --workers=1').toBe(1);
  expect(test.info().project.retries, 'Do not retry financial mutations').toBe(0);
  const assertTargetRequests = await assertConfiguredTarget(page, {
    requiredPermissions: permissions,
    checkEmptyCart: false,
  });
  const shift = await activeShift(page);
  const settings = await get<{ currency: string }>(page, `/tenants/${config.tenantId}/settings`);
  const methods = await get<Method[]>(page, '/payment-methods');
  return { assertTargetRequests, shift, currency: settings.currency, methods };
}

serialDescribe('@configured-target @cash-movement-producers', () => {
  for (const counted of [true, false]) {
    test(`receipt creation ${counted ? 'adds one counted IN' : 'adds no non-counted movement'}`, async ({
      page,
    }) => {
      const {
        assertTargetRequests,
        shift: before,
        currency,
        methods,
      } = await preflight(page, [
        'cash_receipts:create',
        'cash_receipts:view',
        'receivables:collect',
        'customers:view',
        'settings:general:view',
        ...(counted ? ['cash_receipts:void'] : []),
      ]);
      const eligible = methods.filter(
        (method) =>
          method.active &&
          method.currency === currency &&
          method.requiresShiftCount === counted &&
          (!counted ||
            before.paymentReconciliations.some((row) => row.paymentMethodId === method.id))
      );
      const method = eligible.find(
        (candidate) =>
          methods.filter(
            (other) => other.active && other.currency === currency && other.name === candidate.name
          ).length === 1
      );
      expect(
        method,
        `An active, uniquely named ${counted ? 'counted' : 'non-counted'} base-currency method is required`
      ).toBeTruthy();

      const amount = 13.25;
      const marker = `E2E receipt ${randomUUID()}`;
      await page.goto('/cash-receipts?lng=es', { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'New receipt', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'New receipt' });
      await expect(dialog.locator('#cash-receipt-currency')).toContainText(currency);
      await dialog.locator('#cash-receipt-amount').fill(amount.toFixed(2));
      await dialog.locator('#cash-receipt-notes').fill(marker);
      const methodControl = dialog.locator('[id^="cash-receipt-payment-method-"]').first();
      await expect(methodControl).toBeEnabled();
      await methodControl.click();
      await page
        .getByRole('option', { name: `${method!.name} (${currency})`, exact: true })
        .click();
      await dialog.locator('[id^="cash-receipt-payment-amount-"]').first().fill(amount.toFixed(2));

      const createdResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/cash-receipts'
      );
      await dialog.getByRole('button', { name: 'Save receipt', exact: true }).click();
      const response = await createdResponse;
      expect(response.status(), await response.text()).toBe(201);
      const created = (await response.json()) as Receipt;
      expect(created).toMatchObject({ type: 'OTHER_INCOME', status: 'POSTED' });
      expect(Number(created.totalAmount)).toBe(amount);
      expect(created.paymentMethods).toHaveLength(1);
      expect(created.paymentMethods[0].id).toBeGreaterThan(0);
      expect(created.paymentMethods[0].paymentMethodId).toBe(method!.id);
      expect(Number(created.paymentMethods[0].amount)).toBe(amount);
      await expect(dialog).toBeHidden();
      const saved = await get<Receipt>(page, `/cash-receipts/${created.id}`);
      expect(saved).toMatchObject({ id: created.id, type: 'OTHER_INCOME', status: 'POSTED' });

      assertReceiptShift(before, await activeShift(page), method!, created, counted);
      await voidCountedReceipt(page, created, method!, currency, counted);
      assertTargetRequests();
    });
  }

  test('manual API movement adds one IN to the existing shift', async ({ page }) => {
    const { assertTargetRequests, shift: before, currency, methods } = await preflight(page, []);
    const cash = methods.filter((method) => method.type === 'CASH' && method.currency === currency);
    expect(cash, 'Exactly one base-currency CASH method is required').toHaveLength(1);
    expect(cash[0].active && cash[0].requiresShiftCount).toBe(true);
    const beforeCents = expectedCents(before, cash[0].id);
    const reason = `E2E manual movement ${randomUUID()}`;
    const response = await page.request.post(`${config.apiRoot}/shifts/movement`, {
      headers: await buildApiHeaders(page),
      data: { type: 'IN', amount: 7.25, reason },
      maxRedirects: 0,
    });
    expect(response.status(), await response.text()).toBe(200);
    const after = await activeShift(page);
    expect(after.id).toBe(before.id);
    const added = addedMovements(before, after);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      type: 'IN',
      reason,
      paymentMethodId: cash[0].id,
      currency,
      sourceType: null,
      sourceReferenceId: null,
    });
    expect(Number(added[0].amount)).toBe(7.25);
    expect(expectedCents(after, cash[0].id) - beforeCents).toBe(725);
    assertTargetRequests();
  });
});
