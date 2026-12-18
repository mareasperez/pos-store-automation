import { expect, test, type Page } from '@playwright/test';
import { config } from '../../utils/config';

test.use({ storageState: { cookies: [], origins: [] } });

test.beforeEach(() => test.skip(config.environment !== 'local', 'Local browser fixtures only'));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function setup(page: Page) {
  const tenant = { id: 'one', name: 'Centro', active: true };
  const user = {
    id: 1,
    username: 'manager',
    displayName: 'Manager',
    preferredLanguage: 'en',
    roles: [],
    permissions: ['reports:view', 'sales:create', 'payables:view', 'shifts:view_all'],
    tenants: [tenant],
  };
  await page.addInitScript(
    (state) => localStorage.setItem('pos_app_store', JSON.stringify({ state, version: 0 })),
    { activeTenantId: 'one', tenants: [tenant], user }
  );
  const counts = { cash: 0, sales: 0, accounts: 0, search: 0 };
  const state = {
    counts,
    nextDay: false,
    failAccounts: false,
    reopened: false,
    slow: gate(),
    refresh: gate(),
    hold: false,
  };
  const startTime = '2026-12-17T14:00:00Z';
  const initial = {
    businessDate: '2026-12-17',
    timeZone: 'America/Managua',
    currency: 'NIO',
    cutoff: '2026-12-17T18:00:00Z',
  };
  const shift = (id: number) => ({
    id,
    userId: id === 44 ? 43 : id,
    shiftNumber: id + 100,
    startTime,
    status: 'OPEN',
    cashier: id === 43 || id === 44 ? 'Bella' : 'Alex',
  });
  await page.route('**/api/**', async (route) => {
    const { pathname: path, searchParams } = new URL(route.request().url());
    const meta = state.nextDay
      ? { ...initial, businessDate: '2026-12-18', cutoff: '2026-12-18T06:01:00Z' }
      : initial;
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (path.endsWith('/tenants/one/settings')) return respond({ timeZone: 'America/Managua' });
    if (path.endsWith('/shifts/search'))
      return respond({ content: [], number: 0, totalElements: 0, totalPages: 0 });
    if (path.endsWith('/shifts/active')) return respond(null);
    if (path.endsWith('/shift-summary/search')) {
      counts.search++;
      expect(searchParams.get('status')).toBe('OPEN');
      return respond({ content: [shift(42), shift(state.reopened ? 44 : 43)], totalPages: 1 });
    }
    if (path.endsWith('/home-cash')) {
      counts.cash++;
      const id = Number(searchParams.get('shiftId') ?? 1);
      if (id === 42 && !state.reopened) await state.slow.promise;
      if (id === 43 && state.reopened) return respond({ status: 'SHIFT_UNAVAILABLE' }, 404);
      if (state.hold) await state.refresh.promise;
      const pair = {
        paymentMethodId: 1,
        currency: 'NIO',
        status: 'OK',
        opening: 100,
        available: 100 + id,
        net: id,
        inflows: id,
        sales: id,
        collections: 0,
        otherInflows: 0,
        outflows: 0,
        expenses: 0,
        suppliers: 0,
        otherOutflows: 0,
      };
      return respond({
        ...meta,
        mode: id === 1 ? 'PERSONAL' : 'SELECTED',
        cashier: shift(id).cashier,
        shiftNumber: id + 100,
        cash: {
          shiftId: id,
          openedAt: startTime,
          status: 'OK',
          pairs: [pair, { ...pair, currency: 'USD', paymentMethodId: 2 }],
        },
      });
    }
    if (path.endsWith('/home-accounts')) {
      counts.accounts++;
      if (state.failAccounts) return respond({}, 503);
      const aging = {
        outstanding: 1200 + counts.accounts,
        current: 1200 + counts.accounts,
        overdue: 0,
        undated: 0,
      };
      return respond({ ...meta, receivables: aging, payables: aging });
    }
    if (path.endsWith('/home-sales')) {
      counts.sales++;
      const scope = searchParams.get('salesScope');
      const personal = scope === 'MY_SALES';
      const total = state.nextDay ? 8 : personal ? 125 : 225;
      return respond({
        ...meta,
        salesScope: scope,
        availableSalesScopes: ['MY_SALES', 'ALL_CASHIERS'],
        sales: {
          total,
          tickets: 1,
          average: total,
          priorComparable: 100,
          week: Array.from({ length: 7 }, (_, i) => ({
            date: '2026-12-' + (11 + i + Number(state.nextDay)),
            tickets: 1,
            amount: total,
          })),
        },
        products: {
          status: 'OK',
          items: [
            {
              id: 1,
              name: personal ? 'Coffee' : 'Tea',
              sellableType: 'PRODUCT',
              quantity: 5,
              totalSales: total,
              unit: 'Bag',
            },
          ],
        },
      });
    }
    return respond(
      path.endsWith('/me')
        ? user
        : path.endsWith('/refresh')
          ? { user, tenants: [tenant], activeTenantId: 'one' }
          : path.endsWith('/tenants')
            ? [tenant]
            : []
    );
  });
  return state;
}

const cold = { cash: 1, sales: 1, accounts: 1, search: 0 };
const drawer = (page: Page) => page.locator('main a[href*="shift-summary?"]').first();
const enter = async (page: Page) => {
  await page.goto('/?lng=en');
  await expect(page.getByText('Coffee', { exact: true })).toBeVisible({ timeout: 60000 });
  await expect(drawer(page)).toContainText('101.00');
};

