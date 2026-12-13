import { expect, parallelDescribe, test } from '@fixtures';
import type { Page, Route } from '@playwright/test';

type CatalogFixture = {
  product: {
    id: number;
    name: string;
    sku: string;
    active: boolean;
    stock: number;
    type: 'STANDARD';
  };
  warehouse: { id: number; name: string; active: boolean; type: 'MAIN' };
};

type CatalogRequests = {
  products: string[];
  warehouses: string[];
};

type ReportRequest = {
  path: string;
  tenantId: string;
  url: string;
};

function getTenantFixture(fixtures: Map<string, CatalogFixture>, tenantId: string): CatalogFixture {
  const existing = fixtures.get(tenantId);
  if (existing) return existing;

  const suffix = fixtures.size === 0 ? 'A' : 'B';
  const fixture: CatalogFixture = {
    product: {
      id: suffix === 'A' ? 9101 : 9201,
      name: `Tenant ${suffix} Product`,
      sku: `TENANT-${suffix}-SKU`,
      active: true,
      stock: 5,
      type: 'STANDARD',
    },
    warehouse: {
      id: suffix === 'A' ? 9151 : 9251,
      name: `Tenant ${suffix} Warehouse`,
      active: true,
      type: 'MAIN',
    },
  };
  fixtures.set(tenantId, fixture);
  return fixture;
}

const PRODUCTS_PATH = '/api/products';
const WAREHOUSES_PATH = '/api/inventory/warehouses';
const MOVEMENTS_PATH = '/api/inventory/stock-movements';
const SUMMARY_PATH = `${MOVEMENTS_PATH}/summary`;

function requestTenantId(route: Route): string {
  const tenantId = route.request().headers()['x-tenant-id'];
  if (!tenantId) throw new Error(`Missing X-Tenant-Id on ${route.request().url()}`);
  return tenantId;
}

function isGetResponse(
  response: {
    request: () => { method: () => string; headers: () => Record<string, string> };
    url: () => string;
  },
  path: string,
  tenantId?: string
): boolean {
  const request = response.request();
  return (
    request.method() === 'GET' &&
    new URL(response.url()).pathname === path &&
    (!tenantId || request.headers()['x-tenant-id'] === tenantId)
  );
}

async function installCatalogMocks(
  page: Page,
  fixtureForTenant: (tenantId: string) => CatalogFixture,
  requests: CatalogRequests
): Promise<void> {
  await page.route('**/api/products**', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const tenantId = requestTenantId(route);
    requests.products.push(tenantId);
    await route.fulfill({ json: [fixtureForTenant(tenantId).product] });
  });

  await page.route('**/api/inventory/warehouses**', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const tenantId = requestTenantId(route);
    requests.warehouses.push(tenantId);
    await route.fulfill({ json: [fixtureForTenant(tenantId).warehouse] });
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

type DelayedTenantAReports = {
  heldPaths: Set<string>;
  settledPaths: Set<string>;
  held: ReturnType<typeof deferred>;
  release: ReturnType<typeof deferred>;
  settled: ReturnType<typeof deferred>;
};

async function installReportMocks(
  page: Page,
  fixtureForTenant: (tenantId: string) => CatalogFixture,
  getTenantAId: () => string,
  requests: ReportRequest[],
  delayed: DelayedTenantAReports
): Promise<void> {
  await page.route('**/api/inventory/stock-movements**', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const tenantId = requestTenantId(route);
    const path = new URL(route.request().url()).pathname;
    const fixture = fixtureForTenant(tenantId);
    requests.push({ path, tenantId, url: route.request().url() });

    if (tenantId === getTenantAId()) {
      delayed.heldPaths.add(path);
      if (delayed.heldPaths.size === 2) delayed.held.resolve();
      await delayed.release.promise;
      try {
        await route.fulfill({
          json: path === SUMMARY_PATH ? summaryFor(fixture) : movementPage(fixture),
        });
      } catch (error) {
        if (!route.request().failure()?.errorText.includes('ERR_ABORTED')) throw error;
      } finally {
        delayed.settledPaths.add(path);
        if (delayed.settledPaths.size === 2) delayed.settled.resolve();
      }
      return;
    }

    await route.fulfill({
      json: path === SUMMARY_PATH ? summaryFor(fixture) : movementPage(fixture),
    });
  });
}

