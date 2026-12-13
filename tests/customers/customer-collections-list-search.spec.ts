import { expect, parallelDescribe, test } from '@fixtures';

type CollectionListItemFixture = {
  id: number;
  cashReceiptId: number;
  receiptNumber: string;
  customerId: number;
  customerName: string;
  collectionDate: string;
  allocationMode: 'MANUAL';
  paymentAmount: number;
  paymentCurrencyCode: string;
  linesCount: number;
};

const collectionItem = (id: number, receiptNumber = `RC-${id}`): CollectionListItemFixture => ({
  id,
  cashReceiptId: id + 1000,
  receiptNumber,
  customerId: 7,
  customerName: 'José Cliente',
  collectionDate: '2026-12-01T10:00:00Z',
  allocationMode: 'MANUAL',
  paymentAmount: 100,
  paymentCurrencyCode: 'NIO',
  linesCount: 2,
});

const collectionPage = (
  content: CollectionListItemFixture[],
  number: number,
  totalElements: number
) => ({
  content,
  number,
  size: 20,
  numberOfElements: content.length,
  totalElements,
  totalPages: Math.ceil(totalElements / 20),
  first: number === 0,
  last: number === Math.ceil(totalElements / 20) - 1,
  empty: content.length === 0,
  sort: ['collectionDate,DESC', 'id,DESC'],
});

parallelDescribe('@regression @customers @customer-collections @search', () => {
  test('searches and paginates the general collections list through the server page API', async ({
    page,
  }) => {
    const listRequests: URL[] = [];

    await page.route(
      (url) => url.pathname.endsWith('/api/customer-collections/search'),
      async (route) => {
        const requestUrl = new URL(route.request().url());
        listRequests.push(requestUrl);
        const requestedPage = Number(requestUrl.searchParams.get('page') ?? 0);
        const search = requestUrl.searchParams.get('search');

        if (search) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(collectionPage([collectionItem(2001, 'RC-JOSE')], 0, 1)),
          });
          return;
        }

        const content =
          requestedPage === 0
            ? Array.from({ length: 20 }, (_, index) => collectionItem(1001 + index))
            : [collectionItem(1021)];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(collectionPage(content, requestedPage, 21)),
        });
      }
    );

    const initialResponse = page.waitForResponse((response) => {
      const requestUrl = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        requestUrl.pathname.endsWith('/api/customer-collections/search') &&
        requestUrl.searchParams.get('page') === '0' &&
        !requestUrl.searchParams.has('search')
      );
    });
    await page.goto('/customer-collections?lng=es', { waitUntil: 'domcontentloaded' });
    expect((await initialResponse).status()).toBe(200);
    await expect(page.getByTestId('customer-collection-row-1001')).toBeVisible();
    await expect(page.getByText('21 registros')).toBeVisible();

    const filteredResponse = page.waitForResponse((response) => {
      const requestUrl = new URL(response.url());
      return (
        requestUrl.pathname.endsWith('/api/customer-collections/search') &&
        requestUrl.searchParams.get('search') === 'José' &&
        requestUrl.searchParams.get('page') === '0'
      );
    });
    await page.getByLabel(/buscar/i).fill('José');
    expect((await filteredResponse).status()).toBe(200);
    await expect(page.getByTestId('customer-collection-row-2001')).toBeVisible();
    await expect(page.getByTestId('customer-collection-row-1001')).toHaveCount(0);

    const clearedResponse = page.waitForResponse((response) => {
      const requestUrl = new URL(response.url());
      return (
        requestUrl.pathname.endsWith('/api/customer-collections/search') &&
        requestUrl.searchParams.get('page') === '0' &&
        !requestUrl.searchParams.has('search')
      );
    });
    await page.getByLabel(/buscar/i).fill('');
    expect((await clearedResponse).status()).toBe(200);

    const nextPageResponse = page.waitForResponse((response) => {
      const requestUrl = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        requestUrl.pathname.endsWith('/api/customer-collections/search') &&
        requestUrl.searchParams.get('page') === '1'
      );
    });
    await page.getByTestId('pagination-next').click();
    const pagedResponse = await nextPageResponse;
    const pageUrl = new URL(pagedResponse.url());
    expect(pagedResponse.status()).toBe(200);
    expect(pageUrl.searchParams.get('size')).toBe('20');
    expect(pageUrl.searchParams.getAll('sort')).toEqual(['collectionDate,desc', 'id,desc']);
    await expect(page.getByTestId('customer-collection-row-1021')).toBeVisible();
    await expect(page.getByTestId('customer-collection-row-1001')).toHaveCount(0);
    await expect(page.getByText(/2\s*\/\s*2/)).toBeVisible();
    expect(listRequests.length).toBeGreaterThanOrEqual(4);
  });
});
