import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { config } from '../../utils/config';
import { reportSession, reviewWidths } from './report-review';

test('catalog ranking remains readable in both themes and preserves its scope', async ({
  page,
}, info) => {
  test.skip(config.environment !== 'local', 'Local report fixtures only');
  await reportSession(page, false, ['reports:view']);
  const names = ['Coca-Cola 500 ml', 'Arroz', 'Leche entera', 'Café molido', 'Pan integral'];
  const rows = names.map((name, index) => {
    const amount = [7500, 5000, 3750, 2500, 1250][index];
    const quantity = [300, 240, 150, 100, 50][index];
    return {
      name,
      productId: index + 1,
      code: 'P00' + index,
      type: 'PRODUCT',
      unit: index === 1 ? 'lb' : 'ud',
      amount,
      quantity,
      tickets: [210, 160, 130, 90, 40][index],
      averagePrice: Math.round((amount / quantity) * 100) / 100,
      share: amount / 250,
      pricingCurrency: 'NIO',
    };
  });
  const requests: URL[] = [];
  await page.route('**/api/reports/**', (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    if (url.pathname.endsWith('/best-selling-products/items'))
      return route.fulfill({
        json: { content: rows, number: 0, size: 10, totalElements: 5, totalPages: 1 },
      });
    if (url.pathname.endsWith('/best-selling-products'))
      return route.fulfill({
        json: {
          amount: 25000,
          catalogItems: 5,
          tickets: 420,
          genericAmount: 5000,
          genericShare: 20,
          pricingCurrency: 'NIO',
          ranking: rows,
        },
      });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/reports/best-selling-products?from=2026-12-10&to=2026-12-16&lng=es');
  const main = page.getByRole('main');
  await expect(main.getByRole('table')).toContainText('Café molido', { timeout: 30000 });
  await expect(main.getByRole('button', { name: /Exportar/ })).toHaveCount(0);
  await reviewWidths(page, info, async (width) => {
    await main.getByRole('heading', { name: 'Productos más vendidos' }).scrollIntoViewIfNeeded();
    await expect(main).toContainText('C$25,000.00');
    await expect(main).toContainText('240 lb');
    await expect(main).toContainText('20%');
    const table = main.getByRole('table');
    await table.getByText('Pan integral').scrollIntoViewIfNeeded();
    const theme = await page.locator('html').getAttribute('data-theme-mode');
    await page.screenshot({
      path: info.outputPath('rows-' + theme + width + '.png'),
      animations: 'disabled',
    });
    await main.getByRole('heading', { name: 'Productos más vendidos' }).scrollIntoViewIfNeeded();
  });
  const metric = main.getByRole('button', { name: 'Tickets', exact: true });
  await metric.focus();
  await expect(metric).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(metric).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => requests.some((url) => url.searchParams.get('metric') === 'TICKETS'))
    .toBe(true);
  expect(
    requests.every(
      (url) =>
        url.searchParams.get('from') === '2026-12-10' && url.searchParams.get('to') === '2026-12-16'
    )
  ).toBe(true);
});

test('opens both details by keyboard and downloads complete filtered totals', async ({
  page,
}, info) => {
  test.skip(config.environment !== 'local', 'Local report fixtures only');
  await reportSession(page, false, ['reports:view', 'reports:export']);
  const pricingCurrency = 'NIO';
  const catalog = Array.from({ length: 11 }, (_, i) => ({
    type: 'PRODUCT',
    productId: i + 1,
    name: 'Producto ' + (i + 1),
    unit: 'ud',
    amount: 100,
    quantity: 10,
    averagePrice: 10,
    tickets: 4,
    share: 5,
    pricingCurrency,
  }));
  const groups = Array.from({ length: 12 }, (_, i) => ({
    type: 'GENERIC_CHARGE',
    productId: null,
    name: i === 0 ? null : 'Venta ' + (i + 1),
    unlabelled: i === 0,
    unit: 'ud',
    amount: 75,
    quantity: 3,
    averagePrice: 25,
    tickets: 2,
    share: 8.33,
    pricingCurrency,
  }));
  const summary = {
    pricingCurrency,
    genericAmount: 900,
    genericTickets: 24,
    genericShare: 45,
    amount: 2000,
    tickets: 68,
  };
  const exports: URL[] = [];
  await page.route('**/api/reports/**', (route) => {
    const url = new URL(route.request().url());
    const params = url.searchParams;
    const number = Number(params.get('page'));
    const path = url.pathname;
    if (path.endsWith('/export')) {
      exports.push(url);
      const rows = params.get('scope') === 'GENERIC' ? groups : [...catalog, ...groups];
      return route.fulfill({
        contentType: 'text/csv',
        body: ['amount', ...rows.map((row) => row.amount)].join('\n'),
      });
    }
    if (path.endsWith('/items/11'))
      return route.fulfill({
        json: {
          pricingCurrency,
          presentations: [
            { soldUnit: 'caja', rawQuantity: 2, quantity: 10, amount: 100, tickets: 4 },
          ],
          daily: [{ date: '2026-12-10', quantity: 10, amount: 100, tickets: 4 }],
        },
      });
    if (path.endsWith('/items') || path.endsWith('/groups')) {
      const rows = path.endsWith('/items') ? catalog : groups;
      return route.fulfill({
        json: {
          content: rows.slice(number * 10, number * 10 + 10),
          number,
          size: 10,
          totalElements: rows.length,
          totalPages: 2,
        },
      });
    }
    if (path.endsWith('/generic'))
      return route.fulfill({
        json: {
          ...summary,
          salesAmount: 2000,
          amount: 900,
          tickets: 24,
          unlabelledAmount: 75,
          unlabelledShare: 8.33,
          daily: [100, 120, 140, 180, 110, 130, 120].map((amount, i) => ({
            date: '2026-12-' + (10 + i),
            amount,
            tickets: i === 0 ? 6 : 3,
          })),
        },
      });
    return route.fulfill({ json: { ...summary, catalogItems: 11, ranking: catalog.slice(0, 10) } });
  });
  await page.goto('/reports/best-selling-products?from=2026-12-10&to=2026-12-16&lng=es');
  const main = page.getByRole('main');
  const download = async (scope: string, total: number) => {
    const event = page.waitForEvent('download');
    await main.getByRole('button', { name: 'Exportar CSV' }).click();
    const csv = await readFile(await (await event).path(), 'utf8');
    expect(
      csv
        .split('\n')
        .slice(1)
        .reduce((sum, value) => sum + Number(value), 0)
    ).toBe(total);
    expect(Object.fromEntries(exports[exports.length - 1].searchParams)).toEqual({
      scope,
      metric: 'TICKETS',
      from: '2026-12-10',
      to: '2026-12-16',
      unit: 'ud',
    });
  };
  await main.getByRole('button', { name: 'Tickets', exact: true }).click();
  const filtered = page.waitForResponse(
    (r) => r.url().includes('/items?') && r.url().includes('unit=ud')
  );
  await main.getByLabel('Unidad', { exact: true }).fill('ud');
  await filtered;
  await main.getByTestId('pagination-next').click();
  const row = main.getByRole('button', { name: 'Producto 11' });
  await row.press('Enter');
  await expect(main.getByText('2 caja')).toBeVisible();
  await download('ALL', summary.amount);
  const trigger = main.getByRole('button', { name: 'Ver detalle' });
  await trigger.press('Enter');
  const back = main.getByRole('button', { name: /Volver a Productos/ });
  await expect(back).toBeFocused();
  await expect(main.getByRole('table')).toContainText('Sin descripción');
  await download('GENERIC', summary.genericAmount);
  await reviewWidths(page, info, async () => {
    await main
      .getByRole('heading', { name: 'Ventas genéricas', exact: true })
      .scrollIntoViewIfNeeded();
    await expect(main).toContainText('45%');
    await expect(main).toContainText('C$900.00');
  });
  await back.press('Enter');
  await expect(trigger).toBeFocused();
  await expect(row).toBeVisible();
  await expect(main.getByLabel('Unidad', { exact: true })).toHaveValue('ud');
  await expect(main.getByRole('button', { name: 'Tickets', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
});

test('Home keeps its top three and Sales loads no ranking until navigation', async ({ page }) => {
  test.skip(config.environment !== 'local', 'Local report fixtures only');
  await reportSession(page, false, ['reports:view']);
  const requests: URL[] = [];
  const rankingScripts: string[] = [];
  page.on('request', (request) => {
    if (
      request.resourceType() === 'script' &&
      /\/best-selling-products\/|\/BestSellingProducts-[^/]+\.js/.test(request.url())
    )
      rankingScripts.push(request.url());
  });
  await page.route('**/api/reports/**', (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const endpoint = url.pathname.split('/').pop();
    switch (endpoint) {
      case 'home-personal':
        return route.fulfill({
          json: {
            businessDate: '2026-12-16',
            salesScope: 'MY_SALES',
            availableSalesScopes: ['MY_SALES', 'ALL_CASHIERS'],
            cutoff: '2026-12-16T18:00:00Z',
            timeZone: 'America/Managua',
            currency: 'NIO',
            sales: {
              tickets: 2,
              total: 200,
              average: 100,
              priorComparable: 0,
              week: Array.from({ length: 7 }, (_, index) => ({
                date: '2026-12-' + (10 + index),
                amount: index === 6 ? 200 : 0,
                tickets: index === 6 ? 2 : 0,
              })),
            },
            receivables: { outstanding: 0, current: 0, overdue: 0, undated: 0 },
            products: { status: 'OK', items: [] },
          },
        });
      case 'sales-summary':
        return route.fulfill({ json: { tickets: 2, totalAmount: 200, averageTicket: 100 } });
      case 'credit-portfolio':
        return route.fulfill({ json: { totalOutstanding: 0, totalOverdue: 0 } });
      case 'sales-by-settlement':
        return route.fulfill({ json: { paidUpfront: 200, financedAmount: 0 } });
      case 'sales-timeseries':
      case 'payment-methods':
      case 'top-products':
        return route.fulfill({ json: [] });
      case 'best-selling-products':
        return route.fulfill({
          json: {
            pricingCurrency: 'NIO',
            tickets: 0,
            amount: 0,
            catalogItems: 0,
            genericAmount: 0,
            genericShare: null,
            ranking: [],
          },
        });
      case 'items':
        return route.fulfill({
          json: { content: [], totalElements: 0, totalPages: 0, number: 0, size: 10 },
        });
      default:
        return route.fulfill({ status: 404 });
    }
  });
  await page.goto('/?lng=es');
  const main = page.getByRole('main');
  const homeLink = main.getByRole('link', { name: 'Ver ranking completo' });
  await expect(homeLink).toBeVisible({ timeout: 30000 });
  await expect(homeLink).toHaveAttribute(
    'href',
    '/reports/best-selling-products?from=2026-12-10&to=2026-12-16'
  );
  expect(requests.map((url) => url.pathname)).toEqual(['/api/reports/home-personal']);
  expect(rankingScripts).toEqual([]);
  requests.length = 0;
  await page.goto('/reports/sales?from=2026-10-01&to=2026-10-03&lng=es');
  const link = main.getByRole('link', { name: 'Ver productos más vendidos' });
  await expect(link).toHaveAttribute(
    'href',
    '/reports/best-selling-products?from=2026-10-01&to=2026-10-03'
  );
  await main.getByRole('button', { name: 'Últimos 7 días', exact: true }).click();
  await expect(link).toBeVisible();
  const range = new URL(page.url()).searchParams;
  expect(range.get('from')).not.toBe('2026-10-01');
  await expect(link).toHaveAttribute(
    'href',
    '/reports/best-selling-products?from=' + range.get('from') + '&to=' + range.get('to')
  );
  const refresh = main.getByRole('button', { name: 'Actualizar', exact: true });
  const before = requests.length;
  await refresh.click();
  await expect.poll(() => requests.length).toBeGreaterThan(before);
  await expect(refresh).toBeEnabled();
  expect(requests.filter((url) => url.pathname.includes('products'))).toEqual([]);
  expect(rankingScripts).toEqual([]);
  await link.click();
  await expect(
    main.getByRole('heading', { name: 'Productos más vendidos', exact: true })
  ).toBeVisible();
  await expect
    .poll(() => requests.filter((url) => url.pathname.includes('best-selling-products')).length)
    .toBe(2);
  for (const url of requests.filter((url) => url.pathname.includes('best-selling-products'))) {
    expect(url.searchParams.get('from')).toBe(range.get('from'));
    expect(url.searchParams.get('to')).toBe(range.get('to'));
  }
});
