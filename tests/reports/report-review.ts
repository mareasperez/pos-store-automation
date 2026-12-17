import { expect, type Page, type TestInfo } from '@playwright/test';
import { config } from '../../utils/config';

// All API traffic stays inside the local browser fixture, including session refresh.
export async function reportSession(page: Page, platform = false, permissions?: string[]) {
  if (config.environment !== 'local') throw new Error('Local report fixtures only');
  const { origins } = await page.context().storageState();
  const saved = origins.find((o) => o.origin === new URL(config.baseUrl).origin);
  const app = saved?.localStorage.find((i) => i.name === 'pos_app_store');
  if (!app) throw new Error('Missing local test session');
  const { state } = JSON.parse(app.value);
  if (permissions) {
    state.user = { ...state.user, isGlobalAdmin: false, roles: [], permissions };
    await page.addInitScript((grants) => {
      const key = 'pos_app_store';
      const saved = localStorage.getItem(key);
      if (!saved) return;
      const store = JSON.parse(saved);
      store.state.user = {
        ...store.state.user,
        isGlobalAdmin: false,
        roles: [],
        permissions: grants,
      };
      localStorage.setItem(key, JSON.stringify(store));
    }, permissions);
  }
  if (platform) {
    state.user = { ...state.user, isGlobalAdmin: true, permissions: ['platform:tenants:view'] };
  }
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/refresh')) return route.fulfill({ json: state });
    if (pathname.endsWith('/me')) return route.fulfill({ json: state.user });
    if (pathname.endsWith('/tenants')) {
      return route.fulfill({
        json: [{ id: platform ? 'store' : state.activeTenantId, name: 'Centro', active: true }],
      });
    }
    return route.fulfill({ json: [] });
  });
}

export async function reviewWidths(
  page: Page,
  info: TestInfo,
  check: (width: number) => Promise<void>
) {
  for (const theme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme-mode', theme);
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 960 });
      await check(width);
      await expect(page.locator('header .header__profile-btn')).toBeInViewport({ ratio: 1 });
      await expect(page.locator('header .theme-toggle__button')).toBeInViewport({ ratio: 1 });
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await page.screenshot({
        path: info.outputPath(theme + width + '.png'),
        fullPage: true,
        animations: 'disabled',
      });
    }
  }
}
