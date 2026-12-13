import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import {
  activateDesktopInstaller,
  createElectronFetch,
  detectDesktopInstall,
  openDownloadedInstaller,
  parseCodesignInfo,
  prepareDesktopHandoff,
  stageDesktopInstaller,
  validateInstallerTarget,
  verifyMacZipBundle,
  type DesktopInstallCapability,
  type ElectronClientRequest,
} from '../desktop/desktop-update.ts';
import { BackendStopError } from '../desktop/runtime.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-desktop-update-'));

test('parseCodesignInfo distinguishes Developer ID signatures from ad-hoc signatures', () => {
  const signed = parseCodesignInfo([
    'Executable=/Applications/Papilot.app/Contents/MacOS/Papilot',
    'Identifier=ai.papilot.desktop',
    'Authority=Developer ID Application: Papilot Inc (TEAM123456)',
    'Authority=Developer ID Certification Authority',
    'TeamIdentifier=TEAM123456',
  ].join('\n'));
  assert.deepEqual(signed, { developerId: true, identifier: 'ai.papilot.desktop', teamId: 'TEAM123456' });

  const adhoc = parseCodesignInfo([
    'Identifier=ai.papilot.desktop',
    'Signature=adhoc',
    'TeamIdentifier=not set',
  ].join('\n'));
  assert.deepEqual(adhoc, { developerId: false, identifier: 'ai.papilot.desktop', teamId: '' });
  assert.equal(parseCodesignInfo('no identifier'), null);
});

test('detectDesktopInstall selects the right strategy across Windows, macOS and Linux', async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  if (process.platform !== 'win32') {
    // macOS: signed + writable -> auto-installer mac-zip; ad-hoc -> open-installer mac-dmg.
    const appsDir = path.join(root, 'Applications');
    const appBundle = path.join(appsDir, 'Papilot.app');
    const macExec = path.join(appBundle, 'Contents/MacOS/Papilot');
    fs.mkdirSync(path.dirname(macExec), { recursive: true });
    fs.writeFileSync(macExec, '');
    const macSigned = await detectDesktopInstall(path.join(root, 'data'), {
      platform: 'darwin',
      arch: 'arm64',
      execPath: macExec,
      env: {},
      inspectMacSignature: async () => ({ developerId: true, identifier: 'ai.papilot.desktop', teamId: 'TEAM123456' }),
    });
    assert.equal(macSigned.mode, 'auto-installer');
    assert.equal(macSigned.kind, 'mac-zip');
    assert.equal(macSigned.assetKey, 'mac-arm64-zip');
    assert.equal(macSigned.directAssetKey, 'mac-arm64-dmg');
    assert.equal(macSigned.targetPath, appBundle);

    const macAdhoc = await detectDesktopInstall(path.join(root, 'data'), {
      platform: 'darwin',
      arch: 'x64',
      execPath: macExec,
      env: {},
      inspectMacSignature: async () => ({ developerId: false, identifier: 'ai.papilot.desktop', teamId: '' }),
    });
    assert.equal(macAdhoc.mode, 'open-installer');
    assert.equal(macAdhoc.kind, 'mac-dmg');
    assert.equal(macAdhoc.assetKey, 'mac-x64-dmg');

    // Linux AppImage: writable -> auto-installer.
    const appImage = path.join(root, 'Papilot.AppImage');
    fs.writeFileSync(appImage, 'appimage');
    const linuxAuto = await detectDesktopInstall(path.join(root, 'data'), {
      platform: 'linux',
      arch: 'x64',
      execPath: '/tmp/.mount_papilot/papilot',
      env: { APPIMAGE: appImage },
    });
    assert.equal(linuxAuto.mode, 'auto-installer');
    assert.equal(linuxAuto.kind, 'linux-appimage');
    assert.equal(linuxAuto.assetKey, 'linux-x64-appimage');
  }

  const macTranslocated = await detectDesktopInstall(path.join(root, 'data'), {
    platform: 'darwin',
    arch: 'arm64',
    execPath: '/private/var/folders/xx/AppTranslocation/abc/d/Papilot.app/Contents/MacOS/Papilot',
    env: {},
    inspectMacSignature: async () => ({ developerId: true, identifier: 'ai.papilot.desktop', teamId: 'TEAM123456' }),
  });
  assert.equal(macTranslocated.mode, 'open-installer');
  assert.equal(macTranslocated.kind, 'mac-dmg');

  const linuxUnpacked = await detectDesktopInstall(path.join(root, 'data'), {
    platform: 'linux',
    arch: 'x64',
    execPath: '/opt/papilot/papilot',
    env: {},
  });
  assert.equal(linuxUnpacked.mode, 'open-installer');
  assert.equal(linuxUnpacked.kind, 'linux-open');

  // Windows Portable (x64 & arm64): writable -> auto-installer; missing -> open-installer.
  const portableExe = path.join(root, 'Papilot-0.16.0-win-arm64-portable.exe');
  fs.writeFileSync(portableExe, 'portable');
  const winPortable = await detectDesktopInstall(path.join(root, 'data'), {
    platform: 'win32',
    arch: 'arm64',
    execPath: portableExe,
    env: { PORTABLE_EXECUTABLE_FILE: portableExe },
  });
  assert.equal(winPortable.mode, 'auto-installer');
  assert.equal(winPortable.kind, 'win-portable');
  assert.equal(winPortable.assetKey, 'win-arm64-portable');

  const winUnregistered = await detectDesktopInstall(path.join(root, 'data'), {
    platform: 'win32',
    arch: 'x64',
    execPath: 'C:\\Temp\\Papilot.exe',
    env: {},
    queryWindowsInstallLocation: async () => null,
  });
  assert.equal(winUnregistered.mode, 'open-installer');
  assert.equal(winUnregistered.assetKey, 'win-x64-nsis');

  // Unpackaged development build -> manual with exact direct asset key.
  const devMac = await detectDesktopInstall(path.join(root, 'data'), {
    platform: 'darwin',
    arch: 'arm64',
    execPath: '/Applications/Papilot.app/Contents/MacOS/Papilot',
    env: {},
    isPackaged: false,
  });
  assert.equal(devMac.mode, 'manual');
  assert.equal(devMac.directAssetKey, 'mac-arm64-dmg');
});

