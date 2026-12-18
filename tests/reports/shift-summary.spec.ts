import { expect, test, type Page } from '@playwright/test';
import { config } from '../../utils/config';
import { reportSession, reviewWidths } from './report-review';

const permissions = ['reports:view', 'shifts:view_all', 'reports:export'];
function fixture(number: number) {
  const open = number === 183;
  const sales = open ? 650 : number === 182 ? 150 : 290;
  const counted = open
    ? null
    : number === 180
      ? 190
      : number === 181
        ? 340
        : number === 182
          ? 300
          : 390;
  const day = '2026-12-' + (number - 168);
  const shift = {
    id: number + 1000,
    shiftNumber: number,
    userId: 5,
    cashier: 'Ana López',
    status: open ? 'OPEN' : 'CLOSED',
    startTime: day + 'T19:00:00Z',
    endTime: open ? null : day + 'T21:00:00Z',
    closedBy: open ? null : 'Ana López',
    closeNote: open ? null : 'Pendiente de revisión',
    pricingCurrency: 'NIO',
  };
  return {
    shift,
    revision: 'v' + number,
    asOf: '2026-12-15T20:35:00Z',
    timeZone: 'America/Managua',
    sales,
    tickets: 7,
    averageTicket: Number((sales / 7).toFixed(2)),
    hourlySales: [
      { start: day + 'T19:00:00Z', amount: 100, tickets: 2, partial: false },
      { start: day + 'T20:00:00Z', amount: sales - 100, tickets: 5, partial: open },
    ],
    balances: [
      {
        paymentMethodId: 1,
        method: 'Efectivo',
        methodType: 'CASH',
        currency: 'NIO',
        opening: 100,
        saleReceipts: sales,
        otherInflows: 0,
        outflows: 0,
        expected: sales + 100,
        counted,
        difference: counted == null ? null : counted - sales - 100,
        unexplained: 0,
      },
    ],
  };
}
async function setup(page: Page, grants = permissions) {
  await reportSession(page, false, grants);
  const requests: URL[] = [];
  await page.route('**/api/reports/**', (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const path = url.pathname;
    if (path.endsWith('/shift-reconciliation'))
      return route.fulfill({
        json: [
          {
            shiftId: 1180,
            userId: 5,
            status: 'CLOSED',
            startTime: '2026-12-12T19:00:00Z',
            endTime: '2026-12-12T21:00:00Z',
            expectedCash: 390,
            actualCash: 190,
            difference: -200,
          },
        ],
      });
    if (path.endsWith('/search')) {
      const numbers = url.searchParams.get('status') === 'OPEN' ? [183] : [183, 182, 181, 180, 179];
      return route.fulfill({
        json: {
          content: numbers.map((n) => fixture(n).shift),
          totalElements: numbers.length,
          totalPages: 1,
        },
      });
    }
    const id = Number(path.split('/')[4]) - 1000;
    const report = fixture(id);
    if (path.endsWith('/export'))
      return route.fulfill({ contentType: 'text/csv', body: 'shift,amount' });
    if (path.endsWith('/operations')) {
      const amounts = [20, 10, 10, 10, report.sales - 150, 50, 50];
      const content = amounts.map((amount, i) => ({
        id: i + 1,
        postedAt: report.hourlySales[i < 5 ? 1 : 0]!.start,
        method: 'Efectivo',
        currency: 'NIO',
        direction: 'IN',
        sourceType: 'SALE_PAYMENT',
        reference: String(1208 - i),
        amount,
      }));
      return route.fulfill({
        json: { content, totalElements: 7, totalPages: 1, number: 0, size: 10 },
      });
    }
    return route.fulfill({ json: report });
  });
  return requests;
}
for (const id of [183, 180]) {
  test(
    'shift summary ' + id + ' shows the correct balance in both themes',
    async ({ page }, info) => {
      test.skip(config.environment !== 'local', 'Local report fixtures only');
      const requests = await setup(page);
      if (id === 183) {
        await page.goto('/reports?context=cash&lng=es');
        await page.getByRole('link', { name: /Resumen de turno/ }).click();
      } else {
        await page.goto('/reports/shift-reconciliation?from=2026-12-10&to=2026-12-15&lng=es');
        await page.getByRole('link', { name: '#1180' }).first().click();
      }
      await expect(page.getByRole('button', { name: 'Turno #' + id })).toBeVisible();
      await expect(page.getByText('Venta #1208')).toBeVisible();
      await reviewWidths(page, info, async (width) => {
        const trigger = page.getByRole('button', { name: 'Turno #' + id, exact: true });
        await trigger.press('Enter');
        const picker = page.getByRole('dialog', { name: 'Elegir turno' });
        await expect(picker).toBeVisible();
        await expect(picker.locator('[aria-current=true]')).toContainText('Turno #' + id);
        await expect(
          picker.getByRole('button', { name: /Turno #182 Ana L.*Apertura.*Cierre/ })
        ).toBeVisible();
        await expect(page.getByText('Venta #1208')).toBeVisible();
        await expect(picker).toBeInViewport({ ratio: 0.99 });
        expect(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        const theme = await page.locator('html').getAttribute('data-theme-mode');
        await page.screenshot({
          path: info.outputPath('picker-' + theme + '-' + width + '.png'),
          animations: 'disabled',
        });
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
        await expect(picker).toBeHidden();
        const main = page.getByRole('main');
        await expect(main).toContainText(id === 183 ? 'C$750.00' : '-C$200.00');
        await expect(main).toContainText(id === 183 ? 'C$92.86' : 'C$41.43');
        if (id === 183) {
          await expect(main).not.toContainText('Contado');
          await expect(main).not.toContainText('Faltante');
          await expect(main.locator('.recharts-bar-rectangle').first()).toBeVisible();
        } else await expect(main).toContainText('Faltante');
      });
      if (id === 180) {
        await page.getByRole('link', { name: /Volver a Conciliación/ }).click();
        await expect(page).toHaveURL(/from=2026-12-10&to=2026-12-15/);
      } else {
        await page.getByRole('button', { name: 'Salidas', exact: true }).click();
        await page.getByRole('searchbox', { name: 'Buscar referencia' }).fill('1208');
        const download = page.waitForEvent('download');
        await page.getByRole('button', { name: 'Exportar CSV' }).click();
        await download;
        const params = requests.find((r) => r.pathname.endsWith('/export'))!.searchParams;
        expect(Object.fromEntries(params)).toEqual({
          revision: 'v183',
          type: 'OUT',
          search: '1208',
        });
        let current = 183;
        for (const [number, expected] of [
          [182, 'Sobrante'],
          [181, 'Faltante'],
          [179, 'Cuadrado'],
        ] as const) {
          await page.getByRole('button', { name: 'Turno #' + current }).click();
          await page.getByRole('button', { name: new RegExp('Turno #' + number) }).click();
          await expect(page.getByText(expected, { exact: true })).toBeVisible();
          await expect(page).toHaveURL(new RegExp('shiftId=' + (1000 + number)));
          current = number;
        }
      }
    }
  );
}
test('report readers alone cannot discover or request the shift summary', async ({ page }) => {
  test.skip(config.environment !== 'local', 'Local report fixtures only');
  const requests = await setup(page, ['reports:view']);
  await page.goto('/reports?context=cash&lng=es');
  await expect(page.getByRole('link', { name: /Conciliación de turnos/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Resumen de turno/ })).toHaveCount(0);
  await page.goto('/reports/shift-summary?shiftId=1180');
  await expect(page).not.toHaveURL(/shift-summary/);
  expect(requests.some((r) => r.pathname.includes('shift-summary'))).toBe(false);
});
