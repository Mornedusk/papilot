import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { BackendStopError } from './runtime.js';
import {
  MAX_INSTALLER_BYTES,
  desktopAssetKeyFor,
  downloadVerifiedFile,
  validDesktopAssetName,
  type DesktopAssetKey,
} from './update-download.mjs';

const execFileAsync = promisify(execFile);
const APP_ID = 'ai.papilot.desktop';
const RELEASES_ORIGIN = 'https://github.com';
const RELEASES_DOWNLOAD_PREFIX = '/PapilotAI/papilot/releases/download/';
const WINDOWS_UNINSTALL_KEY = 'HKCU\\Software\\033e3166-a620-51ab-9617-2d7fd9838c85';
const WINDOWS_UNINSTALL_PS_PATH = 'Registry::HKEY_CURRENT_USER\\Software\\033e3166-a620-51ab-9617-2d7fd9838c85';
const stableVersionPattern = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const releaseVersionPattern = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-dev\.[a-f0-9]{40})?$/;

export interface ElectronClientResponse {
  statusCode: number;
  statusMessage?: string;
  headers: Record<string, string | string[]>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  pause?(): void;
  resume?(): void;
}

export interface ElectronClientRequest {
  setHeader(name: string, value: string): void;
  abort(): void;
  end(): void;
  on(event: 'redirect', listener: (statusCode: number, method: string, redirectUrl: string, responseHeaders: Record<string, string | string[]>) => void): void;
  on(event: 'response', listener: (response: ElectronClientResponse) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
}

export type ElectronNetRequestFn = (options: { method: string; url: string; redirect: 'follow' | 'manual' | 'error' }) => ElectronClientRequest;

function toHeaders(raw: Record<string, string | string[]> | undefined): Headers {
  const headers = new Headers();
  if (!raw) return headers;
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (typeof value === 'string') headers.set(key, value);
  }
  return headers;
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

// Wraps Electron's net.request so redirect: 'manual' returns a real 3xx Response
// (Electron's net.fetch rejects manual redirects with "Redirect was cancelled")
// while still using Chromium's system proxy and certificate store.
export function createElectronFetch(netRequest: ElectronNetRequestFn): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method || (input instanceof Request ? input.method : 'GET');
    const redirect = init?.redirect || 'follow';
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (signal?.aborted) return Promise.reject(abortError());

    return new Promise<Response>((resolve, reject) => {
      const request = netRequest({ method, url, redirect });
      const requestHeaders = new Headers(input instanceof Request ? input.headers : undefined);
      if (init?.headers) new Headers(init.headers).forEach((value, key) => requestHeaders.set(key, value));
      requestHeaders.forEach((value, key) => request.setHeader(key, value));

      let settled = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let streamClosed = false;

      const onAbort = () => {
        if (!settled) {
          settled = true;
          request.abort();
          reject(abortError());
          return;
        }
        if (streamController && !streamClosed) {
          streamClosed = true;
          try { streamController.error(abortError()); } catch {}
          request.abort();
        }
      };

      const cleanupAbort = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        const headers = toHeaders(responseHeaders);
        if (redirectUrl) headers.set('location', redirectUrl);
        request.abort();
        resolve(new Response(null, { status: statusCode, headers }));
      });

