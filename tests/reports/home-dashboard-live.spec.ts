import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { config } from '../../utils/config';
import { assertLocalProxyTarget } from '../../utils/proxy-target.mjs';

const reports = '/api/reports/';
function watchHome(page: Page) {
  const paths: string[] = [];
  let tenant = '';
  async function sourceReport(name: string) {
    expect(tenant).toBeTruthy();
    // Use the same browser cookie policy as the Home reads, including Secure cookies on loopback.
    const result = await page.evaluate(
      async ({ url, tenantId }) => {
        const response = await fetch(url, {
          credentials: 'same-origin',
          redirect: 'error',
          headers: { 'X-Tenant-ID': tenantId },
        });
        return { status: response.status, data: response.ok ? await response.json() : null };
      },
      { url: reports + name, tenantId: tenant }
    );
    expect(result.status, name).toBe(200);
    return result.data;
  }
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (path === reports + 'home-cash') {
      tenant = r.headers()['x-tenant-id'];
    }
    if (path.startsWith(reports)) paths.push(path.slice(reports.length));
  });
  const waitFor = (name: string) =>
    page
      .waitForResponse((r) => new URL(r.url()).pathname === reports + name, { timeout: 60000 })
      .then(async (response) => {
        expect(response.status(), name).toBe(200);
        return response.json();
      });
  const ready = Promise.all([
    waitFor('home-cash'),
    waitFor('home-sales'),
    waitFor('home-accounts'),
  ]);
  return { paths, ready, waitFor, sourceReport };
}
const cold = ['home-accounts', 'home-cash', 'home-sales'];

test.use({
  storageState: { cookies: [], origins: [] },
  trace: 'off',
  video: 'off',
  screenshot: 'off',
});

