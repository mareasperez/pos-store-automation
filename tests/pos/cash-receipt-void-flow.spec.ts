import { expect, serialDescribe, test } from '@fixtures';

import { config } from '@config';
import { assertConfiguredTarget } from '../../support/flows/target.flow';
import { createCreditCustomer } from '../../support/flows/creditSales.flow';
import { getReceivableBalance } from '../../support/flows/receivables.flow';
import { buildApiHeaders, getFirstSellableProductWithStock } from '../../support/flows/sales.flow';
import { requireCredentialsOrSkip } from '../../support/flows/auth.flow';
import { openShiftIfPrompted } from '../../utils/shift';

test.setTimeout(120_000);

const receiptPermissions = [
  'cash_receipts:create',
  'cash_receipts:view',
  'cash_receipts:void',
  'receivables:collect',
  'receivables:void_payment',
  'customers:view',
  'settings:general:view',
];

const creditSalePermissions = [
  'customers:create',
  'customers:view',
  'customer_collections:view',
  'cash_receipts:view',
  'sales:create',
  'sales:view',
  'sales:void',
  'products:view',
  'inventory:view',
  'warehouses:view',
  'settings:general:view',
];

interface PaymentMethod {
  id: number;
  name: string;
  type: string;
  active: boolean;
  currency: string;
  requiresShiftCount: boolean;
}

interface ActiveShift {
  cashMovements: {
    type: string;
    amount: number;
    paymentMethodId: number;
    customerCollectionId: number | null;
    sourceType: string | null;
    sourceReferenceId: number | null;
  }[];
  paymentReconciliations: { paymentMethodId: number; expectedAmount: number }[];
}

interface CashReceipt {
  id: number;
  customerId: number | null;
  type: string;
  status: string;
  totalAmount: number;
  paymentMethods: { id: number; paymentMethodId: number; amount: number }[];
}

interface CustomerCollection {
  id: number;
  cashReceiptId: number;
  customerId: number;
  paymentAmount: number;
  paymentMethods: { paymentMethodId: number; amount: number }[];
}

async function preflight(
  page: Parameters<typeof assertConfiguredTarget>[0],
  requiredPermissions: readonly string[]
): Promise<() => void> {
  requireCredentialsOrSkip('cash receipt and credit sale void flows');
  test.skip(config.environment !== 'local', 'This spec is restricted to local services.');
  test.skip(!config.tenantId, 'Set TEST_TENANT_ID to run the cash-receipt void flows.');

  return assertConfiguredTarget(page, {
    requiredPermissions,
    checkEmptyCart: false,
  });
}

async function getBaseCurrency(page: Parameters<typeof buildApiHeaders>[0]): Promise<string> {
  const headers = await buildApiHeaders(page);
  const response = await page.request.get(`${config.apiRoot}/tenants/${config.tenantId}/settings`, {
    headers,
  });
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { currency: string }).currency;
}

async function getCountedCashMethod(
  page: Parameters<typeof buildApiHeaders>[0]
): Promise<PaymentMethod | null> {
  const headers = await buildApiHeaders(page);
  const [currency, methodsResponse] = await Promise.all([
    getBaseCurrency(page),
    page.request.get(`${config.apiRoot}/payment-methods`, { headers }),
  ]);
  expect(methodsResponse.status(), await methodsResponse.text()).toBe(200);
  const methods = (await methodsResponse.json()) as PaymentMethod[];
  return (
    methods.find(
      (method) =>
        method.active &&
        method.type === 'CASH' &&
        method.requiresShiftCount &&
        method.currency === currency
    ) ?? null
  );
}

async function getExpectedAmount(
  page: Parameters<typeof buildApiHeaders>[0],
  paymentMethodId: number
): Promise<number> {
  const headers = await buildApiHeaders(page);
  const response = await page.request.get(
    `${config.apiRoot}/shifts/active?includeExpectations=true`,
    { headers: { ...headers, 'Cache-Control': 'no-cache' } }
  );
  expect(response.status(), await response.text()).toBe(200);
  const shift = (await response.json()) as ActiveShift;
  const reconciliation = shift.paymentReconciliations.find(
    (item) => item.paymentMethodId === paymentMethodId
  );
  expect(
    reconciliation,
    `No active-shift reconciliation for payment method ${paymentMethodId}`
  ).toBeTruthy();
  return Number(reconciliation!.expectedAmount);
}