test('validateInstallerTarget rejects mismatched asset keys, bad filenames and untrusted URLs', () => {
  const cap: DesktopInstallCapability = {
    platform: 'win32', arch: 'arm64', mode: 'auto-installer', kind: 'win-nsis',
    assetKey: 'win-arm64-nsis', directAssetKey: 'win-arm64-nsis', targetPath: 'C:\\Papilot\\Papilot.exe',
  };
  const valid = {
    assetKey: 'win-arm64-nsis',
    version: '0.17.0',
    name: 'Papilot-0.17.0-win-arm64.exe',
    url: 'https://github.com/PapilotAI/papilot/releases/download/v0.17.0/Papilot-0.17.0-win-arm64.exe',
    size: 1024,
    sha256: 'a'.repeat(64),
  };
  assert.deepEqual(validateInstallerTarget(valid, cap), valid);
  assert.throws(() => validateInstallerTarget({ ...valid, assetKey: 'win-x64-nsis' }, cap), /does not match/);
  assert.throws(() => validateInstallerTarget({ ...valid, name: '../evil.exe' }, cap), /Invalid desktop installer name/);
  assert.throws(() => validateInstallerTarget({ ...valid, url: 'https://example.com/Papilot-0.17.0-win-arm64.exe' }, cap), /Untrusted/);
  assert.throws(() => validateInstallerTarget({ ...valid, url: 'https://github.com/attacker/evil/releases/download/v0.17.0/Papilot-0.17.0-win-arm64.exe' }, cap), /Untrusted/);
  assert.throws(() => validateInstallerTarget({ ...valid, url: 'https://raw.githubusercontent.com/attacker/evil/main/Papilot-0.17.0-win-arm64.exe' }, cap), /Untrusted/);
  assert.throws(() => validateInstallerTarget({ ...valid, url: 'https://github.com/PapilotAI/papilot/releases/download/v0.17.0/other.exe' }, cap), /Untrusted/);
});

