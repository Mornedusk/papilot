import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  connectConfigPath,
  DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
  DEFAULT_PROD_OAUTH_CLIENT_ID,
  DEFAULT_PROD_RELAY_URL,
  isHeadlessEnvironment,
  readConnectPublicConfig,
  readEnvWithFilesAndData,
  readPersistedConnectConfig,
  resolveConnectConfigForCli,
  writePersistedConnectConfig,
} from '../src/server/connect/config.ts';
import { runConnectCli } from '../src/server/connect/cli.ts';
import { acquireConnectOwnershipLock } from '../src/server/connect/lock.ts';
import { normalizeRelayKey, readPendingUnlinksStrict, upsertPendingUnlink } from '../src/server/connect/pending-unlink.ts';
import { ConnectService } from '../src/server/connect/service.ts';
import { Store } from '../src/server/store.ts';
import { pickerCommands } from '../src/server/folder-picker.ts';
import { serviceEnvironment } from '../src/server/service-environment.ts';
import {
  parseSystemdEnvFile,
  parseSystemdUnit,
  renderSystemdEnvFile,
  renderSystemdUnit,
  SYSTEMD_UNIT_NAME,
  systemdEnvFilePath,
  systemdUnitPath,
} from '../src/server/service-systemd.ts';
import { restartRelease } from '../src/server/update-worker.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeJwt(sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub, iat: Math.floor(Date.now() / 1000) })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function makeMockCloudAndRelay(options?: {
  pollSequence?: Array<{ status: number; body: Record<string, unknown> }>;
  user?: { sub: string; name: string; email: string };
  tunnelUrl?: string;
}) {
  const { publicKey } = generateKeyPairSync('ed25519');
  const cloudMintPublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const user = options?.user ?? { sub: 'user_headless_1', name: 'Ada Lovelace', email: 'ada@example.com' };
  const tunnelUrl = options?.tunnelUrl ?? 'https://relay-123456789012.papilot.app';
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  const polls = [...(options?.pollSequence ?? [
    { status: 400, body: { error: 'authorization_pending' } },
    { status: 400, body: { error: 'slow_down' } },
    { status: 200, body: { access_token: makeFakeJwt(user.sub), refresh_token: 'rt_1', expires_in: 3600 } },
  ])];
  let linkedDescriptorLabel: string | null = null;

  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ method, url, body });

    if (url.endsWith('/oauth/device_authorization') && method === 'POST') {
      return new Response(JSON.stringify({
        device_code: 'dev_code_123',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://clerk.papilot.ai/device',
        verification_uri_complete: 'https://clerk.papilot.ai/device?user_code=ABCD-EFGH',
        expires_in: 600,
        interval: 2,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (url.endsWith('/oauth/token') && method === 'POST') {
      const next = polls.shift() ?? { status: 400, body: { error: 'expired_token' } };
      return new Response(JSON.stringify(next.body), {
        status: next.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/oauth/userinfo') && method === 'GET') {
      return new Response(JSON.stringify(user), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/oauth/token/revoke') && method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/v1/client/environment-link-challenges') && method === 'POST') {
      return new Response(JSON.stringify({
        challenge: makeFakeJwt('challenge'),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (url.endsWith('/v1/client/environment-links') && method === 'POST') {
      const parsed = body ? JSON.parse(body) as { proof?: string } : {};
      const proofParts = (parsed.proof || '').split('.');
      if (proofParts.length === 3) {
        const claims = JSON.parse(Buffer.from(proofParts[1]!, 'base64url').toString('utf8')) as {
          environmentId?: string;
          descriptor?: { label?: string };
        };
        linkedDescriptorLabel = claims.descriptor?.label ?? null;
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: user.sub,
          environmentId: claims.environmentId || 'env_test',
          endpoint: {
            httpBaseUrl: tunnelUrl,
            wsBaseUrl: tunnelUrl.replace(/^https:/, 'wss:'),
            providerKind: 'cloudflare_tunnel',
          },
          endpointRuntime: {
            providerKind: 'cloudflare_tunnel',
            tunnelId: 'tun_test_1',
            tunnelName: 'papilot-test',
            connectorToken: 'eyJ0dW5uZWwiOiJ0ZXN0In0=',
            hostname: new URL(tunnelUrl).hostname,
          },
          relayIssuer: DEFAULT_PROD_RELAY_URL,
          environmentCredential: 'env_cred_1',
          cloudMintPublicKey,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ message: 'Missing proof' }), { status: 400 });
    }

    if (url.includes('/v1/client/environment-links/') && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/tunnel/recovery')) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: `Unexpected request: ${method} ${url}` }), { status: 500 });
  };

  return { fetcher, calls, getLinkedLabel: () => linkedDescriptorLabel, tunnelUrl };
}

test('persisted Connect config honors precedence, production defaults, and explicit opt-out', t => {
  const root = makeTempDir('papilot-headless-root-');
  const dataDir = makeTempDir('papilot-headless-data-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Defaults to production Clerk + Relay out of the box so local & desktop UI never need .env setup.
  const prodDefault = readConnectPublicConfig({});
  assert.equal(prodDefault.enabled, true);
  assert.equal(prodDefault.clerkPublishableKey, DEFAULT_PROD_CLERK_PUBLISHABLE_KEY);
  assert.equal(prodDefault.clerkOAuthClientId, DEFAULT_PROD_OAUTH_CLIENT_ID);
  assert.equal(prodDefault.relayUrl, DEFAULT_PROD_RELAY_URL);
  assert.equal(readPersistedConnectConfig(dataDir), null);
  assert.equal(resolveConnectConfigForCli(root, dataDir, {}).config.enabled, true);

  // Explicit opt-out flags disable Connect cleanly.
  assert.equal(readConnectPublicConfig({ PAPILOT_CONNECT_DISABLED: '1' }).enabled, false);
  assert.equal(readConnectPublicConfig({ PAPILOT_CONNECT_ENABLED: '0' }).enabled, false);
  assert.equal(resolveConnectConfigForCli(root, dataDir, { PAPILOT_CONNECT_DISABLED: '1' }, { allowDefaultProd: true }).config.enabled, false);

  // Explicit CLI resolution also returns default production Clerk + Relay config.
  const prod = resolveConnectConfigForCli(root, dataDir, {}, { allowDefaultProd: true });
  assert.equal(prod.config.enabled, true);
  assert.equal(prod.config.clerkPublishableKey, DEFAULT_PROD_CLERK_PUBLISHABLE_KEY);
  assert.equal(prod.config.clerkOAuthClientId, DEFAULT_PROD_OAUTH_CLIENT_ID);
  assert.equal(prod.config.relayUrl, DEFAULT_PROD_RELAY_URL);

  // Persisted config enables Connect when reading env+files+data.
  writePersistedConnectConfig(dataDir, {
    enabled: true,
    label: 'gpu-node-1',
    relayUrl: 'https://relay-persisted.example.com',
  });
  const fromPersisted = readEnvWithFilesAndData(root, dataDir, {});
  assert.equal(fromPersisted.PAPILOT_CONNECT_LABEL, 'gpu-node-1');
  assert.equal(fromPersisted.PAPILOT_RELAY_URL, 'https://relay-persisted.example.com');
  assert.equal(fromPersisted.PAPILOT_CLERK_PUBLISHABLE_KEY, DEFAULT_PROD_CLERK_PUBLISHABLE_KEY);

  // .env overrides persisted config, .env.local overrides .env, process.env overrides all.
  fs.writeFileSync(path.join(root, '.env'), 'PAPILOT_CONNECT_LABEL=from-dotenv\nPAPILOT_RELAY_URL=https://relay-dotenv.example.com\n');
  const fromDotEnv = readEnvWithFilesAndData(root, dataDir, {});
  assert.equal(fromDotEnv.PAPILOT_CONNECT_LABEL, 'from-dotenv');
  assert.equal(fromDotEnv.PAPILOT_RELAY_URL, 'https://relay-dotenv.example.com');

  fs.writeFileSync(path.join(root, '.env.local'), 'PAPILOT_CONNECT_LABEL=from-dotenv-local\n');
  const fromDotEnvLocal = readEnvWithFilesAndData(root, dataDir, {});
  assert.equal(fromDotEnvLocal.PAPILOT_CONNECT_LABEL, 'from-dotenv-local');

  const fromProcessEnv = readEnvWithFilesAndData(root, dataDir, { PAPILOT_CONNECT_LABEL: 'from-process-env' });
  assert.equal(fromProcessEnv.PAPILOT_CONNECT_LABEL, 'from-process-env');

  // Explicit staging publishable key must not inherit persisted prod relayUrl/OAuth client ID.
  fs.rmSync(path.join(root, '.env'), { force: true });
  fs.rmSync(path.join(root, '.env.local'), { force: true });
  writePersistedConnectConfig(dataDir, {
    enabled: true,
    clerkPublishableKey: DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
    relayUrl: DEFAULT_PROD_RELAY_URL,
    clerkOAuthClientId: DEFAULT_PROD_OAUTH_CLIENT_ID,
  });
  const stagingKey = 'pk_test_' + Buffer.from('staging.clerk.accounts.dev$').toString('base64');
  const stagingResolved = resolveConnectConfigForCli(root, dataDir, { PAPILOT_CLERK_PUBLISHABLE_KEY: stagingKey }, { allowDefaultProd: true });
  assert.equal(stagingResolved.config.enabled, true);
  assert.equal(stagingResolved.config.relayUrl, 'https://relay-staging.papilot.ai');
  assert.equal(stagingResolved.config.clerkOAuthClientId, '');

  // Explicit malformed publishable key must NOT silently fall back to prod defaults.
  const invalidResolved = resolveConnectConfigForCli(root, dataDir, { PAPILOT_CLERK_PUBLISHABLE_KEY: 'not-a-valid-key' }, { allowDefaultProd: true });
  assert.equal(invalidResolved.config.enabled, false);
});

test('isHeadlessEnvironment and folder picker honor explicit headless flag and displayless Linux', () => {
  assert.equal(isHeadlessEnvironment({ PAPILOT_HEADLESS: '1' }, 'darwin'), true);
  assert.equal(isHeadlessEnvironment({ PAPILOT_HEADLESS: '0' }, 'linux'), false);
  assert.equal(isHeadlessEnvironment({ PAPILOT_DESKTOP: '1' }, 'linux'), false);
  assert.equal(isHeadlessEnvironment({}, 'linux'), true);
  assert.equal(isHeadlessEnvironment({ DISPLAY: ':0' }, 'linux'), false);
  assert.equal(isHeadlessEnvironment({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), false);
  assert.equal(isHeadlessEnvironment({}, 'darwin'), false);
  assert.equal(isHeadlessEnvironment({}, 'win32'), false);

  assert.deepEqual(pickerCommands('darwin', { PAPILOT_HEADLESS: '1' }, 'Pick', '/tmp'), []);
  assert.deepEqual(pickerCommands('win32', { PAPILOT_HEADLESS: '1' }, 'Pick', '/tmp'), []);
  assert.deepEqual(pickerCommands('linux', { DISPLAY: ':0', PAPILOT_HEADLESS: '1' }, 'Pick', '/tmp'), []);
});

test('papilot connect CLI end-to-end: login, status, link, unlink, logout', async t => {
  const root = makeTempDir('papilot-cli-root-');
  const dataDir = makeTempDir('papilot-cli-data-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const mock = makeMockCloudAndRelay();
  const sleptMs: number[] = [];
  let cloudflaredInstalled = false;
  let serverRunning = false;

  const baseDeps = () => ({
    root,
    dataDir,
    port: 7274,
    version: '0.16.0',
    env: {},
    platform: 'linux' as NodeJS.Platform,
    fetcher: mock.fetcher,
    sleep: async (ms: number) => { sleptMs.push(ms); },
    resolveCloudflared: () => cloudflaredInstalled
      ? { available: true as const, executablePath: path.join(dataDir, 'connect/bin/cloudflared'), source: 'managed' as const, version: '2026.10.4' }
      : { available: false as const, supported: true, reason: 'cloudflared is not installed yet.' },
    installCloudflared: async () => {
      cloudflaredInstalled = true;
      return { available: true as const, executablePath: path.join(dataDir, 'connect/bin/cloudflared'), source: 'managed' as const, version: '2026.10.4' };
    },
    checkServerRunning: async () => serverRunning,
  });

  // 1. Initial status defaults to production Connect config, signed out, and strictly read-only (does not create identity.json).
  {
    const out: string[] = [];
    const code = await runConnectCli(['status', '--json'], { ...baseDeps(), stdout: l => out.push(l), stderr: () => {} });
    assert.equal(code, 0);
    const json = JSON.parse(out.join('\n')) as Record<string, unknown>;
    assert.equal(json.enabled, true);
    assert.equal(json.relayUrl, DEFAULT_PROD_RELAY_URL);
    assert.equal(json.signedIn, false);
    assert.equal(json.linked, false);
    assert.equal(json.environmentId, null);
    assert.equal(json.identityStatus, 'missing');
    assert.equal(fs.existsSync(path.join(dataDir, 'connect', 'identity.json')), false);
  }

  // 2. Login runs device flow (respecting slow_down), persists config, installs cloudflared, and links.
  {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runConnectCli(['login', '--label', 'lab-gpu-1'], {
      ...baseDeps(),
      stdout: l => out.push(l),
      stderr: l => err.push(l),
    });
    assert.equal(code, 0, err.join('\n'));
    assert.deepEqual(sleptMs, [2000, 2000, 7000], 'Should respect initial interval and slow_down (+5s)');
    assert.equal(cloudflaredInstalled, true);
    assert.equal(mock.getLinkedLabel(), 'lab-gpu-1');
    const output = out.join('\n');
    assert.match(output, /ABCD-EFGH/);
    assert.match(output, /Signed in as Ada Lovelace <ada@example\.com>/);
    assert.match(output, /Linked "lab-gpu-1"/);
    assert.match(output, /https:\/\/relay-123456789012\.papilot\.app/);
    assert.match(output, /papilot --headless/);
    assert.match(output, /papilot service install/);
    const persisted = readPersistedConnectConfig(dataDir);
    assert.equal(persisted?.enabled, true);
    assert.equal(persisted?.label, 'lab-gpu-1');
  }

  // 3. Status reflects enabled, signed-in, linked, cloudflared, and running server;
  //    mutating commands refuse to run while the matching server is active.
  {
    serverRunning = true;
    const out: string[] = [];
    const code = await runConnectCli(['status', '--json'], { ...baseDeps(), stdout: l => out.push(l), stderr: () => {} });
    assert.equal(code, 0);
    const json = JSON.parse(out.join('\n')) as {
      enabled: boolean;
      signedIn: boolean;
      linked: boolean;
      label: string;
      tunnelUrl: string;
      localServer: { running: boolean; port: number };
    };
    assert.equal(json.enabled, true);
    assert.equal(json.signedIn, true);
    assert.equal(json.linked, true);
    assert.equal(json.label, 'lab-gpu-1');
    assert.equal(json.tunnelUrl, mock.tunnelUrl);
    assert.equal(json.localServer.running, true);

    for (const mutCmd of [['link'], ['unlink'], ['logout'], ['login']]) {
      const err: string[] = [];
      const blocked = await runConnectCli(mutCmd, { ...baseDeps(), stdout: () => {}, stderr: l => err.push(l) });
      assert.equal(blocked, 1, `Expected ${mutCmd[0]} to be refused while server is running`);
      assert.match(err.join('\n'), /currently running for this data folder/i);
    }
    serverRunning = false;
  }

  // 4. Once stopped, re-link with a new label updates persisted config and prints next steps.
  {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runConnectCli(['link', '--label', 'lab-gpu-2'], {
      ...baseDeps(),
      stdout: l => out.push(l),
      stderr: l => err.push(l),
    });
    assert.equal(code, 0, err.join('\n'));
    assert.equal(mock.getLinkedLabel(), 'lab-gpu-2');
    assert.equal(readPersistedConnectConfig(dataDir)?.label, 'lab-gpu-2');
    assert.match(out.join('\n'), /papilot --headless/);
  }

  // 5. Unlink removes link on Relay and locally while keeping the OAuth sign-in.
  {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runConnectCli(['unlink'], { ...baseDeps(), stdout: l => out.push(l), stderr: l => err.push(l) });
    assert.equal(code, 0, err.join('\n'));
    assert.ok(mock.calls.some(c => c.method === 'DELETE' && c.url.includes('/v1/client/environment-links/')));
    assert.match(out.join('\n'), /Unlinked this computer/);

    const statusOut: string[] = [];
    await runConnectCli(['status', '--json'], { ...baseDeps(), stdout: l => statusOut.push(l), stderr: () => {} });
    const json = JSON.parse(statusOut.join('\n')) as { signedIn: boolean; linked: boolean };
    assert.equal(json.signedIn, true);
    assert.equal(json.linked, false);
  }

  // 6. Logout revokes OAuth token and clears local session.
  {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runConnectCli(['logout'], { ...baseDeps(), stdout: l => out.push(l), stderr: l => err.push(l) });
    assert.equal(code, 0, err.join('\n'));
    assert.ok(mock.calls.some(c => c.method === 'POST' && c.url.endsWith('/oauth/token/revoke')));

    const statusOut: string[] = [];
    await runConnectCli(['status', '--json'], { ...baseDeps(), stdout: l => statusOut.push(l), stderr: () => {} });
    const json = JSON.parse(statusOut.join('\n')) as { enabled: boolean; signedIn: boolean; linked: boolean };
    assert.equal(json.enabled, true, 'Connect remains available via production defaults after logout');
    assert.equal(json.signedIn, false);
    assert.equal(json.linked, false);
    assert.equal(readPersistedConnectConfig(dataDir)?.enabled, false, 'logout clears persisted custom opt-in flag');
    assert.equal(readPersistedConnectConfig(dataDir)?.label, 'lab-gpu-2', 'logout preserves computer label');
  }
});

test('papilot connect login handles --no-link, denied, and abort without leaking config', async t => {
  const root = makeTempDir('papilot-cli-edge-root-');
  const dataDir = makeTempDir('papilot-cli-edge-data-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Denied login exits 1 and does not write config.json.
  {
    const mock = makeMockCloudAndRelay({
      pollSequence: [{ status: 400, body: { error: 'access_denied' } }],
    });
    const err: string[] = [];
    const code = await runConnectCli(['login'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => {},
      stdout: () => {},
      stderr: l => err.push(l),
    });
    assert.equal(code, 1);
    assert.equal(fs.existsSync(connectConfigPath(dataDir)), false);
    assert.match(err.join('\n'), /cancelled/i);
  }

  // Aborted login exits 130 and does not write config.json.
  {
    const mock = makeMockCloudAndRelay({
      pollSequence: [{ status: 400, body: { error: 'authorization_pending' } }],
    });
    const ac = new AbortController();
    const code = await runConnectCli(['login'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      signal: ac.signal,
      sleep: async (_ms, signal) => {
        ac.abort();
        return !signal?.aborted;
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 130);
    assert.equal(fs.existsSync(connectConfigPath(dataDir)), false);
  }

  // --no-link signs in without calling Relay link or installing cloudflared.
  {
    const mock = makeMockCloudAndRelay({
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_nolink'), refresh_token: 'rt_2', expires_in: 3600 } }],
    });
    let installCalled = false;
    const out: string[] = [];
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => {},
      installCloudflared: async () => {
        installCalled = true;
        return { available: false, supported: true, reason: 'unexpected' };
      },
      stdout: l => out.push(l),
      stderr: () => {},
    });
    assert.equal(code, 0);
    assert.equal(installCalled, false);
    assert.equal(mock.calls.some(c => c.url.includes('/environment-links')), false);
    assert.equal(readPersistedConnectConfig(dataDir)?.enabled, true);
    assert.match(out.join('\n'), /Skipped linking/);
  }

  // Flag value validation rejects missing or flag-like values (including -h), while --label=-h stays valid.
  {
    const err: string[] = [];
    assert.equal(await runConnectCli(['login', '--label', '--no-link'], { root, dataDir, env: {}, stdout: () => {}, stderr: l => err.push(l) }), 1);
    assert.match(err.join('\n'), /--label requires/);

    const errShort: string[] = [];
    assert.equal(await runConnectCli(['login', '--label', '-h', '--no-link'], { root, dataDir, env: {}, stdout: () => {}, stderr: l => errShort.push(l) }), 1);
    assert.match(errShort.join('\n'), /--label requires/);

    const errInvalid: string[] = [];
    assert.equal(await runConnectCli(['login'], {
      root,
      dataDir,
      env: { PAPILOT_CLERK_PUBLISHABLE_KEY: 'bad-key' },
      stdout: () => {},
      stderr: l => errInvalid.push(l),
    }), 1);
    assert.match(errInvalid.join('\n'), /configuration is invalid/i);

    const mock = makeMockCloudAndRelay({
      pollSequence: [
        { status: 503, body: { error: 'temporarily_unavailable' } },
        { status: 200, body: { access_token: makeFakeJwt('user_env_label'), refresh_token: 'rt_3', expires_in: 3600 } },
      ],
    });
    assert.equal(await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: { PAPILOT_CONNECT_LABEL: 'from-cli-flag' },
      fetcher: mock.fetcher,
      sleep: async () => true,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    assert.equal(readPersistedConnectConfig(dataDir)?.label, 'from-cli-flag');
  }
});

test('papilot connect CLI handles pre-abort, mid-profile abort, Relay 503 pending cleanup, and account switch failures', async t => {
  const root = makeTempDir('papilot-cli-astra-root-');
  const dataDir = makeTempDir('papilot-cli-astra-data-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Pre-aborted signal returns 130 before contacting Clerk.
  {
    const ac = new AbortController();
    ac.abort();
    let fetchCalled = false;
    const code = await runConnectCli(['login'], {
      root,
      dataDir,
      env: {},
      signal: ac.signal,
      fetcher: async () => { fetchCalled = true; return new Response('{}', { status: 500 }); },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 130);
    assert.equal(fetchCalled, false);
  }

  // 2. Abort during /oauth/userinfo cancels OAuth flow so oauth.json is NOT written.
  {
    const ac = new AbortController();
    const base = makeMockCloudAndRelay({
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_abort_mid'), refresh_token: 'rt_a', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      signal: ac.signal,
      sleep: async () => true,
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/oauth/userinfo')) ac.abort();
        return base.fetcher(input, init);
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 130);
    assert.equal(fs.existsSync(path.join(dataDir, 'connect', 'oauth.json')), false);
  }

  // 3. Link Account A, then switch to Account B with 503 on A's DELETE -> warns and records pendingRelayUnlink.
  const mockA = makeMockCloudAndRelay({
    user: { sub: 'user_A', name: 'User A', email: 'a@example.com' },
    pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_A'), refresh_token: 'rt_A', expires_in: 3600 } }],
  });
  const okCloudflared = () => ({ available: true as const, executablePath: '/usr/bin/cloudflared', source: 'path' as const, version: '2026.10.4' });
  assert.equal(await runConnectCli(['login', '--label', 'box-a'], {
    root,
    dataDir,
    env: {},
    fetcher: mockA.fetcher,
    sleep: async () => true,
    resolveCloudflared: okCloudflared,
    checkServerRunning: async () => false,
    stdout: () => {},
    stderr: () => {},
  }), 0);

  let deleteStatus = 503;
  const mockB = makeMockCloudAndRelay({
    user: { sub: 'user_B', name: 'User B', email: 'b@example.com' },
    pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_B'), refresh_token: 'rt_B', expires_in: 3600 } }],
  });
  const switchFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'DELETE' && url.includes('/v1/client/environment-links/')) {
      return new Response(JSON.stringify({ message: 'Relay unavailable' }), { status: deleteStatus });
    }
    return mockB.fetcher(input, init);
  };
  {
    const err: string[] = [];
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: switchFetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => err.push(l),
    });
    assert.equal(code, 0);
    assert.match(err.join('\n'), /HTTP 503/);

    const statusOut: string[] = [];
    await runConnectCli(['status', '--json'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => statusOut.push(l),
      stderr: () => {},
    });
    const st = JSON.parse(statusOut.join('\n')) as { pendingRelayUnlink: { cloudUserId: string } | null };
    assert.equal(st.pendingRelayUnlink?.cloudUserId, 'user_A');
  }

  // 4. Link Account B, then logout while Relay DELETE returns 503 -> opt-in disabled, pending cleanup recorded,
  //    and a second logout still warns instead of claiming clean completion.
  assert.equal(await runConnectCli(['link'], {
    root,
    dataDir,
    env: {},
    fetcher: switchFetcher,
    resolveCloudflared: okCloudflared,
    checkServerRunning: async () => false,
    stdout: () => {},
    stderr: () => {},
  }), 0);
  {
    const err: string[] = [];
    const code = await runConnectCli(['logout'], {
      root,
      dataDir,
      env: {},
      fetcher: switchFetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => err.push(l),
    });
    assert.equal(code, 1);
    assert.match(err.join('\n'), /Remote Relay cleanup did not complete/i);
    assert.equal(readPersistedConnectConfig(dataDir)?.enabled, false, 'logout must disable opt-in even when Relay DELETE fails');

    const err2: string[] = [];
    const code2 = await runConnectCli(['logout'], {
      root,
      dataDir,
      env: {},
      fetcher: switchFetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => err2.push(l),
    });
    assert.equal(code2, 1);
    assert.match(err2.join('\n'), /still pending/i);
  }

  // 5. Status never regenerates a malformed identity.json, and live server.json blocks mutations even if /api/health times out.
  {
    const roDir = makeTempDir('papilot-ro-status-');
    t.after(() => fs.rmSync(roDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(roDir, 'connect'), { recursive: true });
    fs.writeFileSync(path.join(roDir, 'connect', 'identity.json'), '{broken-json');
    const out: string[] = [];
    assert.equal(await runConnectCli(['status', '--json'], {
      root,
      dataDir: roDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => out.push(l),
      stderr: () => {},
    }), 0);
    const parsed = JSON.parse(out.join('\n')) as { identityStatus: string; environmentId: string | null };
    assert.equal(parsed.identityStatus, 'invalid');
    assert.equal(parsed.environmentId, null);
    assert.equal(fs.readFileSync(path.join(roDir, 'connect', 'identity.json'), 'utf8'), '{broken-json');

    // Active server holding the ownership lock blocks mutations even when /api/health times out.
    const serverLock = acquireConnectOwnershipLock(roDir, { kind: 'server', port: 7999 });
    assert.equal(serverLock.ok, true);
    const err: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir: roDir,
      env: {},
      fetcher: async () => { throw new Error('timed out'); },
      stdout: () => {},
      stderr: l => err.push(l),
    }), 1);
    assert.match(err.join('\n'), /currently running for this data folder/i);
    if (serverLock.ok) serverLock.lock.release();

    // A stale server.json with a reused live PID (without holding the lock or answering /api/health)
    // must NOT block CLI mutations.
    fs.writeFileSync(path.join(roDir, 'server.json'), JSON.stringify({ pid: process.pid, port: 7999, environmentId: null }));
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir: roDir,
      env: {},
      fetcher: async () => { throw new Error('ECONNREFUSED'); },
      stdout: () => {},
      stderr: () => {},
    }), 0);
  }

  // 6. Per-account pending Relay cleanup: unlinking B does NOT clear A's pending cleanup,
  //    and switching away from A without a usable token still records A's cleanup obligation.
  {
    const multiDir = makeTempDir('papilot-multi-pending-');
    t.after(() => fs.rmSync(multiDir, { recursive: true, force: true }));
    const aMock = makeMockCloudAndRelay({
      user: { sub: 'user_A2', name: 'A2', email: 'a2@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_A2'), refresh_token: 'rt_a2', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-a2'], {
      root,
      dataDir: multiDir,
      env: {},
      fetcher: aMock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    // Remove A2's oauth.json to simulate switching without any usable token for A2.
    fs.rmSync(path.join(multiDir, 'connect', 'oauth.json'));
    const bMock = makeMockCloudAndRelay({
      user: { sub: 'user_B2', name: 'B2', email: 'b2@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_B2'), refresh_token: 'rt_b2', expires_in: 3600 } }],
    });
    const warnErr: string[] = [];
    assert.equal(await runConnectCli(['login', '--label', 'box-b2'], {
      root,
      dataDir: multiDir,
      env: {},
      fetcher: bMock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => warnErr.push(l),
    }), 0);
    assert.match(warnErr.join('\n'), /no valid token was available/i);

    // Unlink B2 cleanly (HTTP 200): A2's pending cleanup MUST remain preserved!
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir: multiDir,
      env: {},
      fetcher: bMock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const statusOut: string[] = [];
    await runConnectCli(['status', '--json'], {
      root,
      dataDir: multiDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => statusOut.push(l),
      stderr: () => {},
    });
    const st = JSON.parse(statusOut.join('\n')) as { pendingRelayUnlinks: Array<{ cloudUserId: string }> };
    assert.deepEqual(st.pendingRelayUnlinks.map(x => x.cloudUserId), ['user_A2']);
  }

  // 7. Local filesystem removal failure is reported honestly (never claims local removal succeeded).
  {
    const fsErrDir = makeTempDir('papilot-fserr-');
    t.after(() => fs.rmSync(fsErrDir, { recursive: true, force: true }));
    const m = makeMockCloudAndRelay({
      user: { sub: 'user_fs', name: 'FS', email: 'fs@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_fs'), refresh_token: 'rt_fs', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-fs'], {
      root,
      dataDir: fsErrDir,
      env: {},
      fetcher: m.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const linkFile = path.join(fsErrDir, 'connect', 'link.json');
    const origRm = fs.rmSync;
    const rmSpy = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === linkFile) {
        throw Object.assign(new Error('EPERM simulated'), { code: 'EPERM' });
      }
      return origRm(target, opts);
    }) as typeof fs.rmSync);
    const out: string[] = [];
    const err: string[] = [];
    let code = 0;
    try {
      code = await runConnectCli(['unlink'], {
        root,
        dataDir: fsErrDir,
        env: {},
        fetcher: m.fetcher,
        resolveCloudflared: okCloudflared,
        checkServerRunning: async () => false,
        stdout: l => out.push(l),
        stderr: l => err.push(l),
      });
    } finally {
      rmSpy.mock.restore();
    }
    assert.equal(code, 1);
    assert.doesNotMatch(out.join('\n'), /Removed local/i);
    assert.match(err.join('\n'), /Could not remove local/i);
  }

  // 8. Overlapping concurrent CLI logins are rejected by cli.lock, and server startup during
  //    device authorization aborts login cleanly before mutating account state.
  {
    const raceDir = makeTempDir('papilot-cli-race-');
    t.after(() => fs.rmSync(raceDir, { recursive: true, force: true }));
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let firstEnteredSleep!: () => void;
    const entered = new Promise<void>(resolve => { firstEnteredSleep = resolve; });
    const mock1 = makeMockCloudAndRelay({
      user: { sub: 'user_R1', name: 'R1', email: 'r1@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_R1'), refresh_token: 'rt_r1', expires_in: 3600 } }],
    });
    const firstRun = runConnectCli(['login', '--no-link'], {
      root,
      dataDir: raceDir,
      env: {},
      fetcher: mock1.fetcher,
      checkServerRunning: async () => false,
      sleep: async () => {
        firstEnteredSleep();
        await gate;
        return true;
      },
      stdout: () => {},
      stderr: () => {},
    });
    await entered;
    const secondErr: string[] = [];
    const secondCode = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir: raceDir,
      env: {},
      fetcher: mock1.fetcher,
      checkServerRunning: async () => false,
      sleep: async () => true,
      stdout: () => {},
      stderr: l => secondErr.push(l),
    });
    assert.equal(secondCode, 1);
    assert.match(secondErr.join('\n'), /already running/i);
    releaseFirst();
    assert.equal(await firstRun, 0);

    // Server appearing during device authorization aborts login cleanly without overwriting oauth.json.
    let serverStarted = false;
    const mock2 = makeMockCloudAndRelay({
      user: { sub: 'user_R2', name: 'R2', email: 'r2@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_R2'), refresh_token: 'rt_r2', expires_in: 3600 } }],
    });
    const serverRaceErr: string[] = [];
    const serverRaceCode = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir: raceDir,
      env: {},
      fetcher: mock2.fetcher,
      checkServerRunning: async () => serverStarted,
      sleep: async () => {
        serverStarted = true;
        return true;
      },
      stdout: () => {},
      stderr: l => serverRaceErr.push(l),
    });
    assert.equal(serverRaceCode, 1);
    assert.match(serverRaceErr.join('\n'), /currently running for this data folder/i);
    const savedOAuth = JSON.parse(fs.readFileSync(path.join(raceDir, 'connect', 'oauth.json'), 'utf8')) as { user: { id: string } };
    assert.equal(savedOAuth.user.id, 'user_R1');
  }

  // 9. Combined logout failure (Relay 503 + oauth.json EPERM) still persists pending Relay cleanup,
  //    unreadable config.json fails logout loudly, and missing/corrupt identity.json never sends a bogus DELETE.
  {
    const comboDir = makeTempDir('papilot-cli-combo-');
    t.after(() => fs.rmSync(comboDir, { recursive: true, force: true }));
    const m = makeMockCloudAndRelay({
      user: { sub: 'user_combo', name: 'Combo', email: 'combo@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_combo'), refresh_token: 'rt_combo', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-combo'], {
      root,
      dataDir: comboDir,
      env: {},
      fetcher: m.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const oauthFile = path.join(comboDir, 'connect', 'oauth.json');
    const origRm = fs.rmSync;
    const rmMock = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === oauthFile) {
        throw Object.assign(new Error('EPERM oauth'), { code: 'EPERM' });
      }
      return origRm(target, opts);
    }) as typeof fs.rmSync);
    const failDeleteFetcher: typeof fetch = async (input, init) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'DELETE') return new Response('{}', { status: 503 });
      return m.fetcher(input, init);
    };
    const comboCode = await runConnectCli(['logout'], {
      root,
      dataDir: comboDir,
      env: {},
      fetcher: failDeleteFetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    rmMock.mock.restore();
    assert.equal(comboCode, 1);
    assert.equal(fs.existsSync(path.join(comboDir, 'connect', 'pending-unlink.json')), true, 'Pending Relay cleanup must survive combined local + Relay failure');

    // Unreadable config.json fails logout loudly instead of silently returning 0.
    const cfgDir = makeTempDir('papilot-cli-cfg-err-');
    t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
    writePersistedConnectConfig(cfgDir, { enabled: true, label: 'locked-cfg' });
    const cfgPath = connectConfigPath(cfgDir);
    const origRead = fs.readFileSync;
    const readMock = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === cfgPath) {
        throw Object.assign(new Error('EACCES config.json'), { code: 'EACCES' });
      }
      return (origRead as (...args: unknown[]) => unknown)(target, opts);
    }) as typeof fs.readFileSync);
    const cfgErr: string[] = [];
    const cfgCode = await runConnectCli(['logout'], {
      root,
      dataDir: cfgDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => cfgErr.push(l),
    });
    readMock.mock.restore();
    assert.equal(cfgCode, 1);
    assert.match(cfgErr.join('\n'), /config\.json/);

    // Missing identity.json with an active link.json never regenerates a fake identity or sends DELETE.
    const noIdDir = makeTempDir('papilot-cli-noid-');
    t.after(() => fs.rmSync(noIdDir, { recursive: true, force: true }));
    const mNoId = makeMockCloudAndRelay({
      user: { sub: 'user_noid', name: 'NoId', email: 'noid@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_noid'), refresh_token: 'rt_noid', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-noid'], {
      root,
      dataDir: noIdDir,
      env: {},
      fetcher: mNoId.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    fs.rmSync(path.join(noIdDir, 'connect', 'identity.json'));
    let deleteCalled = false;
    const noIdErr: string[] = [];
    const noIdCode = await runConnectCli(['unlink'], {
      root,
      dataDir: noIdDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') deleteCalled = true;
        return mNoId.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => noIdErr.push(l),
    });
    assert.equal(noIdCode, 1);
    assert.equal(deleteCalled, false, 'Must not send DELETE to a regenerated replacement environment ID');
    assert.equal(fs.existsSync(path.join(noIdDir, 'connect', 'identity.json')), false, 'Must not regenerate identity.json on unlink');
    assert.match(noIdErr.join('\n'), /identity\.json is missing/i);
  }

  // 10. Server starting during /oauth/userinfo aborts BEFORE writing oauth.json or removing A's link;
  //     failed account-switch link removal returns 1 and mismatched-owner unlink/logout preserves A's pending cleanup;
  //     empty cli.lock recovers and missing-identity + oauth EPERM preserves remote warning across retry.
  {
    const dir10 = makeTempDir('papilot-cli-pass4-');
    t.after(() => fs.rmSync(dir10, { recursive: true, force: true }));
    const mockA10 = makeMockCloudAndRelay({
      user: { sub: 'user_A10', name: 'A10', email: 'a10@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_A10'), refresh_token: 'rt_a10', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-a10'], {
      root,
      dataDir: dir10,
      env: {},
      fetcher: mockA10.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Server starts mid-/oauth/userinfo: must abort with exit 1 BEFORE overwriting oauth.json or removing A10's link!
    let serverAliveNow = false;
    const mockB10 = makeMockCloudAndRelay({
      user: { sub: 'user_B10', name: 'B10', email: 'b10@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_B10'), refresh_token: 'rt_b10', expires_in: 3600 } }],
    });
    const midErr: string[] = [];
    const midCode = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir: dir10,
      env: {},
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => serverAliveNow,
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/oauth/userinfo')) serverAliveNow = true;
        return mockB10.fetcher(input, init);
      },
      stdout: () => {},
      stderr: l => midErr.push(l),
    });
    assert.equal(midCode, 1);
    assert.match(midErr.join('\n'), /currently running for this data folder/i);
    const oauthAfterMid = JSON.parse(fs.readFileSync(path.join(dir10, 'connect', 'oauth.json'), 'utf8')) as { user: { id: string } };
    assert.equal(oauthAfterMid.user.id, 'user_A10', 'Account A10 oauth.json must remain untouched');
    assert.equal(fs.existsSync(path.join(dir10, 'connect', 'link.json')), true, 'Account A10 link.json must remain untouched');

    // Account switch where local link.json removal fails (EPERM) returns exit 1, and subsequent unlink as B10
    // preserves A10's pending Relay cleanup instead of clearing it.
    const linkFile10 = path.join(dir10, 'connect', 'link.json');
    const origRm10 = fs.rmSync;
    const rmLinkFail = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === linkFile10) throw Object.assign(new Error('EPERM link'), { code: 'EPERM' });
      return origRm10(target, opts);
    }) as typeof fs.rmSync);
    const mockB10Retry = makeMockCloudAndRelay({
      user: { sub: 'user_B10', name: 'B10', email: 'b10@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_B10'), refresh_token: 'rt_b10', expires_in: 3600 } }],
    });
    const swErr: string[] = [];
    const swCode = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir: dir10,
      env: {},
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') return new Response('{}', { status: 503 });
        return mockB10Retry.fetcher(input, init);
      },
      stdout: () => {},
      stderr: l => swErr.push(l),
    });
    rmLinkFail.mock.restore();
    assert.equal(swCode, 1, 'Account switch with failed local link removal must exit 1');
    assert.match(swErr.join('\n'), /Could not remove the previous account's local link/i);

    // Now unlink while signed in as B10 with A10's link.json still on disk: must exit 1 and keep A10 pending!
    let mismatchedDeletes = 0;
    const mmErr: string[] = [];
    const mmCode = await runConnectCli(['unlink'], {
      root,
      dataDir: dir10,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') mismatchedDeletes += 1;
        return mockB10Retry.fetcher(input, init);
      },
      stdout: () => {},
      stderr: l => mmErr.push(l),
    });
    assert.equal(mmCode, 1);
    assert.equal(mismatchedDeletes, 0);
    assert.match(mmErr.join('\n'), /another Connect account/i);
    const pendingAfter = JSON.parse(fs.readFileSync(path.join(dir10, 'connect', 'pending-unlink.json'), 'utf8')) as Array<{ cloudUserId: string }>;
    assert.ok(pendingAfter.some(p => p.cloudUserId === 'user_A10'), 'A10 pending Relay cleanup must be preserved');

    // Corrupt/unreadable owner.sqlite fails closed (never breaks exclusivity on indeterminate I/O errors),
    // while removing it restores normal operation.
    const corruptOwnerDb = path.join(dir10, 'connect', 'owner.sqlite');
    fs.writeFileSync(corruptOwnerDb, 'not-a-valid-sqlite-file');
    assert.equal(acquireConnectOwnershipLock(dir10, { kind: 'cli', command: 'logout' }).ok, false);
    fs.rmSync(corruptOwnerDb, { force: true });
    const outUnwedge: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir: dir10,
      env: {},
      fetcher: mockB10Retry.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => outUnwedge.push(l),
      stderr: () => {},
    }), 1); // returns 1 because A10 pending cleanup is still outstanding
    assert.match(outUnwedge.join('\n'), /Signed out locally/);

    // Denied login when identity.json is missing preserves the orphaned active link as manual-only
    // pending cleanup BEFORE regenerating identity.json, so subsequent logout still warns & exits 1.
    const orphanRegenDir = makeTempDir('papilot-orphan-regen-');
    t.after(() => fs.rmSync(orphanRegenDir, { recursive: true, force: true }));
    const mOrph = makeMockCloudAndRelay({
      user: { sub: 'user_orph', name: 'Orph', email: 'orph@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_orph'), refresh_token: 'rt_orph', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-orph'], {
      root,
      dataDir: orphanRegenDir,
      env: {},
      fetcher: mOrph.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    fs.rmSync(path.join(orphanRegenDir, 'connect', 'identity.json'));
    const mDenied = makeMockCloudAndRelay({
      pollSequence: [{ status: 400, body: { error: 'access_denied' } }],
    });
    assert.equal(await runConnectCli(['login'], {
      root,
      dataDir: orphanRegenDir,
      env: {},
      fetcher: mDenied.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 1);
    const orphLogoutErr: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir: orphanRegenDir,
      env: {},
      fetcher: mOrph.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => orphLogoutErr.push(l),
    }), 1);
    assert.match(orphLogoutErr.join('\n'), /still pending/i);

    // Missing identity + active link + oauth.json EPERM emits BOTH errors and preserves warning across retry.
    const noIdComboDir = makeTempDir('papilot-noid-combo-');
    t.after(() => fs.rmSync(noIdComboDir, { recursive: true, force: true }));
    const mNoIdC = makeMockCloudAndRelay({
      user: { sub: 'user_nc', name: 'NC', email: 'nc@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_nc'), refresh_token: 'rt_nc', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-nc'], {
      root,
      dataDir: noIdComboDir,
      env: {},
      fetcher: mNoIdC.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    fs.rmSync(path.join(noIdComboDir, 'connect', 'identity.json'));
    const oauthNc = path.join(noIdComboDir, 'connect', 'oauth.json');
    const rmOauthFail = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === oauthNc) throw Object.assign(new Error('EPERM oauth nc'), { code: 'EPERM' });
      return origRm10(target, opts);
    }) as typeof fs.rmSync);
    const ncErr1: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir: noIdComboDir,
      env: {},
      fetcher: mNoIdC.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => ncErr1.push(l),
    }), 1);
    rmOauthFail.mock.restore();
    assert.match(ncErr1.join('\n'), /oauth\.json/);
    assert.match(ncErr1.join('\n'), /identity\.json is missing/i);
    // Retry logout after EPERM clears: must STILL warn about unresolved remote link and exit 1!
    const ncErr2: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir: noIdComboDir,
      env: {},
      fetcher: mNoIdC.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => ncErr2.push(l),
    }), 1);
    assert.match(ncErr2.join('\n'), /still pending/i);

    // After identity regeneration (new login), manualOnly "unknown" pending cleanup is NEVER sent as DELETE .../unknown.
    let unknownDeleteCalled = false;
    const mNoIdC2 = makeMockCloudAndRelay({
      user: { sub: 'user_nc', name: 'NC', email: 'nc@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_nc'), refresh_token: 'rt_nc2', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--no-link'], {
      root,
      dataDir: noIdComboDir,
      env: {},
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      fetcher: mNoIdC2.fetcher,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const retryCode = await runConnectCli(['unlink'], {
      root,
      dataDir: noIdComboDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if ((init?.method || 'GET').toUpperCase() === 'DELETE' && url.endsWith('/unknown')) {
          unknownDeleteCalled = true;
          return new Response('{}', { status: 404 });
        }
        return mNoIdC2.fetcher(input, init);
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(unknownDeleteCalled, false, 'Must never send DELETE .../unknown to Relay');
    assert.equal(retryCode, 1, 'Manual-only unresolved cleanup must remain pending instead of clearing via 404');

    // Shared owner.lock enforces mutual exclusion between server startup and CLI mutations,
    // and server appearing during installCloudflared blocks link cleanly.
    const lockDir = makeTempDir('papilot-owner-lock-');
    t.after(() => fs.rmSync(lockDir, { recursive: true, force: true }));
    const srvLock = acquireConnectOwnershipLock(lockDir, { kind: 'server', port: 7274 });
    assert.equal(srvLock.ok, true);
    const blockedBySrv = acquireConnectOwnershipLock(lockDir, { kind: 'cli', command: 'logout' });
    assert.equal(blockedBySrv.ok, false);
    if (!blockedBySrv.ok) assert.equal(blockedBySrv.holder?.kind, 'server');
    if (srvLock.ok) srvLock.lock.release();

    const cliHeld = acquireConnectOwnershipLock(lockDir, { kind: 'cli', command: 'login' });
    assert.equal(cliHeld.ok, true);
    const blockedSrv = acquireConnectOwnershipLock(lockDir, { kind: 'server', port: 7274 });
    assert.equal(blockedSrv.ok, false);
    if (!blockedSrv.ok) assert.equal(blockedSrv.holder?.kind, 'cli');
    if (cliHeld.ok) cliHeld.lock.release();
  }
});

test('systemd unit and env file rendering/parsing handle spaces, quotes, $, and % specifiers', () => {
  assert.equal(
    systemdUnitPath('/home/ada', {}),
    path.posix.join('/home/ada', '.config', 'systemd', 'user', 'papilot.service'),
  );
  assert.equal(
    systemdUnitPath('/home/ada', { XDG_CONFIG_HOME: '/srv/xdg' }),
    path.posix.join('/srv/xdg', 'systemd', 'user', 'papilot.service'),
  );
  assert.equal(systemdEnvFilePath('/home/ada/.papilot'), path.posix.join('/home/ada/.papilot', 'service.env'));

  const unit = renderSystemdUnit({
    nodePath: '/opt/node $22/bin/node',
    root: '/srv/my apps/papilot%1/$app',
    envFile: '/home/ada/my data%2/service.env',
  });
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=3$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  assert.match(unit, /^TimeoutStopSec=15$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /ExecStart="\/opt\/node \$\$22\/bin\/node" --import tsx "\/srv\/my apps\/papilot%%1\/\$\$app\/src\/server\/main\.ts"/);

  const parsedUnit = parseSystemdUnit(unit);
  assert.equal(parsedUnit.nodeExecutable, '/opt/node $22/bin/node');
  assert.equal(parsedUnit.workingDirectory, '/srv/my apps/papilot%1/$app');
  assert.equal(parsedUnit.environmentFile, '/home/ada/my data%2/service.env');
  assert.equal(parsedUnit.environmentFileOptional, false);

  const envMap: Record<string, string> = {
    HOME: '/home/ada',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    PAPILOT_CONNECT_LABEL: 'Lab "GPU" $1 \\ Box',
    PAPILOT_HEADLESS: '1',
    'BAD-KEY': 'ignored',
    MULTILINE: 'line1\nline2',
  };
  const renderedEnv = renderSystemdEnvFile(envMap);
  assert.ok(!renderedEnv.includes('BAD-KEY'));
  assert.ok(!renderedEnv.includes('MULTILINE'));
  const parsedEnv = parseSystemdEnvFile(renderedEnv);
  assert.equal(parsedEnv.HOME, '/home/ada');
  assert.equal(parsedEnv.PAPILOT_CONNECT_LABEL, 'Lab "GPU" $1 \\ Box');
  assert.equal(parsedEnv.PAPILOT_HEADLESS, '1');

  const linuxEnv = serviceEnvironment('/opt/papilot', '/home/ada', '/usr/bin/node', {
    PAPILOT_HEADLESS: '1',
    PAPILOT_CONNECT_LABEL: 'gpu-1',
  }, {}, 'linux');
  assert.equal(linuxEnv.PAPILOT_HEADLESS, '1');
  assert.equal(linuxEnv.PAPILOT_CONNECT_LABEL, 'gpu-1');
  assert.ok(linuxEnv.PATH.split(path.delimiter).includes(path.join('/home/ada', '.local/bin')));
  assert.ok(!linuxEnv.PATH.split(path.delimiter).includes('/Library/TeX/texbin'));

  const macEnv = serviceEnvironment('/opt/papilot', '/Users/ada', '/opt/homebrew/bin/node', {}, {}, 'darwin');
  assert.ok(macEnv.PATH.split(path.delimiter).includes('/Library/TeX/texbin'));
});

test('update-worker restarts and rolls back Linux systemd user services cleanly', async t => {
  const dataDir = makeTempDir('papilot-systemd-update-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const releaseRoot = path.join(dataDir, 'updates', 'releases', '0.17.0');
  const prevRoot = path.join(dataDir, 'updates', 'releases', '0.16.0');
  fs.mkdirSync(releaseRoot, { recursive: true });
  fs.mkdirSync(prevRoot, { recursive: true });
  fs.writeFileSync(path.join(releaseRoot, 'package.json'), JSON.stringify({ version: '0.17.0' }));
  fs.writeFileSync(path.join(prevRoot, 'package.json'), JSON.stringify({ version: '0.16.0' }));
  fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'original-db');

  // 1. Successful systemd activation calls systemctl --user stop then start, and marks active.
  {
    const commands: string[] = [];
    let parentAlive = true;
    await restartRelease({
      id: 'upd-ok-1',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 2, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'systemctl' && args.includes('stop')) parentAlive = false;
        return { status: 0 };
      },
      checkHealth: async () => true,
    });
    assert.deepEqual(commands, [
      `systemctl --user stop ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user start ${SYSTEMD_UNIT_NAME}`,
    ]);
    const active = JSON.parse(fs.readFileSync(path.join(dataDir, 'updates', 'active.json'), 'utf8')) as { version: string; phase: string };
    assert.equal(active.version, '0.17.0');
    assert.equal(active.phase, 'active');
  }

  // 2. Failed health check stops candidate, restores database + previous active.json, and restarts unit.
  {
    fs.rmSync(path.join(dataDir, 'updates', 'active.json'), { force: true });
    const commands: string[] = [];
    let parentAlive = true;
    fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'before-bad-update');
    await restartRelease({
      id: 'upd-fail-2',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'systemctl' && args.includes('stop')) parentAlive = false;
        if (cmd === 'systemctl' && args.includes('start') && commands.length === 2) {
          // Simulate candidate mutating DB before failing health check.
          fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'corrupted-by-candidate');
        }
        return { status: 0 };
      },
      checkHealth: async () => false,
    });
    assert.deepEqual(commands, [
      `systemctl --user stop ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user start ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user stop ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user start ${SYSTEMD_UNIT_NAME}`,
    ]);
    assert.equal(fs.readFileSync(path.join(dataDir, 'papilot.sqlite'), 'utf8'), 'before-bad-update');
    const status = JSON.parse(fs.readFileSync(path.join(dataDir, 'updates', 'status.json'), 'utf8')) as { phase: string };
    assert.equal(status.phase, 'failed');
  }

  // 3. Rollback must NOT overwrite live SQLite if stopping the candidate fails.
  {
    fs.rmSync(path.join(dataDir, 'updates', 'active.json'), { force: true });
    let parentAlive = true;
    let stopCalls = 0;
    fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'live-db-before');
    await restartRelease({
      id: 'upd-stop-fail-3',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        if (cmd === 'systemctl' && args.includes('stop')) {
          stopCalls += 1;
          if (stopCalls === 1) {
            parentAlive = false;
            return { status: 0 };
          }
          // Candidate fails to stop during rollback.
          return { status: 1 };
        }
        if (cmd === 'systemctl' && args.includes('start')) {
          fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'live-candidate-writes');
          return { status: 0 };
        }
        return { status: 0 };
      },
      checkHealth: async () => false,
    });
    assert.equal(fs.readFileSync(path.join(dataDir, 'papilot.sqlite'), 'utf8'), 'live-candidate-writes');
    assert.equal(fs.readFileSync(path.join(dataDir, 'updates', 'before-update.sqlite'), 'utf8'), 'live-db-before');
    const status = JSON.parse(fs.readFileSync(path.join(dataDir, 'updates', 'status.json'), 'utf8')) as { phase: string; error: string };
    assert.equal(status.phase, 'failed');
    assert.match(status.error, /Could not confirm the candidate stopped/i);
    assert.doesNotMatch(status.error, /previous version has been restored/i);
  }

  // 4. Delayed worker whose unique jobFile was removed (cancelled on timeout) aborts without touching state.
  {
    const missingJobFile = path.join(dataDir, 'updates', 'restart-cancelled.json');
    const beforeActive = fs.readFileSync(path.join(dataDir, 'updates', 'active.json'), 'utf8');
    const commands: string[] = [];
    await restartRelease({
      id: 'upd-cancelled-4',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
      jobFile: missingJobFile,
    }, () => {}, 1, {
      isAlive: () => true,
      runCommand: (cmd, args) => { commands.push(`${cmd} ${args.join(' ')}`); return { status: 0 }; },
      checkHealth: async () => true,
    });
    assert.deepEqual(commands, []);
    assert.equal(fs.readFileSync(path.join(dataDir, 'updates', 'active.json'), 'utf8'), beforeActive);
  }

  // 5. Timed-out/failing `systemctl start` still requires confirmed `stop` before restoring SQLite.
  {
    fs.rmSync(path.join(dataDir, 'updates', 'active.json'), { force: true });
    let parentAlive = true;
    const commands: string[] = [];
    let stopCalls = 0;
    fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'live-db-pre-timeout');
    await restartRelease({
      id: 'upd-start-timeout-5',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'systemctl' && args.includes('stop')) {
          stopCalls += 1;
          if (stopCalls === 1) {
            parentAlive = false;
            return { status: 0 };
          }
          return { status: 1 };
        }
        if (cmd === 'systemctl' && args.includes('start')) {
          // Simulate timed-out start that nonetheless started candidate writing to DB.
          fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'candidate-running-after-timeout');
          return { status: null };
        }
        return { status: 0 };
      },
      checkHealth: async () => false,
    });
    assert.deepEqual(commands, [
      `systemctl --user stop ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user start ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user stop ${SYSTEMD_UNIT_NAME}`,
    ]);
    assert.equal(fs.readFileSync(path.join(dataDir, 'papilot.sqlite'), 'utf8'), 'candidate-running-after-timeout');
    assert.equal(fs.readFileSync(path.join(dataDir, 'updates', 'before-update.sqlite'), 'utf8'), 'live-db-pre-timeout');
  }

  // 6. Superseded worker (surviving old jobFile, no lock, newer 0.18.0 already active) must NOT activate 0.17.0.
  {
    const newerActive = { root: prevRoot, version: '0.18.0', id: 'upd-newer-18', phase: 'active' };
    fs.writeFileSync(path.join(dataDir, 'updates', 'active.json'), JSON.stringify(newerActive));
    const oldJobFile = path.join(dataDir, 'updates', 'restart-old-17.json');
    fs.writeFileSync(oldJobFile, JSON.stringify({ id: 'upd-old-17' }));
    const commands: string[] = [];
    await restartRelease({
      id: 'upd-old-17',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      expectedPreviousId: null,
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
      jobFile: oldJobFile,
      requireLock: true,
    }, () => {}, 1, {
      isAlive: () => true,
      runCommand: (cmd, args) => { commands.push(`${cmd} ${args.join(' ')}`); return { status: 0 }; },
      checkHealth: async () => true,
    });
    assert.deepEqual(commands, []);
    const activeAfter = JSON.parse(fs.readFileSync(path.join(dataDir, 'updates', 'active.json'), 'utf8')) as { version: string };
    assert.equal(activeAfter.version, '0.18.0');
  }

  // 7. Incomplete WAL backup leaves original DB & WAL untouched, missing jobId / missing active.json
  //    rejected, and ambiguous initial systemd stop still restarts service when parent exited.
  {
    fs.rmSync(path.join(dataDir, 'updates', 'active.json'), { force: true });
    fs.writeFileSync(path.join(dataDir, 'papilot.sqlite'), 'db-main');
    fs.writeFileSync(path.join(dataDir, 'papilot.sqlite-wal'), 'committed-wal-row');
    const origCopy = fs.copyFileSync;
    const copyMock = t.mock.method(fs, 'copyFileSync', ((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      if (String(src).endsWith('-wal')) throw Object.assign(new Error('ENOSPC wal copy'), { code: 'ENOSPC' });
      return origCopy(src, dest, mode);
    }) as typeof fs.copyFileSync);
    let parentAlive = true;
    await restartRelease({
      id: 'upd-wal-fail-7',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        if (cmd === 'systemctl' && args.includes('stop')) parentAlive = false;
        return { status: 0 };
      },
      checkHealth: async () => false,
    });
    copyMock.mock.restore();
    assert.equal(fs.readFileSync(path.join(dataDir, 'papilot.sqlite-wal'), 'utf8'), 'committed-wal-row', 'Original WAL must remain intact when backup fails');

    // Missing jobId in install.lock when requireLock is true -> abort cleanly.
    const jobFile7 = path.join(dataDir, 'updates', 'restart-nojobid.json');
    fs.writeFileSync(jobFile7, JSON.stringify({ id: 'upd-nojobid' }));
    fs.writeFileSync(path.join(dataDir, 'updates', 'install.lock'), JSON.stringify({ pid: 999999 }));
    const cmdsNoJobId: string[] = [];
    await restartRelease({
      id: 'upd-nojobid',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
      jobFile: jobFile7,
      requireLock: true,
    }, () => {}, 1, {
      isAlive: () => true,
      runCommand: (cmd, args) => { cmdsNoJobId.push(`${cmd} ${args.join(' ')}`); return { status: 0 }; },
      checkHealth: async () => true,
    });
    assert.deepEqual(cmdsNoJobId, []);
    fs.rmSync(path.join(dataDir, 'updates', 'install.lock'), { force: true });

    // expectedPreviousId mismatch when active.json is missing -> abort cleanly.
    const cmdsMissingPrev: string[] = [];
    await restartRelease({
      id: 'upd-missing-prev',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      expectedPreviousId: 'expected-prev-id',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 1, {
      isAlive: () => true,
      runCommand: (cmd, args) => { cmdsMissingPrev.push(`${cmd} ${args.join(' ')}`); return { status: 0 }; },
      checkHealth: async () => true,
    });
    assert.deepEqual(cmdsMissingPrev, []);

    // Ambiguous initial systemd stop (timed out after parent actually exited) must restart service on rollback.
    let parentAliveAmb = true;
    const cmdsAmb: string[] = [];
    await restartRelease({
      id: 'upd-amb-stop',
      root: releaseRoot,
      version: '0.17.0',
      previousRoot: prevRoot,
      previousVersion: '0.16.0',
      data: dataDir,
      port: 7274,
      parent: 999999,
      service: true,
      serviceManager: 'systemd',
    }, () => {}, 1, {
      isAlive: () => parentAliveAmb,
      runCommand: (cmd, args) => {
        cmdsAmb.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'systemctl' && args.includes('stop')) {
          parentAliveAmb = false;
          return { status: null };
        }
        return { status: 0 };
      },
      checkHealth: async () => true,
    });
    assert.deepEqual(cmdsAmb, [
      `systemctl --user stop ${SYSTEMD_UNIT_NAME}`,
      `systemctl --user start ${SYSTEMD_UNIT_NAME}`,
    ]);
  }
});

