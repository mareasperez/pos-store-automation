/**
 * Stock Kardex (/inventory/kardex) end-to-end coverage for the auto-applied filter contract:
 * no Consult button, URL-backed state, full-range summary, movement origin drawer.
 *
 * - Real-data scenarios (serial, local/dev only) seed their own products through the API and
 *   need the actor's open shift (sales) plus purchase permissions.
 * - Interaction scenarios mock only the catalog and Kardex report endpoints, so they assert the
 *   request contract without depending on tenant data.
 */
import type { Page, Route } from '@playwright/test';
import { expect, parallelDescribe, serialDescribe, test } from '@fixtures';
import { config } from '@config';
import { responseFor } from '../../../support/flows/combos.flow';
import {
  KARDEX_MOVEMENTS_PATH,
  KARDEX_SUMMARY_PATH,
  addPackPresentation,
  createComboViaApi,
  createStandardProduct,
  expectNoNewKardexRequest,
  kardexColumnValues,
  kardexFromInput,
  kardexOrigin,
  kardexPreflight,
  kardexProductInput,
  kardexResultsStatus,
  kardexSummaryRegion,
  kardexTable,
  kardexToInput,
  kardexWarehouseTrigger,
  openKardex,
  receivePurchase,
  seedKardexContext,
  selectKardexProductByClick,
  selectKardexProductByKeyboard,
  selectKardexWarehouse,
  sellViaApi,
  shiftBusinessDate,
  trackKardexRequests,
  typeKardexDate,
  waitForKardexMovements,
  type KardexMovement,
  type KardexSummary,
} from '../../../support/flows/kardex.flow';

const RESULTS_PATTERN = /\d+ movimientos?/;
const INVALID_RANGE_MESSAGE =
  'Selecciona un rango de fechas válido dentro de los límites permitidos.';
const MINUS = '\u2212';