test('createElectronFetch handles manual 302 redirects and streaming abort without rejecting redirects', async () => {
  const aborted: string[] = [];
  const fetcher = createElectronFetch(options => {
    const req = new EventEmitter() as EventEmitter & ElectronClientRequest;
    req.setHeader = () => {};
    req.abort = () => { aborted.push(options.url); };
    req.end = () => {
      queueMicrotask(() => {
        if (options.url.includes('/redirect')) {
          req.emit('redirect', 302, 'GET', 'https://release-assets.githubusercontent.com/final.bin', { location: 'https://release-assets.githubusercontent.com/final.bin' });
          req.emit('error', new Error('Redirect was cancelled'));
          return;
        }
        const res = new EventEmitter() as EventEmitter & { statusCode: number; statusMessage: string; headers: Record<string, string> };
        res.statusCode = 200;
        res.statusMessage = 'OK';
        res.headers = { 'content-length': '5' };
        req.emit('response', res);
        queueMicrotask(() => {
          res.emit('data', Buffer.from('hello'));
          res.emit('end');
        });
      });
    };
    return req;
  });

  const redirectRes = await fetcher('https://github.com/PapilotAI/papilot/releases/download/v1/redirect', { redirect: 'manual' });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get('location'), 'https://release-assets.githubusercontent.com/final.bin');
  assert.equal(aborted.length, 1);

  const bodyRes = await fetcher('https://release-assets.githubusercontent.com/final.bin', { redirect: 'manual' });
  assert.equal(bodyRes.status, 200);
  assert.equal(await bodyRes.text(), 'hello');
});

test('verifyMacZipBundle checks codesign, team ID and bundled server version', async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zipPath = path.join(root, 'Papilot-0.17.0-mac-arm64.zip');
  fs.writeFileSync(zipPath, 'zip');
  const extract = (version: string) => async (_zip: string, dest: string) => {
    const pkgFile = path.join(dest, 'Papilot.app/Contents/Resources/server/package.json');
    fs.mkdirSync(path.dirname(pkgFile), { recursive: true });
    fs.writeFileSync(pkgFile, JSON.stringify({ name: 'papilot', version }));
  };
  const ok = await verifyMacZipBundle(zipPath, root, '0.17.0', 'TEAM123456', {
    extractZip: extract('0.17.0'),
    verifyCodesign: async () => {},
    inspectSignature: async () => ({ developerId: true, identifier: 'ai.papilot.desktop', teamId: 'TEAM123456' }),
  });
  assert.ok(ok.stagedAppPath.endsWith('Papilot.app'));

  await assert.rejects(verifyMacZipBundle(zipPath, root, '0.17.0', 'TEAM123456', {
    extractZip: extract('0.17.0'),
    verifyCodesign: async () => {},
    inspectSignature: async () => ({ developerId: true, identifier: 'ai.papilot.desktop', teamId: 'WRONGTEAM' }),
  }), /signature/);

  await assert.rejects(verifyMacZipBundle(zipPath, root, '0.17.0', 'TEAM123456', {
    extractZip: extract('0.16.0'),
    verifyCodesign: async () => {},
    inspectSignature: async () => ({ developerId: true, identifier: 'ai.papilot.desktop', teamId: 'TEAM123456' }),
  }), /version/);

  // Dev-channel reused installer: release version moved to a new commit, while
  // the SHA-256-verified zip carries the older dev shell's 7-char revision prefix.
  const reusedZip = path.join(root, 'Papilot-0.17.0-dev.aaaaaaa-mac-arm64.zip');
  fs.writeFileSync(reusedZip, 'zip');
  const devOk = await verifyMacZipBundle(reusedZip, root, `0.17.0-dev.${'b'.repeat(40)}`, 'TEAM123456', {
    extractZip: extract(`0.17.0-dev.${'a'.repeat(40)}`),
    verifyCodesign: async () => {},
    inspectSignature: async () => ({ developerId: true, identifier: 'ai.papilot.desktop', teamId: 'TEAM123456' }),
  });
  assert.ok(devOk.stagedAppPath.endsWith('Papilot.app'));
});

