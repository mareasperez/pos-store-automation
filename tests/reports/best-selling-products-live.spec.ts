import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import { config } from '../../utils/config';

// Opt in only with a disposable local account holding the two ADR 0054 fixtures.
// Never use the saved tenant session or persist the login trace.
test.use({
  storageState: { cookies: [], origins: [] },
  trace: 'off',
  video: 'off',
  screenshot: 'off',
});
const password = process.env.ADR54_FIXTURE_PASSWORD;
const login = async (page: Page) => {
  if (
    config.environment !== 'local' ||
    new URL(config.baseUrl).origin !== 'http://localhost:5173' ||
    !password
  )
    throw Error('Requires local ADR 0054 fixture');
  await page.goto('/login?lng=es');
  await page.locator('input[name="username"]').fill('adr54local');
  await page.locator('input[name="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/($|\?)/, { timeout: 30000 });
  await expect(
    page.getByRole('main').getByText('Ver ranking completo', { exact: true })
  ).toBeVisible({ timeout: 30000 });
};
async function csv(page: Page, scope: string, total: number, rows: number) {
  const [download, response] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForResponse((r) => r.url().includes('/best-selling-products/export?')),
    page.getByRole('button', { name: 'Exportar CSV' }).click(),
  ]);
  expect(response.status()).toBe(200);
  const params = new URL(response.url()).searchParams;
  expect(params.get('scope')).toBe(scope);
  for (const key of ['limit', 'size', 'page']) expect(params.has(key)).toBe(false);
  const [header, ...lines] = (await readFile(await download.path(), 'utf8')).trim().split(/\r?\n/);
  expect(lines).toHaveLength(rows);
  const index = header.split(',').indexOf('"amount"');
  expect(index).toBeGreaterThan(-1);
  // Both fixture sets use single-line fields without commas.
  expect(
    lines.reduce((sum, line) => sum + Number(line.split(',')[index].replace(/"/g, '')), 0)
  ).toBe(total);
}

test('@auth ADR 0054 local PostgreSQL reconciles both periods, details and downloads', async ({
  page,
}) => {
  test.skip(config.environment !== 'local' || !password, 'Requires the isolated ADR 0054 fixtures');
  test.setTimeout(120000);
  await login(page);
  const main = page.getByRole('main');
  const errors: number[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/api/reports/') && r.status() >= 400) errors.push(r.status());
  });
  await page.goto('/reports/sales?from=2026-12-01&to=2026-12-07&lng=es');
  const link = main.getByRole('link', { name: 'Ver productos más vendidos' });
  await expect(link).toHaveAttribute(
    'href',
    '/reports/best-selling-products?from=2026-12-01&to=2026-12-07'
  );
  const [summary] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/reports/best-selling-products?')),
    link.click(),
  ]);
  expect(await summary.json()).toMatchObject({
    amount: 200,
    tickets: 2,
    genericAmount: 52,
    genericShare: 26,
    catalogItems: 1,
  });
  const table = main.getByRole('table');
  await expect(table).toContainText('C$148.00');
  await expect(table).toContainText('C$18.50');
  await expect(table).toContainText('74%');
  const [detail] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/best-selling-products/items/')),
    table.getByRole('button', { expanded: false }).click(),
  ]);
  expect(await detail.json()).toMatchObject({
    presentations: expect.arrayContaining([
      expect.objectContaining({ rawQuantity: 1, quantity: 6 }),
      expect.objectContaining({ rawQuantity: 2, quantity: 2 }),
    ]),
  });
  await expect(table).toContainText('C$108.00');
  await csv(page, 'ALL', 200, 3);
  await main.getByRole('button', { name: 'Ver detalle' }).click();
  await expect(table).toContainText('C$42.00');
  await expect(table).toContainText('Bag');
  await csv(page, 'GENERIC', 52, 2);
  await main.getByRole('button', { name: 'Sin descripción' }).click();
  await expect(table).not.toContainText('Bag');
  await csv(page, 'GENERIC', 42, 1);
  const [week] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/reports/best-selling-products?')),
    page.goto('/reports/best-selling-products?from=2026-12-10&to=2026-12-16&lng=es'),
  ]);
  expect(await week.json()).toMatchObject({
    amount: 25000,
    tickets: 420,
    genericTickets: 85,
    genericAmount: 5000,
    genericShare: 20,
  });
  await expect(main).toContainText('C$25,000.00');
  await csv(page, 'ALL', 25000, 10);
  await main.getByRole('button', { name: 'Ver detalle' }).click();
  await expect(main).toContainText('C$500.00');
  await expect(main).toContainText('10%');
  await csv(page, 'GENERIC', 5000, 5);
  expect(errors).toEqual([]);
});

