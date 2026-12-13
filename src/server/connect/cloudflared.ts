import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findExecutable } from '../../../bin/agent-paths.mjs';
import type { RelayManagedEndpointRuntimeConfig } from './store.ts';

export const CLOUDFLARED_VERSION = '2026.10.4';

interface CloudflaredReleaseAsset {
  url: string;
  sha256: string;
  archive: 'binary' | 'tgz';
}

const CLOUDFLARED_RELEASE_ASSETS: Partial<Record<string, CloudflaredReleaseAsset>> = {
  'darwin-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-arm64.tgz',
    sha256: '68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f',
    archive: 'tgz',
  },
  'darwin-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-amd64.tgz',
    sha256: 'f11fbef4207d715892331917dafd437f032cf4b7137ed64dea3008338c1c613d',
    archive: 'tgz',
  },
  'linux-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-arm64',
    sha256: '2b7203b4fb0ba28a0c1e12f8855ce2c25f76d266a8d5edafac5540b6812acff6',
    archive: 'binary',
  },
  'linux-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64',
    sha256: 'ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42',
    archive: 'binary',
  },
  'win32-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
    sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
    archive: 'binary',
  },
  'win32-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
    sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
    archive: 'binary',
  },
};

export type CloudflaredBinaryStatus =
  | { available: true; executablePath: string; source: 'override' | 'managed' | 'path'; version: string | null }
  | { available: false; supported: boolean; reason: string };

export interface TunnelRuntimeStatus {
  state: 'disabled' | 'missing' | 'starting' | 'connected' | 'error';
  pid: number | null;
  protocol: string | null;
  readyConnections: number;
  tunnelId: string | null;
  tunnelName: string | null;
  error: string | null;
  cloudflared: CloudflaredBinaryStatus;
}

export interface TunnelSupervisor {
  applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus>;
  status(): TunnelRuntimeStatus;
  installBinary(): Promise<CloudflaredBinaryStatus>;
  close(): Promise<void>;
}

const VERSION_PATTERN = /\b(\d{4}\.\d{1,2}\.\d+)\b/;
const PROTOCOL_PATTERN = /\bprotocol=(quic|http2)\b/i;

