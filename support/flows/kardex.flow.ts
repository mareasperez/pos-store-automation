import { randomUUID } from 'node:crypto';
import type { Locator, Page, Request } from '@playwright/test';
import { expect } from '@fixtures';
import { api, comboPreflight, type Combo, type Presentation, type Product } from './combos.flow';

export const KARDEX_PATH = '/inventory/kardex';
export const KARDEX_MOVEMENTS_PATH = '/api/inventory/stock-movements';
export const KARDEX_SUMMARY_PATH = `${KARDEX_MOVEMENTS_PATH}/summary`;

export function isKardexMovementsRequest(request: Request): boolean {
  return request.method() === 'GET' && new URL(request.url()).pathname === KARDEX_MOVEMENTS_PATH;
}

export function isKardexSummaryRequest(request: Request): boolean {
  return request.method() === 'GET' && new URL(request.url()).pathname === KARDEX_SUMMARY_PATH;
}

export function isKardexReportRequest(request: Request): boolean {
  return isKardexMovementsRequest(request) || isKardexSummaryRequest(request);
}

/** Records every Kardex report request (movements + summary) the page sends. */
export function trackKardexRequests(page: Page) {
  const requests: URL[] = [];
  page.on('request', (request) => {
    if (isKardexReportRequest(request)) requests.push(new URL(request.url()));
  });
  return {
    count: () => requests.length,
    movements: () => requests.filter((url) => url.pathname === KARDEX_MOVEMENTS_PATH),
  };
}

/** Lets debounced UI work settle, then proves no Kardex report request was sent meanwhile. */
export async function expectNoNewKardexRequest(
  page: Page,
  tracker: ReturnType<typeof trackKardexRequests>,
  countBefore: number
): Promise<void> {
  await page.waitForTimeout(750);
  expect(tracker.count(), 'No Kardex report request may be sent').toBe(countBefore);
}

export function waitForKardexMovements(
  page: Page,
  params: Record<string, string | null> = {}
): Promise<Request> {
  return page.waitForRequest((request) => {
    if (!isKardexMovementsRequest(request)) return false;
    const search = new URL(request.url()).searchParams;
    return Object.entries(params).every(([key, value]) =>
      value === null ? !search.has(key) : search.get(key) === value
    );
  });
}

export const kardexProductInput = (page: Page): Locator => page.locator('#kardex-product');
export const kardexWarehouseTrigger = (page: Page): Locator => page.locator('#kardex-warehouse');
export const kardexFromInput = (page: Page): Locator => page.locator('#kardex-date-range-from');
export const kardexToInput = (page: Page): Locator => page.locator('#kardex-date-range-to');
export const kardexTable = (page: Page): Locator =>
  page.getByRole('table', { name: 'Movimientos registrados y cantidades por bodega' });
export const kardexResultsStatus = (page: Page): Locator =>
  page.getByRole('region', { name: 'Movimientos', exact: true }).getByRole('status').first();
export const kardexSummaryRegion = (page: Page): Locator =>
  page.getByRole('region', { name: 'Resumen del rango de fechas' });
export const kardexOrigin = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Detalle del movimiento' }).getByLabel('Origen del movimiento');

export async function openKardex(page: Page, query = ''): Promise<void> {
  const separator = query ? '&' : '';
  await page.goto(`${KARDEX_PATH}?${query}${separator}lng=es`, { waitUntil: 'domcontentloaded' });
  await expect(kardexProductInput(page)).toBeEnabled({ timeout: 30_000 });
}

async function typeProductSearch(page: Page, search: string, optionText: string): Promise<Locator> {
  const input = kardexProductInput(page);
  await input.fill(search);
  await expect(input).toHaveAttribute('aria-busy', 'false');
  const option = page.getByRole('option').filter({ hasText: optionText });
  await expect(option).toHaveCount(1);
  return option;
}

export async function selectKardexProductByClick(
  page: Page,
  search: string,
  optionText = search
): Promise<void> {
  const option = await typeProductSearch(page, search, optionText);
  await option.click();
}

export async function selectKardexProductByKeyboard(
  page: Page,
  search: string,
  optionText = search
): Promise<void> {
  await typeProductSearch(page, search, optionText);
  await expect(page.getByRole('option')).toHaveCount(1);
  await kardexProductInput(page).press('ArrowDown');
  await kardexProductInput(page).press('Enter');
}

