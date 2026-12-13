import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './crypto.ts';

export interface RelayManagedEndpoint {
  httpBaseUrl: string;
  wsBaseUrl: string;
  providerKind: 'manual' | 'cloudflare_tunnel' | 't3_relay';
}

export interface RelayManagedEndpointRuntimeConfig {
  providerKind: 'manual' | 'cloudflare_tunnel' | 't3_relay';
  connectorToken: string;
  tunnelId?: string;
  tunnelName?: string;
}

export interface PersistedConnectLink {
  cloudUserId: string;
  relayUrl: string;
  relayIssuer: string;
  environmentCredential: string;
  cloudMintPublicKey: string;
  endpoint: RelayManagedEndpoint;
  endpointRuntime: RelayManagedEndpointRuntimeConfig | null;
  originPort?: number;
  linkedAt: string;
  revoked?: boolean;
}

export interface ConnectBootstrapCredential {
  tokenHash: string;
  proofKeyThumbprint: string;
  cloudUserId: string;
  expiresAtMs: number;
}

export interface ConnectSessionRecord {
  id: string;
  tokenHash: string;
  kind: 'cookie' | 'dpop';
  proofKeyThumbprint: string;
  cloudUserId: string;
  createdAt: string;
  expiresAtMs: number;
  userAgent?: string;
}

export const CONNECT_BOOTSTRAP_TTL_MS = 60 * 1000;
export const CONNECT_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour, non-renewable (T3 Connect invariant)
const REPLAY_GUARD_TTL_MS = 11 * 60 * 1000; // Strictly > 2 * DPOP_MAX_CLOCK_SKEW_SECONDS (10 min)
export const MAX_REPLAY_ENTRIES = 10_000;

export class ConnectStore {
  private readonly linkFilePath: string;
  private readonly maxReplayEntries: number;
  private linkCache: PersistedConnectLink | null;
  private readonly replayMarkers = new Map<string, number>();
  private readonly bootstrapCredentials = new Map<string, ConnectBootstrapCredential>();
  private readonly sessions = new Map<string, ConnectSessionRecord>();
  private readonly revocationListeners = new Set<(sessionId: string | null) => void>();

  constructor(
    private readonly dataDir: string,
    options?: { maxReplayEntries?: number; initialLink?: PersistedConnectLink | null },
  ) {
    this.linkFilePath = path.join(dataDir, 'connect', 'link.json');
    this.maxReplayEntries = Math.max(1, options?.maxReplayEntries ?? MAX_REPLAY_ENTRIES);
    this.linkCache = options && 'initialLink' in options && options.initialLink !== undefined
      ? options.initialLink
      : this.readLinkFromDisk();
  }

