import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { activeInstallation, agentSdkFolder, devRevision, newerVersion, readJson, releaseVersion, stableVersion, writeJson } from '../bin/installation.mjs';
import { importLoader, killTree, tarCommand } from '../bin/agent-paths.mjs';
import { DESKTOP_DEV_TAG, DESKTOP_RELEASES, latestDesktopRelease, latestRelease, Updates, type DesktopInstallerAsset } from '../src/server/updates.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Changes } from '../src/server/changes.ts';
import { DEV_REPOSITORY, download, health, installLayer, installRelease, loaderFor, npmCli, prepareDev, probeInstallation, sleep, UpdateCanceledError } from '../src/server/update-install.ts';
import { createHash } from 'node:crypto';
import { restartRelease } from '../src/server/update-worker.ts';
import { listenForFetch } from './fixtures/loopback.ts';

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-update-test-'));
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const revision = 'a'.repeat(40), devVersion = `0.7.0-dev.${revision}`;
function fixture(overrides: Record<string, any> = {}) {
  const data = overrides.data || temporary();
  const updates = new Updates({ root: process.cwd(), data, version: '0.6.0', port: 1, supported: true, latest: async () => '0.7.0', busy: () => false, shutdown() {}, ...overrides });
  return { data, updates, close() { updates.close(); fs.rmSync(data, { recursive: true, force: true }); } };
}
test('package-managed desktop updates keep user-level agent installation available', async () => {
  const previous = process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES;
  process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES = '1';
  const desktop = fixture({ desktop: true, latestDesktop: async () => assert.fail('A managed desktop package does not check for updates') });
  const web = fixture();
  try {
    assert.equal((await desktop.updates.check()).packageManager, 'managed');
    assert.equal(desktop.updates.snapshot().canUpdate, false);
    assert.throws(() => desktop.updates.setChannel('dev'), /managed outside Papilot/);
    assert.throws(() => desktop.updates.install('0.7.0'), /managed outside Papilot/);
    assert.equal(agentSdkFolder(process.cwd(), desktop.data), path.join(desktop.data, 'agents'));
    assert.equal((await web.updates.check()).latestVersion, '0.7.0');
  } finally {
    if (previous === undefined) delete process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES;
    else process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES = previous;
    desktop.close(); web.close();
  }
});
test('the development desktop app checks its own source and only links to installers', async () => {
  const data = temporary(), downloadUrl = `${DESKTOP_RELEASES}/tag/v0.7.0`;
  const saved = { currentVersion: devVersion, latestVersion: devVersion, phase: 'restarting', pid: process.pid };
  writeJson(path.join(data, 'updates/status.json'), saved);
  writeJson(path.join(data, 'updates/channel.json'), { channel: 'dev' });
  writeJson(path.join(data, 'updates/install.lock'), { pid: process.pid });
  let failure = false, found: { version: string; downloadUrl: string } | null = { version: '0.7.0', downloadUrl };
  const f = fixture({ data, desktop: true, latest: async () => { throw new Error('must not check npm'); },
    latestDesktop: async () => { if (failure) throw new Error('offline'); return found; },
    install: async () => { assert.fail('must not install'); } });
  try {
    assert.equal(f.updates.snapshot().phase, 'idle');
    let status = await f.updates.check();
    assert.equal(status.downloadUrl, downloadUrl); assert.equal(status.phase, 'available');
    assert.equal(status.canUpdate, false); assert.equal(status.channel, undefined);
    assert.throws(() => f.updates.setChannel('dev'), /desktop updates/);
    assert.throws(() => f.updates.install('0.7.0'), /desktop updates/);
    assert.throws(() => f.updates.install(devVersion), /desktop updates/);
    assert.deepEqual(readJson(path.join(data, 'updates/status.json')), saved);
    assert.equal(readJson(path.join(data, 'updates/channel.json')).channel, 'dev');
    assert.equal(readJson(path.join(data, 'updates/install.lock')).pid, process.pid);
    failure = true; status = await f.updates.check();
    assert.match(status.error!, /Could not check/); assert.equal(status.downloadUrl, downloadUrl);
    failure = false; found = { version: '0.6.0', downloadUrl }; status = await f.updates.check();
    assert.equal(status.phase, 'idle'); assert.equal(status.error, null);
    found = { version: '0.5.0', downloadUrl }; status = await f.updates.check();
    assert.equal(status.phase, 'idle', 'Never offer a desktop downgrade');
    found = null; status = await f.updates.check();
    assert.equal(status.latestVersion, null); assert.equal(status.downloadUrl, DESKTOP_RELEASES);
  } finally { f.close(); fs.rmSync(data, { recursive: true, force: true }); }
});
const fingerprint = 'f'.repeat(64), sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// Release downloads redirect from github.com to GitHub's download host; the
// REST API, with its per-IP limit, is never used.
function githubFixture(files: Record<string, Buffer | string>) {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); requests.push(url);
    assert.equal(init?.redirect, 'manual'); assert.ok(!url.startsWith('https://api.github.com'));
    const latest = /^https:\/\/github\.com\/PapilotAI\/papilot\/releases\/latest\/download\/(.+)$/.exec(url);
    const stable = Object.keys(files).filter(name => /^v[\d.]+\//.test(name)).sort().pop()?.split('/')[0];
    if (latest) return stable ? new Response(null, { status: 302, headers: { Location: `https://github.com/PapilotAI/papilot/releases/download/${stable}/${latest[1]}` } }) : new Response('Not Found', { status: 404 });
    const download = /^https:\/\/github\.com\/PapilotAI\/papilot\/releases\/download\/(.+)$/.exec(url);
    if (download) return download[1] in files ? new Response(null, { status: 302, headers: { Location: `https://release-assets.githubusercontent.com/${download[1]}` } }) : new Response('Not Found', { status: 404 });
    const file = /^https:\/\/release-assets\.githubusercontent\.com\/(.+)$/.exec(url)?.[1];
    if (file && file in files) { const body = files[file]; return new Response(typeof body === 'string' ? body : new Uint8Array(body)); }
    return new Response('missing', { status: 404 });
  };
  return { fetcher, requests };
}
function desktopRelease(tag: string, version: string, manifest: Record<string, any> = {}) {
  const layer = Buffer.from(`layer ${version}`), name = `papilot-app-${version}.tgz`;
  const written = { format: 1, version, fingerprint, layer: { name, size: layer.length, sha256: sha256(layer) }, ...manifest };
  return { files: { [`${tag}/desktop.json`]: JSON.stringify(written), [`${tag}/${name}`]: layer },
    layer: { url: `https://github.com/PapilotAI/papilot/releases/download/${tag}/${name}`, size: layer.length, sha256: sha256(layer) } };
}
test('desktop discovery reads release downloads and offers the update layer only to the shell it was built for', async () => {
  const stable = desktopRelease('v1.1.0', '1.1.0'), dev = desktopRelease(DESKTOP_DEV_TAG, devVersion);
  const github = githubFixture({ ...stable.files, ...dev.files });
  assert.deepEqual(await latestDesktopRelease(github.fetcher, 'stable', fingerprint), { version: '1.1.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v1.1.0`, layer: stable.layer });
  assert.deepEqual(await latestDesktopRelease(github.fetcher, 'stable', 'e'.repeat(64)), { version: '1.1.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v1.1.0` }, 'Another shell needs the installer');
  assert.deepEqual(await latestDesktopRelease(github.fetcher), { version: '1.1.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v1.1.0` }, 'The development app gets no layer');
  assert.deepEqual(await latestDesktopRelease(github.fetcher, 'dev', fingerprint), { version: devVersion, downloadUrl: `${DESKTOP_RELEASES}/tag/${DESKTOP_DEV_TAG}`, layer: dev.layer });
  assert.deepEqual(await latestDesktopRelease(github.fetcher, 'dev', 'e'.repeat(64)), { version: devVersion, downloadUrl: `${DESKTOP_RELEASES}/tag/${DESKTOP_DEV_TAG}` });
  assert.ok(github.requests.includes('https://github.com/PapilotAI/papilot/releases/latest/download/desktop.json'));
  // A release without a manifest yet (or before the first nightly build) offers nothing.
  assert.equal(await latestDesktopRelease(githubFixture(stable.files).fetcher, 'dev', fingerprint), null);
  assert.equal(await latestDesktopRelease(githubFixture({}).fetcher, 'stable', fingerprint), null);
  // A layer that does not describe a safe, complete file is ignored.
  for (const manifest of [{ fingerprint: 'e'.repeat(64) }, { layer: { name: '../papilot-app-1.1.0.tgz', size: 13, sha256: 'a'.repeat(64) } }, { layer: { name: 'papilot-app-1.1.0.tgz', size: 0, sha256: 'a'.repeat(64) } }, { layer: { name: 'papilot-app-1.1.0.tgz', size: 13, sha256: 'xyz' } }]) {
    assert.equal((await latestDesktopRelease(githubFixture(desktopRelease('v1.1.0', '1.1.0', manifest).files).fetcher, 'stable', fingerprint))?.layer, undefined, JSON.stringify(manifest));
  }
  for (const [tag, version, channel] of [['v1.1.0', devVersion, 'stable'], [DESKTOP_DEV_TAG, '1.2.0', 'dev']] as const) {
    await assert.rejects(latestDesktopRelease(githubFixture(desktopRelease(tag, version).files).fetcher, channel, fingerprint), /Invalid release/);
  }
  await assert.rejects(latestDesktopRelease(githubFixture(desktopRelease('v1.1.0', '1.1.0', { format: 2 }).files).fetcher, 'stable', fingerprint), /Invalid release/, 'A newer manifest format needs a newer app');
  await assert.rejects(latestDesktopRelease(async () => new Response('', { status: 503 }), 'stable', fingerprint), /Could not check/);
  await assert.rejects(latestDesktopRelease(async () => { throw new TypeError('fetch failed'); }, 'dev', fingerprint), /Could not check/);
  // Downloads follow redirects only over HTTPS to GitHub's hosts.
  const redirect = (location: string): typeof fetch => async () => new Response(null, { status: 302, headers: { Location: location } });
  for (const location of ['http://release-assets.githubusercontent.com/x', 'https://example.com/x', 'https://githubusercontent.com.example.com/x']) {
    await assert.rejects(download('https://github.com/PapilotAI/papilot/releases/download/v1.1.0/desktop.json', redirect(location), 1024), /could not be installed/);
  }
  await assert.rejects(download('https://github.com/x', async () => new Response('x'.repeat(2048)), 1024), /could not be installed/);
});
test('a packaged desktop app updates in place with layers and links to installers for other shells', async () => {
  const data = temporary(), bundle = { root: '/app/server', version: '0.6.0', fingerprint };
  const layer = { url: 'https://github.com/x/layer.tgz', size: 10, sha256: 'a'.repeat(64) };
  writeJson(path.join(data, 'updates/channel.json'), { channel: 'dev' });
  let found: any = { version: '0.7.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v0.7.0`, layer };
  const channels: string[] = [], installed: unknown[][] = [], restarts: string[][] = [];
  const f = fixture({ data, desktop: true, bundle, latest: async () => { throw new Error('must not check npm'); },
    latestDesktop: async (channel: string) => { channels.push(channel); return found; },
    install: async () => { assert.fail('must not install npm releases'); },
    installLayer: async (d: string, v: string, l: unknown, b: unknown) => { installed.push([d, v, l, b]); return '/data/layer'; },
    restart: async (root: string, version: string) => { restarts.push([root, version]); } });
  try {
    let status = await f.updates.check();
    assert.deepEqual(channels, ['stable'], 'The web server channel preference is separate');
    assert.equal(status.channel, 'stable'); assert.equal(status.canUpdate, true); assert.equal(status.phase, 'available'); assert.equal(status.downloadUrl, undefined);
    status = f.updates.install('0.7.0'); await tick(); await tick();
    assert.deepEqual(installed, [[data, '0.7.0', layer, bundle]]);
    assert.deepEqual(restarts, [['/data/layer', '0.7.0']]);
    assert.equal(f.updates.snapshot().phase, 'restarting');
    assert.equal(readJson(path.join(data, 'updates/desktop/status.json')).phase, 'restarting');
    assert.equal(readJson(path.join(data, 'updates/status.json')), null, 'Web update state is untouched');
  } finally { f.close(); }
  // A main build for another shell needs a new installer.
  const second = temporary();
  found = { version: devVersion, downloadUrl: `${DESKTOP_RELEASES}/tag/${DESKTOP_DEV_TAG}` };
  const g = fixture({ data: second, desktop: true, bundle, latestDesktop: async (channel: string) => { channels.push(channel); return found; },
    installLayer: async () => { assert.fail('must not install'); } });
  try {
    let status = await g.updates.setChannel('dev');
    assert.equal(readJson(path.join(second, 'updates/desktop/channel.json')).channel, 'dev');
    assert.equal(status.channel, 'dev'); assert.equal(status.phase, 'available'); assert.equal(status.downloadUrl, `${DESKTOP_RELEASES}/tag/${DESKTOP_DEV_TAG}`);
    assert.throws(() => g.updates.install(devVersion), /desktop updates/);
    found = { ...found, layer }; status = await g.updates.check();
    assert.equal(status.downloadUrl, undefined); assert.equal(status.phase, 'available');
    found = { version: '0.6.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v0.6.0` }; status = await g.updates.setChannel('stable');
    assert.equal(status.phase, 'idle', 'The bundled version is current');
  } finally { g.close(); }
  // Leaving the dev channel returns to the installer's own version without a download.
  const third = temporary(), restarted: string[][] = [];
  found = { version: '0.6.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v0.6.0` };
  const h = fixture({ data: third, desktop: true, bundle, version: devVersion, latestDesktop: async () => found,
    installLayer: async () => { assert.fail('must not download the bundled version'); }, restart: async (root: string, version: string) => { restarted.push([root, version]); } });
  try {
    assert.equal(h.updates.snapshot().channel, 'dev', 'A dev build starts on the dev channel');
    const status = await h.updates.setChannel('stable');
    assert.equal(status.phase, 'available'); assert.equal(status.downloadUrl, undefined);
    h.updates.install('0.6.0'); await tick(); await tick();
    assert.deepEqual(restarted, [['/app/server', '0.6.0']]);
  } finally { h.close(); }
  // After a layer failed at launch, Retry finds the release again in the new process.
  const fourth = temporary(), retried: unknown[][] = [];
  writeJson(path.join(fourth, 'updates/desktop/status.json'), { currentVersion: '0.6.0', latestVersion: '0.7.0', phase: 'failed', error: 'did not start', pid: 1 });
  found = { version: '0.7.0', downloadUrl: `${DESKTOP_RELEASES}/tag/v0.7.0`, layer };
  const k = fixture({ data: fourth, desktop: true, bundle, latestDesktop: async () => found,
    installLayer: async (d: string, v: string, l: unknown, b: unknown) => { retried.push([d, v, l, b]); return '/data/layer'; }, restart: async () => {} });
  try {
    assert.equal(k.updates.snapshot().phase, 'failed'); assert.equal(k.updates.snapshot().latestVersion, '0.7.0');
    k.updates.install('0.7.0'); for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(retried, [[fourth, '0.7.0', layer, bundle]]);
  } finally { k.close(); }
});
test('installing a layer verifies the download, links the installer dependencies and checks that it starts', async () => {
  const data = temporary(), source = temporary(), version = '0.7.0';
  const root = path.join(source, 'package');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'papilot', version, type: 'module' }), 'desktop-layer.json': JSON.stringify({ format: 1, version, fingerprint }),
    'dist/index.html': '', 'engine/package.json': '{}', 'src/server/start.ts': '',
    'src/server/main.ts': `import http from 'node:http';\nimport { fileURLToPath } from 'node:url';\nimport fs from 'node:fs';\nhttp.createServer((_, res) => res.end(JSON.stringify({ name: 'Papilot', version: '${version}', linked: fs.existsSync(fileURLToPath(new URL('../../node_modules/tsx', import.meta.url))) }))).listen(Number(process.env.PAPILOT_PORT), '127.0.0.1');\n`,
  };
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), content); }
  const archive = path.join(source, 'layer.tgz');
  execFileSync(tarCommand(), ['-czf', archive, '-C', source, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const bytes = fs.readFileSync(archive), layer = { url: 'https://github.com/x/layer.tgz', size: bytes.length, sha256: sha256(bytes) };
  const fetcher = (body: Buffer): typeof fetch => async () => new Response(new Uint8Array(body));
  const bundle = { root: process.cwd(), fingerprint };
  try {
    const installed = await installLayer(data, version, layer, bundle, fetcher(bytes));
    assert.ok(installed.startsWith(path.join(data, 'updates/desktop/layers') + path.sep));
    assert.equal(readJson(path.join(installed, 'package.json')).version, version);
    assert.equal(fs.readlinkSync(path.join(installed, 'node_modules')), path.join(process.cwd(), 'node_modules'));
    assert.equal(fs.readlinkSync(path.join(installed, 'engine/node_modules')), path.join(process.cwd(), 'engine/node_modules'));
    assert.equal(fs.existsSync(path.join(path.dirname(installed), 'layer.tgz')), false, 'The archive is not kept');
    const damaged = Buffer.from(bytes); damaged[damaged.length - 1] ^= 1;
    await assert.rejects(installLayer(data, version, layer, bundle, fetcher(damaged)), /could not be installed/);
    await assert.rejects(installLayer(data, version, layer, { ...bundle, fingerprint: 'e'.repeat(64) }, fetcher(bytes)), /desktop updates/);
    await assert.rejects(installLayer(data, '0.7.1', layer, bundle, fetcher(bytes)), /does not match/);
    assert.deepEqual(fs.readdirSync(path.join(data, 'updates/desktop/layers')), [path.basename(path.dirname(installed))], 'Failed downloads leave nothing behind');
  } finally { fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(source, { recursive: true, force: true }); }
});
test('the installer rejects desktop calls before installing either stable or dev packages', async () => {
  const previous = process.env.PAPILOT_DESKTOP;
  process.env.PAPILOT_DESKTOP = '1';
  try {
    for (const version of ['0.7.0', devVersion]) await assert.rejects(installRelease('/unused', version), /desktop updates/);
  } finally { if (previous === undefined) delete process.env.PAPILOT_DESKTOP; else process.env.PAPILOT_DESKTOP = previous; }
});
test('release comparisons reject unsafe targets and never downgrade', () => {
  for (const version of ['latest', '../1.0.0', '1.2.3;whoami', '1.2.3-beta.1', '01.2.3', '1.2']) assert.equal(stableVersion(version), false, version);
  assert.ok(newerVersion('0.10.0', '0.9.0'));
  assert.ok(newerVersion('1.0.0', '1.0.0-beta.2'));
  assert.equal(newerVersion('0.6.0', '0.6.0'), false);
  assert.equal(newerVersion('0.6.0', '0.7.0'), false);
});
test('dev discovery reads main once and pins the package version to its exact commit', async () => {
  const requests: string[] = [];
  const fetcher: typeof fetch = async url => {
    requests.push(String(url));
    return new Response(JSON.stringify(requests.length === 1 ? { object: { sha: revision } } : { name: 'papilot', version: '0.7.0' }));
  };
  assert.equal(await latestRelease('dev', fetcher), devVersion);
  assert.deepEqual(requests, ['https://api.github.com/repos/PapilotAI/papilot/git/ref/heads/main', `https://raw.githubusercontent.com/PapilotAI/papilot/${revision}/package.json`]);
  assert.equal(devRevision(devVersion), revision);
  assert.ok(releaseVersion(devVersion));
  for (const value of ['0.7.0-dev.main', '0.7.0-dev.abc1234', `${devVersion}/../../bad`, '0.7.0-dev.' + 'A'.repeat(40)]) assert.equal(releaseVersion(value), false);
  await assert.rejects(latestRelease('dev', async () => new Response(JSON.stringify({ object: { sha: '../other' } }))), /revision/);
});
test('channel changes persist, discard stale checks, and require an advertised target from that channel', async () => {
  const pending: { channel: string; resolve: (version: string) => void }[] = [];
  const f = fixture({ latest: (channel: string) => new Promise<string>(resolve => pending.push({ channel, resolve })), install: async () => { throw new Error('fixture stop'); } });
  try {
    const old = f.updates.check();
    const next = f.updates.setChannel('dev');
    pending[1].resolve(devVersion); await next;
    pending[0].resolve('0.9.0'); await old;
    assert.equal(f.updates.snapshot().channel, 'dev');
    assert.equal(f.updates.snapshot().latestVersion, devVersion);
    assert.equal(f.updates.snapshot().phase, 'available');
    assert.throws(() => f.updates.install('0.9.0'), /Check for/);
    assert.throws(() => f.updates.setChannel('other'), /valid update channel/);
    const restored = new Updates({ root: process.cwd(), data: f.data, version: '0.7.0', port: 1, supported: true, busy: () => false, shutdown() {} });
    assert.equal(restored.snapshot().channel, 'dev'); restored.close();
    f.updates.install(devVersion);
    assert.throws(() => f.updates.setChannel('stable'), /current update/);
    await tick();
  } finally { f.close(); }
});
test('returning from dev offers stable even with a lower base version; the same dev commit is current', async () => {
  const f = fixture({ version: devVersion, latest: async (channel: string) => channel === 'dev' ? devVersion : '0.6.0', install: async () => { throw new Error('fixture stop'); } });
  try {
    await f.updates.check(); assert.equal(f.updates.snapshot().phase, 'idle');
    await f.updates.setChannel('stable'); assert.equal(f.updates.snapshot().phase, 'available');
    f.updates.install('0.6.0'); await tick(); assert.equal(f.updates.snapshot().phase, 'failed');
  } finally { f.close(); }
});
test('dev preparation builds the advertised commit, independently of a newer main, without editing its source checkout', async () => {
  const data = temporary(), source = path.join(data, 'source'), root = path.join(data, 'candidate');
  const calls: { args: string[]; cwd: string }[] = [];
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    fs.mkdirSync(source); fs.mkdirSync(root);
    git(source, ['init', '-q']); git(source, ['config', 'user.name', 'Test']); git(source, ['config', 'user.email', 'test@localhost']);
    writeJson(path.join(source, 'package.json'), { name: 'papilot', version: '0.7.0' });
    writeJson(path.join(source, 'engine/package.json'), { name: 'review' });
    git(source, ['add', '.']); git(source, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Selected']);
    const sha = git(source, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(source, 'newer.txt'), 'Not selected'); git(source, ['add', '.']);
    git(source, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Newer main']);
    const version = `0.7.0-dev.${sha}`;
    await prepareDev(root, version, 1, async (args, cwd) => { calls.push({ args, cwd }); }, async (args, cwd) => {
      if (args.includes('fetch')) { assert.equal(args.at(-1), sha); assert.ok(args.includes(DEV_REPOSITORY)); }
      return git(cwd, args.map(arg => arg === DEV_REPOSITORY ? source : arg));
    });
    assert.equal(git(root, ['rev-parse', 'HEAD']), sha);
    assert.equal(fs.existsSync(path.join(root, 'newer.txt')), false);
    assert.equal(readJson(path.join(root, 'package.json')).version, version);
    assert.equal(readJson(path.join(source, 'package.json')).version, '0.7.0');
    assert.deepEqual(calls.map(call => call.args[0]), ['ci', 'ci', 'run', 'run', 'prune', 'prune']);
    assert.deepEqual(calls.filter(call => call.args[0] === 'run').map(call => call.cwd), [path.join(root, 'engine'), root]);
    await assert.rejects(prepareDev(root, '0.7.0-dev.bad', 1), /Invalid development version/);
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});
test('dev builds tolerate test-only engine restrictions but reject incompatible runtime dependencies', async t => {
  const data = temporary(), source = path.join(data, 'source'), log = fs.openSync(path.join(data, 'install.log'), 'w');
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const npm = (cwd: string, args: string[]) => execFileSync(process.execPath, [npmCli(), ...args, '--ignore-scripts', '--engine-strict=false', '--no-audit', '--no-fund'], { cwd, stdio: ['ignore', log, log] });
  try {
    fs.mkdirSync(source);
    const dependency = path.join(source, 'fixture-incompatible');
    writeJson(path.join(dependency, 'package.json'), { name: 'fixture-incompatible', version: '1.0.0', engines: { node: '<0' } });
    npm(dependency, ['pack', '--pack-destination', source]);
    const build = `node -e "const fs = require('node:fs'); fs.accessSync('node_modules/fixture-incompatible/package.json'); fs.writeFileSync('build-ok', 'yes')"`;
    const engine = path.join(source, 'engine');
    git(source, ['init', '-q']); git(source, ['config', 'user.name', 'Test']); git(source, ['config', 'user.email', 'test@localhost']);
    for (const [name, appKind, reviewKind] of [
      ['dev-only', 'devDependencies', 'devDependencies'],
      ['app-runtime', 'dependencies', 'devDependencies'],
      ['review-runtime', 'devDependencies', 'dependencies'],
    ]) {
      writeJson(path.join(source, 'package.json'), { name: 'papilot', version: '0.7.0', scripts: { build }, [appKind]: { 'fixture-incompatible': 'file:./fixture-incompatible-1.0.0.tgz' } });
      writeJson(path.join(engine, 'package.json'), { name: 'review', version: '1.0.0', scripts: { build }, [reviewKind]: { 'fixture-incompatible': 'file:../fixture-incompatible-1.0.0.tgz' } });
      npm(source, ['install', '--package-lock-only']);
      npm(engine, ['install', '--package-lock-only']);
      git(source, ['add', '.']); git(source, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', name]);
      const revision = git(source, ['rev-parse', 'HEAD']), root = path.join(data, name); fs.mkdirSync(root);
      const preparing = prepareDev(root, `0.7.0-dev.${revision}`, log, undefined, async (args, cwd) => git(cwd, args.map(arg => arg === DEV_REPOSITORY ? source : arg)));
      if (name !== 'dev-only') await assert.rejects(preparing, /could not be installed/);
      else {
        await preparing;
        assert.equal(fs.readFileSync(path.join(root, 'build-ok'), 'utf8'), 'yes');
        assert.equal(fs.readFileSync(path.join(root, 'engine/build-ok'), 'utf8'), 'yes');
        assert.equal(fs.existsSync(path.join(root, 'node_modules/fixture-incompatible')), false);
        assert.equal(fs.existsSync(path.join(root, 'engine/node_modules/fixture-incompatible')), false);
        // The launcher reads tested agent versions from the retained devDependencies.
        const app = readJson(path.join(root, 'package.json')), review = readJson(path.join(root, 'engine/package.json'));
        assert.equal(app.version, `0.7.0-dev.${revision}`);
        assert.deepEqual(app.devDependencies, { 'fixture-incompatible': 'file:./fixture-incompatible-1.0.0.tgz' });
        assert.deepEqual(review.devDependencies, { 'fixture-incompatible': 'file:../fixture-incompatible-1.0.0.tgz' });
      }
    }
  } catch (error) { t.diagnostic(fs.readFileSync(path.join(data, 'install.log'), 'utf8')); throw error; }
  finally { fs.closeSync(log); fs.rmSync(data, { recursive: true, force: true }); }
});
test('checks are shared, transient failures preserve an available version, and forged install targets are refused', async () => {
  let release!: (value: string) => void;
  const f = fixture({ latest: () => new Promise<string>(resolve => { release = resolve; }) });
  try {
    const checking = f.updates.check(); assert.equal(f.updates.check(), checking);
    release('0.7.0'); await checking;
    assert.equal(f.updates.snapshot().phase, 'available');
    assert.throws(() => f.updates.install('0.8.0'), /Check for/);
    assert.throws(() => f.updates.install('0.7.0 --prefix /tmp/other'), /Check for/);
    const retry = f.updates.check(); release('not-a-version'); await retry;
    assert.equal(f.updates.snapshot().latestVersion, '0.7.0');
    assert.equal(f.updates.snapshot().phase, 'available');
    assert.match(f.updates.snapshot().error!, /Could not check/);
  } finally { f.close(); }
});
test('installation is deduplicated, allows ongoing work, and restarts only after tasks and HTTP operations finish', async () => {
  let done!: (root: string) => void, busy = true, installs = 0, restarts = 0;
  const f = fixture({ busy: () => busy, install: () => { installs++; return new Promise<string>(resolve => { done = resolve; }); }, restart: async () => { restarts++; } });
  try {
    await f.updates.check();
    assert.equal(f.updates.install('0.7.0').phase, 'installing');
    assert.equal(f.updates.snapshot().canCancel, undefined, 'Non-desktop npm/git installs do not advertise cancel');
    assert.equal(f.updates.install('0.7.0').phase, 'installing');
    assert.equal(installs, 1); assert.equal(f.updates.restarting, false);
    done('/prepared'); await tick();
    assert.equal(f.updates.snapshot().phase, 'waiting'); assert.equal(restarts, 0);
    const finish = f.updates.enter(); busy = false; await f.updates.activate();
    assert.equal(restarts, 0); finish(); finish();
    await tick(); assert.equal(restarts, 1); assert.equal(f.updates.restarting, true);
    await f.updates.activate(); assert.equal(restarts, 1);
  } finally { f.close(); }
});
test('failed installation and restart preserve the current version and permit a retry', async () => {
  let attempts = 0;
  const f = fixture({ install: async () => { if (++attempts === 1) throw new Error('Download failed'); return '/prepared'; }, restart: async () => { throw new Error('Cannot restart'); } });
  try {
    await f.updates.check(); f.updates.install('0.7.0'); await tick();
    assert.equal(f.updates.snapshot().phase, 'failed'); assert.equal(f.updates.snapshot().currentVersion, '0.6.0');
    assert.equal(fs.existsSync(path.join(f.data, 'updates/active.json')), false);
    f.updates.install('0.7.0'); await tick();
    assert.equal(f.updates.snapshot().phase, 'failed'); assert.match(f.updates.snapshot().error!, /Cannot restart/);
    assert.equal(fs.existsSync(path.join(f.data, 'updates/install.lock')), false);
  } finally { f.close(); }
});
test('an interrupted update is recoverable and another live installer owns the lock', async () => {
  const f = fixture();
  try {
    await f.updates.check();
    writeJson(path.join(f.data, 'updates/install.lock'), { pid: process.pid });
    assert.throws(() => f.updates.install('0.7.0'), /already updating/);
    writeJson(path.join(f.data, 'updates/status.json'), { ...f.updates.snapshot(), phase: 'restarting', pid: 2147483647 });
    const resumed = new Updates({ root: process.cwd(), data: f.data, version: '0.6.0', port: 1, supported: true, busy: () => false, shutdown() {} });
    assert.equal(resumed.snapshot().phase, 'failed'); assert.match(resumed.snapshot().error!, /interrupted/); resumed.close();
  } finally { f.close(); }
});
test('launchers select only a newer complete release inside the managed directory', () => {
  const data = temporary(), root = path.join(data, 'original'), release = path.join(data, 'updates/releases/next/node_modules/papilot');
  try {
    fs.mkdirSync(root, { recursive: true }); writeJson(path.join(root, 'package.json'), { name: 'papilot', version: '0.6.0' });
    fs.mkdirSync(path.join(release, 'src/server'), { recursive: true }); fs.writeFileSync(path.join(release, 'src/server/start.ts'), '');
    writeJson(path.join(release, 'package.json'), { name: 'papilot', version: '0.7.0' });
    writeJson(path.join(data, 'updates/active.json'), { root: release, version: '0.7.0' });
    assert.equal(activeInstallation(root, data), release);
    assert.equal(activeInstallation(release, data), release);
    writeJson(path.join(root, 'package.json'), { name: 'papilot', version: '0.8.0' });
    assert.equal(activeInstallation(root, data), root);
    writeJson(path.join(release, 'package.json'), { name: 'papilot', version: devVersion });
    writeJson(path.join(data, 'updates/active.json'), { root: release, version: devVersion, channel: 'dev' });
    assert.equal(activeInstallation(root, data), release, 'an explicit dev selection survives the original launcher');
    writeJson(path.join(release, 'package.json'), { name: 'papilot', version: '0.7.0' });
    writeJson(path.join(data, 'updates/active.json'), { root: release, version: '0.7.0', channel: 'stable' });
    assert.equal(activeInstallation(root, data), release, 'returning to stable is an explicit selection');
    writeJson(path.join(data, 'updates/active.json'), { root: release, version: '0.7.0', channel: 'dev' });
    assert.equal(activeInstallation(root, data), root, 'the channel must match the installed version');
    writeJson(path.join(data, 'updates/active.json'), { root: '/tmp/untrusted', version: '9.0.0' });
    assert.equal(activeInstallation(root, data), root);
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

async function freePort() {
  const server = net.createServer(); const port = await listenForFetch(server);
  await new Promise<void>(resolve => server.close(() => resolve())); return port;
}
async function stopTestTree(pid: number | undefined) {
  if (!pid) return;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  killTree(pid, 'SIGKILL');
  const deadline = performance.now() + 10000;
  while (alive() && performance.now() < deadline) await sleep(25);
  assert.equal(alive(), false, `Test process ${pid} did not exit; its directory was retained`);
}
function fakeRelease(root: string, version: string, broken = false) {
  fs.mkdirSync(path.join(root, 'src/server'), { recursive: true });
  writeJson(path.join(root, 'package.json'), { name: 'papilot', version, type: 'module' });
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(root, 'src/server/main.ts'), `
    import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
    const data = process.env.PAPILOT_DATA;
    fs.mkdirSync(data, {recursive:true}); fs.writeFileSync(path.join(data,'child.pid'),String(process.pid));
    ${broken ? "fs.writeFileSync(path.join(data,'papilot.sqlite'),'broken migration');" : ''}
    const server = http.createServer((req,res) => {
      let active = {}; try { active = JSON.parse(fs.readFileSync(path.join(data,'updates/active.json'),'utf8')); } catch {}
      res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ name:'Papilot', version:${JSON.stringify(broken ? 'wrong' : version)}, updateInstance:active.id }));
    }); server.listen(Number(process.env.PAPILOT_PORT),'127.0.0.1');
    process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
  `);
  fs.writeFileSync(path.join(root, 'src/server/start.ts'), '');
}
for (const version of ['0.7.0', devVersion]) for (const broken of [false, true]) test(`detached activation ${version}: ${broken ? 'restores the previous runtime and database when health checks fail' : 'starts the new runtime and retains the data directory'}`, async t => {
  const data = temporary(), root = path.join(data, 'updates/releases/next'), previousRoot = path.join(data, 'old'), port = await freePort();
  try {
    fakeRelease(root, version, broken); fakeRelease(previousRoot, '0.6.0');
    fs.writeFileSync(path.join(data, 'papilot.sqlite'), 'original database');
    fs.writeFileSync(path.join(data, 'papilot.sqlite-wal'), 'committed WAL pages');
    writeJson(path.join(data, 'updates/status.json'), { currentVersion: '0.6.0', latestVersion: version, phase: 'restarting' });
    await restartRelease({ id: 'test-instance', root, version, channel: devRevision(version) ? 'dev' : 'stable', previousRoot, previousVersion: '0.6.0', data, port, parent: 2147483647, service: false }, () => {}, broken ? 3 : 30);
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline && !(await health(port, broken ? '0.6.0' : version))) await sleep(100);
    assert.ok(await health(port, broken ? '0.6.0' : version));
    assert.equal(readJson(path.join(data, 'updates/status.json')).phase, broken ? 'failed' : 'updated');
    assert.equal(fs.readFileSync(path.join(data, 'papilot.sqlite'), 'utf8'), 'original database');
    assert.equal(fs.readFileSync(path.join(data, 'papilot.sqlite-wal'), 'utf8'), 'committed WAL pages');
    assert.equal(fs.existsSync(path.join(data, 'updates/install.lock')), false);
    assert.equal(readJson(path.join(data, 'updates/active.json'))?.version, broken ? undefined : version);
  } finally {
    // Keep a cleanup failure separate from the original health assertion.
    t.after(async () => {
      const pid = Number(fs.existsSync(path.join(data, 'child.pid')) && fs.readFileSync(path.join(data, 'child.pid'), 'utf8'));
      await stopTestTree(pid);
      await fs.promises.rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
  }
});
test('downloaded releases may start slowly before activation, but not past the deadline', async () => {
  const stage = temporary(), root = path.join(stage, 'candidate'), log = fs.openSync(path.join(stage, 'probe.log'), 'w');
  try {
    fakeRelease(root, '0.7.0');
    const main = path.join(root, 'src/server/main.ts'), original = fs.readFileSync(main, 'utf8');
    fs.writeFileSync(main, 'await new Promise(resolve => setTimeout(resolve, 1500));\n' + original);
    await probeInstallation(root, '0.7.0', stage, log, 8000);
    await assert.rejects(probeInstallation(root, '0.7.0', stage, log, 500), /did not pass its startup check/);
  }
  finally { fs.closeSync(log); fs.rmSync(stage, { recursive: true, force: true }); }
});

for (const version of ['0.7.0', devVersion]) test(`a browser install of ${version} restarts the real server and the original launcher keeps the selected version and data`, async t => {
  const folder = temporary(), original = path.join(folder, 'original'), data = path.join(original, '.papilot');
  const candidate = path.join(data, 'updates/releases/next/node_modules/papilot'), port = await freePort();
  const log = fs.openSync(path.join(folder, 'server.log'), 'w');
  const diagnostics = () => [path.join(folder, 'server.log'), path.join(data, 'updates/restart.log'), path.join(data, 'updates/server.log'), path.join(data, 'updates/status.json')].filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8')).join('\n');
  const waitForVersion = async (expected: string) => {
    // A cold launch also loads the copied server's TypeScript modules. Allow
    // it the same startup budget each time, and show its logs if it never binds.
    const deadline = performance.now() + 15000;
    do {
      if (await health(port, expected)) return;
      await sleep(100);
    } while (performance.now() < deadline);
    assert.fail(`Papilot ${expected} did not become healthy.\n${diagnostics()}`);
  };
  let started: ReturnType<typeof spawn> | undefined;
  const copy = (root: string, version: string) => {
    fs.mkdirSync(root, { recursive: true });
    fs.cpSync(path.join(process.cwd(), 'src'), path.join(root, 'src'), { recursive: true });
    fs.cpSync(path.join(process.cwd(), 'bin'), path.join(root, 'bin'), { recursive: true });
    writeJson(path.join(root, 'package.json'), { ...readJson(path.join(process.cwd(), 'package.json')), version });
    fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(path.join(process.cwd(), 'engine'), path.join(root, 'engine'), process.platform === 'win32' ? 'junction' : 'dir');
    const start = path.join(root, 'src/server/start.ts');
    fs.appendFileSync(start, "\nfs.writeFileSync(path.join(DATA, 'test-server.pid'), String(process.pid));\n");
  };
  const stop = async () => {
    const file = path.join(data, 'test-server.pid');
    const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : started?.pid;
    // A server started by the update worker is a different process; Windows
    // keeps the folder locked until the whole tree is gone.
    await stopTestTree(pid);
  };
  try {
    copy(original, '0.6.0'); copy(candidate, version);
    if (devRevision(version)) writeJson(path.join(data, 'updates/channel.json'), { channel: 'dev' });
    const { Store } = await import('../src/server/store.ts');
    const store = new Store(path.join(data, 'papilot.sqlite'));
    store.saveProject({ id: 'kept-paper', name: 'Preserved paper', path: '/unused', createdAt: 1 }); store.close();
    fs.writeFileSync(path.join(original, 'boot.ts'), `
      import { Updates } from './src/server/updates.ts';
      const check = Updates.prototype.check;
      Updates.prototype.check = function () { this.options.latest = async () => ${JSON.stringify(version)}; this.options.install = async () => ${JSON.stringify(candidate)}; return check.call(this); };
      await import('./src/server/main.ts');
    `);
    const env: NodeJS.ProcessEnv = { ...process.env, PAPILOT_PORT: String(port), PAPILOT_PUBLIC_ORIGIN: '', PAPILOT_SERVICE_MANAGER: '', XPC_SERVICE_NAME: '', PAPILOT_UPDATE_PROBE: '1' };
    delete env.PAPILOT_DATA;
    const launch = (file: string) => spawn(process.execPath, ['--import', importLoader(loaderFor(original)), path.join(original, file)], { cwd: original, env, stdio: ['ignore', log, log] });
    started = launch('boot.ts');
    await waitForVersion('0.6.0');
    const base = `http://127.0.0.1:${port}`, before = await (await fetch(base + '/api/state')).json();
    const post = (route: string, body: unknown) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Papilot-Token': before.csrf }, body: JSON.stringify(body) });
    assert.equal((await (await post('/api/updates/check', {})).json()).phase, 'available');
    assert.equal((await (await post('/api/updates/install', { version })).json()).phase, 'installing');
    await waitForVersion(version);
    // The worker records the update once its own health check, which also
    // matches the update's instance and polls every 300 ms with a 1.5 s
    // timeout, sees the new server: on a slow runner that comes seconds
    // after this test's check.
    for (let i = 0; i < 150 && readJson(path.join(data, 'updates/status.json'))?.phase !== 'updated'; i++) await sleep(100);
    assert.equal(readJson(path.join(data, 'updates/status.json')).phase, 'updated', diagnostics());
    assert.deepEqual((await (await fetch(base + '/api/state')).json()).projects.map((project: any) => project.id), ['kept-paper']);
    assert.equal(execFileSync(process.execPath, [path.join(original, 'bin/papilot.mjs'), '--data', data, '--version'], { encoding: 'utf8' }).trim(), version);
    await stop(); started = launch('src/server/main.ts');
    await waitForVersion(version);
    assert.deepEqual((await (await fetch(base + '/api/state')).json()).projects.map((project: any) => project.id), ['kept-paper']);
  } finally { t.after(async () => { await stop(); fs.closeSync(log); await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }); }
});

test('desktop discovery reads per-platform installer assets and builds direct download links', async () => {
  const installerBytes = Buffer.from('installer-binary');
  const winArm64Name = 'Papilot-1.2.0-win-arm64.exe';
  const macDmgName = 'Papilot-1.2.0-mac-arm64.dmg';
  const release = desktopRelease('v1.2.0', '1.2.0', {
    assets: {
      'win-arm64-nsis': { name: winArm64Name, size: installerBytes.length, sha256: sha256(installerBytes) },
      'mac-arm64-dmg': { name: macDmgName, size: installerBytes.length, sha256: sha256(installerBytes) },
    },
  });
  const github = githubFixture(release.files);
  const foundWin = await latestDesktopRelease(github.fetcher, 'stable', 'e'.repeat(64), { assetKey: 'win-arm64-nsis', directAssetKey: 'win-arm64-nsis' });
  assert.equal(foundWin?.downloadUrl, `${DESKTOP_RELEASES}/download/v1.2.0/${winArm64Name}`);
  assert.equal(foundWin?.releaseNotesUrl, `${DESKTOP_RELEASES}/tag/v1.2.0`);
  assert.deepEqual(foundWin?.installer, {
    assetKey: 'win-arm64-nsis',
    version: '1.2.0',
    name: winArm64Name,
    url: `${DESKTOP_RELEASES}/download/v1.2.0/${winArm64Name}`,
    size: installerBytes.length,
    sha256: sha256(installerBytes),
  });

  // Older manifests without an assets map still produce a direct stable download URL.
  const older = desktopRelease('v1.2.0', '1.2.0');
  const foundOlder = await latestDesktopRelease(githubFixture(older.files).fetcher, 'stable', 'e'.repeat(64), { assetKey: 'mac-arm64-dmg', directAssetKey: 'mac-arm64-dmg' });
  assert.equal(foundOlder?.installer, undefined);
  assert.equal(foundOlder?.downloadUrl, `${DESKTOP_RELEASES}/download/v1.2.0/${macDmgName}`);
  assert.equal(foundOlder?.releaseNotesUrl, `${DESKTOP_RELEASES}/tag/v1.2.0`);

  // Legacy Dev manifests with only the `installers` list still produce a direct download URL.
  const devVer = `1.2.0-dev.${'a'.repeat(40)}`;
  const devDmg = 'Papilot-1.2.0-dev.aaaaaaa-mac-arm64.dmg';
  const legacyDev = desktopRelease('desktop-dev', devVer, { installers: [devDmg] });
  const foundLegacyDev = await latestDesktopRelease(githubFixture(legacyDev.files).fetcher, 'dev', 'e'.repeat(64), { assetKey: 'mac-arm64-dmg', directAssetKey: 'mac-arm64-dmg' });
  assert.equal(foundLegacyDev?.downloadUrl, `${DESKTOP_RELEASES}/download/desktop-dev/${devDmg}`);
  assert.equal(foundLegacyDev?.releaseNotesUrl, `${DESKTOP_RELEASES}/tag/desktop-dev`);
});

test('desktop auto-installer stages with progress, cancels cleanly, enforces local-only activation and prefers layers', async () => {
  const bundle = { root: '/app/server', version: '0.16.0', fingerprint };
  const installer: DesktopInstallerAsset = {
    assetKey: 'win-arm64-nsis',
    version: '0.17.0',
    name: 'Papilot-0.17.0-win-arm64.exe',
    url: `${DESKTOP_RELEASES}/download/v0.17.0/Papilot-0.17.0-win-arm64.exe`,
    size: 1000,
    sha256: 'a'.repeat(64),
  };
  const release = {
    version: '0.17.0',
    downloadUrl: installer.url,
    releaseNotesUrl: `${DESKTOP_RELEASES}/tag/v0.17.0`,
    installer,
  };
  let busy = true, stageCalls = 0, finishStage!: (result: { opened?: string }) => void, rejectStage!: (error: Error) => void;
  const activated: DesktopInstallerAsset[] = [];
  const f = fixture({
    desktop: true,
    version: '0.16.0',
    bundle,
    busy: () => busy,
    latestDesktop: async () => release,
    desktopInstaller: {
      mode: 'auto-installer' as const,
      assetKey: 'win-arm64-nsis' as const,
      directAssetKey: 'win-arm64-nsis' as const,
      stage: (_target: DesktopInstallerAsset, onProgress: (d: number, t: number) => void, signal: AbortSignal) => {
        stageCalls++;
        onProgress(250, 1000);
        return new Promise<{ opened?: string }>((resolve, reject) => {
          finishStage = resolve;
          rejectStage = reject;
          signal.addEventListener('abort', () => reject(new UpdateCanceledError()), { once: true });
        });
      },
      activate: async (target: DesktopInstallerAsset) => { activated.push(target); },
    },
  });
  try {
    const localStatus = await f.updates.check(true);
    assert.equal(localStatus.phase, 'available');
    assert.equal(localStatus.downloadUrl, undefined);
    assert.equal(localStatus.updateMode, 'auto-installer');
    const remoteStatus = f.updates.snapshot(false);
    assert.equal(remoteStatus.downloadUrl, installer.url);
    assert.equal(remoteStatus.releaseNotesUrl, release.releaseNotesUrl);
    assert.throws(() => f.updates.install('0.17.0', false), /GitHub Releases/);

    // Start, observe progress, cancel cleanly.
    f.updates.install('0.17.0', true);
    await tick();
    assert.equal(f.updates.snapshot(true).phase, 'installing');
    assert.deepEqual(f.updates.snapshot(true).progress, { downloaded: 250, total: 1000 });
    assert.equal(f.updates.snapshot(true).canCancel, true);
    const afterCancel = f.updates.cancel(true);
    assert.equal(afterCancel.phase, 'available');
    assert.equal(afterCancel.progress, undefined);
    assert.equal(afterCancel.error, null);
    assert.equal(fs.existsSync(path.join(f.data, 'updates/desktop/install.lock')), false);

    // Retry and complete -> waits for requests & tasks, then activates.
    const leave = f.updates.enter();
    f.updates.install('0.17.0', true);
    await tick();
    assert.equal(stageCalls, 2);
    finishStage({});
    await tick();
    assert.equal(f.updates.snapshot(true).phase, 'waiting');
    assert.deepEqual(activated, []);
    busy = false;
    await f.updates.activate();
    assert.deepEqual(activated, [], 'Still waiting on open HTTP request');
    leave();
    await tick();
    assert.deepEqual(activated, [installer]);
    assert.equal(f.updates.snapshot(true).phase, 'restarting');
    void rejectStage;
  } finally { f.close(); }
});

test('desktop open-installer downloads and opens DMG without entering restart flow', async () => {
  const bundle = { root: '/app/server', version: '0.16.0', fingerprint };
  const installer: DesktopInstallerAsset = {
    assetKey: 'mac-arm64-dmg',
    version: '0.17.0',
    name: 'Papilot-0.17.0-mac-arm64.dmg',
    url: `${DESKTOP_RELEASES}/download/v0.17.0/Papilot-0.17.0-mac-arm64.dmg`,
    size: 500,
    sha256: 'b'.repeat(64),
  };
  const f = fixture({
    desktop: true,
    version: '0.16.0',
    bundle,
    latestDesktop: async () => ({ version: '0.17.0', downloadUrl: installer.url, releaseNotesUrl: `${DESKTOP_RELEASES}/tag/v0.17.0`, installer }),
    desktopInstaller: {
      mode: 'open-installer' as const,
      assetKey: 'mac-arm64-dmg' as const,
      directAssetKey: 'mac-arm64-dmg' as const,
      stage: async () => ({ opened: installer.name }),
      activate: async () => assert.fail('open-installer must not call activate'),
    },
  });
  try {
    const status = await f.updates.check(true);
    assert.equal(status.updateMode, 'open-installer');
    f.updates.install('0.17.0', true);
    await tick();
    await tick();
    const after = f.updates.snapshot(true);
    assert.equal(after.phase, 'available');
    assert.equal(after.openedInstaller, installer.name);
    assert.equal(fs.existsSync(path.join(f.data, 'updates/desktop/install.lock')), false);
  } finally { f.close(); }
});

test('initialInstallerError surfaces a prior WSL host installer failure', () => {
  const bundle = { root: '/app/server', version: '0.16.0', fingerprint };
  const f = fixture({
    desktop: true,
    version: '0.16.0',
    bundle,
    initialInstallerError: 'Papilot did not close before the installer could run. Close it and retry the update.',
  });
  try {
    const status = f.updates.snapshot(true);
    assert.equal(status.phase, 'failed');
    assert.match(status.error!, /did not close/);
  } finally { f.close(); }
});

test('HTTP /api/updates routes enforce per-request isLocalRequest for host installers', async t => {
  const data = temporary();
  const store = new Store(path.join(data, 'papilot.sqlite'));
  const workspace = new Workspace(store), manuscripts = new Manuscripts(), changes = new Changes();
  const bundle = { root: '/app/server', version: '0.16.0', fingerprint };
  const installer: DesktopInstallerAsset = {
    assetKey: 'win-x64-nsis',
    version: '0.17.0',
    name: 'Papilot-0.17.0-win-x64.exe',
    url: `${DESKTOP_RELEASES}/download/v0.17.0/Papilot-0.17.0-win-x64.exe`,
    size: 1000,
    sha256: 'a'.repeat(64),
  };
  let staged = 0;
  const updates = new Updates({
    root: process.cwd(), data, version: '0.16.0', port: 4000, desktop: true, bundle,
    busy: () => false, shutdown() {},
    latestDesktop: async () => ({ version: '0.17.0', downloadUrl: installer.url, releaseNotesUrl: `${DESKTOP_RELEASES}/tag/v0.17.0`, installer }),
    desktopInstaller: {
      mode: 'auto-installer',
      assetKey: 'win-x64-nsis',
      directAssetKey: 'win-x64-nsis',
      stage: async () => { staged++; return {}; },
      activate: async () => {},
    },
  });
  await updates.check(true);
  const csrf = 'test-csrf-token';
  const app = await buildApp({
    store, workspace, manuscripts, changes, updates, csrf, serialGit: gitQueue(),
    dist: null, version: '0.16.0',
    listener: { kind: 'local', port: 4000, publicOrigin: 'https://papilot.tailnet.ts.net', owner: 'author@example.com' },
  });
  t.after(async () => {
    updates.close();
    await app.close();
    store.close();
    fs.rmSync(data, { recursive: true, force: true });
  });

  const localRes = await app.inject({ method: 'GET', url: '/api/updates', headers: { host: '127.0.0.1:4000' } });
  assert.equal(localRes.statusCode, 200);
  assert.equal(localRes.json().downloadUrl, undefined);
  assert.equal(localRes.json().updateMode, 'auto-installer');

  const remoteRes = await app.inject({ method: 'GET', url: '/api/updates', headers: { host: 'papilot.tailnet.ts.net', 'tailscale-user-login': 'author@example.com' } });
  assert.equal(remoteRes.statusCode, 200);
  assert.equal(remoteRes.json().downloadUrl, installer.url);
  assert.equal(remoteRes.json().releaseNotesUrl, `${DESKTOP_RELEASES}/tag/v0.17.0`);

  const remoteInstall = await app.inject({
    method: 'POST', url: '/api/updates/install',
    headers: { host: 'papilot.tailnet.ts.net', origin: 'https://papilot.tailnet.ts.net', 'x-papilot-token': csrf, 'tailscale-user-login': 'author@example.com', 'content-type': 'application/json' },
    payload: { version: '0.17.0' },
  });
  assert.equal(remoteInstall.statusCode, 400);
  assert.equal(staged, 0, 'Remote requests must never stage or run a host desktop installer');
});

test('cancel followed immediately by install serializes cleanup and never clobbers the retry', async () => {
  const bundle = { root: '/app/server', version: '0.16.0', fingerprint };
  const installer: DesktopInstallerAsset = {
    assetKey: 'win-x64-nsis', version: '0.17.0', name: 'Papilot-0.17.0-win-x64.exe',
    url: `${DESKTOP_RELEASES}/download/v0.17.0/Papilot-0.17.0-win-x64.exe`, size: 1000, sha256: 'a'.repeat(64),
  };
  const events: string[] = [];
  let releaseFirst!: () => void, finishSecond!: (value: { opened?: string }) => void;
  const f = fixture({
    desktop: true, version: '0.16.0', bundle,
    latestDesktop: async () => ({ version: '0.17.0', downloadUrl: installer.url, releaseNotesUrl: `${DESKTOP_RELEASES}/tag/v0.17.0`, installer }),
    desktopInstaller: {
      mode: 'auto-installer' as const, assetKey: 'win-x64-nsis' as const, directAssetKey: 'win-x64-nsis' as const,
      stage: (_target: DesktopInstallerAsset, _onProgress: (d: number, t: number) => void, signal: AbortSignal) => {
        const call = events.length === 0 ? 1 : 2;
        events.push(`start:${call}`);
        return new Promise<{ opened?: string }>((resolve, reject) => {
          if (call === 1) {
            signal.addEventListener('abort', () => {
              // Simulate slow file-handle close after abort.
              releaseFirst = () => { events.push('closed:1'); reject(new UpdateCanceledError()); };
            }, { once: true });
          } else {
            finishSecond = value => { events.push('done:2'); resolve(value); };
          }
        });
      },
      activate: async () => { events.push('activate'); },
    },
  });
  try {
    await f.updates.check(true);
    f.updates.install('0.17.0', true);
    await tick();
    // Remote browser must not cancel a host installer download.
    assert.throws(() => f.updates.cancel(false), /GitHub Releases/);
    f.updates.cancel(true);
    // Immediately retry before download #1 finishes unwinding.
    f.updates.install('0.17.0', true);
    await tick();
    assert.deepEqual(events, ['start:1'], 'Retry waits for canceled download #1 to close its file handle');
    releaseFirst();
    await tick();
    await tick();
    assert.deepEqual(events, ['start:1', 'closed:1', 'start:2']);
    assert.equal(f.updates.snapshot(true).phase, 'installing');
    assert.equal(fs.existsSync(path.join(f.data, 'updates/desktop/install.lock')), true, 'Download #1 cleanup must not remove retry lock');
    finishSecond({});
    await tick();
    await tick();
    assert.deepEqual(events, ['start:1', 'closed:1', 'start:2', 'done:2', 'activate']);
  } finally { f.close(); }
});

test('WSL initialInstallerResult clears stale restarting status on success and failInstallerActivation recovers pre-stop errors', async () => {
  const data = temporary();
  const folder = path.join(data, 'updates/desktop');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'status.json'), JSON.stringify({ currentVersion: '0.16.0', latestVersion: '0.17.0', phase: 'restarting', checkedAt: 1, error: null, canUpdate: true, pid: 999999 }));
  fs.writeFileSync(path.join(folder, 'install.lock'), JSON.stringify({ pid: 999999 }));
  const bundle = { root: '/app/server', version: '0.17.0', fingerprint };
  const updates = new Updates({
    root: process.cwd(), data, version: '0.17.0', port: 4000, desktop: true, bundle,
    busy: () => false, shutdown() {},
    initialInstallerResult: { phase: 'updated', version: '0.17.0' },
  });
  try {
    const status = updates.snapshot(true);
    assert.equal(status.phase, 'updated');
    assert.equal(status.error, null);
    assert.equal(fs.existsSync(path.join(folder, 'install.lock')), false);
  } finally {
    updates.close();
    fs.rmSync(data, { recursive: true, force: true });
  }

  // Pre-stop activation error transitions restarting -> failed and releases lock.
  const installer: DesktopInstallerAsset = {
    assetKey: 'win-x64-nsis', version: '0.17.0', name: 'Papilot-0.17.0-win-x64.exe',
    url: `${DESKTOP_RELEASES}/download/v0.17.0/Papilot-0.17.0-win-x64.exe`, size: 1000, sha256: 'a'.repeat(64),
  };
  const f = fixture({
    desktop: true, version: '0.16.0', bundle: { root: '/app/server', version: '0.16.0', fingerprint },
    latestDesktop: async () => ({ version: '0.17.0', downloadUrl: installer.url, releaseNotesUrl: `${DESKTOP_RELEASES}/tag/v0.17.0`, installer }),
    desktopInstaller: {
      mode: 'auto-installer' as const, assetKey: 'win-x64-nsis' as const, directAssetKey: 'win-x64-nsis' as const,
      stage: async () => ({}),
      activate: async () => {},
    },
  });
  try {
    // Concurrent remote then local check returns local auto-installer snapshot to local caller.
    const [remoteCheck, localCheck] = await Promise.all([f.updates.check(false), f.updates.check(true)]);
    assert.equal(remoteCheck.downloadUrl, installer.url);
    assert.equal(localCheck.downloadUrl, undefined);
    assert.equal(localCheck.updateMode, 'auto-installer');

    f.updates.install('0.17.0', true);
    await tick();
    await tick();
    assert.equal(f.updates.snapshot(true).phase, 'restarting');
    f.updates.failInstallerActivation('The staged desktop installer could not be verified.');
    assert.equal(f.updates.snapshot(true).phase, 'failed');
    assert.match(f.updates.snapshot(true).error!, /could not be verified/);
    assert.equal(fs.existsSync(path.join(f.data, 'updates/desktop/install.lock')), false);
  } finally { f.close(); }
});
