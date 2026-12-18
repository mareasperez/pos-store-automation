import { expect, test } from '@playwright/test';
import { config } from '../../utils/config';
import { assertLocalProxyTarget } from '../../utils/proxy-target.mjs';

// Opt in with a disposable local tenant, all six grants and an open drawer.
test('Home keeps one cutoff across layouts and supplier payment drill-down', async ({ page }) => {
  test.skip(
    config.environment !== 'local' || process.env.ADR56_LOCAL !== '1',
    'Local ADR 0056 fixture only'
  );
  await assertLocalProxyTarget(config);
  const requests: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/reports/')) requests.push(pathname);
  });
  const snapshot = page.waitForResponse((r) => r.url().endsWith('/api/reports/home-summary'));
  await page.goto('/?lng=es');
  const response = await snapshot;
  expect(response.ok()).toBe(true);
  const home = await response.json();
  const actions = page.locator('[data-quick-action]');
  const supplier = page.locator('main a[href*="category=SUPPLIERS"]');
  await expect(supplier).toBeVisible();
  await expect(actions).toHaveCount(6);
  const scope = new URL(await supplier.evaluate((a) => (a as HTMLAnchorElement).href)).searchParams;
  expect(scope.get('cutoff')).toBe(home.cutoff);
  expect(scope.get('day')).toBe(home.businessDate);
  const balance = home.cash.pairs.find(
    (pair: { currency: string; paymentMethodId: number }) =>
      pair.currency === scope.get('currency') &&
      String(pair.paymentMethodId) === scope.get('paymentMethodId')
  );
  expect(balance).toBeDefined();
  for (const [width, height, rows] of [
    [1672, 941, 1],
    [900, 1100, 2],
    [390, 1760, 3],
  ]) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        actions.evaluateAll(
          (links) => new Set(links.map((link) => link.getBoundingClientRect().top)).size
        )
      )
      .toBe(rows);
    expect(
      await page
        .locator('main,main section,[data-quick-action]')
        .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1))
    ).toBe(true);
  }
  expect(requests).toEqual(['/api/reports/home-summary']);
  const daily = async (action: () => Promise<unknown>) => {
    const [result] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/reports/daily-cash'),
      action(),
    ]);
    expect(result.ok()).toBe(true);
    const detail = await result.json();
    expect(detail.balance).toEqual(balance);
    expect(detail.filter).toMatchObject({
      day: home.businessDate,
      cutoff: home.cutoff,
      currency: balance.currency,
      paymentMethodId: balance.paymentMethodId,
    });
    return detail;
  };
  const payments = await daily(() => supplier.click());
  expect(payments.filter).toMatchObject({ direction: 'OUT', category: 'SUPPLIERS' });
  expect(payments.filteredOutflows).toBe(balance.suppliers);
  const out = await daily(() => page.locator('article select').nth(1).selectOption(''));
  expect(out.filter).toMatchObject({ direction: 'OUT', category: null });
  expect(out.filteredOutflows).toBe(balance.outflows);
  const all = await daily(() => page.getByRole('button', { name: 'Quitar filtros' }).click());
  expect(all.filter).toMatchObject({ direction: null, category: null });
  expect(all.filteredInflows).toBe(balance.inflows);
  expect(all.filteredOutflows).toBe(balance.outflows);
});
