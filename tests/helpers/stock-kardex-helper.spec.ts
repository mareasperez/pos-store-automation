import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { startThemeTestServer } from './theme-test-server';

const frontend = resolve(process.cwd(), '..', 'frontend');
const frontendRequire = createRequire(resolve(frontend, 'package.json'));
let server: Awaited<ReturnType<typeof startThemeTestServer>>;
let origin: string;

test.use({ viewport: { width: 390, height: 844 }, timezoneId: 'UTC' });

test.beforeAll(async () => {
  test.setTimeout(45_000);
  const { default: react } = await import(
    pathToFileURL(frontendRequire.resolve('@vitejs/plugin-react')).href
  );
  const { default: tailwind } = await import(
    pathToFileURL(frontendRequire.resolve('@tailwindcss/vite')).href
  );
  server = await startThemeTestServer({
    root: frontend,
    configFile: false,
    envFile: false,
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify(''),
      'import.meta.env.VITE_DEFAULT_TIME_ZONE': JSON.stringify('America/Managua'),
    },
    resolve: {
      alias: {
        '@': resolve(frontend, 'src'),
        '@components': resolve(frontend, 'src', 'shared', 'components'),
        '@services': resolve(frontend, 'src', 'shared', 'services'),
      },
    },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        'react',
        'react/jsx-dev-runtime',
        'react/jsx-runtime',
        'react-dom',
        'react-dom/client',
        'react-i18next',
        'react-router-dom',
        '@base-ui/react',
        'radix-ui',
      ],
    },
    plugins: [
      react(),
      tailwind(),
      {
        name: 'stock-kardex-fixture',
        resolveId: (id) => (id === 'virtual:stock-kardex' ? '\0stock-kardex' : undefined),
        load: (id) =>
          id === '\0stock-kardex'
            ? `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
              import { MemoryRouter } from 'react-router-dom';
              import AuthContext from '/src/auth/UserContext.tsx';
              import { TooltipProvider } from '/src/lib/components/ui/tooltip.tsx';
              import { StockKardexPage } from '/src/features/inventory/screens/StockKardex/StockKardexPage.tsx';
              import { useAppStore } from '/src/shared/stores/useAppStore.ts';
              import '/src/i18n.ts';
              import '/src/index.css';
              const h = React.createElement;
              useAppStore.getState().setActiveTenantId('fixture-tenant');
              createRoot(document.getElementById('root')).render(
                h(React.Suspense, null,
                  h(QueryClientProvider, { client: new QueryClient() },
                    h(AuthContext.Provider, { value: { hasPermission: () => true } },
                      h(MemoryRouter, { initialEntries: ['/inventory/kardex'] },
                        h(TooltipProvider, null, h(StockKardexPage)))))))
            `
            : undefined,
      },
    ],
    server: { host: '127.0.0.1', port: 0, hmr: false },
    logLevel: 'error',
  });
  origin = new URL(server.resolvedUrls!.local[0]).origin;
});

test.afterAll(async () => {
  await server?.close();
});

