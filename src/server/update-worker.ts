// Detached before the old server stops. This file stays in the old release,
// so a broken download cannot remove the code needed to roll back.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { activeInstallation, devRevision, readJson, releaseVersion, writeJson } from '../../bin/installation.mjs';
import { importLoader } from '../../bin/agent-paths.mjs';
import { acquireConnectOwnershipLock } from './connect/lock.ts';
import { SYSTEMD_UNIT_NAME } from './service-systemd.ts';
import { health, loaderFor, sleep } from './update-install.ts';

export interface RestartReleaseJob {
  id: string;
  root: string;
  version: string;
  channel?: 'stable' | 'dev';
  previousRoot: string;
  previousVersion: string;
  data: string;
  port: number;
  parent: number;
  service: boolean;
  serviceManager?: 'launchd' | 'systemd' | null;
  jobFile?: string;
  requireLock?: boolean;
  expectedPreviousId?: string | null;
}

export interface RestartReleaseDeps {
  runCommand?: (command: string, args: string[]) => { status: number | null };
  checkHealth?: (port: number, version: string, id: string) => Promise<boolean>;
  isAlive?: (pid: number) => boolean;
}

export async function restartRelease(
  job: RestartReleaseJob,
  ready = () => process.send?.('ready'),
  attempts = 100,
  deps?: RestartReleaseDeps,
) {
  const folder = path.join(job.data, 'updates'), activeFile = path.join(folder, 'active.json'), statusFile = path.join(folder, 'status.json'), lock = path.join(folder, 'install.lock');
  const previous = readJson(activeFile), status = readJson(statusFile) || {};
  const database = path.join(job.data, 'papilot.sqlite'), backup = path.join(folder, 'before-update.sqlite');
  const serviceManager: 'launchd' | 'systemd' | null =
    job.serviceManager ?? (job.service ? (process.platform === 'linux' ? 'systemd' : 'launchd') : null);
  const launchdService = `gui/${process.getuid?.()}/local.papilot`, domain = `gui/${process.getuid?.()}`;
  const plist = path.join(os.homedir(), 'Library/LaunchAgents/local.papilot.plist');
  const alive = deps?.isAlive ?? ((pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const runCmd = deps?.runCommand ?? ((command: string, args: string[]) => spawnSync(command, args, { stdio: 'ignore', timeout: 15000 }));
  const checkHealth = deps?.checkHealth ?? health;
  let child: ChildProcess | undefined, parentStopped = false, candidateLaunched = false, backedUp = false, ownsLock = false;

  const stopManagedService = (): boolean => {
    if (serviceManager === 'systemd') return runCmd('systemctl', ['--user', 'stop', SYSTEMD_UNIT_NAME]).status === 0;
    if (serviceManager === 'launchd') return runCmd('launchctl', ['bootout', launchdService]).status === 0;
    return true;
  };

  const startManagedService = () => {
    if (serviceManager === 'systemd') {
      if (runCmd('systemctl', ['--user', 'start', SYSTEMD_UNIT_NAME]).status !== 0) {
        throw new Error('Could not restart the background service.');
      }
      return;
    }
    if (serviceManager === 'launchd') {
      if (runCmd('launchctl', ['bootstrap', domain, plist]).status !== 0) {
        throw new Error('Could not restart the background service.');
      }
    }
  };

  const launch = (root: string) => {
    if (serviceManager) {
      startManagedService();
      return;
    }
    const log = fs.openSync(path.join(folder, 'server.log'), 'a', 0o600);
    child = spawn(process.execPath, ['--import', importLoader(loaderFor(root)), path.join(root, 'src/server/main.ts')], { cwd: root, detached: true, env: { ...process.env, PAPILOT_DATA: job.data, PAPILOT_PORT: String(job.port) }, stdio: ['ignore', log, log] });
    child.on('error', () => {}); child.unref(); fs.closeSync(log);
  };
  const stopCandidate = async (): Promise<boolean> => {
    if (serviceManager) return stopManagedService();
    if (child?.pid) {
      child.kill('SIGTERM');
      for (let i = 0; i < 40 && alive(child.pid); i++) await sleep(100);
      if (alive(child.pid)) {
        child.kill('SIGKILL');
        for (let i = 0; i < 10 && alive(child.pid); i++) await sleep(50);
      }
      return !alive(child.pid);
    }
    return true;
  };

  // Guard against delayed or timed-out workers trying to activate after being cancelled or superseded.
  if (job.jobFile && !fs.existsSync(job.jobFile)) return;
  const existingLock = readJson(lock);
  if (job.requireLock) {
    if (!existingLock || (existingLock.pid !== job.parent && existingLock.pid !== process.pid)) return;
    if (existingLock.jobId !== job.id) return;
  } else if (existingLock?.pid && existingLock.pid !== job.parent && existingLock.pid !== process.pid && alive(existingLock.pid)) {
    return;
  }
  if (job.expectedPreviousId !== undefined && (previous?.id ?? null) !== job.expectedPreviousId) {
    return;
  }
  if (previous) {
    if ((previous.phase === 'pending' || previous.phase === 'starting') && previous.id && previous.id !== job.id && previous.pid && alive(previous.pid)) {
      return;
    }
    const previousStillActive = Boolean(previous.root) && activeInstallation(job.previousRoot, job.data) === previous.root;
    if (previous.phase === 'active' && previous.version && previous.version !== job.previousVersion && previousStillActive) {
      return;
    }
  }

  try {
    if (!releaseVersion(job.version) || (job.channel && (job.channel === 'dev') !== Boolean(devRevision(job.version))) || !fs.realpathSync(job.root).startsWith(fs.realpathSync(path.join(folder, 'releases')) + path.sep) || readJson(path.join(job.root, 'package.json'))?.version !== job.version) throw new Error('Invalid update activation.');
    writeJson(lock, { pid: process.pid, jobId: job.id });
    ownsLock = true;
    writeJson(statusFile, { ...status, phase: 'restarting', pid: process.pid, jobId: job.id });
    writeJson(activeFile, { root: job.root, version: job.version, channel: job.channel, id: job.id, phase: 'pending', pid: process.pid, previous });
    ready();
    // Under systemd (Restart=always), explicitly stop the unit so systemd sends SIGTERM
    // cleanly without immediately auto-restarting papilot.service while we back up SQLite.
    const systemdStopOk = serviceManager === 'systemd' ? stopManagedService() : true;
    for (let i = 0; i < 150 && alive(job.parent); i++) await sleep(100);
    if (alive(job.parent)) throw new Error('Papilot did not finish shutting down.');
    parentStopped = true;
    if (!systemdStopOk) throw new Error('Papilot did not finish shutting down.');
    if (serviceManager === 'launchd') stopManagedService();
    if (fs.existsSync(database)) {
      fs.copyFileSync(database, backup);
      // Forced shutdown may leave committed SQLite pages in the WAL; only mark backup complete
      // after all required files have been copied cleanly.
      if (fs.existsSync(database + '-wal')) fs.copyFileSync(database + '-wal', backup + '-wal');
      else fs.rmSync(backup + '-wal', { force: true });
      backedUp = true;
    }
    writeJson(activeFile, { root: job.root, version: job.version, channel: job.channel, id: job.id, phase: 'starting', pid: process.pid, previous });
    // Mark attempted launch BEFORE invoking start so a timed-out or ambiguous service start
    // still requires confirmed candidate termination before restoring SQLite.
    candidateLaunched = true;
    launch(job.root);
    for (let i = 0; i < attempts; i++) {
      if (await checkHealth(job.port, job.version, job.id)) {
        writeJson(activeFile, { root: job.root, version: job.version, channel: job.channel, id: job.id, phase: 'active' });
        writeJson(statusFile, { ...status, phase: 'updated', currentVersion: job.version, error: null, pid: process.pid, jobId: job.id });
        return;
      }
      await sleep(300);
    }
    throw new Error('The new version did not restart successfully.');
  } catch (error) {
    const baseMsg = error instanceof Error ? error.message : 'The update failed.';
    let candidateStopped = true;
    if (parentStopped && candidateLaunched) {
      candidateStopped = await stopCandidate();
    }
    if (!candidateStopped) {
      // Never delete WAL/SHM or overwrite SQLite while the candidate may still hold it open.
      writeJson(statusFile, {
        ...status,
        phase: 'failed',
        checkedAt: Date.now(),
        error: `${baseMsg} Could not confirm the candidate stopped; database backup was preserved at ${backup}.`,
        pid: process.pid,
        jobId: job.id,
      });
    } else {
      let dbRestored = true;
      if (parentStopped && backedUp) {
        // Coordinate with CLI mutations via the shared Connect ownership lock before restoring SQLite.
        let lockAttempt = acquireConnectOwnershipLock(job.data, { kind: 'server', port: job.port });
        for (let i = 0; !lockAttempt.ok && i < 20; i++) {
          await sleep(100);
          lockAttempt = acquireConnectOwnershipLock(job.data, { kind: 'server', port: job.port });
        }
        if (lockAttempt.ok) {
          try {
            for (const suffix of ['-wal', '-shm']) fs.rmSync(database + suffix, { force: true });
            fs.copyFileSync(backup, database);
            if (fs.existsSync(backup + '-wal')) fs.copyFileSync(backup + '-wal', database + '-wal');
          } finally {
            lockAttempt.lock.release();
          }
        } else {
          dbRestored = false;
        }
      }
      if (previous) writeJson(activeFile, previous); else fs.rmSync(activeFile, { force: true });
      let restored = !parentStopped;
      if (parentStopped && dbRestored) {
        try {
          launch(job.previousRoot);
          restored = true;
        } catch {
          restored = false;
        }
      }
      writeJson(statusFile, {
        ...status,
        phase: 'failed',
        checkedAt: Date.now(),
        error: !dbRestored
          ? `${baseMsg} Could not acquire database ownership to restore backup; backup preserved at ${backup}.`
          : restored
            ? `${baseMsg} The previous version has been restored.`
            : `${baseMsg} Could not restart the previous version automatically.`,
        pid: process.pid,
        jobId: job.id,
      });
    }
  } finally {
    if (ownsLock && readJson(lock)?.pid === process.pid) fs.rmSync(lock, { force: true });
    if (job.jobFile) fs.rmSync(job.jobFile, { force: true });
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const jobPath = process.argv[2];
  if (!jobPath) throw new Error('Missing update restart job.');
  const job = readJson(jobPath);
  if (job) {
    await restartRelease({ ...job, jobFile: job.jobFile ?? jobPath });
  }
}
