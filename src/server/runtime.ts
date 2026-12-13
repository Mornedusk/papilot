import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { Workspace } from './workspace.ts';
import { Manuscripts } from './manuscript.ts';
import { Changes } from './changes.ts';
import { moveLegacyStates } from './state.ts';
import { reviewClient } from './review.ts';
import { realPath } from './real-path.ts';

// Give detached agents time to close their tools and finish process cleanup.
export const RUNTIME_SHUTDOWN_TIMEOUT_MS = 11_000;

/** Removes connection.json only when it still belongs to this SSH server instance, then releases the lease. */
export function cleanupSshDescriptor(descriptor: string, token: string, release?: () => void) {
  // A replacement may already have published its own descriptor after a lost lease.
  try {
    if (JSON.parse(fs.readFileSync(descriptor, 'utf8')).token === token) fs.rmSync(descriptor, { force: true });
  } catch (error: any) { if (error.code !== 'ENOENT') console.error(error); }
  release?.();
}

/** Runs graceful close and a forced-exit deadline through the same idempotent cleanup path. */
export function finishRuntimeShutdown(options: {
  close: Promise<unknown>;
  onClosed?: () => void;
  cleanup: () => void;
  exit: (code: number) => void;
  timeoutMs?: number;
}) {
  let done = false;
  const finalize = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    options.cleanup();
    options.exit(0);
  };
  const timer = setTimeout(finalize, options.timeoutMs ?? RUNTIME_SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  void options.close.then(() => {
    if (done) return;
    options.onClosed?.();
    finalize();
  }, () => finalize());
}

/** Shared services for hosts that own Papilot's lifecycle. */
export async function createRuntime(data: string, connectReview = reviewClient) {
  const store = new Store(path.join(data, 'papilot.sqlite'));
  await moveLegacyStates(store.projects().map(project => project.path));
  const workspace = new Workspace(store, undefined, connectReview);
  const manuscripts = new Manuscripts(), changes = new Changes();
  return { store, workspace, manuscripts, changes };
}

/** Registers a dedicated paper folder on startup when PAPILOT_SINGLE_PAPER is configured. */
export async function ensureSinglePaper(workspace: Workspace, paperPath: string | undefined, paperName?: string) {
  const target = paperPath?.trim();
  if (!target) return null;
  const expanded = target.startsWith('~/') && process.env.HOME ? path.join(process.env.HOME, target.slice(2)) : target;
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Single-paper directory does not exist: ${resolved}`);
  }
  const existing = workspace.projectByPath(realPath(resolved));
  if (existing) return existing;
  return workspace.addProject(resolved, paperName?.trim() || undefined);
}

export function resumeTasks(store: Store, workspace: Workspace) {
  // Recompute cached feedback counts, including decisions from before this restart.
  for (const task of store.tasks()) {
    // A task saved but not yet prepared continues; a failure shows on the task.
    if (task.status === 'preparing') void workspace.prepareTask(task.id);
    else if (task.pendingBuild || (task.review?.job?.id && (task.status === 'building' || (task.status === 'failed' && task.error === 'fetch failed')))) {
      void workspace.resumeBuild(task.id);
    } else if (task.status === 'building') {
      store.updateTask(task.id, { status: 'interrupted', error: 'The server restarted during the PDF build. Check the review and rebuild it if needed.' });
      void workspace.refresh(task.id);
    } else if (task.review?.round && task.status !== 'deleting') void workspace.refresh(task.id);
  }
}
