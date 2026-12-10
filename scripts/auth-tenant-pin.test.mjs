import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findTenantMismatch,
  readStoredTenants,
  selectConfiguredTenant,
} from './auth-tenant-pin.mjs';

const origin = 'http://localhost:5173';
const configuredTenant = '651167cc-9f50-4ff1-a8d7-e9f8a68ccce5';
const otherTenant = '21f41bc1-585e-4f35-8aca-3961ce375ff4';

function sessionState({ activeTenantId, lastTenantId }) {
  const localStorage = [
    { name: 'i18nextLng', value: 'es' },
    {
      name: 'pos_app_store',
      value: JSON.stringify({
        state: { activeTenantId, tenants: [{ id: otherTenant }, { id: configuredTenant }] },
        version: 0,
      }),
    },
  ];
  if (lastTenantId) localStorage.push({ name: 'pos_last_tenant_user_5', value: lastTenantId });
  return { cookies: [], origins: [{ origin, localStorage }] };
}

test('reads the active, available and remembered tenants', () => {
  const state = sessionState({ activeTenantId: configuredTenant, lastTenantId: otherTenant });

  assert.deepEqual(readStoredTenants(state, origin), {
    activeTenantId: configuredTenant,
    tenantIds: [otherTenant, configuredTenant],
    lastTenantIds: [otherTenant],
  });
});

test('selects the configured tenant through the UI for multi-tenant users', async () => {
  const calls = [];
  const page = {
    getByRole(role, options) {
      calls.push(['getByRole', role, options]);
      return {
        async selectOption(value) {
          calls.push(['selectOption', value]);
        },
      };
    },
    async waitForFunction(callback, argument, options) {
      calls.push(['waitForFunction', callback, argument, options]);
    },
  };

  await selectConfiguredTenant(page, [otherTenant, configuredTenant], configuredTenant);

  assert.deepEqual(calls[0], ['getByRole', 'combobox', { name: 'Select Tenant' }]);
  assert.deepEqual(calls[1], ['selectOption', configuredTenant]);
  assert.equal(calls[2][0], 'waitForFunction');
  assert.deepEqual(calls[2][2], { key: 'pos_app_store', expected: configuredTenant });
  assert.deepEqual(calls[2][3], { timeout: 15_000 });
});

test('does not switch tenants through the UI for a single-tenant user', async () => {
  let selected = false;
  const page = {
    getByRole() {
      selected = true;
      throw new Error('single-tenant users should not need a selector');
    },
  };

  await selectConfiguredTenant(page, [configuredTenant], configuredTenant);

  assert.equal(selected, false);
});

test('accepts a session that boots into the configured tenant', () => {
  const state = sessionState({ activeTenantId: configuredTenant, lastTenantId: configuredTenant });

  assert.equal(findTenantMismatch(state, origin, configuredTenant), null);
});

test('rejects a remembered last tenant that multi-tenant boot would restore instead', () => {
  const state = sessionState({ activeTenantId: configuredTenant, lastTenantId: otherTenant });

  assert.match(findTenantMismatch(state, origin, configuredTenant), /remembered last tenant/);
});

test('rejects a different active tenant', () => {
  const state = sessionState({ activeTenantId: otherTenant });

  assert.match(findTenantMismatch(state, origin, configuredTenant), /active tenant/);
});

test('rejects a tenant the user cannot access', () => {
  const state = sessionState({ activeTenantId: configuredTenant });

  assert.match(findTenantMismatch(state, origin, 'other-tenant'), /not in the user's tenant list/);
});
