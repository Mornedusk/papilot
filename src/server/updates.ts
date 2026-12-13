import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { devRevision, managedInstall, newerVersion, readJson, stableVersion, writeJson } from '../../bin/installation.mjs';
import { importLoader } from '../../bin/agent-paths.mjs';
import {
  DESKTOP_RELEASES,
  MAX_INSTALLER_BYTES,
  UpdateCanceledError,
  desktopAssetFilename,
  isUpdateCanceled,
  validDesktopAssetName,
  type DesktopAssetKey,
} from '../../bin/update-download.mjs';
import { download, installLayer, installRelease, loaderFor, npmCli, type DesktopLayer, type LayerInstallOptions } from './update-install.ts';
import type { DesktopUpdateMode, UpdateChannel, UpdateProgress, UpdateStatus } from '../shared.ts';

export { DESKTOP_RELEASES } from '../../bin/update-download.mjs';

const activePhases = new Set(['installing', 'waiting', 'restarting']);
const managedError = (method: 'nix' | 'managed') => new Error(method === 'nix' ? 'Updates are managed by Nix.' : 'Updates are managed outside Papilot.');
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function releaseInfo(url: string, fetcher: typeof fetch, limit = 256000) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(10000), redirect: 'error', headers: { Accept: 'application/json', 'User-Agent': 'Papilot' } });
  if (!response.ok) throw new Error('Could not check for updates.');
  const text = await response.text();
  if (text.length > limit) throw new Error('Invalid release information.');
  return JSON.parse(text);
}
// The package.json of the newest release on a channel.
export async function latestManifest(channel: UpdateChannel = 'stable', fetcher = fetch): Promise<Record<string, any>> {
  if (channel === 'dev') {
    const commit = await releaseInfo('https://api.github.com/repos/PapilotAI/papilot/git/ref/heads/main', fetcher);
    const revision = commit.object?.sha;
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Invalid development revision.');
    const pkg = await releaseInfo(`https://raw.githubusercontent.com/PapilotAI/papilot/${revision}/package.json`, fetcher);
    if (pkg.name !== 'papilot' || !stableVersion(pkg.version)) throw new Error('Invalid development version.');
    return { ...pkg, version: `${pkg.version}-dev.${revision}` };
  }
  const pkg = await releaseInfo('https://registry.npmjs.org/papilot/latest', fetcher);
  if (pkg.name !== 'papilot' || !stableVersion(pkg.version)) throw new Error('Invalid release information.');
  return pkg;
}
export const latestRelease = async (channel: UpdateChannel = 'stable', fetcher = fetch) => (await latestManifest(channel, fetcher)).version as string;
// Nightly builds of main replace the assets of this one prerelease.
export const DESKTOP_DEV_TAG = 'desktop-dev';
// Release downloads, not the rate-limited REST API. The smoke test serves
// them locally.
const desktopDownloads = () => (process.env.PAPILOT_DESKTOP_UPDATE_SOURCE ? process.env.PAPILOT_DESKTOP_UPDATE_SOURCE.replace(/\/+$/, '') + '/PapilotAI/papilot/releases' : DESKTOP_RELEASES);

export interface DesktopInstallerAsset {
  assetKey: DesktopAssetKey;
  version: string;
  name: string;
  url: string;
  size: number;
  sha256: string;
}
export interface DesktopRelease {
  version: string;
  downloadUrl: string;
  releaseNotesUrl?: string;
  layer?: DesktopLayer;
  installer?: DesktopInstallerAsset;
}
export interface DesktopReleaseHost {
  assetKey?: DesktopAssetKey | null;
  directAssetKey?: DesktopAssetKey | null;
}

function manifestAsset(manifest: any, assetKey: DesktopAssetKey | null | undefined, tag: string, version: string): DesktopInstallerAsset | undefined {
  if (!assetKey || !manifest?.assets || typeof manifest.assets !== 'object') return undefined;
  const entry = manifest.assets[assetKey];
  if (!entry || !validDesktopAssetName(entry.name, assetKey)
    || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_INSTALLER_BYTES
    || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) return undefined;
  return {
    assetKey,
    version,
    name: entry.name,
    url: `${desktopDownloads()}/download/${tag}/${entry.name}`,
    size: entry.size,
    sha256: entry.sha256,
  };
}

