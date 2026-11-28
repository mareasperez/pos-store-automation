import { expect, test } from '@fixtures';
import { assertConfiguredTarget } from '../../support/flows/target.flow';

test('@configured-target supplier payables report shows current totals and exports filtered obligations', async ({
  page,
}) => {
  const assertTargetRequests = await assertConfiguredTarget(page, {
    requiredPermissions: ['reports:view', 'reports:export', 'payables:view'],
    checkEmptyCart: false,
  });
  const reportResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith('/api/reports/supplier-payables')
  );
  await page.goto('/reports/supplier-payables?lng=es', { waitUntil: 'domcontentloaded' });
  expect((await reportResponse).ok()).toBe(true);
  await expect(
    page.getByRole('heading', { name: 'Cuentas por pagar a proveedores' })
  ).toBeVisible();
  await expect(
    page.getByText('Saldos actuales; los filtros de fecha no muestran balances históricos.')
  ).toBeVisible();
  await expect(page.getByRole('region', { name: 'Totales filtrados' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Detalle de obligaciones' })).toBeVisible();

  const filteredResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.endsWith('/api/reports/supplier-payables') &&
      url.searchParams.get('dueFrom') === '2026-01-01'
    );
  });
  await page.getByLabel('Vencimiento desde').fill('2026-01-01');
  expect((await filteredResponse).ok()).toBe(true);

  const exportResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.endsWith('/api/reports/supplier-payables/export') &&
      url.searchParams.get('dueFrom') === '2026-01-01'
    );
  });
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportar CSV' }).click();
  expect((await exportResponse).ok()).toBe(true);
  expect((await download).suggestedFilename()).toBe('supplier-payables.csv');
  assertTargetRequests();
});