serialDescribe('@regression @inventory @kardex real data', () => {
  test.setTimeout(180_000);

  let assertTargetRequests: () => void = () => undefined;

  test.beforeEach(async ({ page }) => {
    assertTargetRequests = await kardexPreflight(page);
  });

  test.afterEach(() => {
    assertTargetRequests();
  });

  test('@serial @configured-target @api a combo sale is traced under each component and the combo is not selectable', async ({
    page,
  }) => {
    const context = await seedKardexContext(page);
    const first = await createStandardProduct(page, context, 'Coffee');
    const second = await createStandardProduct(page, context, 'Bread');
    await receivePurchase(
      page,
      context,
      [first, second].map((product) => ({
        productId: product.id,
        presentationId: product.basePresentation.id,
        quantity: 5,
        presentationCost: 2,
      }))
    );
    const { combo, presentation } = await createComboViaApi(page, context, [
      { product: first, allocatedSalePrice: 10 },
      { product: second, allocatedSalePrice: 5 },
    ]);
    await sellViaApi(
      page,
      context,
      {
        sellableType: 'COMBO',
        productId: combo.product.id,
        presentationId: presentation.id,
        quantity: 1,
      },
      15
    );

    await openKardex(page);
    for (const component of [first, second]) {
      const movementsResponse = responseFor(page, 'GET', '/inventory/stock-movements');
      await selectKardexProductByClick(page, component.sku, component.name);
      const movements = (await (await movementsResponse).json()) as { content: KardexMovement[] };
      const sale = movements.content.find((movement) => movement.type === 'SALE_OUT');
      expect(sale, `${component.name} must have a stock movement from the combo sale`).toBeTruthy();
      expect(sale!.quantity).toBe(1);

      const saleRow = kardexTable(page).locator('tbody tr').filter({ hasText: 'Venta' });
      await expect(saleRow).toHaveCount(1);
      const originResponse = responseFor(
        page,
        'GET',
        `/inventory/stock-movements/${sale!.id}/origin`
      );
      await saleRow.click();
      expect((await originResponse).status()).toBe(200);
      await expect(kardexOrigin(page)).toContainText(`Vendido en combo: ${combo.product.name} × 1`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: 'Detalle del movimiento' })).toBeHidden();
      await page.getByRole('button', { name: 'Borrar producto' }).click();
      await expect(page).not.toHaveURL(/[?&]productId=/);
    }

    const tracker = trackKardexRequests(page);
    const input = kardexProductInput(page);
    for (const search of [combo.product.name, combo.product.sku]) {
      await input.fill(search);
      await expect(input).toHaveAttribute('aria-busy', 'false');
      await expect(page.getByRole('option')).toHaveCount(0);
      await expect(page.getByText('No hay productos que coincidan.')).toBeVisible();
    }
    await expectNoNewKardexRequest(page, tracker, 0);
  });

  test('@serial @configured-target @api a product bought by the case and sold by the unit reconciles in base units', async ({
    page,
  }) => {
    const context = await seedKardexContext(page);
    const product = await createStandardProduct(page, context, 'Water');
    const pack = await addPackPresentation(page, context, product, 12);
    await receivePurchase(page, context, [
      { productId: product.id, presentationId: pack.id, quantity: 2, presentationCost: 24 },
    ]);
    await sellViaApi(
      page,
      context,
      {
        sellableType: 'PRODUCT',
        productId: product.id,
        presentationId: product.basePresentation.id,
        quantity: 1,
      },
      10
    );

    await openKardex(page);
    const input = kardexProductInput(page);
    await input.fill(product.sku);
    await expect(input).toHaveAttribute('aria-busy', 'false');
    await expect(
      page.getByRole('option'),
      'One option per product, not one per presentation'
    ).toHaveCount(1);

    const movementsResponse = responseFor(page, 'GET', '/inventory/stock-movements');
    const summaryResponse = responseFor(page, 'GET', '/inventory/stock-movements/summary');
    await page.getByRole('option').filter({ hasText: product.name }).click();
    const movements = (await (await movementsResponse).json()) as { content: KardexMovement[] };
    const summary = (await (await summaryResponse).json()) as KardexSummary;

    const purchase = movements.content.find((movement) => movement.type === 'PURCHASE_IN');
    const sale = movements.content.find((movement) => movement.type === 'SALE_OUT');
    expect(purchase, 'The case purchase must be recorded in base units').toMatchObject({
      direction: 'IN',
      quantity: 24,
    });
    expect(sale, 'The unit sale must be recorded in base units').toMatchObject({
      direction: 'OUT',
      quantity: 1,
    });
    expect(summary).toMatchObject({ incomingQuantity: 24, outgoingQuantity: 1 });
    expect(summary.closingQuantity).toBe(
      summary.openingQuantity + summary.incomingQuantity - summary.outgoingQuantity
    );

    await expect(kardexResultsStatus(page)).toContainText(RESULTS_PATTERN);
    const summaryRegion = kardexSummaryRegion(page);
    await expect(summaryRegion).toContainText('+24');
    await expect(summaryRegion).toContainText(`${MINUS}1`);
    await expect(summaryRegion).toContainText(String(summary.closingQuantity));
    expect(
      await kardexColumnValues(page, 'Cantidad posterior'),
      'quantityAfter is shown exactly as received from the API'
    ).toEqual(movements.content.map((movement) => String(movement.quantityAfter)));

    const originResponse = responseFor(
      page,
      'GET',
      `/inventory/stock-movements/${purchase!.id}/origin`
    );
    await kardexTable(page).locator('tbody tr').filter({ hasText: 'Compra' }).first().click();
    expect((await originResponse).status()).toBe(200);
    await expect(kardexOrigin(page)).toContainText(/2 .+ × 12 = 24/);
  });

  test('@serial @configured-target @api a copied Kardex link restores filters and loads results', async ({
    page,
    browser,
    workerStorageState,
  }) => {
    const context = await seedKardexContext(page);
    const product = await createStandardProduct(page, context, 'Link');
    await receivePurchase(page, context, [
      {
        productId: product.id,
        presentationId: product.basePresentation.id,
        quantity: 3,
        presentationCost: 2,
      },
    ]);

    await openKardex(page);
    const productRequest = waitForKardexMovements(page, { skuId: String(product.id) });
    await selectKardexProductByClick(page, product.sku, product.name);
    await productRequest;
    const warehouseRequest = waitForKardexMovements(page, {
      skuId: String(product.id),
      warehouseId: String(context.warehouse.id),
    });
    await selectKardexWarehouse(page, context.warehouse.name);
    await warehouseRequest;
    const presetRequest = waitForKardexMovements(page, {
      skuId: String(product.id),
      warehouseId: String(context.warehouse.id),
    });
    await page.getByRole('button', { name: 'Últimos 7 días', exact: true }).click();
    const applied = new URL((await presetRequest).url()).searchParams;
    expect(applied.get('from'), 'A bounded preset must send a start date').toBeTruthy();
    await expect(kardexResultsStatus(page)).toContainText(RESULTS_PATTERN);

    const link = page.url();
    const linkParams = new URL(link).searchParams;
    expect(linkParams.get('productId')).toBe(String(product.id));
    expect(linkParams.get('warehouseId')).toBe(String(context.warehouse.id));
    expect(linkParams.get('from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(linkParams.get('to')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const fromValue = await kardexFromInput(page).inputValue();
    const toValue = await kardexToInput(page).inputValue();

    const freshContext = await browser.newContext({
      storageState: workerStorageState,
      baseURL: config.baseUrl,
      locale: 'es',
      timezoneId: 'America/Managua',
    });
    try {
      const freshPage = await freshContext.newPage();
      const restoredRequest = waitForKardexMovements(freshPage, {
        skuId: String(product.id),
        warehouseId: String(context.warehouse.id),
      });
      await freshPage.goto(link, { waitUntil: 'domcontentloaded' });
      const restored = new URL((await restoredRequest).url()).searchParams;
      for (const key of ['skuId', 'warehouseId', 'from', 'to']) {
        expect(restored.get(key), `Restored request keeps ${key}`).toBe(applied.get(key));
      }
      await expect(kardexProductInput(freshPage)).toHaveValue(product.name);
      await expect(kardexWarehouseTrigger(freshPage)).toContainText(context.warehouse.name);
      await expect(kardexFromInput(freshPage)).toHaveValue(fromValue);
      await expect(kardexToInput(freshPage)).toHaveValue(toValue);
      await expect(kardexResultsStatus(freshPage)).toContainText(RESULTS_PATTERN);
      await expect(kardexTable(freshPage).locator('tbody tr')).not.toHaveCount(0);
    } finally {
      await freshContext.close();
    }
  });
});

