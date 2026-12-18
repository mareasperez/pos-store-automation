# Changelog

## Unreleased

- Exercise personal Home, Shift Summary and Cash Flow across four widths using a disposable PostgreSQL fixture.

- Check the single Home snapshot and exact ranking dates. Add an opt-in local browser test for layout changes and supplier payment filters.

- Make the local baseline reproducible after a database reset. `ensureUsdExchangeRate` creates
  the tenant USD rate when it is missing and validates it when present. Purchase pagination creates
  21 owned receipts, which also gives the supplier filter a supplier. Payment integrity creates an
  owned stocked product when the tenant has none. Verified 6/6 on a freshly seeded empty tenant.

- Remove the retired legacy payable payment/void route section from the owned-ledger supplier
  spec; modern supplier payments and their voids remain covered (LEGACY-RETIRE). Real execution
  remains pending.
- Add persisted-source assertions for receipt creation and void, counted expenses, cash
  returns, and a local-only collection flow; real execution remains pending.
- Sign-in theme fixtures serve the API-owned captcha configuration.

- Assign a dedicated cashier session to each worker without modulo reuse. Authenticated workers
  fail before starting their flows when there are insufficient sessions or the assigned sessions
  have missing or duplicate cashier IDs; replacement workers retain their slot's cashier.
- Use the effective browser API target for expense and combo preflights; combo mutations require
  local or explicitly selected dev, an authorized actor and that actor's existing open shift.
- Enter exact sale-line return quantities, wait for quote-sale eligibility, and select the requested
  POS product suggestion rather than unrelated native options.
- Run target and serial-repair helper checks with isolated configuration and blocked env-file reads.
- Select combo component quantities by their exact accessible label, including decimal text inputs.
- Wait for catalog readiness, the refreshed total and an enabled Save button before awaiting the
  combo recipe-change quote update response.
