export const APP_STORE_KEY = 'pos_app_store';
export const LAST_TENANT_KEY_PREFIX = 'pos_last_tenant_user_';

function findOriginState(storageState, origin) {
  return (storageState?.origins ?? []).find((entry) => entry.origin === origin);
}

export function readStoredTenants(storageState, origin) {
  const localStorage = findOriginState(storageState, origin)?.localStorage ?? [];
  const entry = localStorage.find((item) => item.name === APP_STORE_KEY);
  const state = entry ? (JSON.parse(entry.value)?.state ?? {}) : {};
  return {
    activeTenantId: state.activeTenantId,
    tenantIds: (state.tenants ?? []).map((tenant) => tenant.id),
    lastTenantIds: localStorage
      .filter((item) => item.name.startsWith(LAST_TENANT_KEY_PREFIX))
      .map((item) => item.value),
  };
}

export async function selectConfiguredTenant(page, tenantIds, tenantId) {
  if (tenantIds.length <= 1) return;

  await page.getByRole('combobox', { name: 'Select Tenant' }).selectOption(tenantId);
  await page.waitForFunction(
    ({ key, expected }) =>
      JSON.parse(localStorage.getItem(key) ?? '{}')?.state?.activeTenantId === expected,
    { key: APP_STORE_KEY, expected: tenantId },
    { timeout: 15_000 }
  );
}

/**
 * Returns why the persisted session would not boot into the configured tenant, or null when it
 * would. Multi-tenant users restore their per-user last tenant ahead of activeTenantId, so both
 * must match; otherwise the UI and the API fixtures (x-tenant-id) work in different tenants.
 */
export function findTenantMismatch(storageState, origin, tenantId) {
  const { activeTenantId, tenantIds, lastTenantIds } = readStoredTenants(storageState, origin);
  if (!tenantIds.includes(tenantId)) {
    return (
      `TEST_TENANT_ID "${tenantId}" is not in the user's tenant list. ` +
      `Available: ${tenantIds.join(', ') || '(none loaded yet)'}.`
    );
  }
  if (activeTenantId !== tenantId) {
    return `the active tenant is "${activeTenantId}" instead of TEST_TENANT_ID "${tenantId}".`;
  }
  const staleLastTenant = lastTenantIds.find((lastTenantId) => lastTenantId !== tenantId);
  if (staleLastTenant) {
    return `the remembered last tenant is "${staleLastTenant}" instead of TEST_TENANT_ID "${tenantId}".`;
  }
  return null;
}