export async function selectKardexWarehouse(page: Page, warehouseName: string): Promise<void> {
  await kardexWarehouseTrigger(page).click();
  await page.getByRole('option', { name: warehouseName, exact: true }).click();
}

/** Emulates keyboard typing so PeriodFilter treats the value as a pending manual edit. */
export async function typeKardexDate(input: Locator, value: string): Promise<void> {
  await input.press('Shift');
  await input.fill(value);
}

export function shiftBusinessDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export async function kardexColumnValues(page: Page, header: string): Promise<string[]> {
  const table = kardexTable(page);
  const headers = (await table.getByRole('columnheader').allInnerTexts()).map((text) =>
    text.trim()
  );
  const index = headers.findIndex((text) => text.startsWith(header));
  expect(index, `Kardex column "${header}" must exist`).toBeGreaterThanOrEqual(0);
  const rows = table.locator('tbody tr');
  const values: string[] = [];
  for (let row = 0; row < (await rows.count()); row += 1) {
    values.push((await rows.nth(row).getByRole('cell').nth(index).innerText()).trim());
  }
  return values;
}

export interface KardexMovement {
  id: number;
  warehouseId: number;
  direction: 'IN' | 'OUT';
  quantity: number;
  quantityBefore: number;
  quantityAfter: number;
  type: string;
  referenceType: string;
  referenceId: number;
}

export interface KardexSummary {
  openingQuantity: number;
  incomingQuantity: number;
  outgoingQuantity: number;
  closingQuantity: number;
  movementCount: number;
}

export interface KardexContext {
  prefix: string;
  warehouse: { id: number; name: string };
  unitTypeId: number;
  packTypeId: number;
  cashId: number;
  customer: { id: number; name: string };
}

/**
 * Combo preflight (local/dev only, open shift owned by the actor) plus the purchase permissions
 * the Kardex purchase scenarios need. Returns the request-target assertion for afterEach.
 */
export async function kardexPreflight(page: Page): Promise<() => void> {
  const assertTargetRequests = await comboPreflight(page);
  const actor = await api<{ permissions: string[] }>(page, '/me');
  expect(actor.permissions).toEqual(
    expect.arrayContaining(['suppliers:create', 'purchases:create', 'purchases:view'])
  );
  return assertTargetRequests;
}

export async function seedKardexContext(page: Page): Promise<KardexContext> {
  const prefix = `KX-${randomUUID().slice(0, 8)}`;
  const warehouses = await api<{ id: number; name: string; active: boolean }[]>(
    page,
    '/inventory/warehouses'
  );
  const warehouse = warehouses.find((item) => item.active);
  expect(warehouse, 'An active warehouse is required').toBeTruthy();
  const types = await api<{ content: { id: number; code: string }[] }>(page, '/presentation-types');
  const unitTypeId = types.content.find((type) => type.code === 'UNIT')?.id;
  const packTypeId = types.content.find((type) => type.code === 'PACK')?.id;
  expect(unitTypeId, 'A UNIT presentation type is required').toBeTruthy();
  expect(packTypeId, 'A PACK presentation type is required').toBeTruthy();
  const methods = await api<{ id: number; active: boolean; type: string; currency: string }[]>(
    page,
    '/payment-methods'
  );
  const cashId = methods.find(
    (item) => item.active && item.type === 'CASH' && item.currency === 'NIO'
  )?.id;
  expect(cashId, 'An active NIO cash method is required').toBeTruthy();
  const customer = await api<{ id: number; name: string }>(page, '/customers', 'POST', {
    name: `${prefix}-Customer`,
    status: 'ACTIVE',
    creditActive: false,
  });
  console.log(`${prefix}: owned customer ${customer.id}, warehouse ${warehouse!.id}`);
  return {
    prefix,
    warehouse: warehouse!,
    unitTypeId: unitTypeId!,
    packTypeId: packTypeId!,
    cashId: cashId!,
    customer,
  };
}

/** Creates a STANDARD product with initial stock 0, so every movement comes from the test. */
export async function createStandardProduct(
  page: Page,
  context: KardexContext,
  suffix: string,
  price = 10
): Promise<Product> {
  const name = `${context.prefix}-${suffix}`;
  const product = await api<Product>(page, '/products', 'POST', {
    name,
    sku: name,
    active: true,
    type: 'STANDARD',
    stock: 0,
    basePresentation: {
      presentationTypeId: context.unitTypeId,
      conversionFactor: 1,
      price,
      cost: 2,
      taxRate: 0,
      active: true,
      isBasePresentation: true,
      priceMode: 'PRICE_DRIVEN',
    },
  });
  const presentations = await api<Presentation[]>(
    page,
    `/product-presentations?productId=${product.id}`
  );
  product.basePresentation = presentations.find((item) => item.isBasePresentation)!;
  expect(product.basePresentation, `${name} must expose its base presentation`).toBeTruthy();
  console.log(`${context.prefix}: owned product ${product.id} (${name})`);
  return product;
}

