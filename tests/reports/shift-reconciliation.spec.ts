import { expect, test } from '@playwright/test';
import { config } from '../../utils/config';
import { reportSession, reviewWidths } from './report-review';

test('reconciliation keeps pending counts out of closed totals and prioritizes differences', async ({
  page,
}, info) => {
  test.skip(config.environment !== 'local', 'Local report fixtures only');
  await reportSession(page);
  const shifts = [
    [183, 0, 0],
    [182, 250, 300],
    [181, 390, 340],
    [180, 390, 190],
    [179, 1250, 1250],
  ].map(([shiftId, expectedCash, actualCash], index) => ({
    shiftId,
    userId: 5,
    expectedCash,
    actualCash,
    difference: actualCash - expectedCash,
    startTime: new Date(Date.UTC(2026, 11, 15 - index, 19)).toISOString(),
    endTime: index === 0 ? null : new Date(Date.UTC(2026, 11, 15 - index, 21)).toISOString(),
    status: index === 0 ? 'OPEN' : 'CLOSED',
  }));
  await page.route('**/api/reports/shift-reconciliation?*', (route) =>
    route.fulfill({ json: shifts })
  );
  await page.goto('/reports/shift-reconciliation?lng=es&from=2026-12-11&to=2026-12-15');
  const review = page.locator('section[aria-label="Por revisar"]');
  await expect(review).toBeVisible();
  await reviewWidths(page, info, async (width) => {
    await expect(page.locator('main dl').first()).toContainText('-C$200.00');
    await expect(page.locator('main dl').first()).toContainText('C$300.00');
    const amounts = page.locator('main dl').first().locator('dd .money');
    await expect(amounts).toHaveCount(2);
    expect(
      await amounts.evaluateAll((nodes) =>
        nodes.map((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size;
        })
      )
    ).toEqual([1, 1]);
    const rows = review.locator(width === 320 ? 'summary' : 'tbody tr');
    await expect(rows).toHaveCount(4);
    await expect(rows.first()).toContainText('#180');
    await expect(rows.last()).toContainText('#183');
    await expect(rows.last()).not.toContainText('C$0.00');
  });
  const pending = review.locator('summary').last();
  await pending.focus();
  await page.keyboard.press('Enter');
  await expect(review.locator('details[open]')).not.toContainText('C$0.00');
});
