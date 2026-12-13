import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface ConnectOwnershipLock {
  release: () => void;
}

export interface ConnectOwnershipHolder {
  id: string;
  pid: number;
  kind: 'server' | 'cli';
  command?: string;
  port?: number;
  acquiredAt: string;
}

const inProcessHolders = new Map<string, ConnectOwnershipHolder>();

function readAdvisoryHolder(infoPath: string): ConnectOwnershipHolder | null {
  if (!fs.existsSync(infoPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf8')) as Partial<ConnectOwnershipHolder>;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    if (!pid || typeof parsed.id !== 'string' || !parsed.id) return null;
    return {
      id: parsed.id,
      pid,
      kind: parsed.kind === 'server' ? 'server' : 'cli',
      ...(typeof parsed.command === 'string' && parsed.command ? { command: parsed.command } : {}),
      ...(typeof parsed.port === 'number' && Number.isInteger(parsed.port) ? { port: parsed.port } : {}),
      acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : '',
    };
  } catch {
    return null;
  }
}

function writeAdvisoryHolder(infoPath: string, holder: ConnectOwnershipHolder): void {
  const tmp = `${infoPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(holder, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, infoPath);
  } catch {
    // Advisory metadata only; lock exclusion is enforced by the open SQLite transaction.
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function clearAdvisoryHolder(infoPath: string, id: string): void {
  try {
    const current = readAdvisoryHolder(infoPath);
    if (current?.id === id) fs.rmSync(infoPath, { force: true });
  } catch {
    // Ignore advisory cleanup errors.
  }
}

function canonicalLockKey(connectDir: string): string {
  try {
    return path.join(fs.realpathSync(connectDir), 'owner.sqlite');
  } catch {
    return path.resolve(connectDir, 'owner.sqlite');
  }
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (err.errcode === 5 || err.errcode === 6) return true; // SQLITE_BUSY / SQLITE_LOCKED
  if (typeof err.errstr === 'string' && /locked|busy/i.test(err.errstr)) return true;
  if (typeof err.message === 'string' && /database is locked|database table is locked|busy/i.test(err.message)) return true;
  return false;
}

/**
 * Acquires the exclusive per-data-directory Connect ownership lock shared between
 * server startup and mutating CLI commands (`login`, `link`, `unlink`, `logout`).
 *
 * Holds an open SQLite `BEGIN EXCLUSIVE` transaction for the lifetime of the lock so
 * the OS kernel enforces mutual exclusion across processes and automatically releases
 * the lock on process exit, `SIGKILL`, `execve`, or container PID reuse — without
 * relying on PID probing or lockfile recovery races. Same-process exclusion is tracked
 * via `inProcessHolders`.
 */
export function acquireConnectOwnershipLock(
  dataDir: string,
  owner: { kind: 'server' | 'cli'; command?: string; port?: number },
): { ok: true; lock: ConnectOwnershipLock } | { ok: false; holder: ConnectOwnershipHolder | null; error?: string } {
  const connectDir = path.join(dataDir, 'connect');
  const infoPath = path.join(connectDir, 'owner.info.json');

  let dbPath = canonicalLockKey(connectDir);
  const existingBeforeMkdir = inProcessHolders.get(dbPath);
  if (existingBeforeMkdir) {
    return { ok: false, holder: existingBeforeMkdir };
  }

  const lockId = randomUUID();
  const holder: ConnectOwnershipHolder = {
    id: lockId,
    pid: process.pid,
    kind: owner.kind,
    ...(owner.command ? { command: owner.command } : {}),
    ...(owner.port ? { port: owner.port } : {}),
    acquiredAt: new Date().toISOString(),
  };

  let db: DatabaseSync | null = null;
  let txActive = false;
  try {
    fs.mkdirSync(connectDir, { recursive: true, mode: 0o700 });
    dbPath = canonicalLockKey(connectDir);
    const existingInProcess = inProcessHolders.get(dbPath);
    if (existingInProcess) {
      return { ok: false, holder: existingInProcess };
    }
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 50;');
    db.exec('BEGIN EXCLUSIVE');
    txActive = true;
    db.exec('CREATE TABLE IF NOT EXISTS connect_ownership_guard (slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL)');
    db.prepare(`
      INSERT INTO connect_ownership_guard (slot, id) VALUES (1, ?)
      ON CONFLICT(slot) DO UPDATE SET id = excluded.id
    `).run(lockId);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // Non-fatal permission tightening.
      }
    }
    inProcessHolders.set(dbPath, holder);
    writeAdvisoryHolder(infoPath, holder);

    let released = false;
    return {
      ok: true,
      lock: {
        release: () => {
          if (released) return;
          released = true;
          clearAdvisoryHolder(infoPath, lockId);
          if (inProcessHolders.get(dbPath)?.id === lockId) {
            inProcessHolders.delete(dbPath);
          }
          if (db) {
            try {
              if (txActive) {
                db.exec('COMMIT');
                txActive = false;
              }
            } catch {
              try { db.exec('ROLLBACK'); } catch { /* ignore */ }
              txActive = false;
            }
            try { db.close(); } catch { /* ignore */ }
            db = null;
          }
        },
      },
    };
  } catch (error) {
    if (db && txActive) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    if (isSqliteBusyError(error)) {
      return { ok: false, holder: readAdvisoryHolder(infoPath) };
    }
    // Fail closed on indeterminate filesystem/SQLite errors without returning a stale holder.
    return {
      ok: false,
      holder: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