async function getCashReceipt(
  page: Parameters<typeof buildApiHeaders>[0],
  receiptId: number
): Promise<CashReceipt> {
  const response = await page.request.get(`${config.apiRoot}/cash-receipts/${receiptId}`, {
    headers: await buildApiHeaders(page),
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as CashReceipt;
}

async function getCreditSaleProduct(page: Parameters<typeof buildApiHeaders>[0]): Promise<{
  productId: number;
  productName: string;
  presentationId: number;
  unitPrice: number;
  warehouseId: number;
} | null> {
  const stockCandidate = await getFirstSellableProductWithStock(page);
  if (!stockCandidate) return null;

  const headers = await buildApiHeaders(page);
  const [stockResponse, warehouseResponse, presentationResponse] = await Promise.all([
    page.request.get(`${config.apiRoot}/inventory/stock-balance/all`, { headers }),
    page.request.get(`${config.apiRoot}/inventory/warehouses`, { headers }),
    page.request.get(`${config.apiRoot}/product-presentations?productId=${stockCandidate.skuId}`, {
      headers,
    }),
  ]);
  expect(stockResponse.status(), await stockResponse.text()).toBe(200);
  expect(warehouseResponse.status(), await warehouseResponse.text()).toBe(200);
  expect(presentationResponse.status(), await presentationResponse.text()).toBe(200);

  const stockRows = (await stockResponse.json()) as {
    skuId: number;
    warehouseId: number;
    onHandQty: number;
  }[];
  const warehouses = (await warehouseResponse.json()) as { id: number; active?: boolean }[];
  const activeWarehouseIds = new Set(
    warehouses.filter((warehouse) => warehouse.active !== false).map((warehouse) => warehouse.id)
  );
  const warehouseStock = stockRows
    .filter(
      (row) =>
        row.skuId === stockCandidate.skuId &&
        row.onHandQty > 0 &&
        activeWarehouseIds.has(row.warehouseId)
    )
    .sort((left, right) => right.onHandQty - left.onHandQty)[0];
  if (!warehouseStock) return null;

  const presentations = (await presentationResponse.json()) as {
    id: number;
    active: boolean;
    isBasePresentation: boolean;
    price: number;
  }[];
  const basePresentation = presentations.find(
    (presentation) => presentation.active && presentation.isBasePresentation
  );
  if (!basePresentation) return null;

  const unitPrice = Number(basePresentation.price);
  if (!Number.isFinite(unitPrice) || unitPrice <= 0 || unitPrice >= 4_000) return null;

  return {
    productId: stockCandidate.skuId,
    productName: stockCandidate.name,
    presentationId: basePresentation.id,
    unitPrice,
    warehouseId: warehouseStock.warehouseId,
  };
}

async function getCustomerCashReceipt(
  page: Parameters<typeof buildApiHeaders>[0],
  customerId: number
): Promise<CashReceipt[]> {
  const response = await page.request.get(
    `${config.apiRoot}/cash-receipts?customerId=${customerId}&type=CUSTOMER_DEBT_PAYMENT`,
    { headers: await buildApiHeaders(page) }
  );
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as CashReceipt[];
}

async function getCustomerCollections(
  page: Parameters<typeof buildApiHeaders>[0],
  customerId: number
): Promise<CustomerCollection[]> {
  const response = await page.request.get(
    `${config.apiRoot}/customer-collections?customerId=${customerId}`,
    { headers: await buildApiHeaders(page) }
  );
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as CustomerCollection[];
}

async function openActiveShift(page: Parameters<typeof buildApiHeaders>[0]): Promise<void> {
  await page.goto('/pos?lng=es', { waitUntil: 'domcontentloaded' });
  await openShiftIfPrompted(page);
}

async function blockExternalFontRequests(
  page: Parameters<typeof buildApiHeaders>[0]
): Promise<void> {
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' })
  );
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
}

serialDescribe(
  '@regression @pos @cash-receipts @void @shift-serial @receivables-serial @manual',
  () => {
    test('voids a manual cash receipt once and reverses its counted cash movement', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 1200 });
      await blockExternalFontRequests(page);
      const assertTargetRequests = await preflight(page, receiptPermissions);
      const cashMethod = await getCountedCashMethod(page);
      test.skip(
        !cashMethod,
        'An active base-currency CASH method with shift counting is required.'
      );

      await openActiveShift(page);
      const expectedBefore = await getExpectedAmount(page, cashMethod!.id);
      const amount = 13.25;
      const headers = await buildApiHeaders(page);

      await page.goto('/cash-receipts?lng=es', { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'New receipt', exact: true }).click();

      await page.locator('#cash-receipt-amount').fill(amount.toFixed(2));
      await page.locator('#cash-receipt-notes').fill('W05 manual receipt void coverage');
      const currencyControl = page.locator('#cash-receipt-currency');
      await expect(currencyControl).toBeEnabled();
      await expect(currencyControl).toContainText(`${cashMethod!.currency} -`);

      const methodControl = page.locator('[id^="cash-receipt-payment-method-"]').first();
      await methodControl.click();
      const methodOption = page.getByRole('listbox').getByRole('option', {
        name: `${cashMethod!.name} (${cashMethod!.currency})`,
        exact: true,
      });
      await expect(methodOption).toBeVisible();
      await methodOption.click();
      await page.locator('[id^="cash-receipt-payment-amount-"]').first().fill(amount.toFixed(2));

      const createResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/cash-receipts'
      );
      await page.getByRole('button', { name: 'Save receipt', exact: true }).click();
      const createResponse = await createResponsePromise;
      expect(createResponse.status(), await createResponse.text()).toBe(201);
      const createdReceipt = (await createResponse.json()) as CashReceipt;
      expect(createdReceipt.type).toBe('OTHER_INCOME');
      expect(createdReceipt.status).toBe('POSTED');
      expect(Number(createdReceipt.totalAmount)).toBeCloseTo(amount, 2);
      expect(createdReceipt.paymentMethods).toHaveLength(1);
      expect(createdReceipt.paymentMethods[0].paymentMethodId).toBe(cashMethod!.id);
      expect(Number(createdReceipt.paymentMethods[0].amount)).toBeCloseTo(amount, 2);

      const expectedAfterCreate = await getExpectedAmount(page, cashMethod!.id);
      expect(expectedAfterCreate).toBeCloseTo(expectedBefore + amount, 2);

      await page.reload({ waitUntil: 'domcontentloaded' });
      const refreshResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/cash-receipts/page'
      );
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      const refreshResponse = await refreshResponsePromise;
      expect(refreshResponse.status(), await refreshResponse.text()).toBe(200);
      const { content: listedReceipts } = (await refreshResponse.json()) as {
        content: { id: number }[];
      };
      expect(listedReceipts.some((receipt) => receipt.id === createdReceipt.id)).toBe(true);

      const receiptRow = page
        .getByRole('row')
        .filter({ hasText: `Internal id: ${createdReceipt.id}` });
      await expect(receiptRow).toBeVisible();
      await receiptRow.getByRole('button', { name: 'Void', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Void receipt', exact: true })).toBeVisible();
      await page
        .locator('#void-receipt-reason')
        .fill('W05 manual receipt void reconciliation check');

      const voidResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/api/cash-receipts/${createdReceipt.id}/void`
      );
      const voidedListResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/cash-receipts/page',
        { timeout: 30_000 }
      );
      await page.getByRole('button', { name: 'Confirm void', exact: true }).click();
      const voidResponse = await voidResponsePromise;
      expect(voidResponse.status(), await voidResponse.text()).toBe(200);

      const voidedReceipt = (await voidResponse.json()) as CashReceipt;
      expect(voidedReceipt.status).toBe('VOIDED');
      const voidedListResponse = await voidedListResponsePromise;
      expect(voidedListResponse.status(), await voidedListResponse.text()).toBe(200);
      const { content: listedVoidedReceipts } = (await voidedListResponse.json()) as {
        content: CashReceipt[];
      };

      const freshListResponse = await page.request.get(`${config.apiRoot}/cash-receipts`, {
        headers,
      });
      expect(freshListResponse.status(), await freshListResponse.text()).toBe(200);
      const freshReceipts = (await freshListResponse.json()) as CashReceipt[];
      expect(
        freshReceipts.find((receipt) => receipt.id === createdReceipt.id)?.status,
        `Auto-refetch status: ${listedVoidedReceipts.find((receipt) => receipt.id === createdReceipt.id)?.status}`
      ).toBe('VOIDED');
      await expect(receiptRow).toContainText('Voided', { timeout: 30_000 });
      await expect(receiptRow.getByRole('button', { name: 'Void', exact: true })).toHaveCount(0);

      const expectedAfterVoid = await getExpectedAmount(page, cashMethod!.id);
      expect(expectedAfterVoid).toBeCloseTo(expectedAfterCreate - amount, 2);
      expect(expectedAfterVoid).toBeCloseTo(expectedBefore, 2);

      const duplicateVoidResponse = await page.request.post(
        `${config.apiRoot}/cash-receipts/${createdReceipt.id}/void`,
        {
          headers,
          data: { reason: 'W05 duplicate void must not repeat the reversal' },
        }
      );
      expect(duplicateVoidResponse.status()).toBe(409);
      expect(await getExpectedAmount(page, cashMethod!.id)).toBeCloseTo(expectedAfterVoid, 2);
      await expect(receiptRow).toContainText('Voided');
      assertTargetRequests();
    });

    test('voids a credit sale with an initial counted collection through sales history', async ({
      page,
    }) => {
      await blockExternalFontRequests(page);
      const assertTargetRequests = await preflight(page, creditSalePermissions);
      const cashMethod = await getCountedCashMethod(page);
      test.skip(
        !cashMethod,
        'An active base-currency CASH method with shift counting is required.'
      );

      const product = await getCreditSaleProduct(page);
      test.skip(
        !product,
        'No active sellable product with stock and a base presentation is available.'
      );
      const initialPaymentAmount = Math.floor(product!.unitPrice * 10) / 100;
      test.skip(
        initialPaymentAmount <= 0 || initialPaymentAmount >= product!.unitPrice,
        'The available product price cannot produce a positive partial initial payment.'
      );

      await openActiveShift(page);
      const customer = await createCreditCustomer(page);
      const expectedBefore = await getExpectedAmount(page, cashMethod!.id);
      const receivableBefore = await getReceivableBalance(page, customer.id);

      const headers = await buildApiHeaders(page);
      const createSaleResponse = await page.request.post(`${config.apiRoot}/sales`, {
        headers,
        data: {
          customerId: customer.id,
          warehouseId: product!.warehouseId,
          paymentTerm: 'CREDIT',
          lines: [
            {
              sellableType: 'PRODUCT',
              productId: product!.productId,
              presentationId: product!.presentationId,
              quantity: 1,
            },
          ],
          payments: [
            {
              paymentMethodId: cashMethod!.id,
              amount: initialPaymentAmount,
              tenderedAmount: initialPaymentAmount,
              pricingAmountEquiv: initialPaymentAmount,
            },
          ],
        },
      });
      expect(createSaleResponse.status(), await createSaleResponse.text()).toBe(201);
      const sale = (await createSaleResponse.json()) as {
        id: number;
        saleNumber: string;
        status: string;
        paymentTerm: string;
        total: number;
        payments: { amount: number; paymentMethod: string }[];
      };
      expect(sale.status).toBe('COMPLETED');
      expect(sale.paymentTerm).toBe('CREDIT');
      expect(Number(sale.total)).toBeGreaterThan(initialPaymentAmount);
      expect(sale.payments).toHaveLength(1);
      expect(Number(sale.payments[0].amount)).toBeCloseTo(initialPaymentAmount, 2);
      expect(sale.payments[0].paymentMethod).toBeTruthy();

      const receipts = await getCustomerCashReceipt(page, customer.id);
      expect(receipts).toHaveLength(1);
      const receipt = receipts[0];
      expect(receipt.type).toBe('CUSTOMER_DEBT_PAYMENT');
      expect(receipt.status).toBe('POSTED');
      expect(receipt.customerId).toBe(customer.id);
      expect(Number(receipt.totalAmount)).toBeCloseTo(initialPaymentAmount, 2);
      expect(receipt.paymentMethods).toHaveLength(1);
      expect(receipt.paymentMethods[0].paymentMethodId).toBe(cashMethod!.id);
      expect(Number(receipt.paymentMethods[0].amount)).toBeCloseTo(initialPaymentAmount, 2);

      const collections = await getCustomerCollections(page, customer.id);
      expect(collections).toHaveLength(1);
      const collection = collections[0];
      expect(collection.cashReceiptId).toBe(receipt.id);
      expect(collection.customerId).toBe(customer.id);
      expect(Number(collection.paymentAmount)).toBeCloseTo(initialPaymentAmount, 2);
      expect(collection.paymentMethods).toHaveLength(1);
      expect(collection.paymentMethods[0].paymentMethodId).toBe(cashMethod!.id);
      expect(Number(collection.paymentMethods[0].amount)).toBeCloseTo(initialPaymentAmount, 2);
      expect(receipt.paymentMethods[0].id).toBeGreaterThan(0);
      const shiftResponse = await page.request.get(
        `${config.apiRoot}/shifts/active?includeExpectations=true`,
        { headers: { ...headers, 'Cache-Control': 'no-cache' } }
      );
      expect(shiftResponse.status(), await shiftResponse.text()).toBe(200);
      const shift = (await shiftResponse.json()) as ActiveShift;
      const collectionMovements = shift.cashMovements.filter(
        (movement) => movement.customerCollectionId === collection.id
      );
      expect(collectionMovements).toHaveLength(1);
      expect(collectionMovements[0]).toMatchObject({
        type: 'IN',
        paymentMethodId: cashMethod!.id,
        sourceType: 'CASH_RECEIPT_PAYMENT_METHOD',
        sourceReferenceId: receipt.paymentMethods[0].id,
      });
      expect(Number(collectionMovements[0].amount)).toBeCloseTo(initialPaymentAmount, 2);
      expect(await getReceivableBalance(page, customer.id)).toBeCloseTo(
        Number(sale.total) - initialPaymentAmount,
        2
      );

      const expectedAfterCollection = await getExpectedAmount(page, cashMethod!.id);
      expect(expectedAfterCollection).toBeCloseTo(expectedBefore + initialPaymentAmount, 2);

      await page.goto('/sales-history?lng=es', { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sales-history-search').fill(sale.saleNumber ?? String(sale.id));
      const saleStatus = page.getByTestId(`sale-row-${sale.id}`).locator('[data-status]');
      await expect(saleStatus).toHaveAttribute('data-status', 'COMPLETED', { timeout: 15_000 });
      await page.getByTestId(`sale-actions-${sale.id}`).click();
      await page.getByTestId(`sale-void-${sale.id}`).click();
      await expect(page.getByTestId('void-sale-dialog')).toBeVisible();

      const voidSaleResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/api/sales/${sale.id}/void`
      );
      await page.getByTestId('void-sale-confirm').click();
      const voidSaleResponse = await voidSaleResponsePromise;
      expect(voidSaleResponse.status(), await voidSaleResponse.text()).toBe(200);
      await expect(saleStatus).toHaveAttribute('data-status', 'CANCELLED');
      await expect(page.getByTestId('void-sale-dialog')).toBeHidden();

      const persistedSaleResponse = await page.request.get(`${config.apiRoot}/sales/${sale.id}`, {
        headers,
      });
      expect(persistedSaleResponse.status(), await persistedSaleResponse.text()).toBe(200);
      expect(((await persistedSaleResponse.json()) as { status: string }).status).toBe('CANCELLED');

      const voidedReceipt = await getCashReceipt(page, receipt.id);
      expect(voidedReceipt.status).toBe('VOIDED');
      const linkedCollectionResponse = await page.request.get(
        `${config.apiRoot}/customer-collections/${collection.id}`,
        { headers }
      );
      expect(linkedCollectionResponse.status(), await linkedCollectionResponse.text()).toBe(200);
      const linkedCollection = (await linkedCollectionResponse.json()) as CustomerCollection;
      expect(linkedCollection.cashReceiptId).toBe(receipt.id);
      expect(Number(linkedCollection.paymentAmount)).toBeCloseTo(initialPaymentAmount, 2);
      expect(await getReceivableBalance(page, customer.id)).toBeCloseTo(receivableBefore, 2);

      const expectedAfterVoid = await getExpectedAmount(page, cashMethod!.id);
      expect(expectedAfterVoid).toBeCloseTo(expectedAfterCollection - initialPaymentAmount, 2);
      expect(expectedAfterVoid).toBeCloseTo(expectedBefore, 2);

      const duplicateVoidResponse = await page.request.post(
        `${config.apiRoot}/sales/${sale.id}/void`,
        { headers }
      );
      expect(duplicateVoidResponse.status(), await duplicateVoidResponse.text()).toBe(400);
      expect(await getExpectedAmount(page, cashMethod!.id)).toBeCloseTo(expectedAfterVoid, 2);
      expect((await getCashReceipt(page, receipt.id)).status).toBe('VOIDED');
      assertTargetRequests();
    });
  }
);