test('bin/papilot.mjs exposes headless, connect, and service CLI help without side effects', () => {
  const binPath = path.join(REPO_ROOT, 'bin', 'papilot.mjs');
  const help = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--headless/);
  assert.match(help.stdout, /papilot connect login/);
  assert.match(help.stdout, /papilot service restart/);
  assert.match(help.stdout, /papilot service status/);
  assert.match(help.stdout, /papilot service logs/);

  const serviceHelp = spawnSync(process.execPath, [binPath, 'service', '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(serviceHelp.status, 0, serviceHelp.stderr);
  assert.match(serviceHelp.stdout, /Usage: papilot service/);

  const missingData = spawnSync(process.execPath, [binPath, '--data', '--headless'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(missingData.status, 1);
  assert.match(missingData.stderr, /--data needs a folder path/);

  const connectHelp = spawnSync(process.execPath, [binPath, 'connect', '--help'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(connectHelp.status, 0, connectHelp.stderr);
  assert.match(connectHelp.stdout, /Usage: papilot connect <command>/);
  assert.match(connectHelp.stdout, /--no-link/);
});

test('connect Pass 7 regressions: server orphan preservation, kernel SQLite lock, post-lock config read, unreadable link guard, and per-relay pending cleanup', async (t) => {
  const root = makeTempDir('papilot-pass7-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1. Server startup (new ConnectService directly) preserves an orphaned active link before
  //    regenerating a missing/corrupt identity.json so subsequent logout still warns & exits 1.
  {
    const dataDir = makeTempDir('papilot-pass7-server-orphan-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_srv_orph', name: 'Srv', email: 'srv@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_srv_orph'), refresh_token: 'rt_s', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'srv-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    // Delete identity.json and construct ConnectService directly (as server startup does).
    fs.rmSync(path.join(dataDir, 'connect', 'identity.json'));
    const srv = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: 'srv-box',
      env: {},
      config: readConnectPublicConfig({
        PAPILOT_CLERK_PUBLISHABLE_KEY: DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
        PAPILOT_RELAY_URL: DEFAULT_PROD_RELAY_URL,
        PAPILOT_CLERK_OAUTH_CLIENT_ID: DEFAULT_PROD_OAUTH_CLIENT_ID,
      }),
      getLocalOrigin: () => 'http://127.0.0.1:7274',
      fetcher: mock.fetcher,
    });
    await srv.close();
    assert.equal(fs.existsSync(path.join(dataDir, 'connect', 'link.json')), false, 'Orphaned link.json must be cleared before regeneration');
    const pending = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'pending-unlink.json'), 'utf8')) as Array<{ environmentId: string; manualOnly?: boolean }>;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.environmentId, 'unknown');
    assert.equal(pending[0]?.manualOnly, true);

    const logoutErr: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => logoutErr.push(l),
    }), 1);
    assert.match(logoutErr.join('\n'), /still pending/i);
  }

  // 2. Kernel-managed SQLite BEGIN EXCLUSIVE ownership lock blocks cross-process & same-process
  //    acquisitions, and releases automatically after SIGKILL without PID probing.
  {
    const dataDir = makeTempDir('papilot-pass7-lock-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const lockModuleUrl = new URL('../src/server/connect/lock.ts', import.meta.url).href;
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', `
      import { acquireConnectOwnershipLock } from ${JSON.stringify(lockModuleUrl)};
      const res = acquireConnectOwnershipLock(${JSON.stringify(dataDir)}, { kind: 'server', port: 7274 });
      if (!res.ok) process.exit(2);
      process.stdout.write('LOCKED\\n');
      setInterval(() => {}, 10000);
    `], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Child lock holder timed out')), 10_000);
      let stderrText = '';
      child.stderr.on('data', chunk => { stderrText += String(chunk); });
      child.stdout.on('data', chunk => {
        if (String(chunk).includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Child exited early (${code}): ${stderrText}`));
      });
    });

    const contested = acquireConnectOwnershipLock(dataDir, { kind: 'cli', command: 'link' });
    assert.equal(contested.ok, false);
    assert.equal(contested.holder?.kind, 'server');

    // Kill the holder with SIGKILL (no graceful release() call): kernel releases lock immediately.
    const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
    child.kill('SIGKILL');
    await exited;

    const acquired = acquireConnectOwnershipLock(dataDir, { kind: 'cli', command: 'link' });
    assert.equal(acquired.ok, true, 'Lock must be acquirable immediately after holder SIGKILL');
    if (acquired.ok) {
      // Same-process re-acquisition is blocked until released.
      const reentrant = acquireConnectOwnershipLock(dataDir, { kind: 'cli', command: 'logout' });
      assert.equal(reentrant.ok, false);
      acquired.lock.release();
    }
    const afterRelease = acquireConnectOwnershipLock(dataDir, { kind: 'cli', command: 'logout' });
    assert.equal(afterRelease.ok, true);
    if (afterRelease.ok) afterRelease.lock.release();
  }

  // 3. Mutating CLI commands do not read persisted config.json before acquiring ownership.
  {
    const dataDir = makeTempDir('papilot-pass7-config-order-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    writePersistedConnectConfig(dataDir, {
      enabled: true,
      label: 'locked-box',
      relayUrl: DEFAULT_PROD_RELAY_URL,
      clerkPublishableKey: DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
      clerkOAuthClientId: DEFAULT_PROD_OAUTH_CLIENT_ID,
    });
    const held = acquireConnectOwnershipLock(dataDir, { kind: 'server', port: 7274 });
    assert.equal(held.ok, true);

    const cfgPath = connectConfigPath(dataDir);
    let configReadsWhileLocked = 0;
    const origRead = fs.readFileSync;
    const readSpy = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === cfgPath) configReadsWhileLocked += 1;
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);

    const lockErr: string[] = [];
    let code = 0;
    try {
      code = await runConnectCli(['link'], {
        root,
        dataDir,
        env: {},
        resolveCloudflared: okCloudflared,
        checkServerRunning: async () => false,
        stdout: () => {},
        stderr: l => lockErr.push(l),
      });
    } finally {
      readSpy.mock.restore();
      if (held.ok) held.lock.release();
    }
    assert.equal(code, 1);
    assert.equal(configReadsWhileLocked, 0, 'config.json must not be read before Connect ownership lock is acquired');
    assert.match(lockErr.join('\n'), /currently running/i);
  }

  // 4. Unreadable link.json (EACCES) refuses destructive teardown on logout/unlink without deleting
  //    link.json; once readable again, unlink sends DELETE to Relay cleanly. Corrupt link.json warns & exits 1.
  {
    const dataDir = makeTempDir('papilot-pass7-unreadable-link-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_unr', name: 'Unr', email: 'unr@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_unr'), refresh_token: 'rt_u', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'unr-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const linkPath = path.join(dataDir, 'connect', 'link.json');
    assert.equal(fs.existsSync(linkPath), true);

    const origRead = fs.readFileSync;
    const eaccesMock = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === linkPath) {
        throw Object.assign(new Error('EACCES: permission denied, open link.json'), { code: 'EACCES' });
      }
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);

    const logoutErr: string[] = [];
    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => logoutErr.push(l),
    }), 1);
    assert.equal(fs.existsSync(linkPath), true, 'logout must NOT delete unreadable link.json');
    assert.match(logoutErr.join('\n'), /Could not read saved link\.json/i);

    const unlinkErr: string[] = [];
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => unlinkErr.push(l),
    }), 1);
    assert.equal(fs.existsSync(linkPath), true, 'unlink must NOT delete unreadable link.json');
    assert.match(unlinkErr.join('\n'), /Could not read saved link\.json/i);
    eaccesMock.mock.restore();

    // Once readable again, unlink sends DELETE to Relay and exits 0.
    let deletes = 0;
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') deletes += 1;
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    assert.equal(deletes, 1, 'Restored link.json must be unregistered on Relay');
    assert.equal(fs.existsSync(linkPath), false);

    // Corrupt link.json on unlink removes the corrupt file, warns on stderr, and exits 1.
    fs.writeFileSync(linkPath, '{corrupt json');
    const corruptErr: string[] = [];
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => corruptErr.push(l),
    }), 1);
    assert.equal(fs.existsSync(linkPath), false);
    assert.match(corruptErr.join('\n'), /Saved link\.json was corrupt/i);
  }

  // 5. Pending cleanup records are keyed per normalized Relay URL so linking on Relay B never
  //    erases an unresolved cleanup obligation on Relay A.
  {
    const dataDir = makeTempDir('papilot-pass7-multi-relay-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.com';
    const relayB = 'https://relay-b.example.com';
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_mr', name: 'Multi', email: 'multi@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_mr'), refresh_token: 'rt_mr', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'mr-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Unlink on Relay A fails with 503 -> records Relay A in pending-unlink.json.
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') return new Response('{}', { status: 503 });
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 1);

    // Link on Relay B succeeds with the same environmentId & cloudUserId -> must NOT erase Relay A pending cleanup!
    assert.equal(await runConnectCli(['link', '--label', 'mr-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const pendingAfterRelayB = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'connect', 'pending-unlink.json'), 'utf8'),
    ) as Array<{ relayUrl: string; cloudUserId: string }>;
    assert.equal(pendingAfterRelayB.length, 1);
    assert.equal(pendingAfterRelayB[0]?.relayUrl, relayA);
    assert.equal(pendingAfterRelayB[0]?.cloudUserId, 'user_mr');
  }
});

