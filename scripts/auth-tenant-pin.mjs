export const APP_STORE_KEY = 'pos_app_store';

function findAppStoreEntry(storageState, origin) {
  const originState = (storageState?.origins ?? []).find((entry) => entry.origin === origin);
  return originState?.localStorage?.find((item) => item.name === APP_STORE_KEY);
}

export function readStoredTenants(storageState, origin) {
  const entry = findAppStoreEntry(storageState, origin);
  if (!entry) return { activeTenantId: undefined, tenantIds: [] };
  const state = JSON.parse(entry.value)?.state ?? {};
  return {
    activeTenantId: state.activeTenantId,
    tenantIds: (state.tenants ?? []).map((tenant) => tenant.id),
  };
}

/**
 * Returns a copy of a Playwright storage state whose persisted app store has the given active
 * tenant. Editing the serialized state avoids racing the running app, which rewrites its persisted
 * store from memory and can silently overwrite a direct localStorage edit.
 */
export function pinActiveTenant(storageState, origin, tenantId) {
  const { tenantIds } = readStoredTenants(storageState, origin);
  if (!tenantIds.includes(tenantId)) {
    throw new Error(
      `TEST_TENANT_ID "${tenantId}" is not in the user's tenant list. ` +
        `Available: ${tenantIds.join(', ') || '(none loaded yet)'}.`
    );
  }

  return {
    ...storageState,
    origins: storageState.origins.map((originState) => {
      if (originState.origin !== origin) return originState;
      return {
        ...originState,
        localStorage: originState.localStorage.map((item) => {
          if (item.name !== APP_STORE_KEY) return item;
          const store = JSON.parse(item.value);
          store.state = { ...store.state, activeTenantId: tenantId };
          return { ...item, value: JSON.stringify(store) };
        }),
      };
    }),
  };
}
