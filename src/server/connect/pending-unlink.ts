import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSecureRelayUrl } from './config.ts';
import {
  readEnvironmentIdentity,
  type EnvironmentIdentity,
  type ReadEnvironmentIdentityResult,
} from './crypto.ts';
import { ConnectStore, type PersistedConnectLink } from './store.ts';

export class ConnectFilesystemError extends Error {
  constructor(message: string) {
    super();
    this.name = 'ConnectFilesystemError';
    this.message = message;
  }
}

export type LinkFileProbe =
  | { status: 'absent' }
  | { status: 'readable'; link: PersistedConnectLink }
  | { status: 'corrupt'; reason: string }
  | { status: 'unreadable'; reason: string };

export function probeLinkFile(dataDir: string): LinkFileProbe {
  const filePath = path.join(dataDir, 'connect', 'link.json');
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedConnectLink>;
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      typeof parsed.cloudUserId === 'string' && parsed.cloudUserId.trim() &&
      typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim() &&
      typeof parsed.relayIssuer === 'string' && parsed.relayIssuer.trim() &&
      typeof parsed.environmentCredential === 'string' && parsed.environmentCredential.trim() &&
      typeof parsed.cloudMintPublicKey === 'string' && parsed.cloudMintPublicKey.trim() &&
      parsed.endpoint && typeof parsed.endpoint.httpBaseUrl === 'string'
    ) {
      return { status: 'readable', link: parsed as PersistedConnectLink };
    }
    return { status: 'corrupt', reason: 'link.json is missing required fields.' };
  } catch (error) {
    return { status: 'corrupt', reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface PendingRelayUnlinkRecord {
  environmentId: string;
  relayUrl: string;
  cloudUserId: string | null;
  reason: string;
  recordedAt: string;
  manualOnly?: boolean;
}

/**
 * Normalizes a Relay URL into a comparison key: lowercases only the case-insensitive
 * scheme/host (`origin`) and trims trailing slashes while preserving case-sensitive pathnames.
 */
export function normalizeRelayKey(relayUrl: string): string {
  const normalized = normalizeSecureRelayUrl(relayUrl, { allowHttpLocalhost: true }) || relayUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(normalized);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin.toLowerCase()}${cleanPath}`;
  } catch {
    return normalized;
  }
}

function pendingKey(environmentId: string, relayUrl: string, cloudUserId: string | null): string {
  return `${environmentId}|${normalizeRelayKey(relayUrl)}|${cloudUserId ?? ''}`;
}

export function pendingUnlinkPath(dataDir: string): string {
  return path.join(dataDir, 'connect', 'pending-unlink.json');
}

function parsePendingRecord(value: unknown): PendingRelayUnlinkRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const parsed = value as Record<string, unknown>;
  if (typeof parsed.environmentId !== 'string' || !parsed.environmentId.trim() || typeof parsed.relayUrl !== 'string' || !parsed.relayUrl.trim()) {
    return null;
  }
  if (parsed.cloudUserId !== undefined && parsed.cloudUserId !== null && typeof parsed.cloudUserId !== 'string') {
    return null;
  }
  if (parsed.manualOnly !== undefined && typeof parsed.manualOnly !== 'boolean') {
    return null;
  }
  if (parsed.reason !== undefined && typeof parsed.reason !== 'string') {
    return null;
  }
  if (parsed.recordedAt !== undefined && typeof parsed.recordedAt !== 'string') {
    return null;
  }
  const normalizedUserId = typeof parsed.cloudUserId === 'string' && parsed.cloudUserId.trim() ? parsed.cloudUserId.trim() : null;
  return {
    environmentId: parsed.environmentId,
    relayUrl: parsed.relayUrl,
    cloudUserId: normalizedUserId,
    reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    recordedAt: typeof parsed.recordedAt === 'string' ? parsed.recordedAt : '',
    ...(parsed.manualOnly === true || parsed.environmentId === 'unknown' ? { manualOnly: true } : {}),
  };
}

export function readPendingUnlinksStrict(
  dataDir: string,
): { ok: true; records: PendingRelayUnlinkRecord[] } | { ok: false; reason: string } {
  const filePath = pendingUnlinkPath(dataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, records: [] };
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, reason: 'pending-unlink.json must contain a JSON array of cleanup records.' };
    }
    const rawList = Array.isArray(parsed) ? parsed : [parsed];
    const dedup = new Map<string, PendingRelayUnlinkRecord>();
    for (const item of rawList) {
      const rec = parsePendingRecord(item);
      if (!rec) {
        return { ok: false, reason: 'pending-unlink.json contains a malformed cleanup record.' };
      }
      dedup.set(pendingKey(rec.environmentId, rec.relayUrl, rec.cloudUserId), rec);
    }
    return { ok: true, records: [...dedup.values()] };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function readPendingUnlinks(dataDir: string): PendingRelayUnlinkRecord[] {
  const result = readPendingUnlinksStrict(dataDir);
  return result.ok ? result.records : [];
}

export function writePendingUnlinks(dataDir: string, records: PendingRelayUnlinkRecord[]): void {
  const filePath = pendingUnlinkPath(dataDir);
  if (records.length === 0) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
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
}

export function upsertPendingUnlink(
  dataDir: string,
  record: PendingRelayUnlinkRecord,
  options?: { baseRecords?: PendingRelayUnlinkRecord[] },
): PendingRelayUnlinkRecord[] {
  let base: PendingRelayUnlinkRecord[];
  if (options?.baseRecords) {
    base = options.baseRecords;
  } else {
    const existing = readPendingUnlinksStrict(dataDir);
    if (!existing.ok) {
      throw new ConnectFilesystemError(`Could not read pending-unlink.json (${existing.reason}); refusing to overwrite existing cleanup records.`);
    }
    base = existing.records;
  }
  const key = pendingKey(record.environmentId, record.relayUrl, record.cloudUserId);
  const next = base.filter(item => pendingKey(item.environmentId, item.relayUrl, item.cloudUserId) !== key);
  next.push(record);
  writePendingUnlinks(dataDir, next);
  return next;
}

export function removePendingUnlink(
  dataDir: string,
  environmentId: string,
  relayUrl: string,
  cloudUserId: string | null,
  options?: { baseRecords?: PendingRelayUnlinkRecord[] },
): PendingRelayUnlinkRecord[] {
  let base: PendingRelayUnlinkRecord[];
  if (options?.baseRecords) {
    base = options.baseRecords;
  } else {
    const existing = readPendingUnlinksStrict(dataDir);
    if (!existing.ok) {
      throw new ConnectFilesystemError(`Could not read pending-unlink.json (${existing.reason}); refusing to modify cleanup records.`);
    }
    base = existing.records;
  }
  if (base.length === 0) return base;
  const targetRelay = normalizeRelayKey(relayUrl);
  const next = base.filter(item => {
    if (item.environmentId !== environmentId) return true;
    if (normalizeRelayKey(item.relayUrl) !== targetRelay) return true;
    if (cloudUserId && item.cloudUserId) return item.cloudUserId !== cloudUserId;
    if (!cloudUserId && !item.cloudUserId) return false;
    return true;
  });
  writePendingUnlinks(dataDir, next);
  return next;
}

/**
 * Validates identity.json once and, if missing/corrupt, preserves any active persisted link as a
 * manual-only cleanup obligation and clears the orphaned link.json BEFORE identity regeneration.
 * Refuses to proceed on unreadable identity/link/pending files so filesystem errors never orphan links.
 */
export function preserveOrphanLinkBeforeIdentityRegen(
  dataDir: string,
  options?: {
    fallbackRelayUrl?: string;
    recordUnreadableAsPending?: boolean;
    preReadIdentity?: ReadEnvironmentIdentityResult;
    preLinkProbe?: LinkFileProbe;
  },
): {
  identity: EnvironmentIdentity | null;
  identityStatus: 'valid' | 'missing' | 'invalid';
  identityIoError: string | null;
  orphaned: boolean;
  unreadableLinkReason: string | null;
  pendingWriteError: string | null;
  clearError: string | null;
} {
  const identity = options?.preReadIdentity ?? readEnvironmentIdentity(dataDir);
  if (identity.status === 'valid') {
    return {
      identity: identity.identity,
      identityStatus: 'valid',
      identityIoError: null,
      orphaned: false,
      unreadableLinkReason: null,
      pendingWriteError: null,
      clearError: null,
    };
  }
  if (identity.status === 'invalid' && identity.ioError) {
    return {
      identity: null,
      identityStatus: 'invalid',
      identityIoError: identity.ioError,
      orphaned: false,
      unreadableLinkReason: null,
      pendingWriteError: null,
      clearError: null,
    };
  }
  const linkProbe = options?.preLinkProbe ?? probeLinkFile(dataDir);
  if (linkProbe.status === 'unreadable') {
    let pendingWriteError: string | null = null;
    if (options?.recordUnreadableAsPending) {
      try {
        upsertPendingUnlink(dataDir, {
          environmentId: 'unknown',
          relayUrl: options.fallbackRelayUrl?.trim() || 'unknown',
          cloudUserId: null,
          reason: `identity.json was ${identity.status} and link.json was unreadable (${linkProbe.reason})`,
          recordedAt: new Date().toISOString(),
          manualOnly: true,
        });
      } catch (error) {
        pendingWriteError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      identity: null,
      identityStatus: identity.status,
      identityIoError: null,
      orphaned: false,
      unreadableLinkReason: linkProbe.reason,
      pendingWriteError,
      clearError: null,
    };
  }
  if (linkProbe.status !== 'readable' || linkProbe.link.revoked || !linkProbe.link.relayUrl) {
    return {
      identity: null,
      identityStatus: identity.status,
      identityIoError: null,
      orphaned: false,
      unreadableLinkReason: null,
      pendingWriteError: null,
      clearError: null,
    };
  }
  const link = linkProbe.link;
  try {
    upsertPendingUnlink(dataDir, {
      environmentId: 'unknown',
      relayUrl: link.relayUrl,
      cloudUserId: link.cloudUserId ?? null,
      reason: `identity.json was ${identity.status} before identity regeneration`,
      recordedAt: new Date().toISOString(),
      manualOnly: true,
    });
  } catch (error) {
    return {
      identity: null,
      identityStatus: identity.status,
      identityIoError: null,
      orphaned: false,
      unreadableLinkReason: null,
      pendingWriteError: error instanceof Error ? error.message : String(error),
      clearError: null,
    };
  }
  const store = new ConnectStore(dataDir, { initialLink: link });
  try {
    store.clearLink();
    return {
      identity: null,
      identityStatus: identity.status,
      identityIoError: null,
      orphaned: true,
      unreadableLinkReason: null,
      pendingWriteError: null,
      clearError: null,
    };
  } catch (error) {
    return {
      identity: null,
      identityStatus: identity.status,
      identityIoError: null,
      orphaned: true,
      unreadableLinkReason: null,
      pendingWriteError: null,
      clearError: error instanceof Error ? error.message : String(error),
    };
  }
}
