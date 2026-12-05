import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { config } from '@config';
import { expect, serialDescribe, test } from '@fixtures';
import { assertConfiguredTarget } from '../../support/flows/target.flow';
import { buildApiHeaders } from '../../utils/apiHeaders';

test.setTimeout(120_000);

interface Movement {
  id: number;
  type: string;
  amount: number;
  currency: string;
  paymentMethodId: number;
  sourceType: string | null;
  sourceReferenceId: number | null;
}

interface Shift {
  id: number;
  status: string;
  cashMovements: Movement[];
  paymentReconciliations: { paymentMethodId: number; expectedAmount: number }[];
}

interface Method {
  id: number;
  active: boolean;
  currency: string;
  requiresShiftCount: boolean;
}

interface Payable {
  id: number;
  supplierId: number;
  purchaseReceiptId: number;
  principal: number;
  paidAmount: number;
  status: string;
}

async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(`${config.apiRoot}${path}`, {
    headers: { ...(await buildApiHeaders(page)), 'Cache-Control': 'no-cache' },
    maxRedirects: 0,
  });
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200);
  return (await response.json()) as T;
}

async function post<T>(
  page: Page,
  path: string,
  data: unknown,
  expectedStatus: number,
  idempotencyKey?: string
): Promise<T> {
  const response = await page.request.post(`${config.apiRoot}${path}`, {
    headers: {
      ...(await buildApiHeaders(page)),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    data,
    maxRedirects: 0,
  });
  expect(response.status(), `POST ${path}: ${await response.text()}`).toBe(expectedStatus);
  return (await response.json()) as T;
}

async function activeShift(page: Page): Promise<Shift> {
  const shift = await get<Shift>(page, '/shifts/active?includeExpectations=true');
  expect(shift.status, 'A pre-existing open shift is required').toBe('OPEN');
  return shift;
}

function expectedCents(shift: Shift, methodId: number): number {
  const row = shift.paymentReconciliations.find((item) => item.paymentMethodId === methodId);
  expect(row, 'The selected method must be counted by this shift').toBeTruthy();
  return Math.round(Number(row!.expectedAmount) * 100);
}

function assertAddedMovement(
  before: Shift,
  after: Shift,
  method: Method,
  type: 'IN' | 'OUT',
  amount: number,
  sourceType: string,
  sourceReferenceId: number
): void {
  expect(after.id).toBe(before.id);
  expect(sourceReferenceId).toBeGreaterThan(0);
  const existing = new Set(before.cashMovements.map((movement) => movement.id));
  const added = after.cashMovements.filter((movement) => !existing.has(movement.id));
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({
    type,
    paymentMethodId: method.id,
    currency: method.currency,
    sourceType,
    sourceReferenceId,
  });
  expect(Number(added[0].amount)).toBe(amount);
  expect(expectedCents(after, method.id) - expectedCents(before, method.id)).toBe(
    (type === 'IN' ? 1 : -1) * Math.round(amount * 100)
  );
}

async function preflight(page: Page, permissions: string[]) {
  expect(['local', 'dev'], 'Mutating financial fixtures are restricted to local or dev').toContain(
    config.environment
  );
  expect(test.info().config.workers, 'Run shared shift state with one worker').toBe(1);
  expect(test.info().project.retries, 'Do not retry financial mutations').toBe(0);
  const verifyTarget = await assertConfiguredTarget(page, {
    requiredPermissions: permissions,
    checkEmptyCart: false,
  });
  const actor = await get<{ permissions: string[] }>(page, '/me');
  expect(actor.permissions).toEqual(expect.arrayContaining(permissions));
  const shift = await activeShift(page);
  const settings = await get<{ currency: string }>(page, `/tenants/${config.tenantId}/settings`);
  const methods = await get<Method[]>(page, '/payment-methods');
  const method = methods.find(
    (candidate) =>
      candidate.active &&
      candidate.requiresShiftCount &&
      candidate.currency === settings.currency &&
      shift.paymentReconciliations.some((row) => row.paymentMethodId === candidate.id)
  );
  expect(
    method,
    'An active counted base-currency method in the open shift is required'
  ).toBeTruthy();
  return { verifyTarget, method: method!, currency: settings.currency };
}

async function createOwnedProduct(page: Page, marker: string) {
  const types = await get<{ content: { id: number; isDivisible: boolean }[] }>(
    page,
    '/presentation-types'
  );
  const type = types.content.find((item) => item.isDivisible);
  expect(type, 'An existing divisible presentation type is required').toBeTruthy();
  const product = await post<{ id: number }>(
    page,
    '/products',
    {
      name: marker,
      sku: marker,
      active: true,
      type: 'STANDARD',
      stock: 5,
      basePresentation: {
        presentationTypeId: type!.id,
        conversionFactor: 1,
        price: 20,
        cost: 10,
        taxRate: 0,
        active: true,
        isBasePresentation: true,
        priceMode: 'PRICE_DRIVEN',
        allowsFractionalQuantity: true,
      },
    },
    201
  );
  const presentations = await get<{ id: number; isBasePresentation: boolean }[]>(
    page,
    `/product-presentations?productId=${product.id}`
  );
  const base = presentations.filter((item) => item.isBasePresentation);
  expect(base).toHaveLength(1);
  const balances = await get<{ skuId: number; warehouseId: number; onHandQty: number }[]>(
    page,
    '/inventory/stock-balance/all'
  );
  const owned = balances.filter((item) => item.skuId === product.id);
  expect(owned).toHaveLength(1);
  expect(Number(owned[0].onHandQty)).toBe(5);
  const warehouses = await get<{ id: number; active: boolean }[]>(page, '/inventory/warehouses');
  expect(warehouses.some((item) => item.id === owned[0].warehouseId && item.active)).toBe(true);
  return { productId: product.id, presentationId: base[0].id, warehouseId: owned[0].warehouseId };
}

serialDescribe('@configured-target @cash-movement-owned-ledgers', () => {
  test('counted collection references the persisted receipt line for an owned credit sale', async ({
    page,
  }) => {
    const { verifyTarget, method, currency } = await preflight(page, [
      'products:create',
      'products:view',
      'inventory:view',
      'warehouses:view',
      'customers:create',
      'sales:create',
      'customer_collections:create',
      'settings:general:view',
    ]);
    const marker = `E2E-COL-${randomUUID()}`;
    const product = await createOwnedProduct(page, marker);
    const customer = await post<{ id: number }>(
      page,
      '/customers',
      { name: marker, status: 'ACTIVE', creditActive: true, creditLimit: 100, creditTermDays: 30 },
      201
    );
    const sale = await post<{ id: number; customerId: number; total: number }>(
      page,
      '/sales',
      {
        customerId: customer.id,
        warehouseId: product.warehouseId,
        paymentTerm: 'CREDIT',
        payments: [],
        lines: [
          {
            sellableType: 'PRODUCT',
            productId: product.productId,
            presentationId: product.presentationId,
            quantity: 1,
          },
        ],
      },
      201
    );
    expect(sale.customerId).toBe(customer.id);
    expect(Number(sale.total)).toBe(20);
    const before = await activeShift(page);
    const collection = await post<{
      id: number;
      customerId: number;
      paymentMethods: { id: number; paymentMethodId: number; amount: number }[];
      lines: { saleId: number; appliedAmount: number }[];
    }>(
      page,
      '/customer-collections',
      {
        customerId: customer.id,
        paymentCurrencyCode: currency,
        paymentAmount: 5,
        allocationMode: 'FIFO',
        paymentMethods: [{ paymentMethodId: method.id, amount: 5 }],
        notes: marker,
      },
      201
    );
    expect(collection.customerId).toBe(customer.id);
    expect(collection.lines).toHaveLength(1);
    expect(collection.lines[0]).toMatchObject({ saleId: sale.id });
    expect(Number(collection.lines[0].appliedAmount)).toBe(5);
    expect(collection.paymentMethods).toHaveLength(1);
    expect(collection.paymentMethods[0].paymentMethodId).toBe(method.id);
    expect(Number(collection.paymentMethods[0].amount)).toBe(5);
    assertAddedMovement(
      before,
      await activeShift(page),
      method,
      'IN',
      5,
      'CASH_RECEIPT_PAYMENT_METHOD',
      collection.paymentMethods[0].id
    );
    verifyTarget();
  });

  test('modern and legacy supplier payments reference owned payable sources including void', async ({
    page,
  }) => {
    const { verifyTarget, method, currency } = await preflight(page, [
      'products:create',
      'products:view',
      'inventory:view',
      'warehouses:view',
      'suppliers:create',
      'purchases:create',
      'payables:view',
      'payables:pay',
      'payables:void_payment',
      'supplier_payments:create',
      'supplier_payments:view',
      'supplier_payments:void',
      'settings:general:view',
    ]);
    const marker = `E2E-PAY-${randomUUID()}`;
    const product = await createOwnedProduct(page, marker);
    const supplier = await post<{ id: number; paymentTerm: string }>(
      page,
      '/inventory/suppliers',
      {
        name: marker,
        paymentTerm: 'CREDIT',
        creditLimit: 100,
        creditTermDays: 30,
        active: true,
      },
      201
    );
    expect(supplier.paymentTerm).toBe('CREDIT');
    const purchase = await post<{ id: number; supplierId: number; totalCost: number }>(
      page,
      '/inventory/purchase-receipts',
      {
        supplierId: supplier.id,
        warehouseId: product.warehouseId,
        paymentTerm: 'CREDIT',
        invoiceRef: marker,
        lines: [
          {
            productId: product.productId,
            presentationId: product.presentationId,
            quantity: 4,
            presentationCost: 10,
            taxRate: 0,
          },
        ],
      },
      201
    );
    expect(purchase.supplierId).toBe(supplier.id);
    expect(Number(purchase.totalCost)).toBe(40);
    const payables = await get<Payable[]>(page, `/payables?supplierId=${supplier.id}`);
    expect(payables).toHaveLength(1);
    const payable = payables[0];
    expect(payable).toMatchObject({
      supplierId: supplier.id,
      purchaseReceiptId: purchase.id,
      status: 'OPEN',
    });
    expect(Number(payable.principal)).toBe(40);
    expect(Number(payable.paidAmount)).toBe(0);

    const beforeModern = await activeShift(page);
    const modern = await post<{
      id: number;
      supplierId: number;
      paymentMethods: { id: number; paymentMethodId: number; amount: number }[];
      lines: { payableId: number; appliedAmount: number }[];
    }>(
      page,
      '/supplier-payments',
      {
        supplierId: supplier.id,
        paymentCurrencyCode: currency,
        paymentAmount: 10,
        allocationMode: 'MANUAL',
        paymentMethods: [{ paymentMethodId: method.id, amount: 10 }],
        manualAllocations: [{ payableId: payable.id, baseAmount: 10 }],
        notes: marker,
      },
      201,
      randomUUID()
    );
    expect(modern.supplierId).toBe(supplier.id);
    expect(modern.lines).toHaveLength(1);
    expect(modern.lines[0].payableId).toBe(payable.id);
    expect(Number(modern.lines[0].appliedAmount)).toBe(10);
    expect(modern.paymentMethods).toHaveLength(1);
    expect(modern.paymentMethods[0].paymentMethodId).toBe(method.id);
    expect(Number(modern.paymentMethods[0].amount)).toBe(10);
    assertAddedMovement(
      beforeModern,
      await activeShift(page),
      method,
      'OUT',
      10,
      'SUPPLIER_PAYMENT_PAYMENT_METHOD',
      modern.paymentMethods[0].id
    );

    const beforeLegacy = await activeShift(page);
    const legacy = await post<{ id: number; payableId: number; amount: number }>(
      page,
      `/payables/${payable.id}/payments`,
      { paymentMethodId: method.id, amount: 7, notes: marker },
      201,
      randomUUID()
    );
    expect(legacy.payableId).toBe(payable.id);
    expect(Number(legacy.amount)).toBe(7);
    assertAddedMovement(
      beforeLegacy,
      await activeShift(page),
      method,
      'OUT',
      7,
      'PAYABLE_PAYMENT',
      legacy.id
    );

    const beforeVoid = await activeShift(page);
    const voided = await post<{ id: number; payableId: number; voidedAt: string | null }>(
      page,
      `/payables/${payable.id}/payments/${legacy.id}/void`,
      { reason: `${marker} void` },
      200
    );
    expect(voided.id).toBe(legacy.id);
    expect(voided.payableId).toBe(payable.id);
    expect(voided.voidedAt).toBeTruthy();
    assertAddedMovement(
      beforeVoid,
      await activeShift(page),
      method,
      'IN',
      7,
      'PAYABLE_PAYMENT_VOID',
      legacy.id
    );
    const reloaded = await get<Payable[]>(page, `/payables?supplierId=${supplier.id}`);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].id).toBe(payable.id);
    expect(Number(reloaded[0].paidAmount)).toBe(10);

    const beforeModernVoid = await activeShift(page);
    const modernVoidReason = `${marker} modern payment correction`;

    await page.goto('/purchases/supplier-payments');
    await expect(page.getByRole('heading', { name: 'Pagos a proveedores' })).toBeVisible();
    await page.getByLabel('Buscar').fill(marker);
    const modernPaymentRow = page.getByRole('row').filter({ hasText: marker });
    await expect(modernPaymentRow).toBeVisible();
    await modernPaymentRow.getByRole('button', { name: 'Ver detalle' }).click();

    const paymentDetailsDialog = page.getByRole('dialog');
    const voidAction = paymentDetailsDialog.getByRole('button', { name: 'Anular pago' });
    await expect(voidAction).toBeVisible();
    await voidAction.click();

    const voidConfirmation = page.getByRole('alertdialog');
    await expect(voidConfirmation).toBeVisible();
    await voidConfirmation.getByLabel('Motivo').fill(modernVoidReason);
    await voidConfirmation.getByRole('button', { name: 'Anular pago' }).click();

    await expect(paymentDetailsDialog.getByText('Anulado', { exact: true })).toBeVisible();
    await expect(paymentDetailsDialog).toContainText(modernVoidReason);

    const voidedModern = await get<{
      id: number;
      status: string;
      voidReason: string;
      voidedAt: string | null;
    }>(page, `/supplier-payments/${modern.id}`);
    expect(voidedModern).toMatchObject({
      id: modern.id,
      status: 'VOIDED',
      voidReason: modernVoidReason,
    });
    expect(voidedModern.voidedAt).toBeTruthy();
    assertAddedMovement(
      beforeModernVoid,
      await activeShift(page),
      method,
      'IN',
      10,
      'SUPPLIER_PAYMENT_PAYMENT_METHOD_VOID',
      modern.paymentMethods[0].id
    );

    const afterModernVoid = await get<Payable[]>(page, `/payables?supplierId=${supplier.id}`);
    expect(afterModernVoid).toHaveLength(1);
    expect(Number(afterModernVoid[0].paidAmount)).toBe(0);
    verifyTarget();
  });
});