test('stageDesktopInstaller and openDownloadedInstaller verify DMG and open it in Downloads', async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data'), downloads = path.join(root, 'Downloads');
  const bytes = Buffer.from('fake-dmg-installer-contents');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const capability: DesktopInstallCapability = {
    platform: 'darwin', arch: 'arm64', mode: 'open-installer', kind: 'mac-dmg',
    assetKey: 'mac-arm64-dmg', directAssetKey: 'mac-arm64-dmg',
  };
  const target = {
    assetKey: 'mac-arm64-dmg' as const,
    version: '0.17.0',
    name: 'Papilot-0.17.0-mac-arm64.dmg',
    url: 'https://github.com/PapilotAI/papilot/releases/download/v0.17.0/Papilot-0.17.0-mac-arm64.dmg',
    size: bytes.length,
    sha256,
  };
  const staged = await stageDesktopInstaller(data, capability, target, {
    fetcher: async () => new Response(bytes, { status: 200, headers: { 'Content-Length': String(bytes.length) } }),
  });
  const openedPaths: string[] = [], revealedPaths: string[] = [];
  const opened = await openDownloadedInstaller(staged, {
    downloadsDir: downloads,
    openPath: async filePath => { openedPaths.push(filePath); return ''; },
    showItemInFolder: filePath => { revealedPaths.push(filePath); },
  });
  assert.equal(opened.filename, target.name);
  assert.deepEqual(openedPaths, [path.join(downloads, target.name)]);
  assert.deepEqual(revealedPaths, []);
  assert.deepEqual(fs.readFileSync(path.join(downloads, target.name)), bytes);

  // An existing file in Downloads must never be overwritten; pick a suffixed filename instead.
  fs.writeFileSync(path.join(downloads, target.name), 'keep-existing-file');
  const stagedAgain = await stageDesktopInstaller(data, capability, target, {
    fetcher: async () => new Response(bytes, { status: 200, headers: { 'Content-Length': String(bytes.length) } }),
  });
  const secondOpened: string[] = [];
  const second = await openDownloadedInstaller(stagedAgain, {
    downloadsDir: downloads,
    openPath: async filePath => { secondOpened.push(filePath); return ''; },
    showItemInFolder: () => {},
  });
  assert.equal(second.filename, 'Papilot-0.17.0-mac-arm64 (1).dmg');
  assert.deepEqual(secondOpened, [path.join(downloads, second.filename)]);
  assert.equal(fs.readFileSync(path.join(downloads, target.name), 'utf8'), 'keep-existing-file');
  assert.deepEqual(fs.readFileSync(path.join(downloads, second.filename)), bytes);
});

const posix = { skip: process.platform === 'win32' };
async function runWithOwnership(script: string, argsAfterParent: string[], statusFile: string, confirmOwnership = true) {
  const dummyParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const child = spawn('/bin/sh', [script, String(dummyParent.pid), ...argsAfterParent]);
  try {
    if (confirmOwnership) {
      fs.writeFileSync(statusFile, JSON.stringify({ phase: 'restarting', pid: child.pid, currentVersion: '0.16.0', latestVersion: '0.17.0' }));
    }
    dummyParent.kill('SIGKILL');
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => (code === 0 ? resolve() : reject(new Error(`helper exited with ${code}`))));
    });
  } finally {
    try { dummyParent.kill('SIGKILL'); } catch {}
  }
}

test('macos-update.sh verifies ownership, cleans archive, and atomically swaps the app bundle', posix, async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../desktop/macos-update.sh', import.meta.url));
  const folder = path.join(root, 'updates/desktop');
  fs.mkdirSync(folder, { recursive: true });
  const targetApp = path.join(root, 'Papilot.app');
  const stageDir = path.join(folder, 'installer/extract-1');
  const stagedApp = path.join(stageDir, 'Papilot.app');
  const archiveZip = path.join(folder, 'installer/Papilot-0.17.0-mac-arm64.zip');
  const handoffDir = path.join(folder, 'handoff-1');
  fs.mkdirSync(targetApp, { recursive: true });
  fs.writeFileSync(path.join(targetApp, 'marker'), 'old-0.16.0');
  fs.mkdirSync(stagedApp, { recursive: true });
  fs.writeFileSync(path.join(stagedApp, 'marker'), 'new-0.17.0');
  fs.writeFileSync(archiveZip, 'zip-bytes');
  fs.mkdirSync(handoffDir, { recursive: true });
  const statusFile = path.join(folder, 'status.json');
  const lockFile = path.join(folder, 'install.lock');
  fs.writeFileSync(lockFile, '{"pid":1}');

  // Unconfirmed ownership must refuse without touching the app bundle or archive.
  fs.writeFileSync(statusFile, JSON.stringify({ phase: 'restarting', pid: 999999 }));
  await assert.rejects(runWithOwnership(script, [targetApp, stagedApp, statusFile, lockFile, stageDir, '0.17.0', '0.16.0', handoffDir, '0', archiveZip], statusFile, false));
  assert.equal(fs.readFileSync(path.join(targetApp, 'marker'), 'utf8'), 'old-0.16.0');

  // Confirmed ownership swaps cleanly and removes the staged archive, extract dir, lock and handoff dir.
  fs.mkdirSync(handoffDir, { recursive: true });
  await runWithOwnership(script, [targetApp, stagedApp, statusFile, lockFile, stageDir, '0.17.0', '0.16.0', handoffDir, '0', archiveZip], statusFile, true);
  assert.equal(fs.readFileSync(path.join(targetApp, 'marker'), 'utf8'), 'new-0.17.0');
  const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.equal(status.phase, 'updated');
  assert.equal(status.currentVersion, '0.17.0');
  assert.equal(fs.existsSync(lockFile), false);
  assert.equal(fs.existsSync(archiveZip), false);
  assert.equal(fs.existsSync(stageDir), false);
  assert.equal(fs.existsSync(handoffDir), false);
});