test('Personal Home and counted Cash Flow reconcile with the disposable drawer', async ({
  page,
}, testInfo) => {
  test.skip(
    config.environment !== 'local' || !process.env.ADR57_PASSWORD,
    'Requires the disposable ADR 0057 browser fixture'
  );
  test.setTimeout(180000);
  await assertLocalProxyTarget(config);
  await page.goto('/login?lng=es');
  await page.locator('input[name="username"]').fill('flow-review');
  await page.locator('input[name="password"]').fill(process.env.ADR57_PASSWORD!);
  const { paths, ready } = watchHome(page);
  await page.locator('button[type="submit"]').click();
  const [home, sales, accounts] = await ready;
  expect(sales.salesScope).toBe('MY_SALES');
  expect(accounts.receivables.outstanding).toBe(0);
  expect(accounts.payables.outstanding).toBe(0);
  const pair = home.cash.pairs[0];
  expect(pair).toMatchObject({ opening: 100, inflows: 1000, outflows: 230, available: 870 });
  const actions = page.locator('[data-quick-action]');
  await expect(actions).toHaveCount(6);
  const capture = async (name: string) => {
    for (const [width, height, rows] of [
      [1672, 941, 1],
      [900, 1100, 2],
      [390, 1000, 3],
      [320, 920, 3],
    ] as const) {
      await page.setViewportSize({ width, height });
      if (name === 'home')
        await expect
          .poll(() =>
            actions.evaluateAll(
              (links) => new Set(links.map((a) => a.getBoundingClientRect().top)).size
            )
          )
          .toBe(rows);
      await expect
        .poll(() =>
          page
            .locator('main')
            .first()
            .evaluate((n) => n.scrollWidth <= n.clientWidth + 1)
        )
        .toBeTruthy();
      await page.screenshot({
        path: testInfo.outputPath(name + '-' + width + '.png'),
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1440, height: 960 });
  };
  await capture('home');
  expect([...paths].sort()).toEqual(cold);
  const supplier = page.locator('main a[href*="category=SUPPLIERS"]');
  await expect(supplier).toHaveAttribute('href', /shift-summary\?shiftId=/);
  const operations = page.waitForResponse(
    (r) => r.url().includes('/operations?') && r.url().includes('category=SUPPLIERS')
  );
  await supplier.click();
  expect((await (await operations).json()).totalElements).toBe(23);
  const legacy = new URLSearchParams({
    day: home.businessDate,
    cutoff: home.cutoff,
    paymentMethodId: String(pair.paymentMethodId),
    currency: pair.currency,
    direction: 'OUT',
    category: 'SUPPLIERS',
  });
  const flow = () =>
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/reports/cash-flow');
  const initial = flow();
  await page.goto('/reports/daily-cash?' + legacy);
  const report = await (await initial).json();
  expect(report).toMatchObject({
    startDate: home.businessDate,
    endDate: home.businessDate,
    cutoff: home.cutoff,
    outflows: 230,
    inflows: 0,
    net: -230,
  });
  const main = page.locator('[data-cash-flow]');
  await expect(main).toBeVisible();
  await capture('flow');
  const next = flow();
  await main.getByRole('button', { name: 'Siguiente' }).click();
  expect((await (await next).json()).operations.content).toHaveLength(3);
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    main.getByRole('button', { name: 'Exportar CSV' }).click(),
  ]);
  const rows = (await readFile(await file.path(), 'utf8')).trim().split(/\r?\n/).slice(1);
  expect(rows).toHaveLength(23);
  expect(
    rows.reduce((sum, row) => sum + Number(row.split(',').pop()?.replaceAll('"', '')), 0)
  ).toBe(230);
  const bookmark = page.url();
  await main.locator('tbody a').first().click();
  await expect(page).toHaveURL(/shift-summary/);
  await page.goBack();
  await expect(page).toHaveURL(bookmark);
  await expect(main.locator('tbody tr')).toHaveCount(3);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/reports/cash-flow?lng=en');
  await expect(main.getByRole('heading', { name: 'Cash Flow', exact: true })).toBeVisible();
  await expect(main).toContainText('770.00');
  await expect(page.locator('html')).toHaveAttribute('data-theme-mode', 'dark');
  await capture('dark-flow');
  await main.getByRole('button', { name: /Supplier payments/ }).click();
  await expect(page).toHaveURL(/category=SUPPLIERS/);
  await main.getByRole('combobox', { name: 'All categories' }).selectOption('');
  await expect(page).toHaveURL(/direction=OUT/);
  await main.getByRole('combobox', { name: 'All movements' }).selectOption('');
  await expect(main).toContainText('770.00');
  await page.goto('/reports/daily-cash?day=bad');
  await expect(page.getByRole('alert')).toContainText(/saved report|reporte/);
  await page.goto('/?lng=en');
  const selector = page.getByRole('combobox', { name: 'Sales scope' });
  await selector.selectOption('ALL_CASHIERS');
  await expect(selector).toHaveValue('ALL_CASHIERS');
  await page.reload();
  await expect(selector).toHaveValue('ALL_CASHIERS');
  await expect(page.locator('main a[href*="shiftId="]').first()).toContainText('870.00');
});

