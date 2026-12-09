import assert from 'node:assert/strict';
import test from 'node:test';
import { pinActiveTenant, readStoredTenants } from './auth-tenant-pin.mjs';

const origin = 'http://localhost:5173';
const configuredTenant = '651167cc-9f50-4ff1-a8d7-e9f8a68ccce5';
const autoSelectedTenant = '21f41bc1-585e-4f35-8aca-3961ce375ff4';

function stateWithActiveTenant(activeTenantId) {
  return {
    cookies: [{ name: 'access_token', value: 'token' }],
    origins: [
      {
        origin,
        localStorage: [
          { name: 'i18nextLng', value: 'es' },
          {
            name: 'pos_app_store',
            value: JSON.stringify({
              state: {
                activeTenantId,
                tenants: [{ id: autoSelectedTenant }, { id: configuredTenant }],
              },
              version: 0,
            }),
          },
        ],
      },
    ],
  };
}

test('pins the configured tenant in the serialized app store', () => {
  const original = stateWithActiveTenant(autoSelectedTenant);

  const pinned = pinActiveTenant(original, origin, configuredTenant);

  assert.equal(readStoredTenants(pinned, origin).activeTenantId, configuredTenant);
  assert.equal(readStoredTenants(original, origin).activeTenantId, autoSelectedTenant);
  assert.deepEqual(pinned.cookies, original.cookies);
  assert.deepEqual(pinned.origins[0].localStorage[0], { name: 'i18nextLng', value: 'es' });
});

test('rejects a tenant the user cannot access', () => {
  assert.throws(
    () => pinActiveTenant(stateWithActiveTenant(autoSelectedTenant), origin, 'other-tenant'),
    /not in the user's tenant list/
  );
});