const MOCK_WAREHOUSE = { id: 7301, name: 'E2E Kardex Warehouse', active: true, type: 'MAIN' };
const MOCK_PRODUCTS = [
  { id: 7101, name: 'E2E Kardex Coffee', sku: 'E2E-KX-COFFEE' },
  { id: 7102, name: 'E2E Kardex Sugar', sku: 'E2E-KX-SUGAR' },
].map((product) => ({ ...product, active: true, stock: 5, type: 'STANDARD' }));
const MOCK_COMBO = {
  id: 7103,
  name: 'E2E Kardex Breakfast Combo',
  sku: 'E2E-KX-COMBO',
  active: true,
  stock: 0,
  type: 'COMBO',
};

function mockMovementPage(skuId: number) {
  return {
    content: [
      {
        id: skuId * 10,
        warehouseId: MOCK_WAREHOUSE.id,
        occurredAt: new Date().toISOString(),
        direction: 'IN',
        quantity: 4,
        quantityBefore: 0,
        quantityAfter: 4,
        type: 'PURCHASE_IN',
        referenceType: 'PURCHASE_RECEIPT',
        referenceId: skuId,
      },
    ],
    number: 0,
    size: 20,
    numberOfElements: 1,
    totalElements: 1,
    totalPages: 1,
    first: true,
    last: true,
    empty: false,
  };
}

async function installKardexMocks(page: Page): Promise<void> {
  const isGet = (route: Route, path: string) =>
    route.request().method() === 'GET' && new URL(route.request().url()).pathname === path;

  await page.route('**/api/products**', async (route) => {
    if (!isGet(route, '/api/products')) return route.fallback();
    await route.fulfill({ json: [...MOCK_PRODUCTS, MOCK_COMBO] });
  });
  await page.route('**/api/inventory/warehouses**', async (route) => {
    if (!isGet(route, '/api/inventory/warehouses')) return route.fallback();
    await route.fulfill({ json: [MOCK_WAREHOUSE] });
  });
  await page.route('**/api/inventory/stock-movements**', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET') return route.fallback();
    if (url.pathname === KARDEX_SUMMARY_PATH) {
      await route.fulfill({
        json: {
          openingQuantity: 0,
          incomingQuantity: 4,
          outgoingQuantity: 0,
          closingQuantity: 4,
          movementCount: 1,
        },
      });
      return;
    }
    if (url.pathname === KARDEX_MOVEMENTS_PATH) {
      await route.fulfill({ json: mockMovementPage(Number(url.searchParams.get('skuId'))) });
      return;
    }
    await route.fulfill({
      json: { movementId: 0, baseUnitName: null, baseUnitAbbreviation: null, lines: [] },
    });
  });
}