test('queries every warehouse through today and can narrow the same report to one warehouse', async ({
  page,
}) => {
  test.setTimeout(30_000);
  await page.clock.setFixedTime(new Date('2026-12-12T02:00:00Z'));
  await page.route('**/*', (route) =>
    route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort()
  );
  await page.route(`${origin}/kardex-fixture?lng=es`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="es"><meta name="viewport" content="width=device-width, initial-scale=1">
        <div id="root"></div><script type="module" src="/@id/__x00__stock-kardex"></script></html>`,
    })
  );
  await page.route(`${origin}/api/tenants/fixture-tenant/settings`, (route) =>
    route.fulfill({ json: { timeZone: 'America/Managua' } })
  );
  await page.route(`${origin}/api/products`, (route) =>
    route.fulfill({ json: [{ id: 12, name: 'Café', sku: 'CF-12', type: 'STANDARD' }] })
  );
  await page.route(`${origin}/api/inventory/warehouses`, (route) =>
    route.fulfill({
      json: [
        { id: 5, name: 'Central' },
        { id: 6, name: 'Norte' },
      ],
    })
  );
  const movementsPath = '/api/inventory/stock-movements';
  const isMovementsUrl = (url: URL) => url.pathname === movementsPath;
  const isSummaryUrl = (url: URL) => url.pathname === `${movementsPath}/summary`;
  const movement = {
    occurredAt: '2026-12-11T12:00:00Z',
    direction: 'IN',
    quantity: 3,
    type: 'PURCHASE_IN',
    referenceType: 'PURCHASE_RECEIPT',
  };
  const rows = [
    { ...movement, id: 1, warehouseId: 5, quantityBefore: 39, quantityAfter: 42, referenceId: 7 },
    { ...movement, id: 2, warehouseId: 6, quantityBefore: 14, quantityAfter: 17, referenceId: 8 },
  ];
  const rowsFor = (url: string) => {
    const warehouse = new URL(url).searchParams.get('warehouseId');
    return warehouse ? rows.filter((row) => row.warehouseId === Number(warehouse)) : rows;
  };
  await page.route(isMovementsUrl, (route) => {
    const content = rowsFor(route.request().url());
    return route.fulfill({
      json: {
        content,
        number: 0,
        size: 20,
        totalElements: content.length,
        totalPages: content.length > 0 ? 1 : 0,
        first: true,
        last: true,
        empty: content.length === 0,
      },
    });
  });
  await page.route(isSummaryUrl, (route) => {
    const content = rowsFor(route.request().url());
    const opening = content.reduce((total, row) => total + row.quantityBefore, 0);
    const incoming = content.reduce((total, row) => total + row.quantity, 0);
    return route.fulfill({
      json: {
        openingQuantity: opening,
        incomingQuantity: incoming,
        outgoingQuantity: 0,
        closingQuantity: opening + incoming,
        movementCount: content.length,
      },
    });
  });

  await page.goto(`${origin}/kardex-fixture?lng=es`);
  const product = page.getByRole('combobox', { name: 'Producto' });
  const warehouse = page.getByRole('combobox', { name: 'Bodega' });
  await expect(warehouse).toHaveText('Todas las bodegas');
  await expect(page.locator('#kardex-date-range-from')).toHaveValue('');
  await expect(page.locator('#kardex-date-range-to')).toHaveValue('2026-12-11');
  await expect(page.getByText('Selecciona un producto para ver su historial.')).toBeVisible();

  const lookup = (matches: (parameters: URLSearchParams) => boolean = () => true) =>
    page.waitForRequest((request) => {
      const url = new URL(request.url());
      return isMovementsUrl(url) && matches(url.searchParams);
    });
  // Committing a product option runs the query; there is no separate submit button.
  const allRequest = lookup();
  await product.fill('CF-12');
  await page.getByRole('option', { name: /Café/ }).click();
  expect(Object.fromEntries(new URL((await allRequest).url()).searchParams)).toEqual({
    skuId: '12',
    page: '0',
    size: '20',
    to: '2026-12-12T06:00:00.000Z',
  });
  const table = page.getByRole('table');
  await expect(table.getByRole('columnheader', { name: 'Cantidad posterior' })).toBeVisible();
  await expect(
    table.getByRole('row', { name: /Central/ }).getByRole('cell', { name: '42' })
  ).toBeVisible();
  const north = table.getByRole('row', { name: /Norte/ });
  await expect(north.getByRole('cell', { name: '17' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  const warehouseRequest = lookup((parameters) => parameters.get('warehouseId') === '6');
  await warehouse.click();
  await page.getByRole('option', { name: 'Norte' }).click();
  expect(new URL((await warehouseRequest).url()).searchParams.has('from')).toBe(false);

  // A date picked without typing commits immediately.
  const fromRequest = lookup((parameters) => parameters.has('from'));
  await page.locator('#kardex-date-range-from').fill('2026-12-11');
  const parameters = new URL((await fromRequest).url()).searchParams;
  expect(parameters.get('warehouseId')).toBe('6');
  expect(parameters.get('from')).toBe('2026-12-11T06:00:00.000Z');
  await expect(north.getByRole('cell', { name: '17' })).toBeVisible();
  await expect(table.getByRole('row', { name: /Central/ })).toHaveCount(0);
});