test('@auth ADR 0054 local Home request and timing sample', async ({ page, browser }) => {
  test.skip(
    config.environment !== 'local' || !password || !process.env.ADR54_MEASURE,
    'Opt-in local measurement only'
  );
  test.setTimeout(180000);
  await login(page);
  const session = await page.context().storageState();
  for (let run = 1; run <= 3; run++) {
    const context = await browser.newContext({
      storageState: session,
      locale: 'es',
      timezoneId: 'America/Managua',
    });
    try {
      const home = await context.newPage();
      const calls: string[] = [];
      home.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith('/api/reports/'))
          calls.push(
            url.pathname.split('/').pop()! +
              (url.searchParams.has('limit') ? '=' + url.searchParams.get('limit') : '')
          );
      });
      await home.addInitScript(() => {
        performance.setResourceTimingBufferSize(2000);
        document.addEventListener('visibilitychange', () =>
          performance.mark(document.visibilityState)
        );
        const watch = new MutationObserver(() => {
          if (
            location.pathname === '/' &&
            document.querySelectorAll('main a[href^="/reports/sales?from="]').length >= 3 &&
            !performance.getEntriesByName('kpi').length
          )
            performance.mark('kpi');
        });
        watch.observe(document, { childList: true, subtree: true });
      });
      const sample = async (phase: string) => {
        const metrics = await home.evaluate(() => {
          const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
          const kpi = performance.getEntriesByName('kpi')[0];
          return {
            kpiMs: kpi
              ? Math.round(
                  kpi.startTime - (performance.getEntriesByName('start')[0]?.startTime ?? 0)
                )
              : null,
            bytes: entries.reduce((sum, e) => sum + e.transferSize, 0),
            reports: entries
              .filter((e) => e.name.includes('/api/reports/'))
              .map((e) => [
                new URL(e.name).pathname.split('/').pop(),
                Math.round(e.duration),
                e.transferSize,
              ]),
            visibility: performance
              .getEntriesByType('mark')
              .filter((e) => ['hidden', 'visible'].includes(e.name))
              .map((e) => e.name),
          };
        });
        console.log(JSON.stringify({ phase, run, ...metrics, calls }));
        expect(calls.some((c) => c.includes('best-selling-products'))).toBe(false);
        calls.length = 0;
        await home.evaluate(() => {
          performance.clearResourceTimings();
          performance.clearMarks();
        });
        return metrics;
      };
      const sampleHome = async (phase: 'cold' | 'return') => {
        await expect
          .poll(() =>
            home.evaluate(
              () =>
                performance
                  .getEntriesByType('resource')
                  .filter((e) => e.name.includes('/api/reports/')).length
            )
          )
          .toBe(5);
        expect(calls.filter((c) => c.startsWith('top-products'))).toEqual(['top-products=3']);
        const metrics = await sample(phase);
        expect(metrics.kpiMs).not.toBeNull();
      };
      await home.goto('http://localhost:5173/?lng=es');
      const sales = home.locator('main a[href^="/reports/sales?from="]').first();
      await expect(home.locator('main a[href="/reports/credit-portfolio"]')).toBeVisible({
        timeout: 30000,
      });
      await sampleHome('cold');
      await sales.click();
      await expect(
        home.getByRole('heading', { name: 'Ventas', exact: true }).first()
      ).toBeVisible();
      await expect(home.getByRole('region', { name: 'Resumen del período' })).toBeVisible();
      await sample('sales');
      await home.evaluate(() => performance.mark('start'));
      await home.goBack();
      await expect(sales).toBeVisible();
      await sampleHome('return');
      const other = await context.newPage();
      await other.bringToFront();
      await home.waitForTimeout(1000);
      await home.bringToFront();
      await home.waitForTimeout(1500);
      await sample('focus');
      // Headless Chromium can keep both tabs visible. Measure this stimulus separately.
      await home.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      );
      await home.waitForTimeout(2000);
      await sample('synthetic-visible');
      await home.waitForTimeout(5000);
      await sample('idle');
    } finally {
      await context.close();
    }
  }
});