test('connect Pass 8 regressions: single-read identity/link, case-sensitive relay path, same-account relay switch, strict pending-unlink, saveLink compensation, and stale active.json', async (t) => {
  const root = makeTempDir('papilot-pass8-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1. ConnectService reads identity.json once (no 2nd-read EIO regeneration) and aborts on clearError.
  {
    const dataDir = makeTempDir('papilot-pass8-id-once-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p8_1', name: 'P8', email: 'p8@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p8_1'), refresh_token: 'rt_1', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p8-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const idPath = path.join(dataDir, 'connect', 'identity.json');
    const originalId = (JSON.parse(fs.readFileSync(idPath, 'utf8')) as { environmentId: string }).environmentId;
    let idReads = 0;
    const origRead = fs.readFileSync;
    const readSpy = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === idPath) {
        idReads += 1;
        if (idReads >= 2) throw Object.assign(new Error('EIO on 2nd identity read'), { code: 'EIO' });
      }
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);
    const srv = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: 'p8-box',
      env: {},
      config: readConnectPublicConfig({
        PAPILOT_CLERK_PUBLISHABLE_KEY: DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
        PAPILOT_RELAY_URL: DEFAULT_PROD_RELAY_URL,
        PAPILOT_CLERK_OAUTH_CLIENT_ID: DEFAULT_PROD_OAUTH_CLIENT_ID,
      }),
      getLocalOrigin: () => 'http://127.0.0.1:7274',
      fetcher: mock.fetcher,
    });
    readSpy.mock.restore();
    assert.equal(idReads, 1, 'ConnectService must read identity.json only once');
    assert.equal(srv.identity.environmentId, originalId);
    await srv.close();

    // Missing identity + failed clearLink (EPERM) must abort BEFORE regenerating identity.json.
    fs.rmSync(idPath);
    const linkPath = path.join(dataDir, 'connect', 'link.json');
    const origRm = fs.rmSync;
    const rmSpy = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === linkPath) throw Object.assign(new Error('EPERM clearLink'), { code: 'EPERM' });
      return origRm(target, opts);
    }) as typeof fs.rmSync);
    assert.throws(() => new ConnectService({
      dataDir,
      version: '0.16.0',
      label: 'p8-box',
      env: {},
      config: readConnectPublicConfig({
        PAPILOT_CLERK_PUBLISHABLE_KEY: DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
        PAPILOT_RELAY_URL: DEFAULT_PROD_RELAY_URL,
        PAPILOT_CLERK_OAUTH_CLIENT_ID: DEFAULT_PROD_OAUTH_CLIENT_ID,
      }),
      getLocalOrigin: () => 'http://127.0.0.1:7274',
      fetcher: mock.fetcher,
    }), /Could not clear orphaned link\.json/);
    rmSpy.mock.restore();
    assert.equal(fs.existsSync(idPath), false, 'identity.json must not be regenerated after clearLink error');
  }

  // 3. CLI unlink reads link.json once (a 2nd-read EIO cannot bypass Relay DELETE).
  {
    const dataDir = makeTempDir('papilot-pass8-link-once-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p8_3', name: 'P83', email: 'p83@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p8_3'), refresh_token: 'rt_3', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p8-3'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const linkPath = path.join(dataDir, 'connect', 'link.json');
    let linkReads = 0;
    const origRead = fs.readFileSync;
    const readSpy = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === linkPath) {
        linkReads += 1;
        if (linkReads >= 2) throw Object.assign(new Error('EIO on 2nd link read'), { code: 'EIO' });
      }
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);
    let deletes = 0;
    const code = await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') deletes += 1;
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    readSpy.mock.restore();
    assert.equal(code, 0);
    assert.equal(linkReads, 1, 'CLI unlink must read link.json only once');
    assert.equal(deletes, 1, 'Relay DELETE must still execute cleanly');
  }

  // 4 & 5. Case-sensitive Relay paths remain distinct, and switching Relays with the same account
  //        sends DELETE to Relay A (or records pending cleanup if Relay A DELETE fails).
  {
    assert.notEqual(
      normalizeRelayKey('https://Relay.Example.com/A/'),
      normalizeRelayKey('https://relay.example.com/a'),
    );
    assert.equal(
      normalizeRelayKey('https://Relay.Example.com/A/'),
      normalizeRelayKey('https://relay.example.com/A'),
    );

    const dataDir = makeTempDir('papilot-pass8-relay-switch-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayUpper = 'https://relay.example.com/A';
    const relayLower = 'https://relay.example.com/a';
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p8_5', name: 'P85', email: 'p85@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p8_5'), refresh_token: 'rt_5', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p8-5'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayUpper },
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Switch to /a while DELETE on /A fails with 503 -> must record /A in pending-unlink.json and NOT clear it!
    const deletedUrls: string[] = [];
    assert.equal(await runConnectCli(['link', '--label', 'p8-5'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayLower },
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') {
          deletedUrls.push(url);
          return new Response('{}', { status: 503 });
        }
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    assert.ok(deletedUrls.some(u => u.startsWith(`${relayUpper}/v1/client/environment-links/`)), 'Switching Relays must attempt DELETE on previous Relay /A');
    const pending = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'pending-unlink.json'), 'utf8')) as Array<{ relayUrl: string }>;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.relayUrl, relayUpper);

    // 6. Unreadable pending-unlink.json (EACCES) refuses overwrite and causes upsertPendingUnlink to throw.
    const pendingPath = path.join(dataDir, 'connect', 'pending-unlink.json');
    const origRead = fs.readFileSync;
    const eaccesPending = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === pendingPath) throw Object.assign(new Error('EACCES pending-unlink.json'), { code: 'EACCES' });
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);
    assert.throws(() => upsertPendingUnlink(dataDir, {
      environmentId: 'env_other',
      relayUrl: 'https://relay-other.example.com',
      cloudUserId: 'user_p8_5',
      reason: 'HTTP 503',
      recordedAt: new Date().toISOString(),
    }), /refusing to overwrite existing cleanup records/i);
    eaccesPending.mock.restore();
    // Existing /A record must remain completely intact!
    const stillIntact = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as Array<{ relayUrl: string }>;
    assert.equal(stillIntact.length, 1);
    assert.equal(stillIntact[0]?.relayUrl, relayUpper);
  }

  // 7. Failed link.json persistence (EPERM on rename) after Relay provisioning triggers compensating
  //    DELETE and persists a pending-unlink record if the compensating DELETE fails.
  {
    const dataDir = makeTempDir('papilot-pass8-save-fail-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p8_7', name: 'P87', email: 'p87@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p8_7'), refresh_token: 'rt_7', expires_in: 3600 } }],
    });
    const linkPath = path.join(dataDir, 'connect', 'link.json');
    const origRename = fs.renameSync;
    const renameSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === linkPath) throw Object.assign(new Error('EPERM link.json rename'), { code: 'EPERM' });
      return origRename(from, to);
    }) as typeof fs.renameSync);
    let compDeletes = 0;
    const code = await runConnectCli(['login', '--label', 'p8-7'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') {
          compDeletes += 1;
          return new Response('{}', { status: 503 });
        }
        return mock.fetcher(input, init);
      },
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    renameSpy.mock.restore();
    assert.equal(code, 1);
    assert.equal(compDeletes, 1, 'Failed saveLink must attempt compensating Relay DELETE');
    const pending = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'pending-unlink.json'), 'utf8')) as Array<{ cloudUserId: string }>;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.cloudUserId, 'user_p8_7');
  }

  // 8. Stale active.json whose previous.root release directory disappeared must NOT permanently block
  //    a legitimate update from the base installation.
  {
    const updDataDir = makeTempDir('papilot-pass8-stale-active-');
    t.after(() => fs.rmSync(updDataDir, { recursive: true, force: true }));
    const releasesDir = path.join(updDataDir, 'updates', 'releases');
    const candidateRoot = path.join(releasesDir, '0.19.0');
    const baseRoot = makeTempDir('papilot-pass8-base-');
    t.after(() => fs.rmSync(baseRoot, { recursive: true, force: true }));
    fs.mkdirSync(candidateRoot, { recursive: true });
    fs.writeFileSync(path.join(candidateRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.19.0' }));
    fs.writeFileSync(path.join(baseRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.16.0' }));
    const disappearedRoot = path.join(releasesDir, '0.18.0-gone');
    fs.writeFileSync(
      path.join(updDataDir, 'updates', 'active.json'),
      JSON.stringify({ root: disappearedRoot, version: '0.18.0', id: 'upd-gone', phase: 'active' }),
    );
    const jobFile = path.join(updDataDir, 'updates', 'restart-0.19.0.json');
    fs.writeFileSync(jobFile, JSON.stringify({ id: 'upd-19' }));
    fs.writeFileSync(path.join(updDataDir, 'updates', 'install.lock'), JSON.stringify({ pid: process.pid, jobId: 'upd-19' }));
    let parentAlive = true;
    await restartRelease({
      id: 'upd-19',
      root: candidateRoot,
      version: '0.19.0',
      previousRoot: baseRoot,
      previousVersion: '0.16.0',
      expectedPreviousId: 'upd-gone',
      data: updDataDir,
      port: 7274,
      parent: process.pid,
      service: true,
      serviceManager: 'systemd',
      jobFile,
      requireLock: true,
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        if (cmd === 'systemctl' && args.includes('stop')) parentAlive = false;
        return { status: 0 };
      },
      checkHealth: async () => true,
    });
    const activeAfter = JSON.parse(fs.readFileSync(path.join(updDataDir, 'updates', 'active.json'), 'utf8')) as { version: string; phase: string };
    assert.equal(activeAfter.version, '0.19.0');
    assert.equal(activeAfter.phase, 'active');
  }
});

test('connect Pass 9 regressions: cross-account activity cleanup, failed relay switch ordering, pre-teardown pending check, malformed pending rejection, failed compensation surfacing, and incomplete previous install', async (t) => {
  const root = makeTempDir('papilot-pass9-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1 (P1). CLI logout and account switch clear imported cross-account cloud activity in papilot.sqlite.
  {
    const dataDir = makeTempDir('papilot-pass9-activity-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_act_A', name: 'A', email: 'a@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_act_A'), refresh_token: 'rt_a', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'act-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const seedStore = new Store(dbPath);
    seedStore.recordActivity({ key: 'local_evt_1', at: Date.now(), kind: 'task_started', projectId: 'proj_local', data: { projectName: 'Local' } });
    seedStore.importSyncedActivityEvents(
      [{ key: 'cloud_evt_A', at: Date.now(), kind: 'task_started', projectId: 'proj_A', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Account A Secret' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_act_A',
    );
    assert.equal(seedStore.activityEvents().some(e => e.key === 'cloud_evt_A'), true);
    seedStore.close();

    // Switch accounts via CLI login -> Account B must NOT see Account A's imported activity.
    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_act_B', name: 'B', email: 'b@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_act_B'), refresh_token: 'rt_b', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'act-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const checkAfterSwitch = new Store(dbPath);
    assert.equal(checkAfterSwitch.activityEvents().some(e => e.key === 'cloud_evt_A'), false, 'Account A imported activity must be cleared on CLI account switch');
    assert.equal(checkAfterSwitch.activityEvents().some(e => e.key === 'local_evt_1'), true, 'Local activity must be preserved');

    // Seed Account B imported activity, then run CLI logout -> must clear Account B imported activity too.
    checkAfterSwitch.importSyncedActivityEvents(
      [{ key: 'cloud_evt_B', at: Date.now(), kind: 'task_started', projectId: 'proj_B', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Account B Secret' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_act_B',
    );
    checkAfterSwitch.close();

    assert.equal(await runConnectCli(['logout'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const checkAfterLogout = new Store(dbPath);
    assert.equal(checkAfterLogout.activityEvents().some(e => e.key === 'cloud_evt_B'), false, 'Account B imported activity must be cleared on CLI logout');
    assert.equal(checkAfterLogout.activityEvents().some(e => e.key === 'local_evt_1'), true);
    checkAfterLogout.close();
  }

  // 2 (P2 #1). Failed Relay switch (Relay B returns 503) must NOT delete Relay A beforehand.
  {
    const dataDir = makeTempDir('papilot-pass9-relay-fail-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.com';
    const relayB = 'https://relay-b.example.com';
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p9_r', name: 'R', email: 'r@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p9_r'), refresh_token: 'rt_r', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'r-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    let relayADeletes = 0;
    const switchCode = await runConnectCli(['link', '--label', 'r-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'DELETE' && url.startsWith(relayA)) relayADeletes += 1;
        if (url.startsWith(relayB)) return new Response('{}', { status: 503 });
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(switchCode, 1);
    assert.equal(relayADeletes, 0, 'Relay A must NOT be deleted when provisioning Relay B fails');
    const savedLink = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'link.json'), 'utf8')) as { relayUrl: string };
    assert.equal(savedLink.relayUrl, relayA);
  }

  // 3 & 4 (P2 #2 & #3). Malformed/unreadable pending-unlink.json is rejected strictly and refuses
  //                      to delete link.json during unlink/logout.
  {
    const dataDir = makeTempDir('papilot-pass9-pending-strict-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p9_p', name: 'P', email: 'p@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p9_p'), refresh_token: 'rt_p', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const pendingPath = path.join(dataDir, 'connect', 'pending-unlink.json');
    const linkPath = path.join(dataDir, 'connect', 'link.json');
    // Valid JSON but malformed record entry -> must be rejected strictly, not silently dropped as [].
    fs.writeFileSync(pendingPath, JSON.stringify([{ bad: true }]));
    assert.equal(readPendingUnlinksStrict(dataDir).ok, false);
    assert.throws(() => upsertPendingUnlink(dataDir, {
      environmentId: 'env_new',
      relayUrl: DEFAULT_PROD_RELAY_URL,
      cloudUserId: 'user_p9_p',
      reason: 'HTTP 503',
      recordedAt: new Date().toISOString(),
    }), /refusing to overwrite/i);

    const unlinkErr: string[] = [];
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => unlinkErr.push(l),
    }), 1);
    assert.equal(fs.existsSync(linkPath), true, 'unlink must NOT delete link.json when pending-unlink.json is malformed');
    assert.match(unlinkErr.join('\n'), /Could not read pending-unlink\.json/i);
  }

  // 5 (P2 #4). Failed saveLink + failed compensating DELETE + failed pending-unlink persistence
  //            explicitly surfaces the unrecorded remote cleanup requirement.
  {
    const dataDir = makeTempDir('papilot-pass9-comp-fail-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p9_c', name: 'C', email: 'c@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p9_c'), refresh_token: 'rt_c', expires_in: 3600 } }],
    });
    const linkPath = path.join(dataDir, 'connect', 'link.json');
    const pendingPath = path.join(dataDir, 'connect', 'pending-unlink.json');
    const origRename = fs.renameSync;
    const renameSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === linkPath || String(to) === pendingPath) {
        throw Object.assign(new Error(`EPERM rename ${path.basename(String(to))}`), { code: 'EPERM' });
      }
      return origRename(from, to);
    }) as typeof fs.renameSync);
    const compErr: string[] = [];
    const code = await runConnectCli(['login', '--label', 'c-box'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') return new Response('{}', { status: 503 });
        return mock.fetcher(input, init);
      },
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => compErr.push(l),
    });
    renameSpy.mock.restore();
    assert.equal(code, 1);
    assert.match(compErr.join('\n'), /Remote Relay cleanup also failed/i);
    assert.match(compErr.join('\n'), /could not be recorded to pending-unlink\.json/i);
  }

  // 6 (P2 #5). Incomplete previous release directory (exists with package.json, missing src/server/start.ts)
  //            causes launcher fallback and must NOT block a legitimate new update.
  {
    const updDataDir = makeTempDir('papilot-pass9-incomplete-active-');
    t.after(() => fs.rmSync(updDataDir, { recursive: true, force: true }));
    const releasesDir = path.join(updDataDir, 'updates', 'releases');
    const candidateRoot = path.join(releasesDir, '0.19.0');
    const incompletePrevRoot = path.join(releasesDir, '0.18.0-incomplete');
    const baseRoot = makeTempDir('papilot-pass9-base-');
    t.after(() => fs.rmSync(baseRoot, { recursive: true, force: true }));
    fs.mkdirSync(candidateRoot, { recursive: true });
    fs.mkdirSync(incompletePrevRoot, { recursive: true });
    fs.writeFileSync(path.join(candidateRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.19.0' }));
    fs.writeFileSync(path.join(incompletePrevRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.18.0' }));
    // Deliberately omit incompletePrevRoot/src/server/start.ts so activeInstallation falls back to baseRoot.
    fs.writeFileSync(path.join(baseRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.16.0' }));
    fs.writeFileSync(
      path.join(updDataDir, 'updates', 'active.json'),
      JSON.stringify({ root: incompletePrevRoot, version: '0.18.0', id: 'upd-inc', phase: 'active' }),
    );
    const jobFile = path.join(updDataDir, 'updates', 'restart-0.19.0.json');
    fs.writeFileSync(jobFile, JSON.stringify({ id: 'upd-19-p9' }));
    fs.writeFileSync(path.join(updDataDir, 'updates', 'install.lock'), JSON.stringify({ pid: process.pid, jobId: 'upd-19-p9' }));
    let parentAlive = true;
    await restartRelease({
      id: 'upd-19-p9',
      root: candidateRoot,
      version: '0.19.0',
      previousRoot: baseRoot,
      previousVersion: '0.16.0',
      expectedPreviousId: 'upd-inc',
      data: updDataDir,
      port: 7274,
      parent: process.pid,
      service: true,
      serviceManager: 'systemd',
      jobFile,
      requireLock: true,
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        if (cmd === 'systemctl' && args.includes('stop')) parentAlive = false;
        return { status: 0 };
      },
      checkHealth: async () => true,
    });
    const activeAfter = JSON.parse(fs.readFileSync(path.join(updDataDir, 'updates', 'active.json'), 'utf8')) as { version: string; phase: string };
    assert.equal(activeAfter.version, '0.19.0');
    assert.equal(activeAfter.phase, 'active');
  }
});

test('connect Pass 10 regressions: pre-persist activity purge, pre-link pending check, WAL unlink durability, strict field types, same-relay saveLink reconciliation, and missing-root active.json', async (t) => {
  const root = makeTempDir('papilot-pass10-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1 (P1). SQLite write lock during account switch aborts BEFORE persisting Account B to oauth.json.
  {
    const dataDir = makeTempDir('papilot-pass10-sqlite-lock-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_lk_A', name: 'A', email: 'a@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_lk_A'), refresh_token: 'rt_a', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'lk-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_lk_A', at: Date.now(), kind: 'task_started', projectId: 'proj_A', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Secret A' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_lk_A',
    );
    seed.close();

    // Hold a real SQLite EXCLUSIVE write lock on papilot.sqlite while attempting CLI login as B.
    const blocker = new DatabaseSync(dbPath);
    blocker.exec('BEGIN EXCLUSIVE');

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_lk_B', name: 'B', email: 'b@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_lk_B'), refresh_token: 'rt_b', expires_in: 3600 } }],
    });
    let code = 0;
    try {
      code = await runConnectCli(['login', '--label', 'lk-box'], {
        root,
        dataDir,
        env: {},
        fetcher: mockB.fetcher,
        sleep: async () => true,
        resolveCloudflared: okCloudflared,
        checkServerRunning: async () => false,
        stdout: () => {},
        stderr: () => {},
      });
    } finally {
      try { blocker.exec('ROLLBACK'); } catch { /* ignore */ }
      try { blocker.close(); } catch { /* ignore */ }
    }
    assert.equal(code, 1, 'Locked SQLite must fail login cleanly');
    const persistedOAuth = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'oauth.json'), 'utf8')) as { user?: { id?: string } };
    assert.equal(persistedOAuth.user?.id, 'user_lk_A', 'Account B must NOT be persisted when imported activity purge fails');
  }

  // 2 (P2 #1 & #3). Malformed field types (numeric cloudUserId, string manualOnly) fail strict parsing
  //                 and abort `link` BEFORE provisioning Relay B or overwriting Relay A's link.json.
  {
    const dataDir = makeTempDir('papilot-pass10-bad-fields-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.com';
    const relayB = 'https://relay-b.example.com';
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p10_f', name: 'F', email: 'f@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p10_f'), refresh_token: 'rt_f', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'f-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const pendingPath = path.join(dataDir, 'connect', 'pending-unlink.json');
    fs.writeFileSync(pendingPath, JSON.stringify([{
      environmentId: 'env_old',
      relayUrl: relayA,
      cloudUserId: 12345,
      manualOnly: 'true',
      reason: 'old',
      recordedAt: new Date().toISOString(),
    }]));
    assert.equal(readPendingUnlinksStrict(dataDir).ok, false, 'Numeric cloudUserId / string manualOnly must be rejected strictly');

    let relayBCalls = 0;
    const linkCode = await runConnectCli(['link', '--label', 'f-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(relayB)) relayBCalls += 1;
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(linkCode, 1);
    assert.equal(relayBCalls, 0, 'Malformed pending-unlink.json must abort before provisioning Relay B');
    const stillA = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'link.json'), 'utf8')) as { relayUrl: string };
    assert.equal(stillA.relayUrl, relayA);
  }

  // 3 (P2 #2). Write-ahead pending-unlink protects against HTTP 503 + ENOSPC during unlink.
  {
    const dataDir = makeTempDir('papilot-pass10-wal-unlink-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p10_w', name: 'W', email: 'w@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p10_w'), refresh_token: 'rt_w', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'w-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Fail the 2nd write to pending-unlink.json (reason update after 503) with ENOSPC while 1st WAL write succeeds.
    const pendingPrefix = path.join(dataDir, 'connect', 'pending-unlink.json');
    let pendingWrites = 0;
    const origWrite = fs.writeFileSync;
    const writeSpy = t.mock.method(fs, 'writeFileSync', ((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(target).startsWith(pendingPrefix)) {
        pendingWrites += 1;
        if (pendingWrites >= 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return origWrite(target, data, opts);
    }) as typeof fs.writeFileSync);

    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') return new Response('{}', { status: 503 });
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 1);
    writeSpy.mock.restore();

    // WAL record must still be on disk so retrying unlink completes Relay DELETE (never reports "not linked")!
    let retryDeletes = 0;
    const retryOut: string[] = [];
    assert.equal(await runConnectCli(['unlink'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') retryDeletes += 1;
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => retryOut.push(l),
      stderr: () => {},
    }), 0);
    assert.equal(retryDeletes, 1, 'Retry unlink must execute Relay DELETE from WAL record');
    assert.match(retryOut.join('\n'), /Completed pending Papilot Connect Relay cleanup/i);
  }

  // 4 (P2 #4). Failed saveLink during same-Relay relink with successful compensating DELETE
  //            reconciles the previous local link so status does not report a deleted link as active.
  {
    const dataDir = makeTempDir('papilot-pass10-samerelay-savefail-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p10_s', name: 'S', email: 's@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p10_s'), refresh_token: 'rt_s', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 's-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const linkPath = path.join(dataDir, 'connect', 'link.json');
    const origRename = fs.renameSync;
    const renameSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === linkPath) throw Object.assign(new Error('EPERM relink rename'), { code: 'EPERM' });
      return origRename(from, to);
    }) as typeof fs.renameSync);

    assert.equal(await runConnectCli(['link', '--label', 's-box-2'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 1);
    renameSpy.mock.restore();

    const statusOut: string[] = [];
    assert.equal(await runConnectCli(['status', '--json'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => statusOut.push(l),
      stderr: () => {},
    }), 0);
    const parsed = JSON.parse(statusOut.join('\n')) as { linked: boolean };
    assert.equal(parsed.linked, false, 'Deleted same-Relay link must not remain marked active locally');
  }

  // 5 (P2 #5). An active.json record missing `root` must NOT block legitimate updates from base.
  {
    const updDataDir = makeTempDir('papilot-pass10-noroot-active-');
    t.after(() => fs.rmSync(updDataDir, { recursive: true, force: true }));
    const releasesDir = path.join(updDataDir, 'updates', 'releases');
    const candidateRoot = path.join(releasesDir, '0.19.0');
    const baseRoot = makeTempDir('papilot-pass10-base-');
    t.after(() => fs.rmSync(baseRoot, { recursive: true, force: true }));
    fs.mkdirSync(candidateRoot, { recursive: true });
    fs.writeFileSync(path.join(candidateRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.19.0' }));
    fs.writeFileSync(path.join(baseRoot, 'package.json'), JSON.stringify({ name: 'papilot', version: '0.16.0' }));
    fs.writeFileSync(
      path.join(updDataDir, 'updates', 'active.json'),
      JSON.stringify({ version: '0.18.0', id: 'upd-noroot', phase: 'active' }),
    );
    const jobFile = path.join(updDataDir, 'updates', 'restart-0.19.0.json');
    fs.writeFileSync(jobFile, JSON.stringify({ id: 'upd-19-p10' }));
    fs.writeFileSync(path.join(updDataDir, 'updates', 'install.lock'), JSON.stringify({ pid: process.pid, jobId: 'upd-19-p10' }));
    let parentAlive = true;
    await restartRelease({
      id: 'upd-19-p10',
      root: candidateRoot,
      version: '0.19.0',
      previousRoot: baseRoot,
      previousVersion: '0.16.0',
      expectedPreviousId: 'upd-noroot',
      data: updDataDir,
      port: 7274,
      parent: process.pid,
      service: true,
      serviceManager: 'systemd',
      jobFile,
      requireLock: true,
    }, () => {}, 1, {
      isAlive: () => parentAlive,
      runCommand: (cmd, args) => {
        if (cmd === 'systemctl' && args.includes('stop')) parentAlive = false;
        return { status: 0 };
      },
      checkHealth: async () => true,
    });
    const activeAfter = JSON.parse(fs.readFileSync(path.join(updDataDir, 'updates', 'active.json'), 'utf8')) as { version: string; phase: string };
    assert.equal(activeAfter.version, '0.19.0');
    assert.equal(activeAfter.phase, 'active');
  }
});


test('connect Pass 11 regressions: account-switch WAL before OAuth persist, relay-switch WAL durability, same-relay clearLink fallback revocation, and atomic rollback on cancel/save-error/lock', async (t) => {
  const root = makeTempDir('papilot-pass11-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1 (P2 #1). Account switch writes WAL pending-unlink BEFORE persisting B or deleting A's link.json.
  {
    const dataDir = makeTempDir('papilot-pass11-acct-wal-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p11_A', name: 'A', email: 'a@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_A'), refresh_token: 'rt_a', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p11-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const pendingPrefix = path.join(dataDir, 'connect', 'pending-unlink.json');
    const origWrite = fs.writeFileSync;
    const enospcSpy = t.mock.method(fs, 'writeFileSync', ((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(target).startsWith(pendingPrefix)) throw Object.assign(new Error('ENOSPC pending-unlink'), { code: 'ENOSPC' });
      return origWrite(target, data, opts);
    }) as typeof fs.writeFileSync);

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p11_B', name: 'B', email: 'b@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_B'), refresh_token: 'rt_b', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--label', 'p11-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    enospcSpy.mock.restore();
    assert.equal(code, 1);
    const oauthAfter = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'oauth.json'), 'utf8')) as { user?: { id?: string } };
    assert.equal(oauthAfter.user?.id, 'user_p11_A', 'Account B must NOT be persisted when WAL pending-unlink fails');
    assert.equal(fs.existsSync(path.join(dataDir, 'connect', 'link.json')), true, 'Account A link.json must stay intact');
  }

  // 2 (P2 #2). Relay switch writes WAL pending-unlink BEFORE overwriting link.json, so 503 + ENOSPC
  //            still leaves Relay A tracked on disk.
  {
    const dataDir = makeTempDir('papilot-pass11-relay-wal-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.com';
    const relayB = 'https://relay-b.example.com';
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p11_r', name: 'R', email: 'r@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_r'), refresh_token: 'rt_r', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'r11-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const pendingPrefix = path.join(dataDir, 'connect', 'pending-unlink.json');
    let pendingWrites = 0;
    const origWrite = fs.writeFileSync;
    const writeSpy = t.mock.method(fs, 'writeFileSync', ((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(target).startsWith(pendingPrefix)) {
        pendingWrites += 1;
        if (pendingWrites >= 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return origWrite(target, data, opts);
    }) as typeof fs.writeFileSync);

    assert.equal(await runConnectCli(['link', '--label', 'r11-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') return new Response('{}', { status: 503 });
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);
    writeSpy.mock.restore();

    const pending = JSON.parse(fs.readFileSync(pendingPrefix, 'utf8')) as Array<{ relayUrl: string }>;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.relayUrl, relayA, 'Relay A WAL cleanup record must survive 503 + ENOSPC');
  }

  // 3 (P2 #3). Same-Relay saveLink fail + clearLink rmSync EPERM + successful compensating DELETE
  //            still persists revoked:true on disk so fresh status reports linked:false.
  {
    const dataDir = makeTempDir('papilot-pass11-revoke-fallback-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p11_rev', name: 'Rev', email: 'rev@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_rev'), refresh_token: 'rt_rev', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'rev-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const linkPath = path.join(dataDir, 'connect', 'link.json');
    let linkRenames = 0;
    const origRename = fs.renameSync;
    const renameSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === linkPath) {
        linkRenames += 1;
        if (linkRenames === 1) throw Object.assign(new Error('EPERM first saveLink'), { code: 'EPERM' });
      }
      return origRename(from, to);
    }) as typeof fs.renameSync);
    const origRm = fs.rmSync;
    const rmSpy = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === linkPath) throw Object.assign(new Error('EPERM clearLink'), { code: 'EPERM' });
      return origRm(target, opts);
    }) as typeof fs.rmSync);

    assert.equal(await runConnectCli(['link', '--label', 'rev-box-2'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 1);
    renameSpy.mock.restore();
    rmSpy.mock.restore();

    const statusOut: string[] = [];
    assert.equal(await runConnectCli(['status', '--json'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: l => statusOut.push(l),
      stderr: () => {},
    }), 0);
    const statusJson = JSON.parse(statusOut.join('\n')) as { linked: boolean; linkRevoked: boolean };
    assert.equal(statusJson.linked, false);
    assert.equal(statusJson.linkRevoked, true);
  }

  // 4 (P2 #4). Cancellation during final server probe, OAuth save failure, and mid-userinfo SQLite lock
  //            all preserve Account A and its imported activity cleanly.
  {
    const dataDir = makeTempDir('papilot-pass11-atomic-oauth-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p11_atA', name: 'AtA', email: 'ata@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_atA'), refresh_token: 'rt_ata', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'at-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_p11_A', at: Date.now(), kind: 'task_started', projectId: 'proj_A', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Keep A' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_p11_atA',
    );
    seed.close();

    // 4a. Cancel during the final server probe (inside beforeOAuthPersist).
    const ac = new AbortController();
    let probeCalls = 0;
    const mockB1 = makeMockCloudAndRelay({
      user: { sub: 'user_p11_atB', name: 'AtB', email: 'atb@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_atB'), refresh_token: 'rt_atb', expires_in: 3600 } }],
    });
    const cancelCode = await runConnectCli(['login', '--label', 'at-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB1.fetcher,
      sleep: async () => true,
      signal: ac.signal,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => {
        probeCalls += 1;
        if (probeCalls === 3) ac.abort(); // abort inside beforeOAuthPersist
        return false;
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(cancelCode, 130);
    const checkCancel = new Store(dbPath);
    assert.equal(checkCancel.activityEvents().some(e => e.key === 'cloud_p11_A'), true, 'Cancel during server probe must preserve Account A imported activity');
    checkCancel.close();

    // 4b. Fail oauth.json rename -> SQLite transaction rolls back and preserves Account A imported activity.
    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const origRename = fs.renameSync;
    const oauthFailSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === oauthPath) throw Object.assign(new Error('EPERM oauth.json'), { code: 'EPERM' });
      return origRename(from, to);
    }) as typeof fs.renameSync);
    const mockB2 = makeMockCloudAndRelay({
      user: { sub: 'user_p11_atB', name: 'AtB', email: 'atb@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_atB'), refresh_token: 'rt_atb', expires_in: 3600 } }],
    });
    const saveFailCode = await runConnectCli(['login', '--label', 'at-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB2.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    oauthFailSpy.mock.restore();
    assert.equal(saveFailCode, 1);
    const checkSaveFail = new Store(dbPath);
    assert.equal(checkSaveFail.activityEvents().some(e => e.key === 'cloud_p11_A'), true, 'Failed oauth.json persist must roll back imported activity deletion');
    checkSaveFail.close();
    assert.equal(fs.existsSync(path.join(dataDir, 'connect', 'pending-unlink.json')), false, 'WAL pending-unlink must roll back when oauth.json persist fails');

    // 4c. Acquire SQLite EXCLUSIVE write lock during /oauth/userinfo (after Store is open) -> aborts before oauth.json write.
    let midBlocker: DatabaseSync | null = null;
    t.after(() => { try { midBlocker?.exec('ROLLBACK'); midBlocker?.close(); } catch { /* ignore */ } });
    const mockB3 = makeMockCloudAndRelay({
      user: { sub: 'user_p11_atB', name: 'AtB', email: 'atb@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p11_atB'), refresh_token: 'rt_atb', expires_in: 3600 } }],
    });
    const lockCode = await runConnectCli(['login', '--label', 'at-box'], {
      root,
      dataDir,
      env: {},
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/oauth/userinfo')) {
          midBlocker = new DatabaseSync(dbPath);
          midBlocker.exec('BEGIN EXCLUSIVE');
        }
        return mockB3.fetcher(input, init);
      },
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    if (midBlocker) {
      (midBlocker as DatabaseSync).exec('ROLLBACK');
      (midBlocker as DatabaseSync).close();
      midBlocker = null;
    }
    assert.equal(lockCode, 1);
    const oauthStillA = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
    assert.equal(oauthStillA.user?.id, 'user_p11_atA', 'Mid-userinfo SQLite lock must prevent Account B persistence');
  }
});