test('linux-appimage-update.sh verifies ownership and SHA-256, swaps AppImage with +x and rejects tampered artifacts', posix, async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../desktop/linux-appimage-update.sh', import.meta.url));
  const folder = path.join(root, 'updates/desktop');
  fs.mkdirSync(folder, { recursive: true });
  const targetAppImage = path.join(root, 'Papilot.AppImage');
  fs.writeFileSync(targetAppImage, 'old-appimage', { mode: 0o755 });
  const stagedFile = path.join(folder, 'Papilot-0.17.0-linux-x86_64.AppImage');
  const newBytes = Buffer.from('#!/bin/sh\necho new-appimage\n');
  fs.writeFileSync(stagedFile, newBytes);
  const sha = createHash('sha256').update(newBytes).digest('hex');
  const statusFile = path.join(folder, 'status.json');
  const lockFile = path.join(folder, 'install.lock');
  const handoffDir = path.join(folder, 'handoff-linux');
  fs.mkdirSync(handoffDir, { recursive: true });
  fs.writeFileSync(lockFile, '{"pid":1}');

  // Tampered hash must fail without touching the existing AppImage.
  await assert.rejects(runWithOwnership(script, [targetAppImage, stagedFile, '0'.repeat(64), statusFile, lockFile, '0.17.0', '0.16.0', handoffDir, '0'], statusFile, true));
  assert.equal(fs.readFileSync(targetAppImage, 'utf8'), 'old-appimage');
  assert.equal(JSON.parse(fs.readFileSync(statusFile, 'utf8')).phase, 'failed');

  // Matching hash succeeds and makes the replaced AppImage executable.
  fs.writeFileSync(stagedFile, newBytes);
  fs.mkdirSync(handoffDir, { recursive: true });
  fs.writeFileSync(lockFile, '{"pid":1}');
  await runWithOwnership(script, [targetAppImage, stagedFile, sha, statusFile, lockFile, '0.17.0', '0.16.0', handoffDir, '0'], statusFile, true);
  assert.deepEqual(fs.readFileSync(targetAppImage), newBytes);
  assert.equal((fs.statSync(targetAppImage).mode & 0o111) !== 0, true);
  assert.equal(JSON.parse(fs.readFileSync(statusFile, 'utf8')).phase, 'updated');
  assert.equal(fs.existsSync(lockFile), false);
});

test('prepareDesktopHandoff rejects non-auto capabilities', async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cap: DesktopInstallCapability = {
    platform: 'darwin', arch: 'arm64', mode: 'open-installer', kind: 'mac-dmg',
    assetKey: 'mac-arm64-dmg', directAssetKey: 'mac-arm64-dmg',
  };
  await assert.rejects(prepareDesktopHandoff(root, cap, {
    target: { assetKey: 'mac-arm64-dmg', version: '0.17.0', name: 'Papilot-0.17.0-mac-arm64.dmg', url: 'https://github.com/PapilotAI/papilot/releases/download/v0.17.0/Papilot-0.17.0-mac-arm64.dmg', size: 10, sha256: 'a'.repeat(64) },
    filePath: path.join(root, 'x.dmg'),
  }, '0.16.0'), /not supported/);
});