      request.on('response', (response) => {
        if (settled) return;
        settled = true;
        const headers = toHeaders(response.headers);
        const nullBody = response.statusCode === 204 || response.statusCode === 205 || response.statusCode === 304;
        if (nullBody) {
          cleanupAbort();
          resolve(new Response(null, { status: response.statusCode, statusText: response.statusMessage, headers }));
          return;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            response.on('data', (chunk) => {
              if (streamClosed) return;
              const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk as ArrayBuffer);
              controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) response.pause?.();
            });
            response.on('end', () => {
              if (streamClosed) return;
              streamClosed = true;
              cleanupAbort();
              controller.close();
            });
            response.on('error', (error) => {
              if (streamClosed) return;
              streamClosed = true;
              cleanupAbort();
              controller.error(error);
            });
            response.on('aborted', () => {
              if (streamClosed) return;
              streamClosed = true;
              cleanupAbort();
              controller.error(signal?.aborted ? abortError() : new Error('Connection aborted'));
            });
          },
          pull() {
            if (!streamClosed) response.resume?.();
          },
          cancel() {
            streamClosed = true;
            cleanupAbort();
            request.abort();
          },
        });
        resolve(new Response(stream, { status: response.statusCode, statusText: response.statusMessage, headers }));
      });

      request.on('error', (error) => {
        if (settled) {
          if (streamController && !streamClosed) {
            streamClosed = true;
            cleanupAbort();
            try { streamController.error(error); } catch {}
          }
          return;
        }
        settled = true;
        cleanupAbort();
        reject(error);
      });

      request.end();
    });
  };
}

export function devVersionPrefixFromAsset(expectedVersion: string, assetName?: string): string | null {
  if (!/-dev\.[a-f0-9]{40}$/.test(expectedVersion) || !assetName) return null;
  const match = /^Papilot-((?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})-dev\.[a-f0-9]{7,})-/i.exec(assetName);
  return match ? match[1] : null;
}

export type DesktopInstallKind =
  | 'win-nsis'
  | 'win-portable'
  | 'win-open'
  | 'mac-zip'
  | 'mac-dmg'
  | 'linux-appimage'
  | 'linux-open'
  | 'manual';

export interface DesktopInstallCapability {
  platform: NodeJS.Platform;
  arch: string;
  mode: 'auto-installer' | 'open-installer' | 'manual';
  kind: DesktopInstallKind;
  assetKey: DesktopAssetKey | null;
  directAssetKey: DesktopAssetKey | null;
  targetPath?: string;
  teamId?: string;
}

export interface InstallerTarget {
  assetKey: DesktopAssetKey;
  version: string;
  name: string;
  url: string;
  size: number;
  sha256: string;
}

export interface StagedInstaller {
  target: InstallerTarget;
  filePath: string;
  extractDir?: string;
  stagedAppPath?: string;
}

export interface DetectDependencies {
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  isPackaged?: boolean;
  queryWindowsInstallLocation?: () => Promise<string | null>;
  inspectMacSignature?: (bundlePath: string) => Promise<{ developerId: boolean; identifier: string; teamId: string } | null>;
}

const windowsPowerShell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const windowsReg = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/reg.exe');

function powerShellEnvironment(inherited = process.env) {
  const env = { ...inherited };
  for (const name of Object.keys(env)) if (name.toLowerCase() === 'psmodulepath') delete env[name];
  env.PSModulePath = path.join(path.dirname(windowsPowerShell()), 'Modules');
  return env;
}

const normalizeKey = (file: string, platform: NodeJS.Platform) => (platform === 'win32' ? path.win32.resolve(file).toLowerCase() : path.resolve(file));

function containsPath(directory: string, file: string, platform: NodeJS.Platform) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const relative = pathImpl.relative(normalizeKey(directory, platform), normalizeKey(file, platform));
  return !relative || (relative !== '..' && !relative.startsWith('..' + pathImpl.sep) && !pathImpl.isAbsolute(relative));
}

async function realLocation(file: string): Promise<string> {
  try { return await fsp.realpath(file); }
  catch (error) {
    const parent = path.dirname(file);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === file) throw error;
    return path.join(await realLocation(parent), path.basename(file));
  }
}

async function writablePath(target: string): Promise<boolean> {
  try {
    await fsp.access(target, fs.constants.W_OK);
    await fsp.access(path.dirname(target), fs.constants.W_OK);
    return true;
  } catch { return false; }
}

