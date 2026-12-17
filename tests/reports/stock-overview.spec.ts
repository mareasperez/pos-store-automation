import { expect, test } from '@playwright/test';
import { config } from '../../utils/config';

import { reportSession, reviewWidths } from './report-review';
test('stock overview keeps the full distribution while paging at 320px', async ({ page }, info) => {
  test.skip(config.environment !== 'local', 'Local report fixtures only');
  await reportSession(page);
  const topProducts = [
    'Café molido',
    'Arroz',
    'Detergente',
    'Agua mineral',
    'Aceite',
    'Jabón',
    'Leche',
    'Azúcar',
  ].map((productName, i) => ({ skuId: i + 1, productName, estimatedValue: 2250 - i * 225 }));
  const items = Array.from({ length: 28 }, (_, i) => {
    const product = topProducts[i] ?? {
      skuId: i + 1,
      productName: 'Producto ' + (i + 1),
      estimatedValue: 540,
    };
    const north = i === 1 || i === 3 || i >= 18;
    const onHandQty = [50, 75, 45, 45, 45, 45, 45, 50][i] ?? 40;
    return {
      ...product,
      warehouseId: north ? 2 : 1,
      warehouseName: north ? 'Norte' : 'Central',
      productSku: 'SKU-' + i,
      onHandQty,
      averageCost: product.estimatedValue / onHandQty,
    };
  });
  await page.route('**/api/reports/stock-overview?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('size')).toBe('10');
    const number = Number(params.get('page'));
    const group = (name: string | null, share: number, id: number | null) => ({
      id,
      name,
      estimatedValue: 22500 * share,
      share,
    });
    return route.fulfill({
      json: {
        summary: { distinctProducts: 28, totalUnits: 1200, estimatedValue: 22500 },
        categories: [
          group('Bebidas', 0.4, 1),
          group('Abarrotes', 0.3, 2),
          group('Limpieza', 0.2, 3),
          { ...group(null, 0.1, null), bucket: 'UNCATEGORIZED' },
        ],
        warehouses: [group('Central', 0.6, 1), group('Norte', 0.4, 2)],
        topProducts,
        topProductsShare: 0.52,
        detail: {
          content: items.slice(number * 10, number * 10 + 10),
          number,
          size: 10,
          totalPages: 3,
          totalElements: 28,
        },
      },
    });
  });
  await page.goto('/reports/stock-overview?lng=es', { waitUntil: 'domcontentloaded' });
  const title = page.getByRole('heading', { name: /8 de 28 productos concentran el 52/ });
  await expect(title).toBeVisible();
  await expect(page.getByText('Sin categoría', { exact: true })).toBeVisible();
  await expect(page.locator('dt').filter({ hasText: 'Norte' })).toBeVisible();
  await reviewWidths(page, info, async () => {
    await expect(title).toBeVisible();
    await expect(page.locator('.recharts-pie-sector')).toHaveCount(4);
  });
  await page.getByTestId('pagination-next').click();
  const row = page.locator('details summary').first();
  await expect(row).toContainText('Producto 11');
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('details[open]')).toContainText('Costo promedio');
  await expect(title).toBeVisible();
});
