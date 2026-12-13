import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const screenshotsDir = path.resolve('test-results/connect');
fs.mkdirSync(screenshotsDir, { recursive: true });

const runtime = {
  connected: true,
  authenticated: true,
  account: 'author@example.edu',
  error: null,
  models: [{ id: 'model', name: 'Research Model', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }],
};

async function verifyLayout(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);
}

try {
  // 1. Settings -> Papilot Connect (unconfigured guidance state) in desktop light & dark, and mobile.
  for (const variant of [
    { name: 'desktop-light', width: 1280, height: 800, theme: 'light' },
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark' },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light' },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
    }, variant.theme);

    const state = {
      version: '0.16.0',
      csrf: 'fixture',
      projects: [],
      tasks: [],
      requests: [],
      runtime,
      connect: {
        enabled: false,
        environmentId: 'env_1234567890abcdef1234567890abcdef',
        label: 'Lab MacBook',
        clerkPublishableKey: '',
        clerkJwtTemplate: 'papilot-relay',
        relayUrl: '',
        hostedAppUrl: '',
        linked: false,
        linkRevoked: false,
        cloudUserId: null,
        linkedAt: null,
        tunnelUrl: null,
        tunnelHostname: null,
        activeSessions: 0,
        tunnel: {
          state: 'disabled',
          pid: null,
          protocol: null,
          readyConnections: 0,
          tunnelId: null,
          tunnelName: null,
          error: null,
          cloudflared: { available: false, supported: true, reason: 'cloudflared is not installed yet.' },
        },
        remote: false,
      },
    };

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/state') return route.fulfill({ json: state });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    // Sidebar footer should stay clean with no extra Connect account button.
    await expect(page.locator('.connect-signin-chip, .connect-avatar-button')).toHaveCount(0);
    if (variant.width < 760) {
      await page.locator('.sidebar-toggle').first().click();
    }
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    const connectNav = page.locator('[data-settings-page="connect"]');
    await expect(connectNav).toBeVisible();
    await connectNav.click();
    await expect(page.getByText('Papilot Connect is not configured')).toBeVisible();
    await verifyLayout(page, `connect-unconfigured-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-settings-${variant.name}.png`) });
    assert.deepEqual(errors, [], `Page errors on ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 1b. Settings -> Papilot Connect (signed-in, linked state with Mac + Windows) in desktop dark and mobile light.
  for (const variant of [
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark' },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light' },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
    }, variant.theme);

    let linked = true;
    let switchedTo = undefined;
    let sync = {
      enabled: true,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      version: 3,
      lastSyncedAt: '2026-12-12T00:05:00.000Z',
      lastSyncedByDevice: 'LAPTOP-462ID7L6',
      lastError: null,
    };
    const makeState = () => ({
      version: '0.16.0',
      csrf: 'fixture',
      projects: [],
      tasks: [],
      requests: [],
      runtime,
      connect: {
        enabled: true,
        environmentId: 'env_1234567890abcdef1234567890abcdef',
        label: 'Chen-Mac-mini.local',
        // pk_live_* on 127.0.0.1 mounts DeviceOAuthShell cleanly with zero external Clerk CDN requests.
        clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
        clerkJwtTemplate: 'papilot-relay',
        relayUrl: 'https://relay.papilot.ai',
        hostedAppUrl: '',
        linked,
        linkRevoked: false,
        cloudUserId: linked ? 'user_demo' : null,
        linkedAt: linked ? '2026-12-11T10:00:00.000Z' : null,
        tunnelUrl: linked ? 'https://e-demo-lab.papilot.app' : null,
        tunnelHostname: linked ? 'e-demo-lab.papilot.app' : null,
        activeSessions: linked ? 2 : 0,
        tunnel: {
          state: linked ? 'connected' : 'disabled',
          pid: linked ? 4242 : null,
          protocol: linked ? 'http2' : null,
          readyConnections: linked ? 4 : 0,
          tunnelId: linked ? 'tun_demo' : null,
          tunnelName: linked ? 'papilot-env_1234' : null,
          error: null,
          cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
        },
        sync,
        remote: false,
      },
    });

    let accountProfile = {
      id: 'user_demo',
      firstName: 'Chen',
      lastName: '',
      name: 'Chen',
      email: 'author@example.edu',
      imageUrl: '',
      emails: [{ id: 'em_1', email: 'author@example.edu', primary: true, verified: true }],
      connectedAccounts: [
        { id: 'ext_1', provider: 'google', email: 'author@example.edu', label: 'author@example.edu' },
      ],
      hasPassword: false,
      activeSessionCount: 2,
      createdAt: '2026-12-11T00:00:00.000Z',
    };

    await context.route('https://relay.papilot.ai/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/v1/client/account/emails') {
        const body = route.request().postDataJSON() || {};
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        const id = 'em_2';
        accountProfile = {
          ...accountProfile,
          emails: [...accountProfile.emails, { id, email, primary: false, verified: false }],
        };
        return route.fulfill({ json: { emailId: id, profile: accountProfile } });
      }
      if (url.pathname === '/v1/client/account/emails/verify') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          emails: accountProfile.emails.map(item => item.id === body.emailId ? { ...item, verified: true } : item),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account/emails/primary') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          email: accountProfile.emails.find(item => item.id === body.emailId)?.email || accountProfile.email,
          emails: accountProfile.emails.map(item => ({ ...item, primary: item.id === body.emailId })),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account/emails/delete') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          emails: accountProfile.emails.filter(item => item.id !== body.emailId),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account/external-accounts/start') {
        const body = route.request().postDataJSON() || {};
        return route.fulfill({ json: { url: `https://example.test/oauth/${body.provider || 'github'}` } });
      }
      if (url.pathname === '/v1/client/account/external-accounts/disconnect') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          connectedAccounts: accountProfile.connectedAccounts.filter(item => item.id !== body.externalAccountId),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account') {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON() || {};
          const first = typeof body.firstName === 'string' ? body.firstName.trim() : (accountProfile.firstName || '');
          const last = typeof body.lastName === 'string' ? body.lastName.trim() : (accountProfile.lastName || '');
          accountProfile = {
            ...accountProfile,
            firstName: first || null,
            lastName: last || null,
            name: [first, last].filter(Boolean).join(' ') || accountProfile.email,
          };
        }
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/t3chat-link') {
        return route.fulfill({ json: { linked: false, maxTunnelsOverride: null } });
      }
      return route.fulfill({
        json: {
          environments: [
            {
              environmentId: 'env_windows_demo',
              label: 'LAPTOP-462ID7L6',
              linkedAt: '2026-12-11T17:54:00.000Z',
              endpoint: { httpBaseUrl: 'https://e-demo-win.papilot.app/', wsBaseUrl: 'wss://e-demo-win.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
            },
            ...(linked ? [{
              environmentId: 'env_1234567890abcdef1234567890abcdef',
              label: 'Chen-Mac-mini.local',
              linkedAt: '2026-12-11T10:00:00.000Z',
              endpoint: { httpBaseUrl: 'https://e-demo-lab.papilot.app/', wsBaseUrl: 'wss://e-demo-lab.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
            }] : []),
          ],
        },
      });
    });

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/state') return route.fulfill({ json: makeState() });
      if (pathname === '/api/connect/oauth/session') {
        return route.fulfill({
          json: {
            available: true,
            signedIn: true,
            user: { id: 'user_demo', name: 'Chen', email: 'author@example.edu', imageUrl: '' },
          },
        });
      }
      if (pathname === '/api/connect/oauth/token') {
        return route.fulfill({ json: { token: 'oat_demo_token' } });
      }
      if (pathname === '/api/connect/oauth/user') {
        const body = route.request().postDataJSON() || {};
        return route.fulfill({
          json: {
            user: {
              id: 'user_demo',
              name: typeof body.name === 'string' ? body.name : accountProfile.name,
              email: 'author@example.edu',
              imageUrl: '',
            },
          },
        });
      }
      if (pathname === '/api/connect/unlink') {
        linked = false;
        return route.fulfill({ json: makeState().connect });
      }
      if (pathname === '/api/connect/sync/config') {
        const body = route.request().postDataJSON() || {};
        sync = {
          ...sync,
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(body.scopes ? { scopes: { ...sync.scopes, ...body.scopes } } : {}),
        };
        return route.fulfill({ json: sync });
      }
      if (pathname === '/api/connect/sync/preview') {
        return route.fulfill({
          json: {
            hasCloudData: true,
            version: 3,
            updatedAt: '2026-12-12T00:05:00.000Z',
            updatedByDevice: 'LAPTOP-462ID7L6',
          },
        });
      }
      if (pathname === '/api/connect/sync/clear') {
        sync = {
          ...sync,
          enabled: false,
          version: 0,
          lastSyncedAt: null,
          lastSyncedByDevice: null,
          lastError: null,
        };
        return route.fulfill({ json: sync });
      }
      if (pathname === '/api/connect/sync/now') {
        const body = route.request().postDataJSON() || {};
        if (body.mode === 'pull') {
          return route.fulfill({ json: { action: 'noop', state: sync, appliedClientSettings: null, serverChanged: false } });
        }
        sync = {
          ...sync,
          ...(body.activate ? { enabled: true } : {}),
          version: sync.version + 1,
          lastSyncedAt: '2026-12-12T00:10:00.000Z',
          lastSyncedByDevice: 'Chen-Mac-mini.local',
        };
        return route.fulfill({ json: { action: 'pushed', state: sync, appliedClientSettings: null, serverChanged: false } });
      }
      if (pathname === '/api/connect/remote/switch') {
        const body = route.request().postDataJSON() || {};
        switchedTo = body.environmentId ?? null;
        return route.fulfill({ json: { activeRemote: switchedTo ? { environmentId: switchedTo, label: 'LAPTOP-462ID7L6' } : null } });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await expect(page.locator('.connect-signin-chip, .connect-avatar-button')).toHaveCount(0);
    if (variant.width < 760) {
      await page.locator('.sidebar-toggle').first().click();
    }
    // Sidebar shows the compact computer switcher when another computer is linked.
    const envSwitcher = page.locator('.connect-env-switcher');
    await expect(envSwitcher).toBeVisible();
    await expect(envSwitcher).toContainText('Chen-Mac-mini.local');
    await envSwitcher.click();
    await expect(page.getByRole('menuitemradio', { name: /LAPTOP-462ID7L6/ }).or(page.getByRole('menuitem', { name: /LAPTOP-462ID7L6/ }))).toBeVisible();
    await page.screenshot({ path: path.join(screenshotsDir, `connect-env-switcher-${variant.name}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    const topConnectEntry = page.locator('.settings-connect-entry[data-settings-page="connect"]');
    await expect(topConnectEntry).toBeVisible();
    await expect(topConnectEntry).toContainText('Chen');
    await expect(topConnectEntry).toContainText('Papilot Connect');
    if (variant.width < 760) {
      await verifyLayout(page, `connect-settings-browse-${variant.name}`);
      await page.screenshot({ path: path.join(screenshotsDir, `connect-settings-browse-${variant.name}.png`), animations: 'disabled' });
    }
    await topConnectEntry.click();
    await expect(page.getByText('Your other devices can access this computer through Papilot Connect.')).toBeVisible();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByText('HTTP2')).toHaveCount(0);
    const quotaMeter = page.getByRole('meter', { name: '2/3 tunnels used' });
    await expect(quotaMeter).toBeVisible();
    await expect(quotaMeter).toHaveAttribute('aria-valuemin', '0');
    await expect(quotaMeter).toHaveAttribute('aria-valuemax', '3');
    await expect(quotaMeter).toHaveAttribute('aria-valuenow', '2');
    await expect(page.getByText('Settings Sync')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear cloud data' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Linked computers' }).getByText('LAPTOP-462ID7L6', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Switch', exact: true })).toBeVisible();
    // No raw tunnel URLs cluttering the settings card.
    await expect(page.getByText('https://e-demo-lab.papilot.app')).toHaveCount(0);
    await verifyLayout(page, `connect-linked-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-linked-${variant.name}.png`), animations: 'disabled' });
    const connectToggle = page.getByRole('switch', { name: 'Papilot Connect' });
    await expect(connectToggle).toBeChecked();
    await connectToggle.click();
    await expect(connectToggle).not.toBeChecked();
    await expect(page.getByRole('meter', { name: '1/3 tunnels used' })).toBeVisible();
    // Clear cloud data -> Confirm clear resets sync to disabled (version 0).
    await page.getByRole('button', { name: 'Clear cloud data' }).click();
    await page.getByRole('button', { name: 'Confirm clear' }).click();
    const syncToggle = page.getByRole('switch', { name: 'Settings Sync' });
    await expect(syncToggle).not.toBeChecked();
    // Scope chips stay visible BEFORE enabling sync so sensitive scopes can be excluded prior to first upload.
    const memoryChip = page.getByRole('group', { name: 'Synced items' }).getByRole('button', { name: 'Memory', exact: true });
    await expect(memoryChip).toBeVisible();
    await expect(memoryChip).toHaveAttribute('aria-pressed', 'true');
    await memoryChip.click();
    await expect(memoryChip).toHaveAttribute('aria-pressed', 'false');
    await expect(syncToggle).not.toBeChecked();
    // Turning sync back on when cloud data exists opens the first-sync choice bar.
    await syncToggle.click();
    await expect(page.getByRole('button', { name: 'Merge' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use cloud' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use local' })).toBeVisible();
    await verifyLayout(page, `connect-sync-choice-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-sync-choice-${variant.name}.png`) });
    await page.getByRole('button', { name: 'Merge' }).click();
    await expect(syncToggle).toBeChecked();
    // Manage account opens the dedicated Account sub-page inside Settings without redirecting or opening a popup.
    let popupOpened = false;
    page.on('popup', () => { popupOpened = true; });
    await page.getByRole('button', { name: 'Manage account' }).click();
    await expect(page.getByRole('region', { name: 'Account settings' })).toBeVisible();
    await expect(page.getByText('Profile details')).toBeVisible();
    await expect(page.getByText('Google')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add email address' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect account' })).toBeVisible();
    assert.equal(popupOpened, false, 'Manage account must stay inside Settings');
    await verifyLayout(page, `connect-account-profile-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-profile-${variant.name}.png`) });
    await page.getByRole('button', { name: 'Update profile' }).click();
    await page.getByLabel('Last name').fill('Lin');
    // Triggering a SettingsDialog re-render (e.g. via search input) must NOT wipe the open edit form.
    if (variant.width >= 760) {
      await page.getByLabel('Search settings').fill('account');
      await page.getByLabel('Search settings').fill('');
      await expect(page.getByLabel('Last name')).toHaveValue('Lin');
    }
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-edit-${variant.name}.png`) });
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('region', { name: 'Account settings' }).getByText('Chen Lin')).toBeVisible();
    if (variant.width >= 760) {
      await expect(topConnectEntry).toContainText('Chen Lin');
    }
    // Add email -> enter verification code -> verify -> secondary email gets Set as primary / Remove.
    await page.getByRole('button', { name: 'Add email address' }).click();
    await page.getByLabel('Email address').fill('lab@example.edu');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Verify email address')).toBeVisible();
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-verify-email-${variant.name}.png`) });
    await page.getByLabel('Verification code').fill('123456');
    await page.locator('form').getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page.getByText('lab@example.edu', { exact: true })).toBeVisible();
    // Overflow menu on secondary email exposes Set as primary & Remove.
    await page.getByRole('button', { name: 'lab@example.edu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Set as primary' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Connect account opens a native floating popover menu (showing GitHub since Google is already connected).
    await page.getByRole('button', { name: 'Connect account' }).click();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toBeVisible();
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-connect-provider-${variant.name}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Security' }).click();
    await expect(page.getByText('Active devices')).toBeVisible();
    await expect(page.getByText('2 active sessions')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete account' })).toBeVisible();
    await verifyLayout(page, `connect-account-security-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-security-${variant.name}.png`) });
    await page.locator('.settings-content-header').getByRole('button', { name: 'Papilot Connect' }).click();
    await expect(page.getByText('Settings Sync')).toBeVisible();
    // Clicking Switch switches in-place via /api/connect/remote/switch with zero popups.
    const switchResponse = page.waitForResponse(res => new URL(res.url()).pathname === '/api/connect/remote/switch');
    await page.getByRole('button', { name: 'Switch', exact: true }).click();
    await switchResponse;
    assert.equal(switchedTo, 'env_windows_demo');
    assert.equal(popupOpened, false, 'Switch must stay inside the same window');
    assert.deepEqual(errors, [], `Page errors on linked ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 2. Remote tunnel sign-in gate with production pk_live_* key (`clerk.papilot.ai` on non-papilot.ai origin):
  // completes DPoP-bound RFC 8628 remote browser OAuth flow -> redeems session -> loads remote workspace.
  for (const variant of [
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark' },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light' },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
      // Avoid opening real browser tabs during headless check.
      window.open = () => null;
    }, variant.theme);

    let remoteAuthenticated = false;
    let sawStartDpop = false;
    let sawPollDpop = false;
    let sawRedeemDpop = false;
    let clerkExternalRequests = 0;

    await context.route('https://clerk.papilot.ai/**', route => {
      clerkExternalRequests += 1;
      return route.abort();
    });

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      const method = route.request().method();
      const dpopHeader = route.request().headers()['dpop'] || '';
      if (pathname === '/api/state') {
        if (!remoteAuthenticated) {
          return route.fulfill({
            status: 401,
            json: { error: 'Sign in with Papilot Connect to access this workspace.', connectAuthRequired: true },
          });
        }
        return route.fulfill({
          json: {
            version: '0.16.0',
            csrf: 'remote-csrf',
            projects: [],
            tasks: [],
            requests: [],
            runtime,
            connect: {
              enabled: true,
              environmentId: 'env_1234567890abcdef1234567890abcdef',
              label: 'Lab MacBook',
              clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
              clerkJwtTemplate: 't3-relay',
              relayUrl: 'https://relay.papilot.app',
              hostedAppUrl: '',
              linked: true,
              linkRevoked: false,
              cloudUserId: 'user_demo',
              linkedAt: '2026-12-11T10:00:00.000Z',
              tunnelUrl: 'https://relay-374165446130.papilot.app',
              tunnelHostname: 'relay-374165446130.papilot.app',
              activeSessions: 1,
              tunnel: {
                state: 'connected',
                pid: 4242,
                protocol: 'http2',
                readyConnections: 4,
                tunnelId: 'tun_demo',
                tunnelName: 'papilot-env_1234',
                error: null,
                cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
              },
              remote: true,
            },
          },
        });
      }
      if (pathname === '/api/connect/session' && method === 'GET') {
        return route.fulfill({
          json: {
            authenticated: remoteAuthenticated,
            remote: true,
            enabled: true,
            environmentId: 'env_1234567890abcdef1234567890abcdef',
            label: 'Lab MacBook',
            clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
            clerkJwtTemplate: 't3-relay',
            relayUrl: 'https://relay.papilot.app',
            remoteOAuthAvailable: true,
            expiresAt: null,
          },
        });
      }
      if (pathname === '/api/connect/remote-auth/start' && method === 'POST') {
        sawStartDpop = dpopHeader.split('.').length === 3;
        return route.fulfill({
          json: {
            flowId: 'flow_remote_demo',
            userCode: 'ABCD-5678',
            verificationUri: 'https://accounts.papilot.ai/device',
            verificationUriComplete: 'https://accounts.papilot.ai/device?user_code=ABCD-5678',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            intervalSeconds: 1,
          },
        });
      }
      if (pathname === '/api/connect/remote-auth/poll' && method === 'POST') {
        sawPollDpop = dpopHeader.split('.').length === 3;
        return route.fulfill({
          json: {
            status: 'authorized',
            credential: 'cred_remote_demo',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        });
      }
      if (pathname === '/api/connect/session' && method === 'POST') {
        sawRedeemDpop = dpopHeader.split('.').length === 3;
        remoteAuthenticated = true;
        return route.fulfill({
          json: { authenticated: true, expiresAt: new Date(Date.now() + 3600_000).toISOString(), csrf: 'remote-csrf' },
        });
      }
      if (pathname === '/api/events') {
        return remoteAuthenticated
          ? route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' })
          : route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
      }
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await expect(page.locator('.connect-gate')).toBeVisible();
    await expect(page.locator('#connect-gate-title')).toHaveText('Lab MacBook');
    const signInBtn = page.getByRole('button', { name: 'Sign in with Papilot Connect' });
    await expect(signInBtn).toBeVisible();
    await verifyLayout(page, `connect-gate-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-gate-${variant.name}.png`) });
    // Complete DPoP-bound remote browser sign-in flow and verify workspace loads cleanly.
    await signInBtn.click();
    await expect(page.locator('.connect-gate')).toHaveCount(0);
    await expect(page.locator('.app-shell')).toBeVisible();
    assert.equal(clerkExternalRequests, 0, 'Production remote gate must never load incompatible clerk.papilot.ai browser JS');
    assert.equal(sawStartDpop, true, 'Remote auth start must send browser DPoP proof');
    assert.equal(sawPollDpop, true, 'Remote auth poll must send browser DPoP proof');
    assert.equal(sawRedeemDpop, true, 'Tunnel session redeem must send browser DPoP proof');
    assert.deepEqual(errors, [], `Page errors on gate ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 3. Remote environment offline recovery banner -> "Back to this computer" switches back with local CSRF.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', 'dark');
    });
    let offline = true;
    let switchRequest = null;
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/state') {
        if (offline) {
          return route.fulfill({
            status: 502,
            json: {
              error: 'Could not reach LAPTOP-462ID7L6.',
              remoteEnvironmentOffline: true,
              csrf: 'fixture-csrf',
              activeRemote: { environmentId: 'env_windows_demo', label: 'LAPTOP-462ID7L6' },
            },
          });
        }
        return route.fulfill({
          json: {
            version: '0.16.0',
            csrf: 'fixture-csrf',
            projects: [],
            tasks: [],
            requests: [],
            runtime,
          },
        });
      }
      if (pathname === '/api/connect/remote/switch') {
        switchRequest = {
          body: route.request().postDataJSON(),
          csrf: route.request().headers()['x-papilot-token'],
          env: route.request().headers()['x-papilot-env'],
        };
        offline = false;
        return route.fulfill({ json: { activeRemote: null } });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    const backBtn = page.getByRole('button', { name: 'Back to this computer' });
    await expect(backBtn).toBeVisible();
    await verifyLayout(page, 'connect-offline-recovery');
    await page.screenshot({ path: path.join(screenshotsDir, 'connect-offline-recovery.png') });
    await backBtn.click();
    await expect(backBtn).toHaveCount(0);
    assert.deepEqual(switchRequest, { body: { environmentId: null }, csrf: 'fixture-csrf', env: 'env_windows_demo' });
    assert.deepEqual(errors, [], `Page errors on offline recovery: ${errors.join('; ')}`);
    await context.close();
  }

  // 4. Hosted HostChrome mode hides all Connect UI and makes zero /api/connect/* requests.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
    });
    const connectRequests = [];
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/connect/')) connectRequests.push(pathname);
      if (pathname === '/api/state') {
        return route.fulfill({
          json: {
            version: '0.16.0',
            csrf: 'fixture',
            projects: [],
            tasks: [],
            requests: [],
            runtime,
            host: {
              name: 'Hosted Lab',
              homeUrl: 'https://hosted.example.test',
            },
            // Even if a connect payload were ever present, `state.host` must suppress all Connect UI & calls.
            connect: {
              enabled: true,
              environmentId: 'env_hosted_ignored',
              label: 'Hosted Box',
              clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
              clerkJwtTemplate: 'papilot-relay',
              relayUrl: 'https://relay.papilot.ai',
              hostedAppUrl: '',
              linked: true,
              linkRevoked: false,
              cloudUserId: 'user_demo',
              linkedAt: '2026-12-11T10:00:00.000Z',
              tunnelUrl: 'https://e-hosted.papilot.app',
              tunnelHostname: 'e-hosted.papilot.app',
              activeSessions: 0,
              tunnel: {
                state: 'connected',
                pid: 1,
                protocol: 'http2',
                readyConnections: 1,
                tunnelId: 'tun',
                tunnelName: 'tun',
                error: null,
                cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
              },
              remote: false,
            },
          },
        });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await expect(page.locator('.connect-env-switcher')).toHaveCount(0);
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    await expect(page.locator('[data-settings-page="connect"]')).toHaveCount(0);
    assert.deepEqual(connectRequests, [], `Unexpected Connect requests in HostChrome mode: ${connectRequests.join(', ')}`);
    assert.deepEqual(errors, [], `Page errors in HostChrome mode: ${errors.join('; ')}`);
    await context.close();
  }

  console.log('Connect UI checks passed.');
} finally {
  await browser.close();
  await server.close();
}