for (const identity of ['seller', 'collector'] as const) {
  test('Overnight credit and collection stay separate for the ' + identity, async ({ page }) => {
    test.skip(
      config.environment !== 'local' || !process.env.ADR57_PASSWORD,
      'Requires the disposable ADR 0057 browser fixture'
    );
    await assertLocalProxyTarget(config);
    await page.goto('/login?lng=es');
    await page.locator('input[name="username"]').fill('flow-' + identity);
    await page.locator('input[name="password"]').fill(process.env.ADR57_PASSWORD!);
    const { paths, ready, waitFor, sourceReport } = watchHome(page);
    await page.locator('button[type="submit"]').click();
    const [drawer, home, accounts] = await ready;
    expect([...paths].sort()).toEqual(cold);
    expect(accounts.receivables).toBeDefined();
    const seller = identity === 'seller';
    expect(drawer.cash.pairs[0]).toMatchObject(
      seller
        ? { opening: 500, available: 2500, net: 2000, collections: 0 }
        : { opening: 800, available: 1000, net: 200, collections: 200 }
    );
    expect(home.sales.total).toBe(0);
    expect(home.sales.week[5].amount).toBe(seller ? 500 : 0);
    const all = page.waitForResponse((r) => r.url().includes('home-sales?salesScope=ALL_CASHIERS'));
    await page
      .locator('main select')
      .filter({ has: page.locator('option[value=ALL_CASHIERS]') })
      .selectOption('ALL_CASHIERS');
    const store = await (await all).json();
    expect(store.sales.week[5].amount).toBe(500);
    expect(store.sales.total).toBe(0);
    expect(paths.slice(3)).toEqual(['home-sales']);
    const peer = seller ? 'Collector' : 'Seller';
    const search = waitFor('shift-summary/search');
    await page.getByRole('button', { name: /Mi caja|My cash/i }).click();
    const roster = await search;
    const other = roster.content.find((row: { cashier: string }) => row.cashier === peer);
    expect(other.status).toBe('OPEN');
    const selected = waitFor('home-cash');
    await page.getByRole('dialog').getByText(peer, { exact: true }).click();
    const observation = await selected;
    expect(observation).toMatchObject({
      mode: 'SELECTED',
      cashier: peer,
      cash: { shiftId: other.id },
    });
    const balance = observation.cash.pairs[0];
    expect(balance.available).toBe(seller ? 1000 : 2500);
    const link = page
      .locator('main a[href*="shift-summary?"]')
      .filter({ hasText: /Ver resumen del turno|View shift summary/i });
    await expect(link).toHaveAttribute(
      'href',
      new RegExp(
        'shiftId=' +
          other.id +
          '&paymentMethodId=' +
          balance.paymentMethodId +
          '&currency=' +
          balance.currency
      )
    );
    expect(paths.slice(4)).toEqual(['shift-summary/search', 'home-cash']);
    const source = waitFor('shift-summary/' + other.id);
    await link.click();
    const summary = await source;
    expect(summary.shift.id).toBe(other.id);
    expect(
      summary.balances.find(
        (row: { paymentMethodId: number; currency: string }) =>
          row.paymentMethodId === balance.paymentMethodId && row.currency === balance.currency
      )
    ).toMatchObject({ opening: balance.opening, expected: balance.available });
    const period = new URLSearchParams({
      startDate: home.sales.week[5].date + 'T06:00:00Z',
      endDate: home.businessDate + 'T05:59:59.999Z',
      salesScope: 'MY_SALES',
    });
    expect(await sourceReport('sales-summary?' + period)).toMatchObject({
      totalAmount: home.sales.week[5].amount,
      tickets: home.sales.week[5].tickets,
    });
    const portfolio = await sourceReport(
      'credit-portfolio?timeZone=' + encodeURIComponent(accounts.timeZone)
    );
    expect(portfolio.totalOutstanding).toBe(accounts.receivables.outstanding);
    expect(portfolio.totalOverdue).toBe(accounts.receivables.overdue);
    const report = async (from: string, to: string) => {
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/reports/cash-flow'
      );
      await page.goto('/reports/cash-flow?startDate=' + from + '&endDate=' + to);
      const result = await response;
      expect(result.ok()).toBe(true);
      await expect(page.locator('[data-cash-flow]')).toBeVisible();
      return result.json();
    };
    const today = await report(home.businessDate, home.businessDate);
    expect(today).toMatchObject({ inflows: 200, outflows: 0, net: 200 });
    expect(today.operations.content[0].cashier).toBe('Collector');
    expect(today.operations.content[0].category).toBe('COLLECTIONS');
    if (seller) {
      await page
        .getByRole('combobox', { name: 'Todos los cajeros' })
        .selectOption({ label: 'Seller' });
      await expect(page.getByText('No hay movimientos para estos filtros.')).toBeVisible();
      const closed = await report(home.sales.week[2].date, home.sales.week[4].date);
      expect(closed).toMatchObject({ inflows: 4000, outflows: 500, net: 3500 });
      expect(closed.operations.totalElements).toBe(4);
    }
  });
}
