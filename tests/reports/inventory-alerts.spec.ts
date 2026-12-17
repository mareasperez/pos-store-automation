import { expect, test } from '@playwright/test';
import { config } from '../../utils/config';
import { reportSession, reviewWidths } from './report-review';

test('automatic alerts preserve scope, evidence and export on desktop and mobile', async ({
  page,
}, testInfo) => {
  test.skip(config.environment !== 'local', 'Local authenticated state and report fixtures only');
  await reportSession(page);
  const items = [
    'Café molido',
    'Arroz',
    'Leche',
    'Aceite',
    'Jabón',
    'Azúcar',
    'Pasta',
    'Agua',
    'Harina',
    'Sal',
    'Cacao',
    'Jugo',
    'Pan',
    'Galletas',
  ].map((productName, i) => ({
    productName,
    skuId: i + 1,
    productSku: 'SKU-' + i,
    warehouseName: i % 2 ? 'Norte' : 'Central',
    warehouseId: (i % 2) + 1,
    reason: i < 3 ? 'STOCKOUT' : i < 8 ? 'LOW' : i < 12 ? 'INACTIVE' : 'EXCESS',
    onHandQty: i < 3 ? 0 : i * 2 + 2,
    coverageDays: i < 3 ? 0 : i < 8 ? 2 : i < 12 ? null : 108,
    dailyDemand: i === 1 ? 6 : 4,
    observedDays: 100,
    availableDays: 25,
    lastSoldAt: '2026-09-03T16:00:00Z',
    sourceWarehouseId: i === 0 || i === 5 ? 3 : null,
    sourceWarehouseName: 'Sur',
    sourceOnHandQty: 120,
  }));
  let csv = '';
  let scenario = 'populated';
  await page.route('**/api/**', (route) => {
    const { pathname, searchParams: p } = new URL(route.request().url());
    if (pathname.endsWith('/automatic/export')) {
      csv = p.toString();
      return route.fulfill({ body: 'sku,quantity', contentType: 'text/csv' });
    }
    if (pathname.endsWith('/automatic')) {
      if (scenario === 'error')
        return route.fulfill({ status: 400, json: { message: 'Test error' } });
      if (scenario !== 'populated')
        return route.fulfill({
          json: {
            asOf: '2026-12-16T16:30:00Z',
            timeZone: 'America/Guatemala',
            summary: {
              stockout: 0,
              low: 0,
              inactive: 0,
              excess: 0,
              reviewed: scenario === 'empty' ? 0 : 39,
              insufficient: scenario === 'missing' ? 39 : 0,
              transfers: 0,
            },
            detail: { totalElements: 0, content: [], totalPages: 0 },
          },
        });
      const history = p.has('insufficient');
      const rows = history
        ? items.slice(0, 6).map((i) => ({
            ...i,
            reason: 'INCOMPLETE_HISTORY',
            sourceWarehouseId: null,
            coverageDays: null,
            dailyDemand: null,
          }))
        : items.filter((r) => !p.has('transfersOnly') || r.sourceWarehouseId);
      const number = Number(p.get('page')),
        size = Number(p.get('size'));
      expect(size).toBe(5);
      return route.fulfill({
        json: {
          timeZone: 'America/Guatemala',
          asOf: '2026-12-16T16:30:00Z',
          summary: {
            reviewed: 28,
            insufficient: 6,
            stockout: 3,
            low: 5,
            inactive: 4,
            excess: 2,
            transfers: 2,
          },
          detail: {
            content: rows.slice(number * size, number * size + size),
            number,
            size,
            totalPages: Math.ceil(rows.length / size),
            totalElements: rows.length,
          },
        },
      });
    }
    if (pathname.endsWith('/warehouses'))
      return route.fulfill({
        json: [
          { id: 1, name: 'Central' },
          { id: 2, name: 'Norte' },
        ],
      });
    return route.fallback();
  });
  await page.goto('/reports/inventory-alerts?lng=es', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Café molido')).toBeVisible({ timeout: 60000 });
  await reviewWidths(page, testInfo, async () => {
    await expect(page.getByText('14 alertas')).toBeVisible();
    await expect(page.locator('article')).toHaveCount(5);
  });
  await page.getByText('Siguiente', { exact: true }).click();
  await expect(page).toHaveURL(/page=1/);
  await page.getByText('Ver traslados').click();
  await expect(page.locator('article')).toHaveCount(2);
  await page.locator('summary').first().press('Enter');
  await expect(page.locator('details[open]')).toHaveCount(1);
  await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Exportar CSV' }).click(),
  ]);
  expect(csv).toBe('transfersOnly=true');
  await page.getByText('Sin historial suficiente · 6').click();
  await expect(page.getByText('Historial incompleto')).toHaveCount(5);
  await expect(page).toHaveURL(/insufficient=true/);
  await page.goBack();
  await expect(page.locator('article')).toHaveCount(2);
  for (const [mode, message] of [
    ['empty', 'No inventory records'],
    ['missing', 'No confirmed alerts'],
    ['error', 'Could not load alerts'],
  ]) {
    scenario = mode;
    await page.goto('/reports/inventory-alerts?lng=en', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(new RegExp(message))).toBeVisible();
  }
});
