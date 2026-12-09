/**
 * Purchase history — search and pagination spec.
 *
 * Verifies that the text search, supplier filter, and pagination controls
 * trigger the correct server-side query parameters on /api/inventory/purchase-receipts.
 *
 * Runs under the `chromium-authenticated` project (stored auth state injected).
 */
import { type Page } from '@playwright/test';
import { expect, parallelDescribe, test } from '@fixtures';
import { requireCredentialsOrSkip } from '../../../support/flows/auth.flow';
import { ensurePurchaseReceiptCount } from '../../../support/flows/purchases.flow';

const PURCHASES_URL = /\/api\/inventory\/purchase-receipts/;
const SEARCH_DEBOUNCE_MS = 600; // 500 ms debounce + small buffer

// ── helpers ─────────────────────────────────────────────────────────────────

function urlParams(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

async function gotoAndAwaitInitialLoad(page: Page) {
  await page.goto('/inventory/purchases', { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/inventory\/purchases(?:$|[?#])/i, { timeout: 20_000 });
  // Wait for the first automatic data fetch to complete.
  await page.waitForResponse(
    (r: import('@playwright/test').Response) =>
      PURCHASES_URL.test(r.url()) && r.request().method() === 'GET',
    { timeout: 15_000 }
  );
}

// ── tests ────────────────────────────────────────────────────────────────────

test.beforeAll(async ({ browser, workerStorageState }) => {
  requireCredentialsOrSkip('purchase history search and pagination');
  const context = await browser.newContext({ storageState: workerStorageState });
  const page = await context.newPage();
  // Default page size is 20; one extra receipt guarantees a second page. The owned receipts
  // also give the supplier filter a real option on a freshly seeded tenant.
  await ensurePurchaseReceiptCount(page, 21);
  await context.close();
});

parallelDescribe('Purchase history — search', () => {
  test.beforeEach(() => {
    requireCredentialsOrSkip('purchase history search and pagination');
  });

  test('@regression @purchases @manual text search sends search query param', async ({ page }) => {
    await gotoAndAwaitInitialLoad(page);

    const searchTerm = 'test';

    const searchResponse = page.waitForResponse(
      (r) =>
        PURCHASES_URL.test(r.url()) &&
        r.request().method() === 'GET' &&
        urlParams(r.url()).get('search') === searchTerm,
      { timeout: 15_000 }
    );

    await page.getByTestId('purchase-search').fill(searchTerm);
    // Wait for debounce
    await page.waitForTimeout(SEARCH_DEBOUNCE_MS);

    await searchResponse;
  });

  // Note: clearing back to the initial state is served from TanStack Query cache
  // (same query key), so no new network request is issued. The positive-path test
  // above is sufficient to verify the search param contract.
});

parallelDescribe('Purchase history — supplier filter', () => {
  test.beforeEach(() => {
    requireCredentialsOrSkip('purchase history search and pagination');
  });

  test('@regression @purchases @manual supplier filter sends supplierId query param', async ({
    page,
  }) => {
    await gotoAndAwaitInitialLoad(page);

    const supplierSelect = page.getByTestId('purchase-supplier-filter');
    const options = await supplierSelect.locator('option').all();

    // index 0 is the placeholder "All suppliers"
    const hasRealOptions = options.length > 1;
    if (!hasRealOptions) {
      console.warn('[E2E][SKIP] No supplier options available — skipping supplier filter test');
      test.skip(!hasRealOptions, 'No supplier options available in this environment');
    }

    const firstOption = options[1];
    const supplierId = await firstOption.getAttribute('value');

    const filterResponse = page.waitForResponse(
      (r) =>
        PURCHASES_URL.test(r.url()) &&
        r.request().method() === 'GET' &&
        urlParams(r.url()).get('supplierId') === supplierId,
      { timeout: 15_000 }
    );

    await supplierSelect.selectOption({ index: 1 });

    await filterResponse;
  });

  // Note: clearing back to the initial state is served from TanStack Query cache,
  // so no new network request is issued. The positive-path test above is sufficient.
});

parallelDescribe('Purchase history — pagination', () => {
  test.beforeEach(() => {
    requireCredentialsOrSkip('purchase history search and pagination');
  });

  test('@regression @purchases @manual next page button sends page=1 param', async ({ page }) => {
    await gotoAndAwaitInitialLoad(page);

    const nextButton = page.getByTestId('pagination-next');
    await expect(nextButton).toBeEnabled();

    const nextPageResponse = page.waitForResponse(
      (r) =>
        PURCHASES_URL.test(r.url()) &&
        r.request().method() === 'GET' &&
        urlParams(r.url()).get('page') === '1',
      { timeout: 15_000 }
    );

    await nextButton.click();

    await nextPageResponse;
    await expect(page.getByText(/page 2|página 2/i)).toBeVisible({ timeout: 10_000 });
  });

  test('@regression @purchases @manual prev button returns to page 1', async ({ page }) => {
    await gotoAndAwaitInitialLoad(page);

    const nextButton = page.getByTestId('pagination-next');
    await expect(nextButton).toBeEnabled();

    await nextButton.click();
    await page.waitForResponse(
      (r) =>
        PURCHASES_URL.test(r.url()) &&
        r.request().method() === 'GET' &&
        urlParams(r.url()).get('page') === '1',
      { timeout: 15_000 }
    );

    await page.getByTestId('pagination-prev').click();

    // Page 1 may be served from React Query cache (no new network request) — check UI instead
    await expect(page.getByText(/page 1|página 1/i)).toBeVisible({ timeout: 10_000 });
  });

  test('@regression @purchases @manual page size change sends correct size param', async ({
    page,
  }) => {
    await gotoAndAwaitInitialLoad(page);

    const sizeResponse = page.waitForResponse(
      (r) =>
        PURCHASES_URL.test(r.url()) &&
        r.request().method() === 'GET' &&
        urlParams(r.url()).get('size') === '50',
      { timeout: 15_000 }
    );

    // The Select component renders the <select> inside a wrapper div with class
    // 'pagination__select'. Target the inner form-select__control element.
    await page.locator('.pagination__select .form-select__control').selectOption('50');

    await sizeResponse;
  });
});
