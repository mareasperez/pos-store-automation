import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { closeOwnedAuthBrowser, submitLoginWhenReady } from './auth-login.mjs';
import { pinActiveTenant, readStoredTenants } from './auth-tenant-pin.mjs';
import { resolveE2EConfig, resolveEnvironment } from '../utils/environment.mjs';
import { clearEnvironmentAuthState, getEnvironmentPaths } from '../utils/environment-paths.mjs';
import { assertLocalProxyTarget } from '../utils/proxy-target.mjs';
import { assertProductionTenant } from './production-policy.mjs';
import { parseRunnerArgs } from './runner-args.mjs';

const rawArgs = process.argv.slice(2);
const { environment: selectedEnvironment } = parseRunnerArgs(
  rawArgs,
  process.env.E2E_ENV || 'local'
);
const environment = resolveEnvironment(selectedEnvironment);

const currentFilePath = fileURLToPath(import.meta.url);
const e2eRoot = path.resolve(path.dirname(currentFilePath), '..');
const environmentPaths = getEnvironmentPaths(environment);
const authDir = path.resolve(e2eRoot, environmentPaths.authDir);
const postmanCookieFile = path.resolve(e2eRoot, environmentPaths.postmanCookieFile);
const authStateFileForIndex = (index) =>
  path.resolve(e2eRoot, environmentPaths.authStateFile(index));

const target = resolveE2EConfig(environment);
await assertLocalProxyTarget(target);
const resolvedEnvironment = target.env;

function envValue(name) {
  return resolvedEnvironment[name];
}

function optional(names) {
  for (const name of names) {
    const value = envValue(name)?.trim();
    if (value) return value;
  }
  return '';
}