test('connect Pass 12 regressions: SQLite COMMIT failure OAuth rollback, selective relay-switch WAL rollback, refreshed orphan pendingRecords, and deferred relay-switch config persist', async (t) => {
  const root = makeTempDir('papilot-pass12-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1 (P1 + Pass 13 P1/P2). SQLite COMMIT failure strictly AFTER Account B is persisted to oauth.json:
  //   a) Hardlink backup restores Account A cleanly even if fs.writeFileSync throws ENOSPC during rollback.
  //   b) Restoration renameSync failure explicitly surfaces the unrecovered credentials error.
  //   c) Signed-out rollback calls clearDisk({ skipHooks: true }) without wiping imported activity.
  {
    const dataDir = makeTempDir('papilot-pass12-commit-fail-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p12_A', name: 'A12', email: 'a12@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_A'), refresh_token: 'rt_a12', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p12-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_p12_A', at: Date.now(), kind: 'task_started', projectId: 'proj_A', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'A12 Secret' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_p12_A',
    );
    seed.close();

    // 1a. Arm COMMIT failure ONLY AFTER Account B has been written to oauth.json, and fail all
    //     subsequent fs.writeFileSync calls with ENOSPC to prove hardlink restoration needs no new blocks.
    let bPersistedToOAuth = false;
    let commitInjected = false;
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    const origExec = DatabaseSync.prototype.exec;
    const renameObs = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      origRename(from, to);
      if (String(to) === oauthPath && !bPersistedToOAuth) {
        const cur = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
        if (cur.user?.id === 'user_p12_B') bPersistedToOAuth = true;
      }
    }) as typeof fs.renameSync);
    const writeEnospcAfterB = t.mock.method(fs, 'writeFileSync', ((target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (bPersistedToOAuth && String(target).startsWith(oauthPath)) {
        throw Object.assign(new Error('ENOSPC during oauth restore'), { code: 'ENOSPC' });
      }
      return origWrite(target, data, opts);
    }) as typeof fs.writeFileSync);
    const commitFailSpy = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (bPersistedToOAuth && !commitInjected && sql.trim().toUpperCase() === 'COMMIT') {
        commitInjected = true;
        throw new Error('SQLITE_FULL: database or disk is full on COMMIT');
      }
      return origExec.call(this, sql);
    });

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p12_B', name: 'B12', email: 'b12@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_B'), refresh_token: 'rt_b12', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--label', 'p12-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    renameObs.mock.restore();
    writeEnospcAfterB.mock.restore();
    commitFailSpy.mock.restore();

    assert.equal(bPersistedToOAuth, true, 'Test must reach Account B OAuth persistence before failing COMMIT');
    assert.equal(commitInjected, true, 'Test must inject COMMIT failure after Account B persistence');
    assert.equal(code, 1);
    const oauthAfter = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
    assert.equal(oauthAfter.user?.id, 'user_p12_A', 'Hardlink backup must restore Account A even under ENOSPC');
    assert.equal(fs.existsSync(path.join(dataDir, 'connect', 'pending-unlink.json')), false, 'WAL pending-unlink must roll back cleanly');
    const verifyStore = new Store(dbPath);
    assert.equal(verifyStore.activityEvents().some(e => e.key === 'cloud_p12_A'), true, 'Account A imported activity must stay intact');
    verifyStore.close();

    // 1b. If rollback restoration renameSync ALSO throws EPERM, the error is surfaced explicitly (never swallowed).
    let bPersisted1b = false;
    let commitInjected1b = false;
    const renameFailRestore = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === oauthPath && commitInjected1b) {
        throw Object.assign(new Error('EPERM restore rename'), { code: 'EPERM' });
      }
      origRename(from, to);
      if (String(to) === oauthPath && !bPersisted1b) {
        const cur = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
        if (cur.user?.id === 'user_p12_B') bPersisted1b = true;
      }
    }) as typeof fs.renameSync);
    const commitFail1b = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (bPersisted1b && !commitInjected1b && sql.trim().toUpperCase() === 'COMMIT') {
        commitInjected1b = true;
        throw new Error('SQLITE_FULL: commit failed');
      }
      return origExec.call(this, sql);
    });
    const mockB1b = makeMockCloudAndRelay({
      user: { sub: 'user_p12_B', name: 'B12', email: 'b12@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_B'), refresh_token: 'rt_b12', expires_in: 3600 } }],
    });
    const err1b: string[] = [];
    const code1b = await runConnectCli(['login', '--label', 'p12-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB1b.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => err1b.push(l),
    });
    renameFailRestore.mock.restore();
    commitFail1b.mock.restore();
    assert.equal(code1b, 1);
    assert.match(err1b.join('\n'), /Could not restore previous Papilot Connect credentials/i);

    // 1c. Signed-out login encountering one-shot COMMIT failure removes oauth.json WITHOUT triggering
    //     onSessionCleared hooks (so pre-existing imported activity stays intact in papilot.sqlite).
    const signedOutDir = makeTempDir('papilot-pass13-signedout-rollback-');
    t.after(() => fs.rmSync(signedOutDir, { recursive: true, force: true }));
    const soDbPath = path.join(signedOutDir, 'papilot.sqlite');
    const soOAuthPath = path.join(signedOutDir, 'connect', 'oauth.json');
    const soSeed = new Store(soDbPath);
    soSeed.importSyncedActivityEvents(
      [{ key: 'cloud_prev_keep', at: Date.now(), kind: 'task_started', projectId: 'proj_prev', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Prev Keep' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_prev',
    );
    soSeed.close();

    let soPersisted = false;
    let soCommitInjected = false;
    const soRenameObs = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      origRename(from, to);
      if (String(to) === soOAuthPath) soPersisted = true;
    }) as typeof fs.renameSync);
    const soCommitFail = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (soPersisted && !soCommitInjected && sql.trim().toUpperCase() === 'COMMIT') {
        soCommitInjected = true;
        throw new Error('SQLITE_CONSTRAINT: one-shot commit failure');
      }
      return origExec.call(this, sql);
    });
    const mockSo = makeMockCloudAndRelay({
      user: { sub: 'user_p13_new', name: 'New', email: 'new@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p13_new'), refresh_token: 'rt_new', expires_in: 3600 } }],
    });
    const soCode = await runConnectCli(['login', '--label', 'so-box'], {
      root,
      dataDir: signedOutDir,
      env: {},
      fetcher: mockSo.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    soRenameObs.mock.restore();
    soCommitFail.mock.restore();

    assert.equal(soPersisted, true);
    assert.equal(soCommitInjected, true);
    assert.equal(soCode, 1);
    assert.equal(fs.existsSync(soOAuthPath), false, 'Uncommitted oauth.json must be removed on signed-out rollback');
    const soVerify = new Store(soDbPath);
    assert.equal(soVerify.activityEvents().some(e => e.key === 'cloud_prev_keep'), true, 'Signed-out rollback must skip onSessionCleared hooks and preserve imported activity');
    soVerify.close();
  }

  // 2 (P2 #1). Relay-switch rollback removes ONLY Relay A's tentative entry, preserving Relay B's
  //            cleanup record written by ConnectService when B saveLink fails + B DELETE returns 503.
  {
    const dataDir = makeTempDir('papilot-pass12-selective-wal-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.com';
    const relayB = 'https://relay-b.example.com';
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p12_sw', name: 'Sw', email: 'sw@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_sw'), refresh_token: 'rt_sw', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'sw12-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const linkPath = path.join(dataDir, 'connect', 'link.json');
    const origRename = fs.renameSync;
    const renameSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === linkPath) throw Object.assign(new Error('EPERM link.json'), { code: 'EPERM' });
      return origRename(from, to);
    }) as typeof fs.renameSync);

    const code = await runConnectCli(['link', '--label', 'sw12-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: async (input, init) => {
        if ((init?.method || 'GET').toUpperCase() === 'DELETE') return new Response('{}', { status: 503 });
        return mock.fetcher(input, init);
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    renameSpy.mock.restore();

    assert.equal(code, 1);
    const pending = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'pending-unlink.json'), 'utf8')) as Array<{ relayUrl: string }>;
    assert.equal(pending.length, 1, 'Only Relay B cleanup record must remain after selective rollback of Relay A');
    assert.equal(pending[0]?.relayUrl, relayB);
  }

  // 3 (P2 #2). Identity regeneration orphan record is preserved in pendingRecords and NOT erased
  //            when another pre-existing pending record is present during relinking.
  {
    const dataDir = makeTempDir('papilot-pass12-orphan-refresh-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mock = makeMockCloudAndRelay({
      user: { sub: 'user_p12_or', name: 'Or', email: 'or@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_or'), refresh_token: 'rt_or', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'or12-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Seed an unrelated pre-existing pending record, then delete identity.json and run `link`.
    upsertPendingUnlink(dataDir, {
      environmentId: 'env_other_old',
      relayUrl: 'https://relay-old.example.com',
      cloudUserId: 'user_p12_or',
      reason: 'earlier failure',
      recordedAt: new Date().toISOString(),
    });
    fs.rmSync(path.join(dataDir, 'connect', 'identity.json'));

    assert.equal(await runConnectCli(['link', '--label', 'or12-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mock.fetcher,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const pending = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'pending-unlink.json'), 'utf8')) as Array<{ environmentId: string; manualOnly?: boolean }>;
    assert.ok(pending.some(p => p.environmentId === 'unknown' && p.manualOnly === true), 'Manual-only orphan record must NOT be overwritten during relink');
    assert.ok(pending.some(p => p.environmentId === 'env_other_old'), 'Pre-existing pending record must also remain intact');
  }

  // 4 (P2 #3). Same-account login switching Relays defers config.json update until Relay B succeeds.
  {
    const dataDir = makeTempDir('papilot-pass12-defer-cfg-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.com';
    const relayB = 'https://relay-b.example.com';
    const mock1 = makeMockCloudAndRelay({
      user: { sub: 'user_p12_cfg', name: 'Cfg', email: 'cfg@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_cfg'), refresh_token: 'rt_cfg1', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'cfg12-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mock1.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const mock2 = makeMockCloudAndRelay({
      user: { sub: 'user_p12_cfg', name: 'Cfg', email: 'cfg@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p12_cfg'), refresh_token: 'rt_cfg2', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--label', 'cfg12-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(relayB)) return new Response('{}', { status: 503 });
        return mock2.fetcher(input, init);
      },
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 1);
    const savedCfg = readPersistedConnectConfig(dataDir);
    assert.equal(savedCfg?.relayUrl, relayA, 'config.json must stay on Relay A when Relay B switch fails');
  }
});


test('connect Pass 14 regressions: post-rename tmp cleanup guard, update-activation CLI coordination, unreadable oauth.json guard, and non-destructive login cancel on expired token', async (t) => {
  const root = makeTempDir('papilot-pass14-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1 (P1 #1). EIO on tmp cleanup after renameSync must NOT bypass OAuth rollback on SQLite COMMIT failure.
  {
    const dataDir = makeTempDir('papilot-pass14-tmp-eio-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p14_A', name: 'A14', email: 'a14@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p14_A'), refresh_token: 'rt_a14', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'p14-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_p14_A', at: Date.now(), kind: 'task_started', projectId: 'proj_A', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'A14 Keep' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_p14_A',
    );
    seed.close();

    let bPersisted = false;
    let commitInjected = false;
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    const origExec = DatabaseSync.prototype.exec;
    const renameObs = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      origRename(from, to);
      if (String(to) === oauthPath && !bPersisted) {
        const cur = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
        if (cur.user?.id === 'user_p14_B') bPersisted = true;
      }
    }) as typeof fs.renameSync);
    const rmTmpEio = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target).startsWith(`${oauthPath}.`) && String(target).endsWith('.tmp')) {
        throw Object.assign(new Error('EIO tmp cleanup'), { code: 'EIO' });
      }
      return origRm(target, opts);
    }) as typeof fs.rmSync);
    const commitFail = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (bPersisted && !commitInjected && sql.trim().toUpperCase() === 'COMMIT') {
        commitInjected = true;
        throw new Error('SQLITE_FULL on COMMIT');
      }
      return origExec.call(this, sql);
    });

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p14_B', name: 'B14', email: 'b14@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p14_B'), refresh_token: 'rt_b14', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--label', 'p14-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    renameObs.mock.restore();
    rmTmpEio.mock.restore();
    commitFail.mock.restore();

    assert.equal(bPersisted, true);
    assert.equal(commitInjected, true);
    assert.equal(code, 1);
    const oauthAfter = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
    assert.equal(oauthAfter.user?.id, 'user_p14_A', 'Account A must be restored even if rmSync on .tmp would throw EIO');
  }

  // 2 (P1 #2). In-progress update activation/rollback blocks CLI mutations cleanly.
  {
    const dataDir = makeTempDir('papilot-pass14-upd-lock-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dataDir, 'updates'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'updates', 'active.json'), JSON.stringify({
      root: path.join(dataDir, 'updates', 'releases', '0.19.0'),
      version: '0.19.0',
      id: 'upd-in-flight',
      phase: 'starting',
      pid: process.pid,
    }));
    const errLines: string[] = [];
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => errLines.push(l),
    });
    assert.equal(code, 1);
    assert.match(errLines.join('\n'), /update restart is currently in progress/i);
  }

  // 3 (P2 #3). Unreadable oauth.json (EACCES) refuses CLI mutation and preserves oauth.json intact.
  {
    const dataDir = makeTempDir('papilot-pass14-oauth-eacces-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p14_ea', name: 'EA', email: 'ea@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p14_ea'), refresh_token: 'rt_ea', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const origRead = fs.readFileSync;
    const eaccesSpy = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === oauthPath) throw Object.assign(new Error('EACCES oauth.json'), { code: 'EACCES' });
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);

    const errLines: string[] = [];
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => errLines.push(l),
    });
    eaccesSpy.mock.restore();
    assert.equal(code, 1);
    assert.match(errLines.join('\n'), /Could not read saved oauth\.json/i);
    assert.equal(fs.existsSync(oauthPath), true, 'Unreadable oauth.json must not be deleted');
  }

  // 4 (P2 #4). Cancelled login with expired access token and invalid refresh token must NOT
  //            clear Account A's oauth.json or imported activity before authorization commits.
  {
    const dataDir = makeTempDir('papilot-pass14-cancel-expired-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p14_exp', name: 'Exp', email: 'exp@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p14_exp'), refresh_token: 'rt_expired', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'exp-box'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Expire Account A's cached access token and seed imported activity in papilot.sqlite.
    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const savedOAuth = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { expiresAtMs: number };
    savedOAuth.expiresAtMs = Date.now() - 60_000;
    fs.writeFileSync(oauthPath, JSON.stringify(savedOAuth, null, 2) + '\n');

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_p14_exp', at: Date.now(), kind: 'task_started', projectId: 'proj_exp', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Keep On Cancel' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_p14_exp',
    );
    seed.close();

    let refreshAttempts = 0;
    const ac = new AbortController();
    const cancelCode = await runConnectCli(['login', '--label', 'exp-box'], {
      root,
      dataDir,
      env: {},
      signal: ac.signal,
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/oauth/token') && String(init?.body || '').includes('refresh_token')) {
          refreshAttempts += 1;
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        return mockA.fetcher(input, init);
      },
      sleep: async () => {
        ac.abort();
        return false;
      },
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(cancelCode, 130);
    assert.equal(refreshAttempts, 0, 'Login must not refresh/clear existing token before browser authorization commits');
    assert.equal(fs.existsSync(oauthPath), true, 'Account A oauth.json must remain intact on cancel');
    const verify = new Store(dbPath);
    assert.equal(verify.activityEvents().some(e => e.key === 'cloud_p14_exp'), true, 'Account A imported activity must remain intact on cancel');
    verify.close();
  }
});


