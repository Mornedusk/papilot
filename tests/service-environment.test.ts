import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { serviceEnvironment } from '../src/server/service-environment.ts';

test('the service resolves tools from the installing shell and retains an explicit override on reinstall', { skip: process.platform === 'win32' && 'the background service is macOS-only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-service-'));
  try {
    const shellTools = path.join(root, 'shell'), compatibleTools = path.join(root, 'compatible');
    for (const [directory, version] of [[shellTools, '3.14'], [compatibleTools, '3.12']]) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'python3'), `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    }
    const inherited = { PATH: `${shellTools}:/usr/bin:/bin`, PAPILOT_PUBLIC_ORIGIN: 'https://host.example:8443' };
    // Homebrew can install Node and the incompatible Python in the same directory.
    const executable = path.join(shellTools, 'node');
    const initial = serviceEnvironment(root, os.homedir(), executable, inherited);
    assert.equal(execFileSync('/usr/bin/env', ['python3'], { env: initial, encoding: 'utf8' }).trim(), '3.14');
    const configured = serviceEnvironment(root, os.homedir(), executable, { ...inherited, PAPILOT_SERVICE_PATH: compatibleTools });
    const reinstalled = serviceEnvironment(root, os.homedir(), executable, inherited, configured);
    assert.equal(execFileSync('/usr/bin/env', ['python3'], { env: reinstalled, encoding: 'utf8' }).trim(), '3.12');
    assert.equal(reinstalled.PAPILOT_SERVICE_PATH, compatibleTools);
    assert.equal(reinstalled.PAPILOT_PUBLIC_ORIGIN, inherited.PAPILOT_PUBLIC_ORIGIN);
    const cleared = serviceEnvironment(root, os.homedir(), executable, { ...inherited, PAPILOT_SERVICE_PATH: '' }, configured);
    assert.equal(execFileSync('/usr/bin/env', ['python3'], { env: cleared, encoding: 'utf8' }).trim(), '3.14');
    assert.equal(cleared.PAPILOT_SERVICE_PATH, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('service paths keep the selected Node, exclude relative entries and do not copy unrelated environment', { skip: process.platform === 'win32' && 'the background service is macOS-only' }, () => {
  const env = serviceEnvironment('/app', '/user', '/node/bin/node', {
    PATH: ':/custom/bin:.:../tools:/custom/bin:/bin',
    PAPILOT_SERVICE_PATH: '/python/bin:relative',
    PRIVATE_TOKEN: 'not-a-service-setting',
  });
  const entries = env.PATH.split(path.delimiter);
  assert.equal(entries[0], '/python/bin');
  assert.equal(entries[1], '/node/bin');
  assert.ok(entries.indexOf('/python/bin') < entries.indexOf('/custom/bin'));
  assert.ok(entries.every(p => path.isAbsolute(p)));
  assert.equal(entries.length, new Set(entries).size);
  assert.equal(env.PRIVATE_TOKEN, undefined);
  assert.equal(env.HOME, '/user');
});

test('service PATH keeps checkout devDependencies behind host PATH and Homebrew and only persists explicit PAPILOT_CODEX_BIN', { skip: process.platform === 'win32' && 'the background service is macOS-only' }, () => {
  const previous = { PAPILOT_CODEX_BIN: '/old/nvm/bin/codex', PAPILOT_SERVICE_PATH: '/python/bin' };
  // Simulates `npm run service:install` / `npx`, which prepend `<root>/node_modules/.bin` to PATH.
  const reinstalled = serviceEnvironment('/app', '/user', '/node/bin/node', { PATH: '/app/node_modules/.bin/:/custom/bin:/usr/bin:/bin' }, previous);
  const entries = reinstalled.PATH.split(path.delimiter);
  assert.ok(entries.indexOf('/custom/bin') < entries.indexOf('/app/node_modules/.bin'), 'installing shell PATH must beat checkout devDependencies');
  const expectedFallback = process.platform === 'linux' ? '/usr/local/bin' : '/opt/homebrew/bin';
  assert.ok(entries.indexOf(expectedFallback) >= 0 && entries.indexOf(expectedFallback) < entries.indexOf('/app/node_modules/.bin'), 'platform fallback bin must beat checkout devDependencies even when absent from inherited PATH');
  assert.equal(reinstalled.PAPILOT_CODEX_BIN, undefined, 'reinstalling without an explicit PAPILOT_CODEX_BIN drops stale overrides');
  const explicit = serviceEnvironment('/app', '/user', '/node/bin/node', { PATH: '/custom/bin:/usr/bin:/bin', PAPILOT_CODEX_BIN: '/explicit/codex' }, previous);
  assert.equal(explicit.PAPILOT_CODEX_BIN, '/explicit/codex', 'an explicit PAPILOT_CODEX_BIN is preserved');

  // Symlinked checkout paths (e.g. npm run service:install via a symlinked directory) must still demote node_modules/.bin.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-service-symlink-'));
  try {
    const realRoot = path.join(tmp, 'real-app');
    const linkRoot = path.join(tmp, 'link-app');
    fs.mkdirSync(path.join(realRoot, 'node_modules/.bin'), { recursive: true });
    fs.symlinkSync(realRoot, linkRoot, 'dir');
    const envWithSymlink = serviceEnvironment(fs.realpathSync(realRoot), '/user', '/node/bin/node', {
      PATH: `${path.join(linkRoot, 'node_modules/.bin')}:/custom/bin:/usr/bin:/bin`,
    });
    const symlinkEntries = envWithSymlink.PATH.split(path.delimiter);
    assert.equal(symlinkEntries.includes(path.join(linkRoot, 'node_modules/.bin')), false, 'symlinked checkout node_modules/.bin must be stripped from inherited PATH');
    assert.ok(symlinkEntries.indexOf('/custom/bin') < symlinkEntries.indexOf(path.join(fs.realpathSync(realRoot), 'node_modules/.bin')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