export async function addPackPresentation(
  page: Page,
  context: KardexContext,
  product: Product,
  conversionFactor: number
): Promise<Presentation> {
  return api<Presentation>(page, `/product-presentations?productId=${product.id}`, 'POST', {
    productId: product.id,
    presentationTypeId: context.packTypeId,
    conversionFactor,
    price: 10 * conversionFactor,
    cost: 2 * conversionFactor,
    taxRate: 0,
    active: true,
    isBasePresentation: false,
    priceMode: 'PRICE_DRIVEN',
  });
}

export async function receivePurchase(
  page: Page,
  context: KardexContext,
  lines: { productId: number; presentationId: number; quantity: number; presentationCost: number }[]
): Promise<{ id: number }> {
  const supplier = await api<{ id: number }>(page, '/inventory/suppliers', 'POST', {
    name: `${context.prefix}-Supplier-${randomUUID().slice(0, 4)}`,
    paymentTerm: 'IMMEDIATE',
    active: true,
  });
  const receipt = await api<{ id: number }>(page, '/inventory/purchase-receipts', 'POST', {
    supplierId: supplier.id,
    warehouseId: context.warehouse.id,
    paymentTerm: 'IMMEDIATE',
    issuedAt: new Date().toISOString(),
    invoiceRef: `${context.prefix}-${randomUUID().slice(0, 6)}`,
    allowPreferredSupplierOverride: true,
    lines: lines.map((line) => ({ ...line, taxRate: 0 })),
  });
  console.log(`${context.prefix}: owned supplier ${supplier.id}, purchase receipt ${receipt.id}`);
  return receipt;
}

/** Sells through the API with an immediate cash payment; requires the actor's open shift. */
export async function sellViaApi(
  page: Page,
  context: KardexContext,
  line: {
    sellableType: 'PRODUCT' | 'COMBO';
    productId: number;
    presentationId: number;
    quantity: number;
  },
  total: number
): Promise<{ id: number }> {
  const sale = await api<{ id: number }>(page, '/sales', 'POST', {
    customerId: context.customer.id,
    warehouseId: context.warehouse.id,
    paymentTerm: 'IMMEDIATE',
    payments: [{ paymentMethodId: context.cashId, amount: total, tenderedAmount: total }],
    lines: [{ ...line, discount: 0 }],
  });
  console.log(`${context.prefix}: owned sale ${sale.id}`);
  return sale;
}

/** Creates a fixed-price combo whose allocated component prices add up to the combo price. */
export async function createComboViaApi(
  page: Page,
  context: KardexContext,
  components: { product: Product; allocatedSalePrice: number }[]
): Promise<{ combo: Combo; presentation: Presentation }> {
  const name = `${context.prefix}-Combo`;
  const price = components.reduce((total, item) => total + item.allocatedSalePrice, 0);
  const combo = await api<Combo>(page, '/combos', 'POST', {
    product: {
      name,
      sku: name,
      active: true,
      type: 'COMBO',
      stock: 0,
      basePresentation: {
        presentationTypeId: context.unitTypeId,
        conversionFactor: 1,
        price,
        cost: 0,
        taxRate: 0,
        active: true,
        isBasePresentation: true,
        priceMode: 'PRICE_DRIVEN',
      },
    },
    salesStartDate: null,
    salesEndDate: null,
    components: components.map((item) => ({
      productId: item.product.id,
      presentationId: item.product.basePresentation.id,
      quantity: 1,
      allocatedSalePrice: item.allocatedSalePrice,
    })),
  });
  const presentations = await api<Presentation[]>(
    page,
    `/product-presentations?productId=${combo.product.id}`
  );
  const presentation = presentations.find((item) => item.isBasePresentation);
  expect(presentation, 'The combo must expose its base presentation').toBeTruthy();
  console.log(`${context.prefix}: owned combo ${combo.product.id} (${name})`);
  return { combo, presentation: presentation! };
}
