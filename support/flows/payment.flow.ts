import { expect, type Page } from '@playwright/test';

import { config } from '@config';
import { buildApiHeaders } from '../../utils/apiHeaders';
import { openShiftIfPrompted } from '../../utils/shift';

/** Opens the payment modal via Confirm Sale -> Pay Now. */
export async function openPaymentModal(page: Page): Promise<void> {
  await openShiftIfPrompted(page);
  await page.locator('[data-testid="pos-confirm-sale"]:visible').click();
  await page.getByTestId('pos-pay-now').click();
  await expect(page.locator('[role="dialog"]')).toBeVisible({ timeout: 10_000 });
}

export async function selectBaseCurrency(page: Page): Promise<string> {
  const currencyButtons = page.getByTestId(/^pm-currency-/);
  const baseCurrency = (await currencyButtons.first().textContent())?.trim();
  expect(baseCurrency).toBeTruthy();
  await currencyButtons.first().click();
  return baseCurrency!;
}

export async function getSecondaryCurrency(page: Page): Promise<string> {
  const currencyButtons = page.getByTestId(/^pm-currency-/);
  const secondaryCurrency = (await currencyButtons.nth(1).textContent())?.trim();
  expect(secondaryCurrency).toBeTruthy();
  return secondaryCurrency!;
}

export async function findActiveUsdCashMethod(page: Page): Promise<string | null> {
  const headers = await buildApiHeaders(page);
  const response = await page.request.get(`${config.apiRoot}/payment-methods`, { headers });
  if (!response.ok()) return null;

  const methods = (await response.json()) as Array<{
    code: string;
    type: string;
    active: boolean;
    currency: string;
  }>;
  return (
    methods.find((method) => method.type === 'CASH' && method.active && method.currency === 'USD')
      ?.code ?? null
  );
}

export async function getUsdExchangeRate(page: Page): Promise<number | null> {
  const headers = await buildApiHeaders(page);
  const response = await page.request.get(`${config.apiRoot}/tenants/${config.tenantId}`, {
    headers,
  });
  if (!response.ok()) return null;

  const tenant = (await response.json()) as {
    exchangeRates?: Record<string, { rate?: number }>;
  };
  return tenant.exchangeRates?.USD?.rate ?? null;
}

/** Rate used only when the test tenant has no active USD rate yet (for example, a fresh seed). */
export const E2E_DEFAULT_USD_RATE = 36.5;

/**
 * Makes sure the test tenant has USD enabled with a valid active exchange rate.
 * An existing rate is validated and kept; a missing one is created with E2E_DEFAULT_USD_RATE.
 */
export async function ensureUsdExchangeRate(page: Page): Promise<number> {
  const existingRate = await getUsdExchangeRate(page);
  if (existingRate != null) {
    expect(
      Number.isFinite(existingRate) && existingRate > 0,
      `Active USD exchange rate must be positive, got ${existingRate}`
    ).toBe(true);
    return existingRate;
  }

  const headers = await buildApiHeaders(page);
  const currenciesUrl = `${config.apiRoot}/tenants/${config.tenantId}/currencies`;
  const currenciesResponse = await page.request.get(currenciesUrl, { headers });
  expect(currenciesResponse.ok(), await currenciesResponse.text()).toBe(true);
  const currencies = (await currenciesResponse.json()) as Array<{
    code: string;
    enabled: boolean;
    roundingRule?: string | null;
  }>;

  const configs: Array<{ code: string; roundingRule: string; exchangeRate?: number }> = currencies
    .filter((currency) => currency.enabled && currency.code !== 'USD')
    .map((currency) => ({ code: currency.code, roundingRule: currency.roundingRule ?? 'HALF_UP' }));
  const usd = currencies.find((currency) => currency.code === 'USD');
  configs.push({
    code: 'USD',
    roundingRule: usd?.roundingRule ?? 'HALF_UP',
    exchangeRate: E2E_DEFAULT_USD_RATE,
  });

  const updateResponse = await page.request.put(currenciesUrl, {
    headers: { ...headers, 'Content-Type': 'application/json' },
    data: { configs },
  });
  expect(updateResponse.ok(), await updateResponse.text()).toBe(true);

  const createdRate = await getUsdExchangeRate(page);
  expect(createdRate, 'USD exchange rate must be active after creating it').toBe(
    E2E_DEFAULT_USD_RATE
  );
  return createdRate!;
}