function movementPage(fixture: CatalogFixture) {
  const movement = {
    id: fixture.product.id,
    warehouseId: fixture.warehouse.id,
    occurredAt: '2026-12-11T12:00:00Z',
    direction: 'IN' as const,
    quantity: 1,
    quantityBefore: fixture.product.id - 1,
    quantityAfter: fixture.product.id,
    type: 'PURCHASE_IN',
    referenceType: 'PURCHASE_RECEIPT',
    referenceId: fixture.product.id,
  };

  return {
    content: [movement],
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

function summaryFor(fixture: CatalogFixture) {
  return {
    openingQuantity: fixture.product.id - 1,
    incomingQuantity: 1,
    outgoingQuantity: 0,
    closingQuantity: fixture.product.id,
    movementCount: 1,
  };
}

parallelDescribe('@regression @pos @inventory @kardex', () => {
  test('reuses POS product and warehouse catalogs after real in-app Kardex navigation', async ({
    page,
  }) => {
    const catalogs = {
      product: {
        id: 8101,
        name: 'Cache Test Product',
        sku: 'CACHE-TEST-SKU',
        active: true,
        stock: 5,
        type: 'STANDARD' as const,
      },
      warehouse: {
        id: 8102,
        name: 'Cache Test Warehouse',
        active: true,
        type: 'MAIN' as const,
      },
    };
    const requests: CatalogRequests = { products: [], warehouses: [] };
    await installCatalogMocks(page, () => catalogs, requests);

    const productsResponse = page.waitForResponse((response) =>
      isGetResponse(response, PRODUCTS_PATH)
    );
    const warehousesResponse = page.waitForResponse((response) =>
      isGetResponse(response, WAREHOUSES_PATH)
    );
    await page.goto('/pos?lng=es', { waitUntil: 'domcontentloaded' });
    expect((await productsResponse).status()).toBe(200);
    expect((await warehousesResponse).status()).toBe(200);
    await expect(page.getByLabel('Bodega')).toContainText('Cache Test Warehouse');

    expect(requests.products).toHaveLength(1);
    expect(requests.warehouses).toEqual(requests.products);

    await page.locator('.tree-sidebar__nav').getByRole('button', { name: 'Inventario' }).click();
    const kardexLink = page.getByRole('link', { name: 'Kardex de inventario' });
    await expect(kardexLink).toBeVisible();
    await kardexLink.click();
    await expect(page).toHaveURL(/\/inventory\/kardex(?:\?|$)/);

    const product = page.getByRole('combobox', { name: 'Producto' });
    await product.fill(catalogs.product.sku);
    await page.getByRole('option', { name: /Cache Test Product/ }).click();
    await page.getByRole('combobox', { name: 'Bodega' }).click();
    await expect(page.getByRole('option', { name: catalogs.warehouse.name })).toBeVisible();
    await page.keyboard.press('Escape');

    expect(requests.products).toHaveLength(1);
    expect(requests.warehouses).toEqual(requests.products);
    expect(requests.products[0]).toBeTruthy();
  });

  test('switches tenant through the selector and discards late tenant-A report data', async ({
    page,
  }) => {
    const fixtures = new Map<string, CatalogFixture>();
    const fixtureForTenant = (tenantId: string) => getTenantFixture(fixtures, tenantId);

    const catalogRequests: CatalogRequests = { products: [], warehouses: [] };
    const reportRequests: ReportRequest[] = [];
    const heldAPaths = new Set<string>();
    const settledAPaths = new Set<string>();
    const tenantAReportsHeld = deferred();
    const releaseTenantAReports = deferred();
    const tenantAReportsSettled = deferred();
    let tenantAId = '';

    await installCatalogMocks(page, fixtureForTenant, catalogRequests);
    await installReportMocks(page, fixtureForTenant, () => tenantAId, reportRequests, {
      heldPaths: heldAPaths,
      settledPaths: settledAPaths,
      held: tenantAReportsHeld,
      release: releaseTenantAReports,
      settled: tenantAReportsSettled,
    });

    const productsResponse = page.waitForResponse((response) =>
      isGetResponse(response, PRODUCTS_PATH)
    );
    const warehousesResponse = page.waitForResponse((response) =>
      isGetResponse(response, WAREHOUSES_PATH)
    );
    await page.goto('/inventory/kardex?lng=es', { waitUntil: 'domcontentloaded' });
    expect((await productsResponse).status()).toBe(200);
    expect((await warehousesResponse).status()).toBe(200);

    const tenantSelector = page.getByRole('combobox', { name: 'Select Tenant' });
    await expect(
      tenantSelector,
      'Use an authenticated session with at least two tenant memberships.'
    ).toBeVisible();

    const tenantOptions = await tenantSelector.locator('option').evaluateAll((options) =>
      options.map((option) => ({
        value: (option as HTMLOptionElement).value,
        label: option.textContent?.trim() ?? '',
      }))
    );
    tenantAId = await tenantSelector.inputValue();
    const tenantB = tenantOptions.find((option) => option.value && option.value !== tenantAId);
    expect(
      tenantB,
      'Use an authenticated session with at least two tenant memberships.'
    ).toBeDefined();
    const tenantBId = tenantB!.value;
    const tenantACatalog = fixtureForTenant(tenantAId);
    expect(catalogRequests.products).toContain(tenantAId);
    expect(catalogRequests.warehouses).toContain(tenantAId);

    const product = page.getByRole('combobox', { name: 'Producto' });
    await product.fill(tenantACatalog.product.sku);
    await page.getByRole('option', { name: /Tenant A Product/ }).click();
    await page.getByRole('combobox', { name: 'Bodega' }).click();
    await expect(page.getByRole('option', { name: tenantACatalog.warehouse.name })).toBeVisible();
    await page.keyboard.press('Escape');

    try {
      await tenantAReportsHeld.promise;
      expect(heldAPaths).toEqual(new Set([MOVEMENTS_PATH, SUMMARY_PATH]));

      const tenantBProductsResponse = page.waitForResponse((response) =>
        isGetResponse(response, PRODUCTS_PATH, tenantBId)
      );
      const tenantBWarehousesResponse = page.waitForResponse((response) =>
        isGetResponse(response, WAREHOUSES_PATH, tenantBId)
      );
      await tenantSelector.selectOption(tenantBId);
      await expect(tenantSelector).toHaveValue(tenantBId);
      expect((await tenantBProductsResponse).status()).toBe(200);
      expect((await tenantBWarehousesResponse).status()).toBe(200);

      const tenantBCatalog = fixtureForTenant(tenantBId);
      expect(catalogRequests.products).toContain(tenantBId);
      expect(catalogRequests.warehouses).toContain(tenantBId);

      const warehouse = page.getByRole('combobox', { name: 'Bodega' });
      await warehouse.click();
      await expect(page.getByRole('option', { name: tenantACatalog.warehouse.name })).toHaveCount(
        0
      );
      await expect(page.getByRole('option', { name: tenantBCatalog.warehouse.name })).toBeVisible();
      await page.keyboard.press('Escape');

      await product.fill(tenantACatalog.product.sku);
      await expect(page.getByRole('option', { name: /Tenant A Product/ })).toHaveCount(0);
      await product.fill(tenantBCatalog.product.sku);
      const tenantBMovementResponse = page.waitForResponse((response) =>
        isGetResponse(response, MOVEMENTS_PATH, tenantBId)
      );
      const tenantBSummaryResponse = page.waitForResponse((response) =>
        isGetResponse(response, SUMMARY_PATH, tenantBId)
      );
      // Committing the option runs the Kardex query; there is no separate submit button.
      await page.getByRole('option', { name: /Tenant B Product/ }).click();
      expect((await tenantBMovementResponse).status()).toBe(200);
      expect((await tenantBSummaryResponse).status()).toBe(200);

      const tenantBReport = reportRequests.find(
        (request) =>
          request.path === MOVEMENTS_PATH &&
          request.tenantId === tenantBId &&
          new URL(request.url).searchParams.get('skuId') === String(tenantBCatalog.product.id)
      );
      expect(tenantBReport).toBeDefined();
      expect(new URL(tenantBReport!.url).searchParams.get('skuId')).toBe(
        String(tenantBCatalog.product.id)
      );
      await expect(
        page
          .getByRole('table')
          .getByRole('row', { name: /Tenant B Warehouse/ })
          .getByRole('cell', { name: String(tenantBCatalog.product.id) })
      ).toBeVisible();

      releaseTenantAReports.resolve();
      await tenantAReportsSettled.promise;
      await expect(
        page.getByRole('table').getByRole('row', { name: /Tenant A Warehouse/ })
      ).toHaveCount(0);
      await expect(
        page
          .getByRole('table')
          .getByRole('row', { name: /Tenant B Warehouse/ })
          .getByRole('cell', { name: String(tenantBCatalog.product.id) })
      ).toBeVisible();
      expect(reportRequests.some((request) => request.tenantId === tenantAId)).toBe(true);
      expect(reportRequests.some((request) => request.tenantId === tenantBId)).toBe(true);
    } finally {
      releaseTenantAReports.resolve();
    }
  });
});
