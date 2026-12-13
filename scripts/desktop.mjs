import { npmCli } from '../engine/src/core/platform.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync, spawn } from 'node:child_process';
import { attachInstallerAssets, buildLayer, desktopVersion, shellFingerprint } from './desktop-layer.mjs';
import { dedupeEngine } from './desktop-dedupe.mjs';
import { tarCommand } from '../bin/agent-paths.mjs';
import { cloudflaredAssetFor, cloudflaredBinaryName, installCloudflaredToPath } from '../bin/cloudflared-assets.mjs';
import { buildWindowsIcon } from './build-windows-icon.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
process.chdir(root);
const require = createRequire(import.meta.url), pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const npm = npmCli();
const run = (command, args, cwd = root, env = process.env) => {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} exited with ${result.status ?? result.signal}`);
};
const runNpm = (args, cwd = root) => run(process.execPath, [npm, ...args], cwd);
const unpackServer = directory => {
  runNpm(['pack', '--ignore-scripts', '--pack-destination', directory, '--loglevel=error']);
  const archive = path.join(directory, `${pkg.name}-${pkg.version}.tgz`);
  const server = path.join(directory, 'server');
  fs.mkdirSync(server);
  run(tarCommand(), ['-xzf', archive, '--strip-components=1', '-C', server]);
  fs.rmSync(archive);
  fs.copyFileSync('package-lock.json', path.join(server, 'package-lock.json'));
  return server;
};
const linuxPayload = server => {
  // Only code and lockfiles. Each SSH or WSL host installs its own dependencies.
  fs.rmSync('.desktop/wsl', { recursive: true, force: true });
  fs.mkdirSync('.desktop/wsl', { recursive: true });
  const archive = path.resolve('.desktop/wsl/server.tgz');
  run(tarCommand(), ['-czf', archive, '--exclude=node_modules', '-C', server, '.'], root, { ...process.env, COPYFILE_DISABLE: '1' });
  const checksum = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const hash = createHash('sha256');
  function hashFiles(folder, prefix = '') {
    for (const name of fs.readdirSync(folder).sort()) {
      if (name === 'node_modules') continue;
      const file = path.join(folder, name), relative = prefix + name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) hashFiles(file, relative + '/');
      else if (stat.isFile()) hash.update(`${relative}\0${stat.size}\0`).update(fs.readFileSync(file));
    }
  }
  hashFiles(server);
  for (const file of ['wsl-runtime.mjs', 'runtime.js', 'platform.mjs', 'agent-paths.mjs']) fs.copyFileSync('.desktop/app/' + file, '.desktop/wsl/' + file);
  fs.writeFileSync('.desktop/wsl/package.json', '{"type":"module"}\n');
  fs.writeFileSync('.desktop/wsl/manifest.json', JSON.stringify({ nodeMajor: process.versions.node.split('.')[0], build: hash.digest('hex'), checksum }) + '\n');
};
const prepareDevelopmentPayload = () => {
  fs.mkdirSync('.desktop', { recursive: true });
  const stage = fs.mkdtempSync(path.resolve('.desktop/linux-payload-'));
  try { linuxPayload(unpackServer(stage)); }
  finally { fs.rmSync(stage, { recursive: true, force: true }); }
};
// Only packaged apps record their shell, so only they install update layers;
// the development app always runs this checkout.
const writeApp = (fingerprint) => {
  fs.mkdirSync('.desktop/app', { recursive: true });
  fs.writeFileSync('.desktop/app/package.json', JSON.stringify({ name: 'papilot-desktop', productName: 'Papilot', version: pkg.version,
    description: pkg.description, author: pkg.author, homepage: pkg.homepage, license: pkg.license,
    desktopName: 'ai.papilot.desktop.desktop', desktopShell: pkg.desktopShell, ...(fingerprint ? { desktopFingerprint: fingerprint } : {}), type: 'module', main: 'main.js' }, null, 2) + '\n');
};

if (process.argv[2] === 'layer') {
  const release = buildLayer(root);
  console.log(`Built ${release.layer.name} (${(release.layer.size / 1048576).toFixed(1)} MB) for shell ${release.fingerprint.slice(0, 12)}.`);
} else if (process.argv[2] === 'manifest') {
  const folder = path.resolve(process.argv[3] || 'release/desktop');
  const updated = attachInstallerAssets(folder, process.argv[4]);
  console.log(`Attached ${Object.keys(updated.assets).length} installer checksums to ${path.join(folder, 'desktop.json')}.`);
} else if (process.argv[2] === 'dev') {
  writeApp();
  if (!fs.existsSync('engine/dist/web/index.html')) runNpm(['run', 'setup:review']);
  prepareDevelopmentPayload();
  const env = { ...process.env, PAPILOT_DESKTOP_NODE: process.execPath };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), ['.desktop/app'], { stdio: 'inherit', env });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('exit', code => process.exit(code ?? 1));
} else if (process.argv[2] === 'linux-payload') {
  prepareDevelopmentPayload();
} else if (process.argv[2] === 'package') {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw new Error('Desktop packaging currently supports macOS, Linux and Windows. Build on the target OS and CPU architecture.');
  if (process.platform === 'win32') buildWindowsIcon();
  writeApp(shellFingerprint(root));
  // Bundle each platform's detached update helper inside app.asar so it is immutable.
  if (process.platform === 'win32') fs.copyFileSync('desktop/windows-update.ps1', '.desktop/app/windows-update.ps1');
  else if (process.platform === 'darwin') fs.copyFileSync('desktop/macos-update.sh', '.desktop/app/macos-update.sh');
  else if (process.platform === 'linux') fs.copyFileSync('desktop/linux-appimage-update.sh', '.desktop/app/linux-appimage-update.sh');
  // Absent Actions secrets arrive as empty strings. electron-builder treats an
  // empty CSC_LINK as a certificate path, so omit unset signing credentials.
  for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
    if (process.env[key]?.trim() === '') delete process.env[key];
  }
  // A native Node runtime keeps node:sqlite, agent CLIs and review subprocesses
  // independent of Electron's Node ABI and ELECTRON_RUN_AS_NODE behavior.
  fs.rmSync('.desktop/runtime', { recursive: true, force: true });
  fs.mkdirSync('.desktop/runtime/bin', { recursive: true });
  fs.mkdirSync('.desktop/runtime/lib/node_modules', { recursive: true });
  const node = fs.realpathSync(process.execPath);
  const bundledNode = path.join('.desktop/runtime/bin', process.platform === 'win32' ? 'node.exe' : 'node');
  fs.copyFileSync(node, bundledNode);
  fs.chmodSync(bundledNode, 0o755);
  fs.cpSync(path.dirname(path.dirname(npm)), '.desktop/runtime/lib/node_modules/npm', { recursive: true,
    filter: source => path.basename(source) !== '__pycache__' });
  for (const name of ['npm', 'npx']) {
    if (process.platform === 'win32') fs.writeFileSync(`.desktop/runtime/bin/${name}.cmd`, `@echo off\r\n"%~dp0node.exe" "%~dp0..\\lib\\node_modules\\npm\\bin\\${name}-cli.js" %*\r\n`);
    else fs.symlinkSync(`../lib/node_modules/npm/bin/${name}-cli.js`, `.desktop/runtime/bin/${name}`);
  }
  const license = [path.join(path.dirname(node), 'LICENSE'), path.resolve(path.dirname(node), '../LICENSE'), path.resolve(path.dirname(node), '../share/doc/node/LICENSE'),
    path.resolve(path.dirname(node), '../share/doc/node/LICENSE.md')].find(file => fs.existsSync(file));
  if (!license) throw new Error('Use an official Node.js distribution with its LICENSE file to build the app.');
  fs.copyFileSync(license, '.desktop/runtime/LICENSE');

  // Bundle the pinned cloudflared binary alongside Node so desktop users can enable
  // Papilot Connect immediately without a runtime download from GitHub.
  if (cloudflaredAssetFor()) {
    const bundledCloudflared = path.join('.desktop/runtime/bin', cloudflaredBinaryName());
    const localOverride = process.env.PAPILOT_BUNDLED_CLOUDFLARED?.trim();
    if (localOverride) {
      if (!fs.existsSync(localOverride)) throw new Error(`PAPILOT_BUNDLED_CLOUDFLARED does not exist: ${localOverride}`);
      fs.copyFileSync(localOverride, bundledCloudflared);
      if (process.platform !== 'win32') fs.chmodSync(bundledCloudflared, 0o755);
      console.log(`Bundled cloudflared from ${localOverride}.`);
    } else {
      const cacheDir = process.env.PAPILOT_CLOUDFLARED_CACHE_DIR?.trim() || path.join(os.homedir(), '.cache', 'papilot-cloudflared');
      const installed = await installCloudflaredToPath({ targetPath: bundledCloudflared, cacheDir });
      console.log(`Bundled cloudflared ${installed.version} (${installed.fromCache ? 'cache' : 'downloaded'}).`);
    }
  }

  // Use npm's existing package allowlist; never copy the checkout or user data.
  fs.rmSync('.desktop/server', { recursive: true, force: true });
  unpackServer('.desktop');
  const serverPackage = JSON.parse(fs.readFileSync('.desktop/server/package.json', 'utf8'));
  // A main build reports the same dev version as its update layer.
  serverPackage.version = desktopVersion(pkg.version);
  // Codex is not bundled: the server uses the Codex installed on the computer
  // (src/server/codex-binary.ts).
  fs.writeFileSync('.desktop/server/package.json', JSON.stringify(serverPackage, null, 2) + '\n');
  linuxPayload('.desktop/server');
  runNpm(['install', '--omit=dev', '--no-audit', '--no-fund'], path.join(root, '.desktop/server'));
  runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], path.join(root, '.desktop/server/engine'));
  console.log(`Removed ${(dedupeEngine(path.join(root, '.desktop/server')) / 1048576).toFixed(1)} MB of engine dependencies the server already has.`);
  run(process.execPath, [
    ...(process.platform === 'darwin' ? ['--require', path.join(root, 'scripts/desktop-signing.cjs')] : []),
    require.resolve('electron-builder/cli.js'), '--config', 'desktop/builder.cjs',
    process.platform === 'darwin' ? '--mac' : process.platform === 'win32' ? '--win' : '--linux', `--${process.arch}`, '--publish', 'never', ...process.argv.slice(3)]);
} else throw new Error('Expected dev, package, layer, linux-payload or manifest.');