  onSessionRevoked(listener: (sessionId: string | null) => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  private notifySessionRevoked(sessionId: string | null): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(sessionId);
      } catch {
        // Ignore listener cleanup errors.
      }
    }
  }

  private readLinkFromDisk(): PersistedConnectLink | null {
    if (!fs.existsSync(this.linkFilePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.linkFilePath, 'utf8')) as Partial<PersistedConnectLink>;
      if (
        typeof parsed.cloudUserId === 'string' && parsed.cloudUserId.trim() &&
        typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() &&
        typeof parsed.relayIssuer === 'string' && parsed.relayIssuer.trim() &&
        typeof parsed.environmentCredential === 'string' && parsed.environmentCredential.trim() &&
        typeof parsed.cloudMintPublicKey === 'string' && parsed.cloudMintPublicKey.trim() &&
        parsed.endpoint && typeof parsed.endpoint.httpBaseUrl === 'string'
      ) {
        return parsed as PersistedConnectLink;
      }
      return null;
    } catch {
      return null;
    }
  }

  getLink(): PersistedConnectLink | null {
    return this.linkCache;
  }

  saveLink(link: PersistedConnectLink): void {
    const dir = path.dirname(this.linkFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.linkFilePath}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      fs.writeFileSync(tmp, JSON.stringify(link, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.linkFilePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // Best-effort temporary file cleanup on failed write/rename.
        }
      }
    }
    this.linkCache = link;
  }

  markLinkRevoked(): void {
    // Revoke in-memory link state and all active sessions BEFORE persisting to disk so a
    // persistence error can never leave tunnel sessions valid.
    if (this.linkCache) {
      this.linkCache = { ...this.linkCache, revoked: true };
    }
    this.revokeAllSessions();
    if (this.linkCache) {
      this.saveLink(this.linkCache);
    }
  }

  clearLink(): void {
    this.linkCache = null;
    this.revokeAllSessions();
    try {
      fs.rmSync(this.linkFilePath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw Object.assign(new Error('Could not remove saved Papilot Connect credentials.'), {
          statusCode: 500,
          cause: error,
        });
      }
    }
  }

  /** Atomically consumes a set of replay keys; returns false if any key was already seen or capacity is exhausted. */
  consumeReplayKeys(keys: readonly string[], nowMs = Date.now()): boolean {
    const uniqueKeys = [...new Set(keys)];
    if (
      this.replayMarkers.size >= this.maxReplayEntries / 2 ||
      this.replayMarkers.size + uniqueKeys.length > this.maxReplayEntries
    ) {
      this.pruneExpiredReplayMarkers(nowMs);
    }
    for (const key of uniqueKeys) {
      const existing = this.replayMarkers.get(key);
      if (existing !== undefined && existing > nowMs) return false;
    }
    // Retain every live marker until expiration; fail closed when unexpired capacity is exhausted.
    if (this.replayMarkers.size + uniqueKeys.length > this.maxReplayEntries) {
      return false;
    }
    const expiresAt = nowMs + REPLAY_GUARD_TTL_MS;
    for (const key of uniqueKeys) this.replayMarkers.set(key, expiresAt);
    return true;
  }

  private pruneExpiredReplayMarkers(nowMs: number): void {
    for (const [key, exp] of this.replayMarkers) {
      if (exp <= nowMs) this.replayMarkers.delete(key);
    }
  }

  issueBootstrapCredential(input: {
    proofKeyThumbprint: string;
    cloudUserId: string;
    nowMs?: number;
  }): { credential: string; expiresAt: string; expiresAtSeconds: number } {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneExpiredCredentials(nowMs);
    const credential = `pbc_${randomBytes(32).toString('base64url')}`;
    const expiresAtSeconds = Math.floor((nowMs + CONNECT_BOOTSTRAP_TTL_MS) / 1000);
    const expiresAtMs = expiresAtSeconds * 1000;
    const tokenHash = sha256Hex(credential);
    this.bootstrapCredentials.set(tokenHash, {
      tokenHash,
      proofKeyThumbprint: input.proofKeyThumbprint,
      cloudUserId: input.cloudUserId,
      expiresAtMs,
    });
    return {
      credential,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtSeconds,
    };
  }

  /** Checks whether a bootstrap credential is valid and matches `proofKeyThumbprint` without consuming it. */
  peekBootstrapCredential(credential: string, proofKeyThumbprint: string, nowMs = Date.now()): ConnectBootstrapCredential | null {
    this.pruneExpiredCredentials(nowMs);
    const tokenHash = sha256Hex(credential);
    const record = this.bootstrapCredentials.get(tokenHash);
    if (!record) return null;
    if (record.expiresAtMs <= nowMs) {
      this.bootstrapCredentials.delete(tokenHash);
      return null;
    }
    if (record.proofKeyThumbprint !== proofKeyThumbprint) return null;
    return record;
  }

  /** Consumes a one-time bootstrap credential only if valid, unexpired, and matching `proofKeyThumbprint`. */
  consumeBootstrapCredential(credential: string, proofKeyThumbprint: string, nowMs = Date.now()): ConnectBootstrapCredential | null {
    const record = this.peekBootstrapCredential(credential, proofKeyThumbprint, nowMs);
    if (!record) return null;
    this.bootstrapCredentials.delete(record.tokenHash);
    return record;
  }

  private pruneExpiredCredentials(nowMs: number): void {
    for (const [hash, record] of this.bootstrapCredentials) {
      if (record.expiresAtMs <= nowMs) this.bootstrapCredentials.delete(hash);
    }
  }

  createSession(input: {
    kind: 'cookie' | 'dpop';
    proofKeyThumbprint: string;
    cloudUserId: string;
    userAgent?: string;
    nowMs?: number;
  }): { token: string; session: ConnectSessionRecord } {
    const nowMs = input.nowMs ?? Date.now();
    this.pruneExpiredSessions(nowMs);
    const token = `pcs_${randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(token);
    const session: ConnectSessionRecord = {
      id: randomUUID(),
      tokenHash,
      kind: input.kind,
      proofKeyThumbprint: input.proofKeyThumbprint,
      cloudUserId: input.cloudUserId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + CONNECT_SESSION_TTL_MS,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    };
    this.sessions.set(tokenHash, session);
    return { token, session };
  }

  lookupSession(token: string, expectedKind?: 'cookie' | 'dpop', nowMs = Date.now()): ConnectSessionRecord | null {
    const tokenHash = sha256Hex(token);
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (session.expiresAtMs <= nowMs) {
      this.sessions.delete(tokenHash);
      return null;
    }
    if (expectedKind && session.kind !== expectedKind) return null;
    return session;
  }

  revokeSessionByToken(token: string): boolean {
    const tokenHash = sha256Hex(token);
    const existing = this.sessions.get(tokenHash);
    if (!existing) return false;
    this.sessions.delete(tokenHash);
    this.notifySessionRevoked(existing.id);
    return true;
  }

  revokeAllSessions(): number {
    const count = this.sessions.size;
    this.sessions.clear();
    this.bootstrapCredentials.clear();
    this.notifySessionRevoked(null);
    return count;
  }

  activeSessionCount(nowMs = Date.now()): number {
    this.pruneExpiredSessions(nowMs);
    return this.sessions.size;
  }

  private pruneExpiredSessions(nowMs: number): void {
    for (const [hash, session] of this.sessions) {
      if (session.expiresAtMs <= nowMs) this.sessions.delete(hash);
    }
  }
}