test('detectDesktopInstall and prepareDesktopHandoff accept symlinked InstallLocation/userData while rejecting symlinked executables and artifacts', async t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realData = path.join(root, 'real-data');
  const linkData = path.join(root, 'link-data');
  const realInstall = path.join(root, 'real-install');
  const linkInstall = path.join(root, 'link-install');
  const spoofInstall = path.join(root, 'spoof-install');
  fs.mkdirSync(realData, { recursive: true });
  fs.mkdirSync(realInstall, { recursive: true });
  fs.mkdirSync(spoofInstall, { recursive: true });
  const realExe = path.join(realInstall, 'Papilot.exe');
  fs.writeFileSync(realExe, 'binary');
  fs.symlinkSync(realData, linkData, process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(realInstall, linkInstall, process.platform === 'win32' ? 'junction' : 'dir');

  // Junctioned InstallLocation and symlinked userData still resolve as win-nsis auto-installer.
  const detected = await detectDesktopInstall(linkData, {
    platform: 'win32',
    arch: 'x64',
    isPackaged: true,
    execPath: realExe,
    env: {},
    queryWindowsInstallLocation: async () => linkInstall,
  });
  assert.equal(detected.mode, 'auto-installer');
  assert.equal(detected.kind, 'win-nsis');

  // An alternate InstallLocation whose Papilot.exe is a symlink to the running executable must NOT pass.
  if (process.platform !== 'win32') {
    fs.symlinkSync(realExe, path.join(spoofInstall, 'Papilot.exe'));
    const spoofed = await detectDesktopInstall(linkData, {
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: realExe,
      env: {},
      queryWindowsInstallLocation: async () => spoofInstall,
    });
    assert.equal(spoofed.mode, 'open-installer');
    assert.equal(spoofed.kind, 'win-open');
  }

  const bytes = Buffer.from('windows-installer-bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const cap: DesktopInstallCapability = {
    platform: 'win32', arch: 'x64', mode: 'auto-installer', kind: 'win-nsis',
    assetKey: 'win-x64-nsis', directAssetKey: 'win-x64-nsis',
    targetPath: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Papilot\\Papilot.exe',
  };
  const target = {
    assetKey: 'win-x64-nsis' as const,
    version: '0.17.0',
    name: 'Papilot-0.17.0-win-x64.exe',
    url: 'https://github.com/PapilotAI/papilot/releases/download/v0.17.0/Papilot-0.17.0-win-x64.exe',
    size: bytes.length,
    sha256,
  };
  const staged = await stageDesktopInstaller(linkData, cap, target, {
    fetcher: async () => new Response(bytes, { status: 200, headers: { 'Content-Length': String(bytes.length) } }),
  });
  const handoff = await prepareDesktopHandoff(linkData, cap, staged, '0.16.0');
  assert.equal(typeof handoff, 'function');

  // A file placed outside the staged installer directory must still be rejected.
  const outsideFile = path.join(root, target.name);
  fs.writeFileSync(outsideFile, bytes);
  await assert.rejects(
    prepareDesktopHandoff(linkData, cap, { target, filePath: outsideFile }, '0.16.0'),
    /could not be verified/,
  );

  // A symlinked artifact inside installer/ pointing to an external file must be rejected.
  if (process.platform !== 'win32') {
    fs.rmSync(staged.filePath);
    fs.symlinkSync(outsideFile, staged.filePath);
    await assert.rejects(
      prepareDesktopHandoff(linkData, cap, { target, filePath: staged.filePath }, '0.16.0'),
      /could not be verified/,
    );
    // A symlinked installer/ subfolder pointing outside realData must also be rejected.
    const outsideDir = path.join(root, 'outside-stage');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, target.name), bytes);
    const installerDir = path.join(realData, 'updates', 'desktop', 'installer');
    fs.rmSync(installerDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, installerDir, 'dir');
    await assert.rejects(
      prepareDesktopHandoff(linkData, cap, { target, filePath: path.join(linkData, 'updates', 'desktop', 'installer', target.name) }, '0.16.0'),
      /could not be verified/,
    );
  }
});