test('pass 15 regressions: fail-closed direct reads, update check before probes, safe atomic cleanup, and near-expiry switch token', async t => {
  const root = makeTempDir('papilot-pass15-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const okCloudflared = () => ({
    available: true as const,
    source: 'managed' as const,
    executablePath: '/usr/local/bin/cloudflared',
    version: '2026.2.0',
  });

  // 1 (P1 #1). EACCES reading updates/install.lock or updates/active.json must fail closed
  //            (never masked by fs.existsSync returning false).
  {
    const dataDir = makeTempDir('papilot-pass15-upd-eacces-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const updatesDir = path.join(dataDir, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const lockPath = path.join(updatesDir, 'install.lock');
    const activePath = path.join(updatesDir, 'active.json');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));
    fs.writeFileSync(activePath, JSON.stringify({ phase: 'starting', pid: process.pid }));

    const origRead = fs.readFileSync;
    const lockSpy = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === lockPath) throw Object.assign(new Error('EACCES install.lock'), { code: 'EACCES' });
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);

    const errLock: string[] = [];
    const codeLock = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => errLock.push(l),
    });
    lockSpy.mock.restore();
    assert.equal(codeLock, 1);
    assert.match(errLock.join('\n'), /Could not verify update lock state/i);

    fs.rmSync(lockPath, { force: true });
    const activeSpy = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(target) === activePath) throw Object.assign(new Error('EACCES active.json'), { code: 'EACCES' });
      return origRead(target, opts as BufferEncoding);
    }) as typeof fs.readFileSync);

    const errActive: string[] = [];
    const codeActive = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => errActive.push(l),
    });
    activeSpy.mock.restore();
    assert.equal(codeActive, 1);
    assert.match(errActive.join('\n'), /Could not verify update activation state/i);
  }

  // 2 (P1 #2). EACCES stating papilot.sqlite during cross-account switch must fail closed
  //            and restore Account A's oauth.json instead of treating the DB as absent.
  {
    const dataDir = makeTempDir('papilot-pass15-sqlite-stat-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p15_a', name: 'A', email: 'a@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_a'), refresh_token: 'rt_a', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_p15_a', at: Date.now(), kind: 'task_started', projectId: 'proj_a', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Account A' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_p15_a',
    );
    seed.close();

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p15_b', name: 'B', email: 'b@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_b'), refresh_token: 'rt_b', expires_in: 3600 } }],
    });
    const origStat = fs.statSync;
    const statSpy = t.mock.method(fs, 'statSync', ((target: fs.PathLike, opts?: unknown) => {
      if (String(target) === dbPath) throw Object.assign(new Error('EACCES papilot.sqlite'), { code: 'EACCES' });
      return origStat(target, opts as fs.StatSyncOptions);
    }) as typeof fs.statSync);

    const errLines: string[] = [];
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: l => errLines.push(l),
    });
    statSpy.mock.restore();
    assert.equal(code, 1);
    assert.match(errLines.join('\n'), /EACCES papilot\.sqlite|Failed to clear/i);
    const oauthAfter = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'oauth.json'), 'utf8')) as { user?: { id?: string } };
    assert.equal(oauthAfter.user?.id, 'user_p15_a', 'Account A oauth.json must be restored when sqlite stat fails closed');
  }

  // 3 (P2 #3). Active update activation blocks CLI mutations BEFORE network probes or checkServerRunning.
  {
    const dataDir = makeTempDir('papilot-pass15-upd-first-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dataDir, 'updates'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'updates', 'active.json'), JSON.stringify({
      root: path.join(dataDir, 'updates', 'releases', '0.19.0'),
      version: '0.19.0',
      id: 'upd-first',
      phase: 'starting',
      pid: process.pid,
    }));
    let serverChecks = 0;
    let fetchCalls = 0;
    const errLines: string[] = [];
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => {
        serverChecks += 1;
        return false;
      },
      fetcher: async () => {
        fetchCalls += 1;
        return new Response('unexpected', { status: 500 });
      },
      stdout: () => {},
      stderr: l => errLines.push(l),
    });
    assert.equal(code, 1);
    assert.equal(serverChecks, 0, 'Update activation check must run before checkServerRunning');
    assert.equal(fetchCalls, 0, 'Update activation check must run before any HTTP probes');
    assert.match(errLines.join('\n'), /update restart is currently in progress/i);
  }

  // 4 (P2 #4). Direct oauth.json probe ignores false fs.existsSync and still preserves Account A on COMMIT rollback.
  {
    const dataDir = makeTempDir('papilot-pass15-direct-oauth-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p15_direct_a', name: 'Direct A', email: 'da@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_direct_a'), refresh_token: 'rt_da', expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const dbPath = path.join(dataDir, 'papilot.sqlite');
    const seed = new Store(dbPath);
    seed.importSyncedActivityEvents(
      [{ key: 'cloud_p15_da', at: Date.now(), kind: 'task_started', projectId: 'proj_da', taskId: null, agent: null, model: null, undoneAt: null, data: { projectName: 'Direct A' } }],
      ev => `${ev.key}:${ev.at}`,
      'user_p15_direct_a',
    );
    seed.close();

    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const origExists = fs.existsSync;
    const existsSpy = t.mock.method(fs, 'existsSync', ((target: fs.PathLike) => {
      if (String(target) === oauthPath) return false;
      return origExists(target);
    }) as typeof fs.existsSync);

    let bPersistedToOAuth = false;
    const origRename = fs.renameSync;
    const renameSpy = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
      origRename(from, to);
      if (String(to) === oauthPath) {
        const parsed = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
        if (parsed.user?.id === 'user_p15_direct_b') bPersistedToOAuth = true;
      }
    }) as typeof fs.renameSync);

    const origExec = DatabaseSync.prototype.exec;
    let commitInjected = false;
    const execSpy = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (bPersistedToOAuth && sql.trim() === 'COMMIT') {
        commitInjected = true;
        throw new Error('SQLITE_IOERR simulated commit failure');
      }
      return origExec.call(this, sql);
    });

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p15_direct_b', name: 'Direct B', email: 'db@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_direct_b'), refresh_token: 'rt_db', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--no-link'], {
      root,
      dataDir,
      env: {},
      fetcher: mockB.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    execSpy.mock.restore();
    renameSpy.mock.restore();
    existsSpy.mock.restore();

    assert.equal(code, 1);
    assert.equal(bPersistedToOAuth, true);
    assert.equal(commitInjected, true);
    assert.equal(fs.existsSync(oauthPath), true, 'Account A oauth.json must be restored instead of deleted');
    const restored = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { user?: { id?: string } };
    assert.equal(restored.user?.id, 'user_p15_direct_a');
  }

  // 5 (P2 #5). Atomic writes must not call fs.rmSync(tmp) after a successful fs.renameSync,
  //            so an EIO from rmSync cannot turn a committed saveLink into a spurious failure.
  {
    const dataDir = makeTempDir('papilot-pass15-atomic-rm-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayA = 'https://relay-a.example.test';
    const relayB = 'https://relay-b.example.test';
    let deletedRelayA = 0;

    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p15_rel', name: 'Rel', email: 'rel@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_rel'), refresh_token: 'rt_rel', expires_in: 3600 } }],
      tunnelUrl: 'https://a.papilot.app',
    });
    assert.equal(await runConnectCli(['login', '--label', 'box-a'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayA },
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p15_rel', name: 'Rel', email: 'rel@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_rel'), refresh_token: 'rt_rel', expires_in: 3600 } }],
      tunnelUrl: 'https://b.papilot.app',
    });
    const origRm = fs.rmSync;
    const rmSpy = t.mock.method(fs, 'rmSync', ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (/link\.json\.[^/\\]+\.tmp$/.test(String(target))) {
        throw Object.assign(new Error('EIO on tmp cleanup after rename'), { code: 'EIO' });
      }
      return origRm(target, opts);
    }) as typeof fs.rmSync);

    const code = await runConnectCli(['login', '--label', 'box-b'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayB },
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${relayA}/v1/client/environment-links/`) && (init?.method || 'GET').toUpperCase() === 'DELETE') {
          deletedRelayA += 1;
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
        return mockB.fetcher(input, init);
      },
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    rmSpy.mock.restore();

    assert.equal(code, 0);
    assert.equal(deletedRelayA, 1, 'Previous Relay A link must be deleted after Relay B switch');
    const savedLink = JSON.parse(fs.readFileSync(path.join(dataDir, 'connect', 'link.json'), 'utf8')) as { relayUrl?: string };
    assert.equal(savedLink.relayUrl, relayB);
    assert.equal(readPersistedConnectConfig(dataDir)?.relayUrl, relayB);
  }

  // 6 (P2 #6). Account A access token within REFRESH_EARLY_MS (4 min left) and NO refresh token
  //            must still be used to DELETE Account A's Relay link on account switch.
  {
    const dataDir = makeTempDir('papilot-pass15-near-expiry-');
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const relayUrl = 'https://relay-near.example.test';
    const tokenA = makeFakeJwt('user_p15_near_a');
    let deletedWithTokenA = 0;

    const mockA = makeMockCloudAndRelay({
      user: { sub: 'user_p15_near_a', name: 'Near A', email: 'na@example.com' },
      pollSequence: [{ status: 200, body: { access_token: tokenA, expires_in: 3600 } }],
    });
    assert.equal(await runConnectCli(['login', '--label', 'near-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayUrl },
      fetcher: mockA.fetcher,
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    }), 0);

    // Move Account A's expiry to 4 minutes from now (inside REFRESH_EARLY_MS = 5 min) with no refresh token.
    const oauthPath = path.join(dataDir, 'connect', 'oauth.json');
    const savedOAuth = JSON.parse(fs.readFileSync(oauthPath, 'utf8')) as { expiresAtMs: number; refreshToken: string };
    savedOAuth.expiresAtMs = Date.now() + 4 * 60 * 1000;
    savedOAuth.refreshToken = '';
    fs.writeFileSync(oauthPath, JSON.stringify(savedOAuth, null, 2) + '\n');

    const mockB = makeMockCloudAndRelay({
      user: { sub: 'user_p15_near_b', name: 'Near B', email: 'nb@example.com' },
      pollSequence: [{ status: 200, body: { access_token: makeFakeJwt('user_p15_near_b'), refresh_token: 'rt_nb', expires_in: 3600 } }],
    });
    const code = await runConnectCli(['login', '--label', 'near-box'], {
      root,
      dataDir,
      env: { PAPILOT_RELAY_URL: relayUrl },
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${relayUrl}/v1/client/environment-links/`) && (init?.method || 'GET').toUpperCase() === 'DELETE') {
          const authHeader = new Headers(init?.headers).get('authorization');
          if (authHeader === `Bearer ${tokenA}`) {
            deletedWithTokenA += 1;
            return new Response(JSON.stringify({ deleted: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ error: 'wrong token' }), { status: 401 });
        }
        return mockB.fetcher(input, init);
      },
      sleep: async () => true,
      resolveCloudflared: okCloudflared,
      checkServerRunning: async () => false,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 0);
    assert.equal(deletedWithTokenA, 1, 'Near-expiry (4 min left) Account A token must be used for Relay DELETE');
    const pendingAfter = readPendingUnlinksStrict(dataDir);
    assert.equal(pendingAfter.ok, true);
    if (pendingAfter.ok) {
      assert.equal(pendingAfter.records.length, 0, 'No pending-unlink record should remain when DELETE succeeds');
    }
  }
});