function binaryFileName(platform = process.platform): string {
  return platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

function probeVersion(executablePath: string): string | null {
  try {
    const out = spawnSync(executablePath, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (out.status !== 0) return null;
    const text = `${out.stdout || ''} ${out.stderr || ''}`;
    return VERSION_PATTERN.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function resolveCloudflaredBinary(dataDir: string, env: NodeJS.ProcessEnv = process.env): CloudflaredBinaryStatus {
  const override = env.PAPILOT_CLOUDFLARED_PATH?.trim();
  if (override) {
    if (fs.existsSync(override)) {
      return { available: true, executablePath: override, source: 'override', version: probeVersion(override) };
    }
    return { available: false, supported: true, reason: `PAPILOT_CLOUDFLARED_PATH does not exist: ${override}` };
  }
  const managedPath = path.join(dataDir, 'connect', 'bin', binaryFileName());
  if (fs.existsSync(managedPath)) {
    return { available: true, executablePath: managedPath, source: 'managed', version: probeVersion(managedPath) };
  }
  const onPath = findExecutable('cloudflared');
  if (onPath) {
    return { available: true, executablePath: onPath, source: 'path', version: probeVersion(onPath) };
  }
  const key = `${process.platform}-${process.arch}`;
  const supported = Boolean(CLOUDFLARED_RELEASE_ASSETS[key]);
  return {
    available: false,
    supported,
    reason: supported ? 'cloudflared is not installed yet.' : `cloudflared is not available for ${key}.`,
  };
}

export async function installCloudflaredBinary(
  dataDir: string,
  fetcher: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CloudflaredBinaryStatus> {
  const key = `${process.platform}-${process.arch}`;
  const asset = CLOUDFLARED_RELEASE_ASSETS[key];
  if (!asset) {
    throw new Error(`No pinned cloudflared release asset for ${key}.`);
  }
  const response = await fetcher(asset.url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(`Could not download cloudflared (${response.status}).`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== asset.sha256) {
    throw new Error('Downloaded cloudflared checksum did not match the pinned release.');
  }
  const binDir = path.join(dataDir, 'connect', 'bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(binDir, binaryFileName());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cloudflared-'));
  try {
    let extractedPath: string;
    if (asset.archive === 'tgz') {
      const archivePath = path.join(tmpDir, 'cloudflared.tgz');
      fs.writeFileSync(archivePath, bytes);
      const extract = spawnSync('tar', ['-xzf', archivePath, '-C', tmpDir], { encoding: 'utf8', timeout: 30_000 });
      if (extract.status !== 0) {
        throw new Error(`Could not extract cloudflared archive: ${extract.stderr || extract.stdout || 'tar failed'}`);
      }
      extractedPath = path.join(tmpDir, binaryFileName());
      if (!fs.existsSync(extractedPath)) {
        throw new Error('Extracted cloudflared archive did not contain the binary.');
      }
    } else {
      extractedPath = path.join(tmpDir, binaryFileName());
      fs.writeFileSync(extractedPath, bytes);
    }
    if (process.platform !== 'win32') fs.chmodSync(extractedPath, 0o755);
    const stagingPath = `${targetPath}.${randomUUID()}.tmp`;
    try {
      fs.copyFileSync(extractedPath, stagingPath);
      if (process.platform !== 'win32') fs.chmodSync(stagingPath, 0o755);
      fs.renameSync(stagingPath, targetPath);
    } finally {
      fs.rmSync(stagingPath, { force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return resolveCloudflaredBinary(dataDir, env);
}

function isRejectedTunnelOutput(line: string): boolean {
  return (
    /\bRegister tunnel error from server side\b/i.test(line) &&
    /error="(?:Unauthorized:[^"]*|Failed to get tunnel|Tunnel not found|Record for tunnel not found|Invalid tunnel secret)"/i.test(line)
  );
}

function isQuicRegistrationFailure(line: string): boolean {
  return (
    (line.includes('initial tunnel connection failed') &&
      /context deadline exceeded|rpc: connection closed/i.test(line)) ||
    /\btimeout: (?:no recent network activity|handshake did not complete in time)\b/i.test(line) ||
    /\bFailed to dial a quic connection\b/i.test(line)
  );
}

const QUIC_STARTUP_FALLBACK_MS = 12_000;

export class CloudflaredSupervisor implements TunnelSupervisor {
  private child: ChildProcess | null = null;
  private config: RelayManagedEndpointRuntimeConfig | null = null;
  private configKey = '';
  private state: TunnelRuntimeStatus['state'] = 'disabled';
  private protocol: string | null = null;
  private readyConnections = 0;
  private lastError: string | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private quicFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private restartDelayMs = 1500;
  private quicFailures = 0;
  private useHttp2Fallback = false;
  private rejectedRegistrations = 0;
  private closed = false;
  private onRecoveryNeeded?: (config: RelayManagedEndpointRuntimeConfig) => void;
  private readonly env?: Record<string, string | undefined>;
  private cachedBinary: { value: CloudflaredBinaryStatus; at: number } | null = null;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    options?: {
      env?: Record<string, string | undefined>;
      onRecoveryNeeded?: (config: RelayManagedEndpointRuntimeConfig) => void;
    },
  ) {
    this.env = options?.env;
    this.onRecoveryNeeded = options?.onRecoveryNeeded;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(work, work);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private getBinaryStatus(forceRefresh = false): CloudflaredBinaryStatus {
    const now = Date.now();
    if (!forceRefresh && this.cachedBinary && now - this.cachedBinary.at < 30_000) {
      return this.cachedBinary.value;
    }
    const value = resolveCloudflaredBinary(this.dataDir, this.env ?? process.env);
    this.cachedBinary = { value, at: now };
    return value;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.quicFallbackTimer) {
      clearTimeout(this.quicFallbackTimer);
      this.quicFallbackTimer = null;
    }
  }

  private switchToHttp2Now(): void {
    if (this.closed || !this.config || this.useHttp2Fallback || process.env.TUNNEL_TRANSPORT_PROTOCOL) return;
    this.useHttp2Fallback = true;
    this.quicFailures = 0;
    void this.enqueue(async () => {
      await this.stopChild();
      if (!this.closed && this.config) this.spawnConnector();
    });
  }

  private async stopChild(): Promise<void> {
    this.clearRestartTimer();
    const child = this.child;
    this.child = null;
    this.readyConnections = 0;
    this.protocol = null;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const killer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        done();
      }, 4000);
      killer.unref();
      child.once('exit', () => {
        clearTimeout(killer);
        done();
      });
      try { child.kill('SIGTERM'); } catch {
        clearTimeout(killer);
        done();
      }
    });
  }

  async applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus> {
    return this.enqueue(async () => {
      if (this.closed) return this.status();
      if (!config || config.providerKind !== 'cloudflare_tunnel') {
        this.config = null;
        this.configKey = '';
        this.state = 'disabled';
        this.lastError = null;
        await this.stopChild();
        return this.status();
      }
      const nextKey = JSON.stringify({
        providerKind: config.providerKind,
        connectorToken: config.connectorToken,
        tunnelId: config.tunnelId ?? null,
        tunnelName: config.tunnelName ?? null,
      });
      if (nextKey === this.configKey && this.child && this.child.exitCode === null) {
        return this.status();
      }
      this.config = config;
      this.configKey = nextKey;
      this.restartDelayMs = 1500;
      this.rejectedRegistrations = 0;
      await this.stopChild();
      this.spawnConnector();
      return this.status();
    });
  }

  private spawnConnector(): void {
    this.clearRestartTimer();
    if (this.closed || !this.config) return;
    const binary = this.getBinaryStatus(true);
    if (!binary.available) {
      this.state = 'missing';
      this.lastError = binary.reason;
      return;
    }
    const config = this.config;
    const args = [
      'tunnel',
      '--no-autoupdate',
      '--loglevel', 'info',
      '--output', 'default',
      '--metrics', '127.0.0.1:0',
      ...(this.useHttp2Fallback && !process.env.TUNNEL_TRANSPORT_PROTOCOL ? ['--protocol', 'http2'] : []),
      'run',
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(process.env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: 'true' }),
      TUNNEL_TOKEN: config.connectorToken,
    };
    this.state = 'starting';
    this.lastError = null;
    this.readyConnections = 0;
    this.protocol = null;

    let child: ChildProcess;
    try {
      child = spawn(binary.executablePath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      this.state = 'error';
      this.lastError = error instanceof Error ? error.message : String(error);
      return;
    }
    this.child = child;
    const startedAt = Date.now();
    if (!this.useHttp2Fallback && !process.env.TUNNEL_TRANSPORT_PROTOCOL) {
      this.quicFallbackTimer = setTimeout(() => {
        this.quicFallbackTimer = null;
        if (this.child === child && this.readyConnections === 0) {
          this.switchToHttp2Now();
        }
      }, QUIC_STARTUP_FALLBACK_MS);
      this.quicFallbackTimer.unref();
    }
    const createLineHandler = () => {
      let remainder = '';
      return (chunk: Buffer) => {
        if (this.child !== child) return;
        const text = remainder + chunk.toString('utf8');
        const lines = text.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          if (/\bRegistered tunnel connection\b/i.test(line)) {
            if (this.quicFallbackTimer) {
              clearTimeout(this.quicFallbackTimer);
              this.quicFallbackTimer = null;
            }
            this.readyConnections += 1;
            this.rejectedRegistrations = 0;
            this.quicFailures = 0;
            const proto = PROTOCOL_PATTERN.exec(line)?.[1]?.toLowerCase() ?? null;
            if (proto) this.protocol = proto;
            this.state = 'connected';
            this.lastError = null;
          } else if (/\bUnregistered tunnel connection\b/i.test(line)) {
            this.readyConnections = Math.max(0, this.readyConnections - 1);
            if (this.readyConnections === 0 && this.state === 'connected') this.state = 'starting';
          } else if (isRejectedTunnelOutput(line)) {
            this.rejectedRegistrations += 1;
            this.lastError = 'Cloudflare rejected the tunnel token; requesting recovery.';
            if (this.rejectedRegistrations >= 4 && this.config) {
              this.rejectedRegistrations = 0;
              this.onRecoveryNeeded?.(this.config);
            }
          } else if (isQuicRegistrationFailure(line)) {
            this.quicFailures += 1;
            if (this.quicFailures >= 2 && !this.useHttp2Fallback) {
              this.switchToHttp2Now();
            }
          }
        }
      };
    };
    child.stdout?.on('data', createLineHandler());
    child.stderr?.on('data', createLineHandler());
    child.on('error', error => {
      if (this.child !== child) return;
      this.clearRestartTimer();
      this.child = null;
      this.state = 'error';
      this.lastError = error.message;
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.readyConnections = 0;
      if (this.closed || !this.config) return;
      const uptime = Date.now() - startedAt;
      if (uptime > 30_000) this.restartDelayMs = 1500;
      this.state = 'error';
      this.lastError = `cloudflared exited (${signal || (code ?? 'unknown')}). Reconnecting…`;
      const delay = this.restartDelayMs;
      this.restartDelayMs = Math.min(this.restartDelayMs * 2, 60_000);
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        void this.enqueue(async () => {
          if (!this.closed && this.config && !this.child) this.spawnConnector();
        });
      }, delay);
      this.restartTimer.unref();
    });
  }

  status(): TunnelRuntimeStatus {
    return {
      state: this.state,
      pid: this.child?.pid ?? null,
      protocol: this.protocol,
      readyConnections: this.readyConnections,
      tunnelId: this.config?.tunnelId ?? null,
      tunnelName: this.config?.tunnelName ?? null,
      error: this.lastError,
      cloudflared: this.getBinaryStatus(false),
    };
  }

  async installBinary(): Promise<CloudflaredBinaryStatus> {
    const installed = await installCloudflaredBinary(this.dataDir, fetch, this.env);
    await this.enqueue(async () => {
      this.cachedBinary = { value: installed, at: Date.now() };
      if (!this.closed && installed.available && this.config && (!this.child || this.child.exitCode !== null)) {
        this.spawnConnector();
      }
    });
    return installed;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.enqueue(async () => {
      await this.stopChild();
    });
  }
}