test('activateDesktopInstaller handles pre-stop errors, BackendStopError, and post-stop handoff failures cleanly', async () => {
  const target = {
    assetKey: 'win-x64-nsis' as const,
    version: '0.17.0',
    name: 'Papilot-0.17.0-win-x64.exe',
    url: 'https://github.com/PapilotAI/papilot/releases/download/v0.17.0/Papilot-0.17.0-win-x64.exe',
    size: 16,
    sha256: 'a'.repeat(64),
  };
  const cap: DesktopInstallCapability = {
    platform: 'win32', arch: 'x64', mode: 'auto-installer', kind: 'win-nsis',
    assetKey: 'win-x64-nsis', directAssetKey: 'win-x64-nsis', targetPath: 'C:\\App\\Papilot.exe',
  };
  const staged = { target, filePath: 'C:\\Data\\updates\\desktop\\installer\\Papilot-0.17.0-win-x64.exe' };

  // 1a. Pre-stop error notifies live backend without touching lock or rejecting.
  let statusWritten: Record<string, unknown> | null = null;
  let lockRemoved = false;
  const notified: string[] = [];
  let launched = 0;
  await activateDesktopInstaller({
    data: '/unused',
    capability: cap,
    staged: null,
    currentVersion: '0.16.0',
    request: { target },
    readStatus: () => ({ phase: 'restarting', currentVersion: '0.16.0', latestVersion: '0.17.0' }),
    writeStatus: v => { statusWritten = v; },
    removeLock: () => { lockRemoved = true; },
    stop: async () => { throw new Error('should not stop'); },
    notifyError: msg => { notified.push(msg); return true; },
    launch: async () => { launched++; },
    isQuitting: () => false,
    onHandoffStarted: () => {},
  });
  assert.equal(notified.length, 1);
  assert.equal(statusWritten, null);
  assert.equal(lockRemoved, false);
  assert.equal(launched, 0);

  // 1b. Pre-stop error when IPC is already disconnected cleans lock & status so updates are not wedged.
  statusWritten = null;
  lockRemoved = false;
  launched = 0;
  await activateDesktopInstaller({
    data: '/unused',
    capability: cap,
    staged: null,
    currentVersion: '0.16.0',
    request: { target },
    readStatus: () => ({ phase: 'restarting', currentVersion: '0.16.0', latestVersion: '0.17.0' }),
    writeStatus: v => { statusWritten = v; },
    removeLock: () => { lockRemoved = true; },
    stop: async () => { throw new Error('should not stop'); },
    notifyError: () => false,
    launch: async () => { launched++; },
    isQuitting: () => false,
    onHandoffStarted: () => {},
  });
  assert.equal(lockRemoved, true);
  assert.equal((statusWritten as any)?.phase, 'failed');
  assert.equal(launched, 0);

  // 2. stop() rejecting with BackendStopError cleans lock & status, skips notifyError and launch, and rethrows for fatal handling.
  statusWritten = null;
  lockRemoved = false;
  notified.length = 0;
  launched = 0;
  const wslFailures: string[] = [];
  await assert.rejects(() => activateDesktopInstaller({
    data: '/unused',
    capability: cap,
    staged,
    currentVersion: '0.16.0',
    request: { target },
    readStatus: () => ({ phase: 'restarting', currentVersion: '0.16.0', latestVersion: '0.17.0' }),
    writeStatus: v => { statusWritten = v; },
    removeLock: () => { lockRemoved = true; },
    stop: async () => { throw new BackendStopError('The local server did not exit after termination.'); },
    notifyError: msg => { notified.push(msg); return true; },
    launch: async () => { launched++; },
    isQuitting: () => false,
    onHandoffStarted: () => {},
    onFailureAfterStop: msg => { wslFailures.push(msg); },
    prepareHandoff: async () => async () => 999,
  }), BackendStopError);
  assert.deepEqual(notified, []);
  assert.equal(launched, 0, 'must not start a second backend while the previous server may still run');
  assert.equal(lockRemoved, true);
  assert.equal((statusWritten as any)?.phase, 'failed');
  assert.match(String((statusWritten as any)?.error), /did not exit/);
  assert.equal(wslFailures.length, 1);

  // 3. handoff() failure after stop() cleans lock & status and relaunches the previous server.
  statusWritten = null;
  lockRemoved = false;
  launched = 0;
  await activateDesktopInstaller({
    data: '/unused',
    capability: cap,
    staged,
    currentVersion: '0.16.0',
    request: { target },
    readStatus: () => ({ phase: 'restarting', currentVersion: '0.16.0', latestVersion: '0.17.0' }),
    writeStatus: v => { statusWritten = v; },
    removeLock: () => { lockRemoved = true; },
    stop: async () => {},
    notifyError: () => true,
    launch: async () => { launched++; },
    isQuitting: () => false,
    onHandoffStarted: () => {},
    prepareHandoff: async () => async () => { throw new Error('spawn failed'); },
  });
  assert.equal(lockRemoved, true);
  assert.equal((statusWritten as any)?.phase, 'failed');
  assert.equal(launched, 1);
});
