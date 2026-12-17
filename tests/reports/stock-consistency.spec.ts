import { expect, test } from '@playwright/test';
import { config } from '../../utils/config';

import { reportSession, reviewWidths } from './report-review';
test('platform stock consistency keeps its ranking when paging at 320px', async ({
  page,
}, info) => {
  test.skip(
    config.environment !== 'local',
    'Uses local authenticated browser state and fixture data'
  );
  await reportSession(page, true);
  const rows = Array.from({ length: 26 }, (_, index) => ({
    tenantId: 'store',
    tenantName: 'Centro',
    warehouseId: 1,
    warehouseName: 'Principal',
    productId: index + 1,
    productName: 'Producto ' + (index + 1),
    productSku: 'SKU-' + (index + 1),
    balanceQty: 26 - index,
    movementNetQty: 0,
    discrepancyQty: 26 - index,
  }));
  const pages: string[] = [];
  let orphanRequests = 0;
  await page.route('**/api/**', async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname.endsWith('/inventory-reconciliation')) {
      expect(searchParams.get('view')).toBe('report');
      expect(searchParams.get('tenantId')).toBe('store');
      expect(searchParams.get('size')).toBe('25');
      const number = Number(searchParams.get('page'));
      pages.push(String(number));
      return route.fulfill({
        json: {
          summary: { reviewedPositions: 38, discrepancies: 26, positive: 26, negative: 0 },
          top8: rows.slice(0, 8),
          detail: {
            content: rows.slice(number * 25, (number + 1) * 25),
            number,
            size: 25,
            totalPages: 2,
            totalElements: 26,
          },
        },
      });
    }
    if (pathname.endsWith('/orphans')) orphanRequests++;
    return route.fallback();
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/platform/reports?lng=es', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Consistencia de existencias/ }).click();
  await expect(page).toHaveURL(/reports\/stock-consistency/);
  await page.getByRole('button', { name: 'Consultar', exact: true }).click();
  const chart = page.getByRole('region', { name: 'Diferencia (unidades)' });
  await reviewWidths(page, info, async () => {
    await expect(chart.getByRole('listitem')).toHaveCount(8);
  });
  await page.getByTestId('pagination-next').click();
  await expect(page.locator('article')).toHaveCount(1);
  await expect(page.locator('article')).toContainText('Producto 26');
  await expect(chart.getByRole('listitem').first()).toContainText('Producto 1 · Principal');
  await expect(chart).toContainText('26 diferencias para revisar');
  await expect(page).toHaveURL(/page=2/);
  expect(pages).toEqual(['0', '1']);
  expect(orphanRequests).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.goto('/platform/reports?tenantId=store&page=2');
  await expect(page).toHaveURL(/reports\/stock-consistency\?tenantId=store&page=2/);
  await expect(page.locator('article')).toHaveCount(1);
  await page
    .getByRole('main')
    .getByRole('link', { name: 'Reportes de plataforma', exact: true })
    .last()
    .click();
  await page.getByRole('link', { name: /Registros sin vínculo/ }).click();
  await expect(page).toHaveURL(/reports\/orphans/);
  await expect(page.getByText('No se encontraron registros sin vínculo.')).toBeVisible();
  expect(orphanRequests).toBe(1);
  await expect(page.getByRole('button', { name: 'Consultar' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