async function launchNormalChrome() {
  const candidates = [
    path.join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ];
  const executable = candidates.find((candidate) => fs.existsSync(candidate));
  if (!executable) {
    throw new Error('[auth-setup] Google Chrome was not found. Set E2E_AUTH_CDP_URL manually.');
  }

  const port = 9222;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'my-pos-store-e2e-chrome-'));
  const chrome = spawn(
    executable,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
    { detached: true, stdio: 'ignore', windowsHide: false }
  );
  chrome.unref();

  const cdpUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${cdpUrl}/json/version`);
      if (response.ok) return cdpUrl;
    } catch {
      // Chrome is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('[auth-setup] Chrome did not expose the local debugging endpoint.');
}

const baseUrl = target.baseUrl;
const appOrigin = new URL(baseUrl).origin;

/**
 * One cashier per Playwright worker. Shifts are scoped per user, so distinct users keep their own
 * till instead of fighting over a single one — while still sharing tenant-wide stock on purpose.
 * Slot 0 keeps the original TEST_USERNAME vars; extra slots use the _2, _3, ... suffixes.
 */
function resolveTestUsers() {
  const users = [];
  const first = {
    username: optional(['TEST_USERNAME', 'E2E_USERNAME']),
    password: optional(['TEST_PASSWORD', 'E2E_PASSWORD']),
  };
  if (first.username && first.password) users.push(first);

  for (let suffix = 2; ; suffix += 1) {
    const username = optional([`TEST_USERNAME_${suffix}`, `E2E_USERNAME_${suffix}`]);
    const password = optional([`TEST_PASSWORD_${suffix}`, `E2E_PASSWORD_${suffix}`]);
    if (!username || !password) break;
    users.push({ username, password });
  }

  return users;
}

const testUsers = resolveTestUsers();
const tenantId = target.tenantId;
const authHeadless = optional(['E2E_AUTH_HEADLESS']).toLowerCase() === 'true';
let cdpUrl = optional(['E2E_AUTH_CDP_URL']);
let closeConnectedBrowser = false;
if (environment === 'prod') {
  assertProductionTenant({ ...resolvedEnvironment, TEST_TENANT_ID: tenantId });
}
if (
  !cdpUrl &&
  ['dev', 'prod', 'local'].includes(environment) &&
  optional(['E2E_AUTH_NORMAL_CHROME']).toLowerCase() !== 'false'
) {
  cdpUrl = await launchNormalChrome();
  closeConnectedBrowser = true;
  console.log(
    `[auth-setup] Opened an isolated normal Chrome profile for the ${environment} login.`
  );
}
const manualAuth = Boolean(cdpUrl);

if (!manualAuth && !testUsers.length) {
  console.log('[auth-setup] Skipped: missing TEST_USERNAME/TEST_PASSWORD credentials.');
  process.exit(0);
}

if (!testUsers.length) {
  throw new Error(
    '[auth-setup] No test users configured. Set at least TEST_USERNAME/TEST_PASSWORD.'
  );
}

fs.mkdirSync(authDir, { recursive: true });
clearEnvironmentAuthState(environment, e2eRoot);

let browser;
let context;
let ownsBrowser = false;

if (cdpUrl) {
  browser = await chromium.connectOverCDP(cdpUrl);
  context = browser.contexts()[0];
  if (!context) {
    throw new Error('[auth-setup] Connected Chrome has no browser context.');
  }
  console.log('[auth-setup] Connected to the existing browser through CDP.');
} else {
  browser = await chromium.launch({ headless: authHeadless });
  context = await browser.newContext({
    locale: 'es',
    timezoneId: 'America/Managua',
    extraHTTPHeaders: {
      'Accept-Language': 'es',
    },
  });
  ownsBrowser = true;
}

const page = context.pages()[0] ?? (await context.newPage());

/** Drops any previous session so the next cashier starts from a clean login. */
async function resetSession() {
  await context.clearCookies();
  await page.goto(`${baseUrl}/login?lng=es`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
}

async function captureSession(user, index) {
  const label = `[auth-setup] (${index + 1}/${testUsers.length}) ${user.username}`;
  await resetSession();

  await page.locator('input[name="username"]').fill(user.username);
  await page.locator('input[name="password"]').fill(user.password);

  if (manualAuth) {
    console.log(
      `${label}: credentials filled. Complete Turnstile if prompted; login submits automatically.`
    );
  } else {
    console.log(
      `${label}: complete the Turnstile challenge if shown; submit happens automatically.`
    );
  }
  await submitLoginWhenReady(page);

  await page.waitForURL((url) => !/\/login(?:$|[?#])/i.test(url.pathname + url.search + url.hash), {
    timeout: 180_000,
  });

  const target = authStateFileForIndex(index);

  // Explicitly pin the active tenant so tests are deterministic even when the user has multiple tenants.
  if (tenantId) {
    let pinnedState;
    try {
      pinnedState = pinActiveTenant(await context.storageState(), appOrigin, tenantId);
    } catch (error) {
      console.error(
        `${label}: FATAL: ${error.message} Verify the user has been granted access to this tenant.`
      );
      process.exit(1);
    }

    const verifiedState = await verifyPinnedTenant(pinnedState);
    const { activeTenantId } = readStoredTenants(verifiedState, appOrigin);
    if (activeTenantId !== tenantId) {
      console.error(
        `${label}: FATAL: the app switched the active tenant to "${activeTenantId}" ` +
          `instead of TEST_TENANT_ID "${tenantId}".`
      );
      process.exit(1);
    }

    fs.writeFileSync(target, JSON.stringify(verifiedState, null, 2));
    console.log(`${label}: pinned activeTenantId → ${tenantId}`);
  } else {
    console.warn(
      `${label}: TEST_TENANT_ID not set — active tenant will be whatever the app auto-selects.`
    );
    await context.storageState({ path: target });
  }

  console.log(`${label}: saved storage state to ${target}`);
}

/** Loads the pinned state in a fresh context, as tests will, and returns what the app persisted. */
async function verifyPinnedTenant(pinnedState) {
  const verificationContext = await browser.newContext({
    storageState: pinnedState,
    locale: 'es',
    timezoneId: 'America/Managua',
  });
  try {
    const verificationPage = await verificationContext.newPage();
    await verificationPage.goto(baseUrl, { waitUntil: 'load', timeout: 60_000 });
    await verificationPage.waitForTimeout(2_000);
    return await verificationContext.storageState();
  } finally {
    await verificationContext.close();
  }
}

try {
  for (const [index, user] of testUsers.entries()) {
    await captureSession(user, index);
  }

  // Postman reuses the first cashier's cookies; the browser currently holds the last user's session.
  const firstState = JSON.parse(fs.readFileSync(authStateFileForIndex(0), 'utf8'));
  const authCookies = (firstState.cookies ?? []).filter((cookie) =>
    ['access_token', 'refresh_token'].includes(cookie.name)
  );
  fs.mkdirSync(path.dirname(postmanCookieFile), { recursive: true });
  fs.writeFileSync(
    postmanCookieFile,
    `${JSON.stringify({ generatedAt: new Date().toISOString(), baseUrl, cookies: authCookies }, null, 2)}\n`,
    { mode: 0o600 }
  );
  console.log(`[auth-setup] Saved Postman cookies to ${postmanCookieFile}`);
} finally {
  await closeOwnedAuthBrowser({
    browser,
    context,
    ownsBrowser,
    ownsConnectedBrowser: closeConnectedBrowser,
  });
}