// Uses reg.exe (~15 ms native Win32 binary) for ASCII paths and falls back to
// UTF-8 PowerShell when the executable path or registry output has non-ASCII characters.
export async function queryWindowsInstallLocation(execPath?: string): Promise<string | null> {
  const validFolder = (value: string) => {
    const folder = value.trim();
    return /^[A-Za-z]:\\/.test(folder) && !/["\r\n]/.test(folder) ? folder : null;
  };
  const queryPowerShell = async () => {
    try {
      const { stdout } = await execFileAsync(windowsPowerShell(), [
        '-NoProfile', '-NonInteractive', '-Command',
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-ItemProperty -LiteralPath '${WINDOWS_UNINSTALL_PS_PATH}' -Name InstallLocation -ErrorAction Stop).InstallLocation`,
      ], { windowsHide: true, timeout: 10000, maxBuffer: 65536, env: powerShellEnvironment() });
      return validFolder(stdout);
    } catch { return null; }
  };
  if (execPath && /[^\x00-\x7f]/.test(execPath)) return queryPowerShell();
  try {
    const { stdout } = await execFileAsync(windowsReg(), ['query', WINDOWS_UNINSTALL_KEY, '/v', 'InstallLocation'], {
      windowsHide: true, timeout: 5000, maxBuffer: 65536,
    });
    if (stdout.includes('\uFFFD')) return queryPowerShell();
    const match = /^\s*InstallLocation\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/mi.exec(stdout);
    return validFolder(match?.[1] || '');
  } catch { return null; }
}

export function parseCodesignInfo(output: string): { developerId: boolean; identifier: string; teamId: string } | null {
  const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]?.trim() || '';
  const teamId = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim() || '';
  const signature = /^Signature=(.+)$/m.exec(output)?.[1]?.trim() || '';
  const authorities = [...output.matchAll(/^Authority=(.+)$/gm)].map(match => match[1].trim());
  if (!identifier) return null;
  const developerId = signature !== 'adhoc'
    && Boolean(teamId) && teamId !== 'not set'
    && authorities.some(authority => authority.startsWith('Developer ID Application:'));
  return { developerId, identifier, teamId: teamId === 'not set' ? '' : teamId };
}

export async function inspectMacSignature(bundlePath: string): Promise<{ developerId: boolean; identifier: string; teamId: string } | null> {
  try {
    // codesign writes metadata to stderr even when exiting 0.
    const { stdout, stderr } = await execFileAsync('/usr/bin/codesign', ['-dvv', bundlePath], { timeout: 10000, maxBuffer: 256 * 1024 });
    return parseCodesignInfo(`${stdout}\n${stderr}`);
  } catch { return null; }
}

export function macAppBundleFromExecutable(execPath: string): string | null {
  const normalized = path.posix.resolve(execPath);
  const match = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(normalized);
  return match ? match[1] : null;
}

export async function detectDesktopInstall(data: string, deps: DetectDependencies = {}): Promise<DesktopInstallCapability> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const execPath = deps.execPath ?? process.execPath;
  const env = deps.env ?? process.env;
  const isPackaged = deps.isPackaged ?? true;
  const portable = Boolean(env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR);
  const directAssetKey = desktopAssetKeyFor(platform, arch, { portable });

  if (!isPackaged || !directAssetKey) {
    return { platform, arch, mode: 'manual', kind: 'manual', assetKey: null, directAssetKey };
  }

  if (platform === 'win32') {
    if (arch !== 'x64' && arch !== 'arm64') {
      return { platform, arch, mode: 'manual', kind: 'manual', assetKey: null, directAssetKey: null };
    }
    if (portable) {
      const assetKey: DesktopAssetKey = arch === 'arm64' ? 'win-arm64-portable' : 'win-x64-portable';
      const portableFile = env.PORTABLE_EXECUTABLE_FILE || '';
      if (portableFile && path.win32.isAbsolute(portableFile)) {
        try {
          const stat = await fsp.lstat(portableFile);
          if (stat.isFile() && !stat.isSymbolicLink() && await writablePath(portableFile)) {
            return { platform, arch, mode: 'auto-installer', kind: 'win-portable', assetKey, directAssetKey: assetKey, targetPath: portableFile };
          }
        } catch { /* fall back to open-installer */ }
      }
      return { platform, arch, mode: 'open-installer', kind: 'win-open', assetKey, directAssetKey: assetKey };
    }
    const assetKey: DesktopAssetKey = arch === 'arm64' ? 'win-arm64-nsis' : 'win-x64-nsis';
    const location = await (deps.queryWindowsInstallLocation || (() => queryWindowsInstallLocation(execPath)))();
    if (location) {
      try {
        const registeredExecutable = path.join(location, 'Papilot.exe');
        const [actualExecPath, installPath, actualExecutable, dataPath, stagePath] = await Promise.all([
          fsp.realpath(execPath),
          fsp.realpath(location),
          fsp.realpath(registeredExecutable),
          realLocation(data),
          realLocation(path.resolve(data, 'updates', 'desktop', 'installer')),
        ]);
        if (normalizeKey(actualExecPath, 'win32') === normalizeKey(actualExecutable, 'win32')) {
          const valid = normalizeKey(actualExecutable, 'win32') === normalizeKey(path.win32.join(installPath, 'Papilot.exe'), 'win32')
            && normalizeKey(stagePath, 'win32') === normalizeKey(path.win32.join(dataPath, 'updates', 'desktop', 'installer'), 'win32')
            && !containsPath(installPath, dataPath, 'win32')
            && !containsPath(installPath, stagePath, 'win32');
          if (valid) {
            return { platform, arch, mode: 'auto-installer', kind: 'win-nsis', assetKey, directAssetKey: assetKey, targetPath: actualExecutable };
          }
        }
      } catch { /* fall back to open-installer */ }
    }
    return { platform, arch, mode: 'open-installer', kind: 'win-open', assetKey, directAssetKey: assetKey };
  }

  if (platform === 'darwin') {
    if (arch !== 'arm64' && arch !== 'x64') {
      return { platform, arch, mode: 'manual', kind: 'manual', assetKey: null, directAssetKey: null };
    }
    const dmgKey: DesktopAssetKey = arch === 'arm64' ? 'mac-arm64-dmg' : 'mac-x64-dmg';
    const zipKey: DesktopAssetKey = arch === 'arm64' ? 'mac-arm64-zip' : 'mac-x64-zip';
    const bundlePath = macAppBundleFromExecutable(execPath);
    if (bundlePath && !bundlePath.includes('/AppTranslocation/') && !bundlePath.startsWith('/Volumes/')) {
      try {
        const bundleStat = await fsp.lstat(bundlePath);
        if (bundleStat.isDirectory() && !bundleStat.isSymbolicLink()) {
          const [canWrite, signature] = await Promise.all([
            writablePath(bundlePath),
            (deps.inspectMacSignature || inspectMacSignature)(bundlePath),
          ]);
          if (canWrite && signature?.developerId && signature.identifier === APP_ID && signature.teamId) {
            return { platform, arch, mode: 'auto-installer', kind: 'mac-zip', assetKey: zipKey, directAssetKey: dmgKey, targetPath: bundlePath, teamId: signature.teamId };
          }
        }
      } catch { /* fall back to open-installer */ }
    }
    return { platform, arch, mode: 'open-installer', kind: 'mac-dmg', assetKey: dmgKey, directAssetKey: dmgKey };
  }

  if (platform === 'linux') {
    if (arch !== 'x64') {
      return { platform, arch, mode: 'manual', kind: 'manual', assetKey: null, directAssetKey: null };
    }
    const assetKey: DesktopAssetKey = 'linux-x64-appimage';
    const appImage = env.APPIMAGE || '';
    if (appImage && path.posix.isAbsolute(appImage)) {
      try {
        const stat = await fsp.lstat(appImage);
        if (stat.isFile() && !stat.isSymbolicLink() && await writablePath(appImage)) {
          return { platform, arch, mode: 'auto-installer', kind: 'linux-appimage', assetKey, directAssetKey: assetKey, targetPath: appImage };
        }
      } catch { /* fall back to open-installer */ }
    }
    return { platform, arch, mode: 'open-installer', kind: 'linux-open', assetKey, directAssetKey: assetKey };
  }

  return { platform, arch, mode: 'manual', kind: 'manual', assetKey: null, directAssetKey };
}

function isAllowedInstallerUrl(parsed: URL, name: string): boolean {
  const testSource = process.env.PAPILOT_DESKTOP_UPDATE_SOURCE?.trim();
  if (testSource && /^https?:\/\//i.test(testSource)) {
    try {
      const base = new URL(testSource);
      const baseDir = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
      if (parsed.origin === base.origin && parsed.pathname.startsWith(baseDir) && parsed.pathname.endsWith('/' + name)) {
        return true;
      }
    } catch {}
  }
  if (parsed.origin !== RELEASES_ORIGIN) return false;
  if (!parsed.pathname.startsWith(RELEASES_DOWNLOAD_PREFIX)) return false;
  const remainder = parsed.pathname.slice(RELEASES_DOWNLOAD_PREFIX.length);
  const slash = remainder.indexOf('/');
  if (slash <= 0 || remainder.includes('/', slash + 1)) return false;
  return remainder.slice(slash + 1) === name;
}

export function validateInstallerTarget(input: unknown, capability: DesktopInstallCapability): InstallerTarget {
  if (!input || typeof input !== 'object') throw new Error('Invalid desktop installer update.');
  const { assetKey, version, name, url, size, sha256 } = input as Record<string, unknown>;
  if (!capability.assetKey || assetKey !== capability.assetKey) throw new Error('The installer does not match this system.');
  if (typeof version !== 'string' || !releaseVersionPattern.test(version)) throw new Error('Invalid release version.');
  if (!validDesktopAssetName(name, capability.assetKey)) throw new Error('Invalid desktop installer name.');
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_BYTES) throw new Error('Invalid desktop installer size.');
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid desktop installer checksum.');
  if (typeof url !== 'string') throw new Error('Invalid desktop installer URL.');
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error('Invalid desktop installer URL.'); }
  if (!isAllowedInstallerUrl(parsed, name)) {
    throw new Error('Untrusted desktop installer URL.');
  }
  return { assetKey: capability.assetKey, version, name, url, size, sha256 };
}

export function isNewerOrDifferentTarget(targetVersion: string, currentVersion: string) {
  if (/-dev\./.test(targetVersion) || /-dev\./.test(currentVersion)) return targetVersion !== currentVersion;
  if (!stableVersionPattern.test(targetVersion) || !stableVersionPattern.test(currentVersion)) return false;
  const a = targetVersion.split('.').map(Number), b = currentVersion.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export async function verifyMacZipBundle(
  zipPath: string,
  stageFolder: string,
  expectedVersion: string,
  expectedTeamId: string,
  deps: {
    extractZip?: (zip: string, destination: string) => Promise<void>;
    verifyCodesign?: (appPath: string) => Promise<void>;
    inspectSignature?: (appPath: string) => Promise<{ developerId: boolean; identifier: string; teamId: string } | null>;
  } = {},
): Promise<{ extractDir: string; stagedAppPath: string }> {
  const extractDir = await fsp.mkdtemp(path.join(stageFolder, 'extract-'));
  try {
    const extract = deps.extractZip || (async (zip: string, dest: string) => {
      await execFileAsync('/usr/bin/ditto', ['-xk', zip, dest], { timeout: 180000 });
    });
    await extract(zipPath, extractDir);
    const entries = await fsp.readdir(extractDir);
    const appName = entries.find(entry => entry.endsWith('.app'));
    if (!appName) throw new Error('The downloaded macOS archive does not contain an application.');
    const stagedAppPath = path.join(extractDir, appName);
    const stat = await fsp.lstat(stagedAppPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The downloaded macOS application is invalid.');
    const verify = deps.verifyCodesign || (async (appPath: string) => {
      await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { timeout: 60000 });
    });
    await verify(stagedAppPath);
    const signature = await (deps.inspectSignature || inspectMacSignature)(stagedAppPath);
    if (!signature?.developerId || signature.identifier !== APP_ID || signature.teamId !== expectedTeamId) {
      throw new Error('The downloaded macOS application signature could not be verified.');
    }
    const serverPkg = JSON.parse(await fsp.readFile(path.join(stagedAppPath, 'Contents/Resources/server/package.json'), 'utf8'));
    const devPrefix = devVersionPrefixFromAsset(expectedVersion, path.basename(zipPath));
    const versionMatches = serverPkg?.version === expectedVersion
      || Boolean(devPrefix && typeof serverPkg?.version === 'string' && serverPkg.version.startsWith(devPrefix));
    if (serverPkg?.name !== 'papilot' || !versionMatches) {
      throw new Error('The downloaded macOS application version does not match the release.');
    }
    return { extractDir, stagedAppPath };
  } catch (error) {
    await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function stageDesktopInstaller(
  data: string,
  capability: DesktopInstallCapability,
  input: unknown,
  options: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    onProgress?: (downloaded: number, total: number) => void;
    verifyMacZip?: typeof verifyMacZipBundle;
  } = {},
): Promise<StagedInstaller> {
  const target = validateInstallerTarget(input, capability);
  const stageFolder = path.join(data, 'updates', 'desktop', 'installer');
  await fsp.mkdir(stageFolder, { recursive: true, mode: 0o700 });
  const destination = path.join(stageFolder, target.name);
  await downloadVerifiedFile(target.url, destination, {
    size: target.size,
    sha256: target.sha256,
    fetcher: options.fetcher,
    signal: options.signal,
    onProgress: options.onProgress,
    allowTestSource: true,
    resume: true,
    errorMessage: 'The desktop installer could not be verified. Retry the update or download it directly.',
  });
  if (capability.kind === 'mac-zip') {
    if (!capability.teamId) throw new Error('The macOS application signature could not be verified.');
    const verified = await (options.verifyMacZip || verifyMacZipBundle)(destination, stageFolder, target.version, capability.teamId);
    return { target, filePath: destination, ...verified };
  }
  return { target, filePath: destination };
}

export async function openDownloadedInstaller(
  staged: StagedInstaller,
  options: {
    downloadsDir?: string;
    openPath: (filePath: string) => Promise<string>;
    showItemInFolder: (filePath: string) => void;
  },
): Promise<{ filename: string; filePath: string }> {
  let finalPath = staged.filePath;
  if (options.downloadsDir) {
    try {
      await fsp.mkdir(options.downloadsDir, { recursive: true });
      const ext = path.extname(staged.target.name);
      const stem = ext ? staged.target.name.slice(0, -ext.length) : staged.target.name;
      for (let i = 0; i < 50; i++) {
        const candidate = path.join(options.downloadsDir, i === 0 ? staged.target.name : `${stem} (${i})${ext}`);
        try {
          // Exclusive create: never overwrite an existing file or follow a symlink in Downloads.
          await fsp.copyFile(staged.filePath, candidate, fs.constants.COPYFILE_EXCL);
          await fsp.rm(staged.filePath, { force: true }).catch(() => {});
          finalPath = candidate;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
      }
    } catch {
      // Keep the verified copy in Papilot's own installer cache if Downloads is unavailable.
      finalPath = staged.filePath;
    }
  }
  if (finalPath.endsWith('.dmg')) {
    const error = await options.openPath(finalPath);
    if (error) options.showItemInFolder(finalPath);
  } else {
    options.showItemInFolder(finalPath);
  }
  return { filename: path.basename(finalPath), filePath: finalPath };
}

export async function prepareDesktopHandoff(
  data: string,
  capability: DesktopInstallCapability,
  staged: StagedInstaller,
  currentVersion: string,
  options: { resultPath?: string; relaunch?: boolean } = {},
): Promise<() => Promise<number>> {
  const root = await fsp.realpath(data);
  const folder = path.join(root, 'updates', 'desktop');
  const statusFile = path.join(folder, 'status.json');
  const lockFile = path.join(folder, 'install.lock');

  if (capability.kind === 'win-nsis' || capability.kind === 'win-portable') {
    const targetExe = capability.targetPath;
    if (!targetExe) throw new Error('The Windows installation path could not be verified.');
    const expectedArtifact = path.join(folder, 'installer', staged.target.name);
    const [file, realArtifact] = await Promise.all([fsp.lstat(staged.filePath), fsp.realpath(staged.filePath)]);
    if (!file.isFile() || file.isSymbolicLink() || file.size !== staged.target.size
      || normalizeKey(expectedArtifact, 'win32') !== normalizeKey(realArtifact, 'win32')) {
      throw new Error('The staged Windows installer could not be verified.');
    }
    const helper = await fsp.readFile(new URL('./windows-update.ps1', import.meta.url));
    return async () => {
      const job = await fsp.mkdtemp(path.join(folder, 'windows-handoff-'));
      const script = path.join(job, 'windows-update.ps1');
      const configuration = path.join(job, 'job.json');
      try {
        await fsp.writeFile(script, helper, { flag: 'wx' });
        await fsp.writeFile(configuration, JSON.stringify({
          parent: process.pid,
          parentExecutable: process.execPath,
          mode: capability.kind === 'win-portable' ? 'portable' : 'nsis',
          executable: targetExe,
          artifact: realArtifact,
          data: root,
          resultPath: options.resultPath || null,
          version: staged.target.version,
          expectedVersionPrefix: devVersionPrefixFromAsset(staged.target.version, staged.target.name),
          size: staged.target.size,
          sha256: staged.target.sha256,
          psModulePath: process.env.PSModulePath ?? null,
        }), { flag: 'wx' });
        return await new Promise<number>((resolve, reject) => {
          const child = spawn(windowsPowerShell(), [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
          ], { cwd: job, detached: true, stdio: 'ignore', windowsHide: true, env: powerShellEnvironment() });
          child.once('error', reject);
          child.once('spawn', () => { child.unref(); resolve(child.pid!); });
        });
      } catch (error) {
        await Promise.allSettled([fsp.unlink(script), fsp.unlink(configuration)]);
        await fsp.rmdir(job).catch(() => {});
        throw error;
      }
    };
  }

  if (capability.kind === 'mac-zip') {
    if (!capability.targetPath || !staged.stagedAppPath || !staged.extractDir) {
      throw new Error('The staged macOS application could not be verified.');
    }
    const helper = await fsp.readFile(new URL('./macos-update.sh', import.meta.url));
    return async () => {
      const job = await fsp.mkdtemp(path.join(folder, 'macos-handoff-'));
      const script = path.join(job, 'macos-update.sh');
      try {
        await fsp.writeFile(script, helper, { flag: 'wx', mode: 0o700 });
        return await new Promise<number>((resolve, reject) => {
          const child = spawn('/bin/sh', [
            script,
            String(process.pid),
            capability.targetPath!,
            staged.stagedAppPath!,
            statusFile,
            lockFile,
            staged.extractDir!,
            staged.target.version,
            currentVersion,
            job,
            options.relaunch === false ? '0' : '1',
            staged.filePath,
          ], { cwd: folder, detached: true, stdio: 'ignore' });
          child.once('error', reject);
          child.once('spawn', () => { child.unref(); resolve(child.pid!); });
        });
      } catch (error) {
        await fsp.rm(job, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    };
  }

  if (capability.kind === 'linux-appimage') {
    if (!capability.targetPath) throw new Error('The Linux AppImage path could not be verified.');
    const helper = await fsp.readFile(new URL('./linux-appimage-update.sh', import.meta.url));
    return async () => {
      const job = await fsp.mkdtemp(path.join(folder, 'linux-handoff-'));
      const script = path.join(job, 'linux-appimage-update.sh');
      try {
        await fsp.writeFile(script, helper, { flag: 'wx', mode: 0o700 });
        return await new Promise<number>((resolve, reject) => {
          const child = spawn('/bin/sh', [
            script,
            String(process.pid),
            capability.targetPath!,
            staged.filePath,
            staged.target.sha256,
            statusFile,
            lockFile,
            staged.target.version,
            currentVersion,
            job,
            options.relaunch === false ? '0' : '1',
          ], { cwd: folder, detached: true, stdio: 'ignore' });
          child.once('error', reject);
          child.once('spawn', () => { child.unref(); resolve(child.pid!); });
        });
      } catch (error) {
        await fsp.rm(job, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    };
  }

  throw new Error('Automatic installer handoff is not supported for this installation.');
}

export interface ActivateDesktopInstallerOptions {
  data: string;
  capability: DesktopInstallCapability;
  staged: StagedInstaller | null;
  currentVersion: string;
  request: Record<string, unknown>;
  readStatus: () => Record<string, unknown> | null;
  writeStatus: (value: Record<string, unknown>) => void;
  removeLock: () => void;
  stop: () => Promise<void>;
  notifyError: (message: string) => boolean | void;
  launch: () => Promise<void>;
  isQuitting: () => boolean;
  onHandoffStarted: () => void;
  onFailureAfterStop?: (message: string) => void;
  resultPath?: string;
  prepareHandoff?: typeof prepareDesktopHandoff;
}

export async function activateDesktopInstaller(options: ActivateDesktopInstallerOptions): Promise<void> {
  let stopAttempted = false;
  let backendStopped = false;
  const status = options.readStatus() || {
    currentVersion: options.currentVersion,
    latestVersion: options.staged?.target.version || null,
    phase: 'restarting',
    checkedAt: Date.now(),
    error: null,
    canUpdate: true,
  };
  try {
    const target = options.request.target as Record<string, unknown> | undefined;
    const staged = options.staged;
    if (!staged || !target || target.version !== staged.target.version
      || target.assetKey !== staged.target.assetKey || target.name !== staged.target.name
      || target.size !== staged.target.size || target.sha256 !== staged.target.sha256) {
      throw new Error('The staged desktop installer could not be verified.');
    }
    const handoff = await (options.prepareHandoff || prepareDesktopHandoff)(options.data, options.capability, staged, options.currentVersion, {
      resultPath: options.resultPath,
    });
    if (options.isQuitting()) return;
    stopAttempted = true;
    await options.stop();
    backendStopped = true;
    if (options.isQuitting()) return;
    const pid = await handoff();
    options.writeStatus({
      ...status,
      phase: 'restarting',
      latestVersion: staged.target.version,
      checkedAt: Date.now(),
      installerHandoff: true,
      pid,
    });
    options.onHandoffStarted();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not start the desktop installer.';
    if (!stopAttempted) {
      if (options.notifyError(message) !== false) return;
      options.writeStatus({ ...status, phase: 'failed', checkedAt: Date.now(), error: message, pid: process.pid });
      options.removeLock();
      return;
    }
    options.writeStatus({ ...status, phase: 'failed', checkedAt: Date.now(), error: message, pid: process.pid });
    options.removeLock();
    options.onFailureAfterStop?.(message);
    if (!backendStopped || error instanceof BackendStopError) {
      // Do not launch a duplicate backend while the previous server may still be running.
      throw error;
    }
    if (!options.isQuitting()) await options.launch();
  }
}