// desktop.json (written by scripts/desktop-layer.mjs, uploaded after every
// other asset of its release) names the version, its update layer, the
// installer shell that layer runs on, and the verified per-platform installers.
export async function latestDesktopRelease(
  fetcher = fetch,
  channel: UpdateChannel = 'stable',
  fingerprint = '',
  host?: DesktopReleaseHost,
): Promise<DesktopRelease | null> {
  const folder = channel === 'dev' ? `download/${DESKTOP_DEV_TAG}` : 'latest/download';
  let manifest: any;
  try {
    const bytes = await download(`${desktopDownloads()}/${folder}/desktop.json`, fetcher, 128 * 1024, true);
    if (!bytes) return null;
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch { throw new Error('Could not check for updates.'); }
  const version = manifest?.version;
  if (manifest?.format !== 1 || (channel === 'dev' ? !devRevision(version) : !stableVersion(version))) throw new Error('Invalid release information.');
  const tag = channel === 'dev' ? DESKTOP_DEV_TAG : `v${version}`, layer = manifest.layer;
  const usable = fingerprint && manifest.fingerprint === fingerprint && typeof layer?.name === 'string' && /^papilot-app-[\w.-]+\.tgz$/.test(layer.name)
    && Number.isSafeInteger(layer.size) && layer.size > 0 && /^[a-f0-9]{64}$/.test(layer.sha256);
  const installer = manifestAsset(manifest, host?.assetKey, tag, version);
  const releasePage = `${DESKTOP_RELEASES}/tag/${tag}`;
  const directKey = host?.directAssetKey || host?.assetKey || null;
  const directAsset = directKey ? manifestAsset(manifest, directKey, tag, version) : undefined;
  const legacyDevName = !directAsset && directKey && Array.isArray(manifest.installers)
    ? manifest.installers.find((entry: unknown): entry is string => validDesktopAssetName(entry, directKey))
    : undefined;
  const derivedName = !directAsset && !legacyDevName && directKey && channel === 'stable' ? desktopAssetFilename(version, directKey) : null;
  const directDownloadUrl = directAsset
    ? `${DESKTOP_RELEASES}/download/${tag}/${directAsset.name}`
    : legacyDevName
      ? `${DESKTOP_RELEASES}/download/${tag}/${legacyDevName}`
      : derivedName
        ? `${DESKTOP_RELEASES}/download/${tag}/${derivedName}`
        : releasePage;
  return {
    version,
    downloadUrl: directDownloadUrl,
    ...(directDownloadUrl !== releasePage ? { releaseNotesUrl: releasePage } : {}),
    ...(usable ? { layer: { url: `${desktopDownloads()}/download/${tag}/${layer.name}`, size: layer.size, sha256: layer.sha256 } } : {}),
    ...(installer ? { installer } : {}),
  };
}
const validTarget = (version: unknown, channel: UpdateChannel): version is string => channel === 'dev' ? Boolean(devRevision(version)) : stableVersion(version);
const available = (next: string, current: string, channel: UpdateChannel) => validTarget(next, channel)
  && (channel === 'dev' || devRevision(current) ? next !== current : newerVersion(next, current));

export interface DesktopInstallerBridge {
  mode: 'auto-installer' | 'open-installer';
  assetKey: DesktopAssetKey;
  directAssetKey?: DesktopAssetKey | null;
  stage: (target: DesktopInstallerAsset, onProgress: (downloaded: number, total: number) => void, signal: AbortSignal) => Promise<{ opened?: string }>;
  activate: (target: DesktopInstallerAsset) => Promise<void>;
}

interface Options {
  desktop?: boolean;
  // A packaged desktop app: its bundled server and shell fingerprint.
  bundle?: { root: string; version: string; fingerprint: string };
  desktopHost?: DesktopReleaseHost;
  desktopInstaller?: DesktopInstallerBridge;
  initialInstallerError?: string;
  initialInstallerResult?: { phase: 'updated' | 'failed'; version?: string | null; error?: string | null };
  latestDesktop?: (channel: UpdateChannel) => Promise<DesktopRelease | null>;
  installLayer?: (data: string, version: string, layer: DesktopLayer, bundle: { root: string; fingerprint: string }, fetcher?: typeof fetch, options?: LayerInstallOptions) => Promise<string>;
  root: string; data: string; version: string; port: number;
  busy: () => boolean; shutdown: () => void;
  latest?: (channel: UpdateChannel) => Promise<string | Record<string, any>>; install?: (data: string, version: string) => Promise<string>;
  restart?: (root: string, version: string) => Promise<void>; supported?: boolean;
}
type PreparedUpdate = { root: string } | { installer: DesktopInstallerAsset };

// Both HTTP listeners share one updater. Downloads do not interrupt editing;
// only the short activation window refuses new work and waits for quiescence.
export class Updates {
  private state: UpdateStatus;
  private checking: Promise<UpdateStatus> | null = null;
  private checkingAllowLocal = true;
  private prepared: PreparedUpdate | null = null;
  private activeAbort: AbortController | null = null;
  private activeInstall: Promise<void> | null = null;
  private activeInstallHostOnly = false;
  private installGeneration = 0;
  private progress?: UpdateProgress;
  private openedInstaller?: string;
  private inFlight = 0;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private file: string;
  private lock: string;
  private channel: UpdateChannel;
  private channelFile: string;
  // Desktop: direct asset URL (or releases page) when manual download is needed.
  private downloadUrl?: string;
  private releaseNotesUrl?: string;
  private target: DesktopRelease | null = null;
  // Only packaged desktop apps install layers or host installers; the development app links to releases.
  private layers: boolean;
  private packageManager() {
    return managedInstall() || (this.options.desktop && process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES === '1' ? 'managed' : null);
  }
  constructor(private options: Options) {
    const folder = path.join(options.data, options.desktop ? 'updates/desktop' : 'updates');
    this.file = path.join(folder, 'status.json'); this.lock = path.join(folder, 'install.lock'); this.channelFile = path.join(folder, 'channel.json');
    this.layers = Boolean(options.desktop && options.bundle?.fingerprint);
    if (options.desktop && !this.layers) this.downloadUrl = DESKTOP_RELEASES;
    const preference = readJson(this.channelFile)?.channel;
    this.channel = options.desktop && !this.layers ? 'stable' : preference === 'dev' || preference === 'stable' ? preference : devRevision(options.version) ? 'dev' : 'stable';
    let supported = options.desktop ? this.layers : options.supported ?? true;
    if (!options.desktop && options.supported === undefined) try { npmCli(); } catch { supported = false; }
    this.state = { currentVersion: options.version, latestVersion: null, phase: 'idle', checkedAt: null, error: null, canUpdate: supported };
    const saved = this.packageManager() || options.desktop && !this.layers ? null : readJson(this.file);
    if (saved && ['failed', 'updated', 'installing', 'waiting', 'restarting'].includes(saved.phase)) this.state = { ...this.state, ...saved, currentVersion: options.version, canUpdate: supported };
    if (saved && activePhases.has(saved.phase) && !alive(saved.pid)) {
      if (saved.phase === 'restarting' && saved.latestVersion && saved.latestVersion === options.version) {
        this.change({ currentVersion: options.version, latestVersion: options.version, phase: 'updated', checkedAt: Date.now(), error: null });
      } else {
        this.change({ phase: 'failed', checkedAt: Date.now(), error: 'The update was interrupted. Your current installation is still available; retry the update.' });
      }
      fs.rmSync(this.lock, { force: true });
    }
    if (!this.packageManager() && this.layers) {
      if (options.initialInstallerResult?.phase === 'updated') {
        this.change({
          currentVersion: options.version,
          latestVersion: options.initialInstallerResult.version || options.version,
          phase: 'updated',
          checkedAt: Date.now(),
          error: null,
        });
        fs.rmSync(this.lock, { force: true });
      } else if (options.initialInstallerResult?.phase === 'failed') {
        this.change({
          phase: 'failed',
          checkedAt: Date.now(),
          error: options.initialInstallerResult.error || 'Could not start the desktop installer.',
        });
        fs.rmSync(this.lock, { force: true });
      } else if (options.initialInstallerError) {
        this.change({ phase: 'failed', checkedAt: Date.now(), error: options.initialInstallerError });
        fs.rmSync(this.lock, { force: true });
      }
    }
  }
  private installerTarget(release: DesktopRelease | null): DesktopInstallerAsset | undefined {
    const bridge = this.options.desktopInstaller;
    if (!this.layers || !bridge || !release?.installer) return undefined;
    if (release.installer.version !== release.version || release.installer.assetKey !== bridge.assetKey) return undefined;
    // Never automatically downgrade a stable install to an older stable version.
    const bundled = this.options.bundle?.version;
    if (this.channel === 'stable' && bundled && stableVersion(bundled) && !newerVersion(release.version, bundled)) return undefined;
    return release.installer;
  }
  private needsHostInstaller(version: string) {
    return this.target?.version === version && !this.target.layer && version !== this.options.bundle?.version && Boolean(this.installerTarget(this.target));
  }
  private modeFor(allowLocalInstaller: boolean): DesktopUpdateMode | undefined {
    if (!this.options.desktop || !this.layers || !this.target) return undefined;
    if (this.target.layer || this.target.version === this.options.bundle?.version) return 'layer';
    if (allowLocalInstaller && this.installerTarget(this.target)) return this.options.desktopInstaller!.mode;
    return undefined;
  }
  snapshot(allowLocalInstaller = true): UpdateStatus {
    const method = this.packageManager();
    if (method) return { currentVersion: this.options.version, latestVersion: null, phase: 'idle', checkedAt: null, error: null, canUpdate: false, packageManager: method };
    const saved = readJson(this.file);
    if (saved && activePhases.has(this.state.phase) && ['updated', 'failed'].includes(saved.phase)) this.state = { ...this.state, ...saved, currentVersion: this.options.version };
    const { currentVersion, latestVersion, phase, checkedAt, error, canUpdate } = this.state, desktop = this.options.desktop;
    if (desktop && !this.layers) {
      return {
        currentVersion, latestVersion, phase, checkedAt, error, canUpdate: false,
        downloadUrl: this.downloadUrl,
        ...(this.releaseNotesUrl ? { releaseNotesUrl: this.releaseNotesUrl } : {}),
      };
    }
    const remoteFallback = !allowLocalInstaller && latestVersion && this.needsHostInstaller(latestVersion)
      ? this.target?.downloadUrl || `${DESKTOP_RELEASES}/tag/${this.channel === 'dev' ? DESKTOP_DEV_TAG : `v${latestVersion}`}`
      : undefined;
    const downloadUrl = this.downloadUrl || remoteFallback;
    const releaseNotesUrl = this.releaseNotesUrl || (remoteFallback && this.target?.releaseNotesUrl) || undefined;
    const updateMode = this.modeFor(allowLocalInstaller);
    return {
      currentVersion, latestVersion, phase, checkedAt, error, canUpdate, channel: this.channel,
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(releaseNotesUrl ? { releaseNotesUrl } : {}),
      ...(updateMode ? { updateMode } : {}),
      ...(phase === 'installing' && this.progress ? { progress: this.progress } : {}),
      ...(phase === 'installing' && this.activeAbort ? { canCancel: true } : {}),
      ...(this.openedInstaller ? { openedInstaller: this.openedInstaller } : {}),
    };
  }
  get restarting() { return this.snapshot().phase === 'restarting'; }
  enter() {
    this.inFlight++; let released = false;
    return () => {
      if (released) return;
      released = true; this.inFlight--;
      // Installation may finish while the request that started it is still
      // open. Resume once that final operation releases its restart guard.
      if (!this.inFlight && this.state.phase === 'waiting') void this.activate();
    };
  }
  start() {
    if (this.packageManager()) return;
    if (this.state.phase !== 'failed') void this.check();
    this.timer = setInterval(() => {
      if (this.state.phase === 'waiting') void this.activate();
      else if (!activePhases.has(this.state.phase) && Date.now() - (this.state.checkedAt || 0) > 6 * 3600000) void this.check();
    }, 2000); this.timer.unref();
  }
  close() { this.closed = true; this.activeAbort?.abort(); clearInterval(this.timer); }
  private change(patch: Partial<UpdateStatus>) {
    this.state = { ...this.state, ...patch };
    writeJson(this.file, { ...this.state, pid: process.pid });
  }
  setChannel(channel: unknown, allowLocalInstaller = true) {
    const method = this.packageManager();
    if (method) throw managedError(method);
    if (this.options.desktop && !this.layers) throw new Error('Download desktop updates from GitHub Releases.');
    if (channel !== 'stable' && channel !== 'dev') throw new Error('Choose a valid update channel.');
    if (activePhases.has(this.state.phase)) throw new Error('Wait for the current update to finish before changing channels.');
    if (channel === this.channel) return this.check(allowLocalInstaller);
    this.channel = channel;
    writeJson(this.channelFile, { channel });
    this.checking = null; this.target = null; this.openedInstaller = undefined;
    if (this.layers) { this.downloadUrl = undefined; this.releaseNotesUrl = undefined; }
    this.change({ latestVersion: null, checkedAt: null, phase: 'idle', error: null });
    return this.check(allowLocalInstaller);
  }
  check(allowLocalInstaller = true): Promise<UpdateStatus> {
    if (this.packageManager()) return Promise.resolve(this.snapshot(allowLocalInstaller));
    if (this.checking) return this.checkingAllowLocal === allowLocalInstaller ? this.checking : this.checking.then(() => this.snapshot(allowLocalInstaller));
    if (activePhases.has(this.state.phase)) return Promise.resolve(this.snapshot(allowLocalInstaller));
    this.checkingAllowLocal = allowLocalInstaller;
    this.change({ phase: 'checking' });
    const channel = this.channel;
    const discovery = this.options.desktop ? this.desktopRelease(channel) : (this.options.latest || latestManifest)(channel);
    const checking = discovery.then(found => {
      const manifest = typeof found === 'string' ? { version: found } : found;
      if (!manifest && this.options.desktop) {
        if (!this.closed && this.checking === checking && !activePhases.has(this.state.phase)) {
          this.target = null; this.downloadUrl = this.layers ? undefined : DESKTOP_RELEASES; this.releaseNotesUrl = undefined;
          this.change({ latestVersion: null, checkedAt: Date.now(), error: null, phase: 'idle' });
        }
        return this.snapshot(allowLocalInstaller);
      }
      const version = manifest?.version;
      if (!validTarget(version, channel)) throw new Error('Invalid release version.');
      if (!this.closed && this.checking === checking && !activePhases.has(this.state.phase)) {
        const newer = available(version, this.options.version, channel);
        if (this.options.desktop) {
          const release = manifest as DesktopRelease, bundled = version === this.options.bundle?.version;
          // Prefer a compatible ~5 MB layer or returning to the installer's own server;
          // otherwise use the host installer when available.
          const canApplyInApp = this.layers && newer && Boolean(release.layer || bundled || this.installerTarget(release));
          this.target = canApplyInApp ? release : null;
          this.downloadUrl = this.layers ? (newer && !canApplyInApp ? release.downloadUrl : undefined) : release.downloadUrl;
          this.releaseNotesUrl = newer ? release.releaseNotesUrl : undefined;
          if (!newer) this.openedInstaller = undefined;
        }
        this.change({ latestVersion: version, checkedAt: Date.now(), error: null, phase: newer ? 'available' : 'idle' });
      }
      return this.snapshot(allowLocalInstaller);
    }).catch(() => {
      if (!this.closed && this.checking === checking && !activePhases.has(this.state.phase)) {
        this.change({ phase: this.state.latestVersion && available(this.state.latestVersion, this.options.version, channel) ? 'available' : 'idle', checkedAt: Date.now(), error: 'Could not check for updates. Try again when connected.' });
      }
      return this.snapshot(allowLocalInstaller);
    }).finally(() => { if (this.checking === checking) this.checking = null; });
    this.checking = checking;
    return this.checking;
  }
  private desktopHost(): DesktopReleaseHost | undefined {
    if (this.options.desktopInstaller) {
      return { assetKey: this.options.desktopInstaller.assetKey, directAssetKey: this.options.desktopInstaller.directAssetKey };
    }
    return this.options.desktopHost;
  }
  private desktopRelease(channel: UpdateChannel) {
    return (this.options.latestDesktop || (channel => latestDesktopRelease(fetch, channel, this.options.bundle?.fingerprint, this.desktopHost())))(channel);
  }
  // A retry after a restart finds the release again; the check that offered it
  // happened in the previous process.
  private async prepareDesktop(version: string, allowLocalInstaller: boolean, signal: AbortSignal, gen: number): Promise<{ prepared?: PreparedUpdate; opened?: string }> {
    const bundle = this.options.bundle!;
    if (version === bundle.version) return { prepared: { root: bundle.root } };
    let release = this.target;
    if (release?.version !== version) release = await this.desktopRelease(this.channel);
    if (signal.aborted || gen !== this.installGeneration) throw new UpdateCanceledError();
    if (release?.version === version) {
      this.target = release;
      if (release.layer) {
        const onProgress = (downloaded: number, total: number) => {
          if (gen === this.installGeneration && this.state.phase === 'installing') this.progress = { downloaded, total };
        };
        const root = this.options.installLayer
          ? await this.options.installLayer(this.options.data, version, release.layer, bundle, fetch, { signal, onProgress })
          : await installLayer(this.options.data, version, release.layer, bundle, fetch, { signal, onProgress });
        return { prepared: { root } };
      }
      const installer = this.installerTarget(release);
      if (installer) {
        if (!allowLocalInstaller) throw new Error('Download desktop updates from GitHub Releases.');
        const result = await this.options.desktopInstaller!.stage(installer, (downloaded, total) => {
          if (gen === this.installGeneration && this.state.phase === 'installing') this.progress = { downloaded, total };
        }, signal);
        if (result.opened) return { opened: result.opened };
        return { prepared: { installer } };
      }
    }
    throw new Error('Check for a newer release before updating.');
  }
  cancel(allowLocalInstaller = true) {
    if (this.state.phase !== 'installing' || !this.activeAbort) return this.snapshot(allowLocalInstaller);
    if (!allowLocalInstaller && this.activeInstallHostOnly) throw new Error('Download desktop updates from GitHub Releases.');
    this.installGeneration++;
    const controller = this.activeAbort;
    this.activeAbort = null;
    this.activeInstallHostOnly = false;
    this.progress = undefined;
    controller.abort();
    const nextPhase = this.state.latestVersion && available(this.state.latestVersion, this.options.version, this.channel) ? 'available' : 'idle';
    this.change({ phase: nextPhase, error: null });
    this.release();
    return this.snapshot(allowLocalInstaller);
  }
  failInstallerActivation(error: string) {
    if (this.closed || this.state.phase !== 'restarting') return;
    this.prepared = null;
    this.change({ phase: 'failed', checkedAt: Date.now(), error: error || 'Could not start the desktop installer.' });
    this.release();
  }
  install(version: unknown, allowLocalInstaller = true) {
    const method = this.packageManager();
    if (method) throw managedError(method);
    if (this.options.desktop && !this.layers) throw new Error('Download desktop updates from GitHub Releases.');
    if (activePhases.has(this.state.phase)) return this.snapshot(allowLocalInstaller);
    if (this.options.desktop && this.downloadUrl) throw new Error('Download desktop updates from GitHub Releases.');
    if (!this.state.canUpdate) throw new Error('npm is unavailable to Papilot.');
    if (!validTarget(version, this.channel) || version !== this.state.latestVersion || !available(version, this.options.version, this.channel)) throw new Error('Check for a newer release before updating.');
    const hostOnly = this.needsHostInstaller(version);
    if (!allowLocalInstaller && hostOnly) throw new Error('Download desktop updates from GitHub Releases.');
    fs.mkdirSync(path.dirname(this.lock), { recursive: true, mode: 0o700 });
    const previous = readJson(this.lock);
    if (previous && alive(previous.pid)) throw new Error('Another Papilot instance is already updating.');
    if (previous) fs.rmSync(this.lock);
    const fd = fs.openSync(this.lock, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid })); fs.closeSync(fd);
    const gen = ++this.installGeneration;
    const controller = new AbortController();
    // Only desktop downloads honor AbortSignal end-to-end; web/CLI npm/git updates do not advertise cancel.
    this.activeAbort = this.options.desktop ? controller : null;
    this.activeInstallHostOnly = hostOnly;
    this.progress = undefined;
    this.openedInstaller = undefined;
    this.change({ phase: 'installing', error: null });
    const prior = this.activeInstall;
    // Returning to the installer's own version needs no download.
    const startWork = (): Promise<{ prepared?: PreparedUpdate; opened?: string }> => {
      if (this.closed || controller.signal.aborted || gen !== this.installGeneration) return Promise.resolve({});
      return this.options.desktop
        ? this.prepareDesktop(version, allowLocalInstaller, controller.signal, gen)
        : (this.options.install || installRelease)(this.options.data, version).then(root => ({ prepared: { root } as PreparedUpdate, opened: undefined as string | undefined }));
    };
    const started = prior ? prior.catch(() => {}).then(startWork) : startWork();
    const run = started.then(async ({ prepared, opened }) => {
      if (this.closed || controller.signal.aborted || gen !== this.installGeneration) return;
      this.activeAbort = null;
      this.activeInstallHostOnly = false;
      this.progress = undefined;
      if (opened) {
        this.openedInstaller = opened;
        this.change({ phase: 'available', error: null });
        this.release();
        return;
      }
      if (!prepared) return;
      this.prepared = prepared;
      this.change({ phase: 'waiting' });
      await this.activate();
    }).catch(error => {
      if (gen !== this.installGeneration) return;
      this.activeAbort = null;
      this.activeInstallHostOnly = false;
      this.progress = undefined;
      if (this.closed || controller.signal.aborted || isUpdateCanceled(error)) {
        if (!this.closed && this.state.phase === 'installing') {
          const nextPhase = this.state.latestVersion && available(this.state.latestVersion, this.options.version, this.channel) ? 'available' : 'idle';
          this.change({ phase: nextPhase, error: null });
        }
        this.release();
        return;
      }
      this.change({ phase: 'failed', error: error instanceof Error ? error.message : 'The update failed.' });
      this.release();
    }).finally(() => {
      if (this.activeInstall === run) this.activeInstall = null;
    });
    this.activeInstall = run;
    return this.snapshot(allowLocalInstaller);
  }
  // Public for deterministic tests; the periodic tick calls this in production.
  async activate() {
    if (this.closed || this.state.phase !== 'waiting' || !this.prepared || this.inFlight || this.options.busy()) return;
    this.change({ phase: 'restarting' });
    try {
      if ('installer' in this.prepared) await this.options.desktopInstaller!.activate(this.prepared.installer);
      else await (this.options.restart || this.restart.bind(this))(this.prepared.root, this.state.latestVersion!);
    }
    catch (error) { this.change({ phase: 'failed', error: error instanceof Error ? error.message : 'Could not restart Papilot.' }); this.release(); }
  }
  private release() { const lock = readJson(this.lock); if (lock?.pid === process.pid) fs.rmSync(this.lock, { force: true }); }
  private restart(root: string, version: string) {
    const folder = path.dirname(this.file), id = randomUUID();
    const job = path.join(folder, `restart-${id}.json`);
    const activeFile = path.join(folder, 'active.json');
    const expectedPreviousId = readJson(activeFile)?.id ?? null;
    const serviceManager: 'launchd' | 'systemd' | null =
      process.env.PAPILOT_SERVICE_MANAGER === 'systemd'
        ? 'systemd'
        : (process.env.PAPILOT_SERVICE_MANAGER === 'launchd' || process.env.XPC_SERVICE_NAME === 'local.papilot' ? 'launchd' : null);
    writeJson(this.lock, { pid: process.pid, jobId: id });
    writeJson(job, {
      id,
      root,
      version,
      channel: this.channel,
      previousRoot: this.options.root,
      previousVersion: this.options.version,
      expectedPreviousId,
      data: this.options.data,
      port: this.options.port,
      parent: process.pid,
      service: Boolean(serviceManager),
      serviceManager,
      jobFile: job,
      requireLock: true,
    });
    const workerArgs = ['--import', importLoader(loaderFor(this.options.root)), path.join(this.options.root, 'src/server/update-worker.ts'), job];
    if (serviceManager === 'systemd') {
      // Launch the update worker in its own transient systemd user unit so stopping
      // papilot.service (KillMode=mixed) cannot kill the worker mid-activation.
      const unitName = `papilot-update-${id.slice(0, 8)}`;
      const launcher = spawn('systemd-run', [
        '--user',
        '--collect',
        '--quiet',
        `--unit=${unitName}`,
        `--working-directory=${this.options.root}`,
        '--',
        process.execPath,
        ...workerArgs,
      ], { cwd: this.options.root, env: process.env, stdio: 'ignore' });
      const statusFile = path.join(folder, 'status.json');
      const cancelTransientWorker = () => {
        fs.rmSync(job, { force: true });
        try {
          spawnSync('systemctl', ['--user', 'stop', `${unitName}.service`], { stdio: 'ignore', timeout: 5000 });
        } catch { /* best-effort unit cancellation */ }
      };
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearInterval(poll);
          clearTimeout(timer);
          if (error) {
            cancelTransientWorker();
            reject(error);
          } else {
            resolve();
          }
        };
        const timer = setTimeout(() => finish(new Error('The update restart helper did not start.')), 10_000);
        const poll = setInterval(() => {
          const active = readJson(activeFile);
          if (active?.id === id) {
            finish();
            return;
          }
          const status = readJson(statusFile);
          if (status?.phase === 'failed' && status?.jobId === id && typeof status.error === 'string') {
            finish(new Error(status.error));
          }
        }, 50);
        launcher.once('error', error => finish(error instanceof Error ? error : new Error(String(error))));
        launcher.once('exit', code => {
          if (code && code !== 0) finish(new Error(`The update restart helper stopped (${code}).`));
        });
      });
    }
    const log = fs.openSync(path.join(folder, 'restart.log'), 'a', 0o600);
    const child = spawn(process.execPath, workerArgs, { cwd: this.options.root, env: process.env, detached: true, stdio: ['ignore', log, log, 'ipc'] });
    fs.closeSync(log);
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { fs.rmSync(job, { force: true }); child.kill(); reject(new Error('The update restart helper did not start.')); }, 10000);
      child.once('error', error => { clearTimeout(timer); fs.rmSync(job, { force: true }); reject(error); });
      child.once('exit', code => { clearTimeout(timer); fs.rmSync(job, { force: true }); reject(new Error(`The update restart helper stopped (${code}).`)); });
      child.once('message', message => {
        if (message !== 'ready') return;
        clearTimeout(timer); child.disconnect(); child.unref(); resolve(); this.options.shutdown();
      });
    });
  }
}
