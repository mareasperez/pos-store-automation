import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { getEnvironmentPaths } from '../utils/environment-paths.mjs';
import { assertLocalProxyTarget } from '../utils/proxy-target.mjs';

const script = fileURLToPath(new URL('./create-auth-state.mjs', import.meta.url));
const source = fs
  .readFileSync(script, 'utf8')
  .replaceAll(
    'import.meta.url',
    JSON.stringify(new URL('./create-auth-state.mjs', import.meta.url).href)
  );
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
const matchingProof = {
  proxyContext: '/api',
  hasRewrite: false,
  target: {
    protocol: 'http:',
    hostname: '127.0.0.1',
    port: '8081',
    pathname: '/',
    hasCredentials: false,
    hasQuery: false,
    hasHash: false,
  },
};

async function runAuthSetup(
  environment,
  proof,
  {
    browserMode = 'automatic',
    loginConfig = { ok: true, json: async () => ({ captchaRequired: false }) },
    credentials = true,
    headlessSetting = '',
  } = {}
) {
  const calls = [];
  const target = {
    environment,
    baseUrl: 'http://localhost:5179',
    apiUrl: 'http://localhost:8081',
    apiRoot: 'http://localhost:8081/api',
    tenantId: '',
    env: {
      get TEST_USERNAME() {
        calls.push('credentials');
        return credentials ? 'dummy' : '';
      },
      get TEST_PASSWORD() {
        calls.push('credentials');
        return credentials ? 'dummy' : '';
      },
      E2E_AUTH_HEADLESS:
        headlessSetting ||
        (browserMode === 'headless' ? 'true' : browserMode === 'headed' ? 'false' : ''),
      E2E_AUTH_CDP_URL: browserMode === 'cdp' ? 'http://localhost:9222' : '',
    },
  };
  const modules = {
    'node:fs': {
      mkdirSync() {
        calls.push('mkdir');
      },
      existsSync() {
        return true;
      },
      mkdtempSync() {
        calls.push('profile');
        return 'dummy-profile';
      },
    },
    'node:path': path,
    'node:child_process': {
      spawn() {
        calls.push('spawn');
        throw new Error('stopped before browser launch');
      },
    },
    'node:os': { tmpdir: () => 'dummy-parent' },
    'node:url': { fileURLToPath },
    '@playwright/test': {
      chromium: {
        async launch(options) {
          calls.push(['launch', options]);
          throw new Error('stopped before browser launch');
        },
        async connectOverCDP() {
          calls.push('connect');
          throw new Error('stopped before browser launch');
        },
      },
    },
    './auth-login.mjs': {},
    './auth-tenant-pin.mjs': {},
    '../utils/environment.mjs': {
      resolveEnvironment: (value) => value,
      resolveE2EConfig: () => target,
    },
    '../utils/environment-paths.mjs': {
      getEnvironmentPaths,
      clearEnvironmentAuthState() {
        calls.push('cleanup');
      },
    },
    '../utils/proxy-target.mjs': {
      async assertLocalProxyTarget(config) {
        calls.push(['preflight', config]);
        return assertLocalProxyTarget(config, async (url, options) => {
          calls.push(['fetch', url, options]);
          if (proof instanceof Error) throw proof;
          return proof;
        });
      },
    },
    './production-policy.mjs': {},
    './runner-args.mjs': { parseRunnerArgs: () => ({ environment }) },
  };
  const context = {
    exports: {},
    require(name) {
      if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`);
      return modules[name];
    },
    process: {
      argv: [],
      env: {},
      exit(code) {
        throw Object.assign(new Error(`process.exit(${code})`), { exitCode: code });
      },
    },
    async fetch(url, options) {
      calls.push(['login-config', url, options]);
      if (loginConfig instanceof Error) throw loginConfig;
      return loginConfig;
    },
    console,
    URL,
    AbortSignal: {
      timeout(milliseconds) {
        calls.push(['timeout', milliseconds]);
        return { aborted: false };
      },
    },
    setTimeout,
  };
  try {
    await vm.runInNewContext(`(async () => { ${compiled}\n})()`, context, { filename: script });
    throw new Error('setup unexpectedly completed');
  } catch (error) {
    return { calls, error, target };
  }
}

test('auth setup rejects unsafe local proxy proof before cleanup and browser launch', async () => {
  for (const mode of ['automatic', 'headless', 'cdp']) {
    for (const proof of [
      new Error('unreachable'),
      { ok: false },
      { ok: true, json: async () => null },
      {
        ok: true,
        json: async () => ({
          ...matchingProof,
          target: { ...matchingProof.target, hostname: 'remote.invalid' },
        }),
      },
      {
        ok: true,
        json: async () => ({ ...matchingProof, target: { ...matchingProof.target, port: '8082' } }),
      },
    ]) {
      const { calls, error } = await runAuthSetup('local', proof, { browserMode: mode });
      assert.match(error.message, /local Vite API proxy target/i);
      assert.deepEqual(
        calls.map((entry) => (Array.isArray(entry) ? entry[0] : entry)),
        ['preflight', 'fetch']
      );
    }
  }
});

test('auth setup uses resolved target and login config before cleanup and launch', async () => {
  for (const environment of ['local', 'dev']) {
    const { calls, error, target } = await runAuthSetup(environment, {
      ok: true,
      json: async () => matchingProof,
    });
    assert.equal(error.message, 'stopped before browser launch');
    assert.equal(calls[0][0], 'preflight');
    assert.equal(calls[0][1], target);
    const configCall = calls.find((entry) => Array.isArray(entry) && entry[0] === 'login-config');
    assert.equal(configCall[1], 'http://localhost:8081/api/auth/login-config');
    assert.equal(configCall[2].method, 'GET');
    assert.equal(configCall[2].credentials, 'omit');
    assert.deepEqual(configCall[2].signal, { aborted: false });
    assert.ok(
      calls.some((entry) => Array.isArray(entry) && entry[0] === 'timeout' && entry[1] === 10_000)
    );
    const launchCall = calls.find((entry) => Array.isArray(entry) && entry[0] === 'launch');
    assert.equal(launchCall[1].headless, true);
    if (environment === 'local') {
      assert.equal(calls[1][1], 'http://localhost:5179/__e2e/proxy-target');
      assert.equal(calls[1][2].credentials, 'omit');
    }
    assert.deepEqual(
      calls.map((entry) => (Array.isArray(entry) ? entry[0] : entry)),
      environment === 'local'
        ? [
            'preflight',
            'fetch',
            'credentials',
            'credentials',
            'timeout',
            'login-config',
            'mkdir',
            'cleanup',
            'launch',
          ]
        : [
            'preflight',
            'credentials',
            'credentials',
            'timeout',
            'login-config',
            'mkdir',
            'cleanup',
            'launch',
          ]
    );
  }
});

test('auth setup skips before login-config and browser startup when credentials are missing', async () => {
  const { calls, error } = await runAuthSetup('dev', null, { credentials: false });

  assert.equal(error.message, 'process.exit(0)');
  assert.ok(!calls.some((entry) => Array.isArray(entry) && entry[0] === 'login-config'));
  assert.ok(!calls.some((entry) => entry === 'cleanup' || entry === 'spawn'));
  assert.ok(!calls.some((entry) => Array.isArray(entry) && entry[0] === 'launch'));
});

test('auth setup launches normal Chrome when CAPTCHA is required', async () => {
  const { calls, error } = await runAuthSetup('dev', null, {
    browserMode: 'headless',
    loginConfig: { ok: true, json: async () => ({ captchaRequired: true }) },
  });

  assert.equal(error.message, 'stopped before browser launch');
  assert.ok(calls.some((entry) => entry === 'spawn'));
  assert.ok(!calls.some((entry) => Array.isArray(entry) && entry[0] === 'launch'));
});

test('auth setup keeps an explicit CDP browser when CAPTCHA is required', async () => {
  const { calls, error } = await runAuthSetup('dev', null, {
    browserMode: 'cdp',
    loginConfig: { ok: true, json: async () => ({ captchaRequired: true }) },
  });

  assert.equal(error.message, 'stopped before browser launch');
  assert.ok(calls.some((entry) => entry === 'connect'));
  assert.ok(!calls.some((entry) => entry === 'spawn'));
  assert.ok(!calls.some((entry) => Array.isArray(entry) && entry[0] === 'launch'));
});

test('auth setup honors an explicit Playwright headed override when CAPTCHA is disabled', async () => {
  const { calls, error } = await runAuthSetup('dev', null, { browserMode: 'headed' });

  assert.equal(error.message, 'stopped before browser launch');
  const launchCall = calls.find((entry) => Array.isArray(entry) && entry[0] === 'launch');
  assert.equal(launchCall[1].headless, false);
  assert.ok(!calls.some((entry) => entry === 'spawn'));
});

test('auth setup fails explicitly for unavailable, unsuccessful, malformed, or incomplete login config', async () => {
  const cases = [
    {
      response: new Error('connection refused'),
      message: /could not fetch GET \/auth\/login-config/i,
    },
    { response: { ok: false, status: 503 }, message: /failed with HTTP 503/i },
    {
      response: {
        ok: true,
        json: async () => {
          throw new SyntaxError('invalid JSON');
        },
      },
      message: /returned malformed JSON/i,
    },
    { response: { ok: true, json: async () => ({}) }, message: /boolean captchaRequired/i },
    {
      response: { ok: true, json: async () => ({ captchaRequired: 'false' }) },
      message: /boolean captchaRequired/i,
    },
  ];

  for (const { response, message } of cases) {
    const { calls, error } = await runAuthSetup('dev', null, { loginConfig: response });
    assert.match(error.message, message);
    assert.deepEqual(
      calls.map((entry) => (Array.isArray(entry) ? entry[0] : entry)),
      ['preflight', 'credentials', 'credentials', 'timeout', 'login-config']
    );
  }
});

test('auth setup rejects an invalid headless override', async () => {
  const { calls, error } = await runAuthSetup('dev', null, {
    headlessSetting: 'yes',
  });

  assert.match(error.message, /E2E_AUTH_HEADLESS must be true or false/i);
  assert.ok(!calls.some((entry) => entry === 'cleanup' || entry === 'spawn'));
  assert.ok(!calls.some((entry) => Array.isArray(entry) && entry[0] === 'launch'));
});