parallelDescribe('@regression @inventory @kardex interactions', () => {
  test('selects a product with mouse or keyboard and never queries while typing', async ({
    page,
  }) => {
    await installKardexMocks(page);
    const [coffee, sugar] = MOCK_PRODUCTS;
    const tracker = trackKardexRequests(page);
    await openKardex(page);
    await expect(page.getByText('Selecciona un producto para ver su historial.')).toBeVisible();

    const input = kardexProductInput(page);
    await input.fill('e2e kardex');
    await expect(input).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('option'), 'Combos are not offered in the Kardex').toHaveCount(2);
    await input.fill(MOCK_COMBO.name);
    await expect(input).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('option')).toHaveCount(0);
    await expectNoNewKardexRequest(page, tracker, 0);
    expect(new URL(page.url()).searchParams.has('productId')).toBe(false);

    const mouseRequest = waitForKardexMovements(page, { skuId: String(coffee!.id) });
    await selectKardexProductByClick(page, 'coffee', coffee!.name);
    await mouseRequest;
    await expect(page).toHaveURL(new RegExp(`[?&]productId=${coffee!.id}(&|$)`));
    await expect(input).toHaveValue(coffee!.name);
    await expect(kardexResultsStatus(page)).toContainText('1 movimiento');

    await openKardex(page);
    const keyboardTracker = trackKardexRequests(page);
    await kardexProductInput(page).fill('sugar');
    await expect(kardexProductInput(page)).toHaveAttribute('aria-busy', 'false');
    await expectNoNewKardexRequest(page, keyboardTracker, 0);
    const keyboardRequest = waitForKardexMovements(page, { skuId: String(sugar!.id) });
    await selectKardexProductByKeyboard(page, 'sugar', sugar!.name);
    await keyboardRequest;
    await expect(page).toHaveURL(new RegExp(`[?&]productId=${sugar!.id}(&|$)`));
    await expect(kardexProductInput(page)).toHaveValue(sugar!.name);
  });

  test('sends a request only for a valid manual date range committed on Enter or blur', async ({
    page,
  }) => {
    await installKardexMocks(page);
    const [coffee] = MOCK_PRODUCTS;
    const tracker = trackKardexRequests(page);
    await openKardex(page);
    const initialRequest = waitForKardexMovements(page, { skuId: String(coffee!.id) });
    await selectKardexProductByClick(page, coffee!.sku, coffee!.name);
    await initialRequest;
    await expect(kardexResultsStatus(page)).toContainText(RESULTS_PATTERN);

    const from = kardexFromInput(page);
    const to = kardexToInput(page);
    const today = await to.inputValue();
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    let count = tracker.count();
    await typeKardexDate(to, '');
    await to.press('Enter');
    await to.blur();
    await expectNoNewKardexRequest(page, tracker, count);

    count = tracker.count();
    const futureFrom = shiftBusinessDate(today, 1);
    await typeKardexDate(from, futureFrom);
    await from.press('Enter');
    await expect(page.getByRole('alert').filter({ hasText: INVALID_RANGE_MESSAGE })).toBeVisible();
    await from.blur();
    await expectNoNewKardexRequest(page, tracker, count);
    expect(new URL(page.url()).searchParams.get('from')).not.toBe(futureFrom);

    const enterFrom = shiftBusinessDate(today, -3);
    const enterRequest = waitForKardexMovements(page, { skuId: String(coffee!.id) });
    await typeKardexDate(from, enterFrom);
    await from.press('Enter');
    expect(new URL((await enterRequest).url()).searchParams.get('from')).toBeTruthy();
    await expect(page).toHaveURL(new RegExp(`[?&]from=${enterFrom}(&|$)`));

    const blurFrom = shiftBusinessDate(today, -5);
    const blurRequest = waitForKardexMovements(page, { skuId: String(coffee!.id) });
    await typeKardexDate(from, blurFrom);
    await from.blur();
    await blurRequest;
    await expect(page).toHaveURL(new RegExp(`[?&]from=${blurFrom}(&|$)`));
    await expect(page).toHaveURL(new RegExp(`[?&]to=${today}(&|$)`));
  });

  test('export shows the coming-soon notice without downloading a file', async ({ page }) => {
    await installKardexMocks(page);
    const downloads: string[] = [];
    page.on('download', (download) => downloads.push(download.suggestedFilename()));
    await openKardex(page);
    await page.getByRole('button', { name: 'Exportar', exact: true }).click();
    await expect(page.getByText('La exportación estará disponible próximamente.')).toBeVisible();
    expect(downloads).toEqual([]);
  });
});