test('Ten visits reuse Home and only a stale revisit refreshes in the background', async ({
  page,
}) => {
  test.setTimeout(180000);
  const state = await setup(page);
  const time = new Date('2026-12-17T18:00:00Z');
  await page.clock.setFixedTime(time);
  await enter(page);
  const revisit = async () => {
    await page.locator('[data-quick-action="cash-shift"]').click();
    await expect(page).toHaveURL(/\/shifts$/);
    await expect(page.getByTestId('shift-refresh')).toBeVisible();
    await page.goBack();
    await expect(drawer(page)).toContainText('101.00');
  };
  for (let i = 1; i < 10; i++) await revisit();
  expect(state.counts).toEqual(cold);
  await page.clock.setFixedTime(new Date(time.getTime() + 31000));
  expect(state.counts).toEqual(cold);
  state.hold = true;
  await revisit();
  await expect.poll(() => state.counts).toEqual({ cash: 2, sales: 2, accounts: 2, search: 0 });
  await expect(drawer(page)).toBeVisible();
  state.refresh.release();
  await expect(page.getByRole('button', { name: 'Refresh dashboard' })).toBeEnabled();
});

test('Accounts recover independently and the sales scope only changes sales and products', async ({
  page,
}) => {
  const state = await setup(page);
  state.failAccounts = true;
  await enter(page);
  await expect(page.getByText('Could not load this section.')).toBeVisible();
  expect(state.counts).toEqual(cold);
  state.failAccounts = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText(/1,202.00/).first()).toBeVisible();
  await page.getByRole('combobox', { name: 'Sales scope' }).selectOption('ALL_CASHIERS');
  await expect(page.getByText('Tea', { exact: true })).toBeVisible();
  await expect(
    page.locator('main a[href*="/reports/sales?"]').filter({ hasText: '225.00' })
  ).toBeVisible();
  expect(state.counts).toEqual({ ...cold, accounts: 2, sales: 2 });
});

test('Late cash cannot replace the selection and a closed shift never follows a replacement', async ({
  page,
}) => {
  const state = await setup(page);
  await enter(page);
  const trigger = page
    .locator('button[aria-haspopup="dialog"]')
    .filter({ hasText: /My cash|Alex|Bella/ });
  const choose = async (name: string) => {
    await trigger.click();
    await page.getByRole('dialog').getByText(name, { exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
  };
  const late = page.waitForResponse((r) => r.url().endsWith('home-cash?shiftId=42'));
  await choose('Alex');
  await expect.poll(() => state.counts.cash).toBe(2);
  await choose('Bella');
  await expect(drawer(page)).toContainText('143.00');
  state.slow.release();
  await (await late).finished();
  await page.getByRole('combobox', { name: 'Cash method and currency' }).selectOption('2-USD');
  await expect(drawer(page)).toHaveAttribute('href', /shiftId=43&paymentMethodId=2&currency=USD/);
  expect(state.counts).toEqual({ ...cold, search: 1, cash: 3 });
  await trigger.click();
  await page.getByRole('button', { name: 'Refresh dashboard' }).click();
  await expect.poll(() => state.counts).toEqual({ cash: 4, accounts: 2, sales: 2, search: 2 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  state.reopened = true;
  await page.getByRole('button', { name: 'Refresh dashboard' }).click();
  await expect(page.getByText(/back in My cash/)).toBeVisible();
  await expect(drawer(page)).toHaveAttribute('href', /shiftId=1&/);
  expect(state.counts.cash).toBe(5);
  await trigger.click();
  await expect(page.getByRole('dialog').getByText(/#144/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveAttribute('href', /shiftId=1&/);
  expect(state.counts.cash).toBe(5);
});

test('Tenant midnight renews sales without changing the observed opening or the quick action actor', async ({
  page,
}) => {
  const state = await setup(page);
  await page.clock.install({ time: new Date('2026-12-18T05:55:00Z') });
  await enter(page);
  await page.getByRole('button', { name: 'My cash' }).click();
  await page.getByRole('dialog').getByText('Bella', { exact: true }).click();
  const selected = page.locator('button[aria-haspopup="dialog"]').filter({ hasText: 'Bella' });
  await expect(drawer(page)).toContainText('143.00');
  const identity = await selected.innerText();
  const opening = page.locator('main section').filter({ has: selected });
  await expect(opening).toContainText('100.00');
  state.nextDay = true;
  expect(await page.evaluate(() => new Date().toISOString())).toMatch(/^2026-12-18T05:/);
  await page.clock.fastForward(360000);
  expect(await page.evaluate(() => new Date().toISOString())).toMatch(/^2026-12-18T06:/);
  await expect.poll(() => state.counts).toEqual({ cash: 3, sales: 2, accounts: 2, search: 1 });
  await expect(page.locator('main a[href*="from=2026-12-18&to=2026-12-18"]').first()).toContainText(
    '8.00'
  );
  await expect(selected).toHaveText(identity, { useInnerText: true });
  await expect(opening).toContainText('100.00');
  await expect(drawer(page)).toHaveAttribute('href', /shiftId=43&/);
  expect(state.counts).toEqual({ cash: 3, sales: 2, accounts: 2, search: 1 });
  const active = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/shifts/active');
  await page.locator('[data-quick-action="cash-shift"]').click();
  await expect(page).toHaveURL(/\/shifts$/);
  expect(new URL((await active).url()).search).toBe('');
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('pos_app_store')!).state.user.username
    )
  ).toBe('manager');
  await page.goBack();
  await expect(drawer(page)).toHaveAttribute('href', /shiftId=1&/);
});
