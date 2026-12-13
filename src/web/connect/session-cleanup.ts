import type { ConnectState } from '../../shared.ts';
import { setSwitchingMutationsBlocked } from '../api.ts';
import { t } from '../i18n.ts';
import { browserStorage } from '../storage.ts';
import { canUseBrowserClerk, type ConnectAuthValue } from './provider.tsx';
import {
  clearClientSyncBaseline,
  clearPendingAccountTransition,
  readClientSyncOwner,
  readLastServerSyncOwner,
} from './settings-sync.ts';

export type ConnectApi = <T = any>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;

const PENDING_CLEANUP_KEY = 'papilot:connect:pending-cleanup';
const PENDING_CLEANUP_EVENT = 'papilot:connect-pending-cleanup-changed';
let activeConnectSwitchSeq = 0;
let activeConnectSwitchAbort: AbortController | null = null;

function notifyPendingCleanupChanged(): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(PENDING_CLEANUP_EVENT));
    }
  } catch { /* ignore */ }
}

export function onPendingConnectCleanupChange(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  window.addEventListener(PENDING_CLEANUP_EVENT, listener);
  return () => window.removeEventListener(PENDING_CLEANUP_EVENT, listener);
}

/**
 * Coordinates environment switches across all UI entry points (sidebar switcher, Connect settings,
 * active-environment removal, offline recovery, and sign-out) by aborting superseded switch
 * requests and advancing a shared sequence number.
 */
export function beginConnectSwitch(): { switchId: number; signal: AbortSignal } {
  activeConnectSwitchSeq += 1;
  activeConnectSwitchAbort?.abort();
  const controller = new AbortController();
  activeConnectSwitchAbort = controller;
  return { switchId: activeConnectSwitchSeq, signal: controller.signal };
}

export function isCurrentConnectSwitch(switchId: number): boolean {
  return activeConnectSwitchSeq === switchId;
}

export interface PendingConnectCleanup {
  reason: 'signout' | 'delete-account';
  accountId: string | null;
  environmentId: string;
  message: string;
  steps: {
    relayDeleted?: boolean;
    syncReset?: boolean;
    unlinked?: boolean;
    proxyCleared?: boolean;
    authSignedOut?: boolean;
  };
}

export function isAccountChangedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; statusCode?: unknown };
  return e.status === 409 || e.statusCode === 409;
}

export function readPendingConnectCleanup(): PendingConnectCleanup | null {
  try {
    const raw = browserStorage.getItem(PENDING_CLEANUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingConnectCleanup>;
    if ((parsed.reason === 'signout' || parsed.reason === 'delete-account') && typeof parsed.message === 'string') {
      return {
        reason: parsed.reason,
        accountId: typeof parsed.accountId === 'string' ? parsed.accountId : null,
        environmentId: typeof parsed.environmentId === 'string' ? parsed.environmentId : '',
        message: parsed.message,
        steps: parsed.steps && typeof parsed.steps === 'object' ? { ...parsed.steps } : {},
      };
    }
  } catch { /* ignore */ }
  return null;
}

export function savePendingConnectCleanup(record: PendingConnectCleanup): void {
  try { browserStorage.setItem(PENDING_CLEANUP_KEY, JSON.stringify(record)); } catch { /* ignore */ }
  notifyPendingCleanupChanged();
}

export function clearPendingConnectCleanup(): void {
  try { browserStorage.removeItem(PENDING_CLEANUP_KEY); } catch { /* ignore */ }
  notifyPendingCleanupChanged();
}

export function pendingCleanupAppliesTo(
  pending: PendingConnectCleanup | null,
  environmentId: string,
  signedIn: boolean,
  currentAccountId: string | null | undefined,
): boolean {
  if (!pending) return false;
  if (pending.environmentId !== environmentId) return false;
  if (!signedIn) return true;
  if (!pending.accountId) return true;
  return pending.accountId === currentAccountId;
}

interface BeginSignOutResponse {
  ok: boolean;
  lockId: string;
  steps: {
    unlinked?: boolean;
    proxyCleared?: boolean;
    syncReset?: boolean;
    oauthSignedOut?: boolean;
  };
  error: string | null;
}

/**
 * Shared sign-out teardown used by both Connect Settings and Account → Security.
 * - Uses authoritative server teardown with `expectedUserId` checks on every destructive route.
 * - Holds a server-side sign-out lock (`lockId`) across browser Clerk's `auth.signOut()` so
 *   another tab cannot relink while sign-out is completing.
 * - Retries `/connect/oauth/sign-out` whenever device-OAuth credential removal remains unfinished,
 *   even after a failed disk removal cleared in-memory `auth.signedIn`.
 */
export async function signOutConnectSession({
  connect,
  api,
  auth,
  reason = 'signout',
  accountId,
  initialSteps,
}: {
  connect: ConnectState;
  api?: ConnectApi;
  auth: Pick<ConnectAuthValue, 'signedIn' | 'user' | 'getRelayToken' | 'signOut'>;
  reason?: 'signout' | 'delete-account';
  accountId?: string | null;
  initialSteps?: PendingConnectCleanup['steps'];
}): Promise<{ clearedRemoteCookie: boolean }> {
  let clearedRemoteCookie = false;
  let switchingBlockToken: number | undefined;
  const resolvedAccountId = accountId ?? auth.user?.id ?? null;
  const steps: PendingConnectCleanup['steps'] = { ...(initialSteps ?? {}) };
  const cleanupErrors: Error[] = [];
  const isDeviceOAuth = !connect.remote && !canUseBrowserClerk(connect.clerkPublishableKey);
  const assertNotTakenOverByOtherAccount = () => {
    const currentBrowserOwner = readClientSyncOwner();
    if (
      resolvedAccountId
      && (
        (auth.user?.id && auth.user.id !== resolvedAccountId)
        || (currentBrowserOwner && currentBrowserOwner !== resolvedAccountId)
      )
    ) {
      throw Object.assign(
        new Error(t('The signed-in Papilot Connect account changed. Refresh and try again.')),
        { status: 409 },
      );
    }
  };

  try {
    assertNotTakenOverByOtherAccount();
    beginConnectSwitch();
    if (connect.remote) {
      try {
        const res = await fetch('/api/connect/logout', { method: 'POST', credentials: 'same-origin' });
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(body.error || t('Request failed. Please try again.'));
        }
        clearedRemoteCookie = true;
        steps.proxyCleared = true;
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
      if (auth.signedIn) {
        assertNotTakenOverByOtherAccount();
        steps.authSignedOut = false;
        try {
          await auth.signOut(resolvedAccountId ?? undefined);
          steps.authSignedOut = true;
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } else if (isDeviceOAuth) {
      // For local device OAuth, always invoke the authoritative server OAuth sign-out endpoint
      // whenever credential removal or server cleanup remains unfinished — even if a previous
      // failed disk removal already cleared in-memory `auth.signedIn`.
      const needsServerSignOut = auth.signedIn || !steps.authSignedOut || !steps.syncReset || !steps.unlinked || !steps.proxyCleared;
      if (needsServerSignOut) {
        if (connect.activeRemote) {
          switchingBlockToken = setSwitchingMutationsBlocked(t('Switching computers…'));
        }
        try {
          if (auth.signedIn) {
            await auth.signOut(resolvedAccountId ?? undefined);
          } else if (api) {
            await api('/connect/oauth/sign-out', {
              ...(resolvedAccountId ? { expectedUserId: resolvedAccountId } : {}),
            });
          } else {
            await auth.signOut(resolvedAccountId ?? undefined);
          }
          steps.syncReset = true;
          steps.unlinked = true;
          steps.proxyCleared = true;
          steps.authSignedOut = true;
          if (connect.activeRemote) clearedRemoteCookie = true;
        } catch (error) {
          if (isAccountChangedError(error)) {
            throw error;
          }
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
          if (api && connect.activeRemote) {
            try {
              await api('/connect/remote/switch', { environmentId: null, clearCache: true });
              steps.proxyCleared = true;
              clearedRemoteCookie = true;
            } catch (switchErr) {
              if (switchingBlockToken !== undefined) {
                setSwitchingMutationsBlocked('', switchingBlockToken);
                switchingBlockToken = undefined;
              }
              cleanupErrors.push(switchErr instanceof Error ? switchErr : new Error(String(switchErr)));
            }
          }
        }
      }
    } else {
      let clerkToken: string | undefined;
      if (auth.signedIn) {
        try {
          clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, resolvedAccountId ?? undefined);
        } catch (error) {
          if (isAccountChangedError(error)) {
            throw error;
          }
        }
      }
      let lockId = '';
      try {
        if (api) {
          if (connect.activeRemote && !steps.proxyCleared) {
            switchingBlockToken = setSwitchingMutationsBlocked(t('Switching computers…'));
          }
          try {
            const res = await api<BeginSignOutResponse>('/connect/sign-out', {
              phase: 'begin',
              includeOAuth: false,
              ...(clerkToken ? { clerkToken } : {}),
              ...(resolvedAccountId ? { expectedUserId: resolvedAccountId } : {}),
              steps: {
                unlinked: Boolean(steps.unlinked),
                proxyCleared: Boolean(steps.proxyCleared),
                syncReset: Boolean(steps.syncReset),
              },
            });
            lockId = typeof res?.lockId === 'string' ? res.lockId : '';
            if (res?.steps) {
              if (res.steps.syncReset) steps.syncReset = true;
              if (res.steps.unlinked) steps.unlinked = true;
              if (res.steps.proxyCleared) {
                steps.proxyCleared = true;
                if (connect.activeRemote) clearedRemoteCookie = true;
              }
            }
            if (res && !res.ok && res.error) {
              cleanupErrors.push(new Error(res.error));
            }
          } catch (error) {
            if (isAccountChangedError(error)) {
              throw error;
            }
            if (connect.activeRemote && !clearedRemoteCookie && switchingBlockToken !== undefined) {
              setSwitchingMutationsBlocked('', switchingBlockToken);
              switchingBlockToken = undefined;
            }
            cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
          }
        }
        // Always attempt Clerk sign-out while the server sign-out hold (`lockId`) is active
        // whenever live `auth.signedIn` is true (ignoring any stale cached `authSignedOut`
        // flag from an earlier attempt before the user signed back in).
        if (auth.signedIn) {
          assertNotTakenOverByOtherAccount();
          steps.authSignedOut = false;
          try {
            await auth.signOut(resolvedAccountId ?? undefined);
            steps.authSignedOut = true;
          } catch (error) {
            cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
          }
        }
      } finally {
        if (lockId && api) {
          await api('/connect/sign-out', { phase: 'complete', lockId }).catch(() => undefined);
        }
      }
    }

    if (cleanupErrors.length > 0) {
      throw cleanupErrors[0]!;
    }
    const currentBrowserOwner = readClientSyncOwner();
    const lastServerOwner = readLastServerSyncOwner();
    const effectiveOwner = currentBrowserOwner ?? lastServerOwner;
    const sameAccountActive =
      !resolvedAccountId
      || (
        (!effectiveOwner || effectiveOwner === resolvedAccountId)
        && (!auth.user?.id || auth.user.id === resolvedAccountId)
      );
    if (sameAccountActive) {
      const pending = readPendingConnectCleanup();
      if (!pending || !resolvedAccountId || !pending.accountId || pending.accountId === resolvedAccountId) {
        clearPendingConnectCleanup();
      }
      clearPendingAccountTransition();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
    return { clearedRemoteCookie };
  } catch (error) {
    if (!clearedRemoteCookie && switchingBlockToken !== undefined) {
      setSwitchingMutationsBlocked('', switchingBlockToken);
      switchingBlockToken = undefined;
    }
    const err = error instanceof Error ? error : new Error(String(error));
    const currentBrowserOwner = readClientSyncOwner();
    const lastServerOwner = readLastServerSyncOwner();
    const effectiveOwner = currentBrowserOwner ?? lastServerOwner;
    const existingPending = readPendingConnectCleanup();
    const existingBelongsToOther = Boolean(
      existingPending
      && existingPending.accountId
      && resolvedAccountId
      && existingPending.accountId !== resolvedAccountId,
    );
    const otherAccountTookOver = Boolean(
      resolvedAccountId
      && (
        (effectiveOwner && effectiveOwner !== resolvedAccountId)
        || (auth.user?.id && auth.user.id !== resolvedAccountId)
      ),
    );
    if (!isAccountChangedError(err) && !existingBelongsToOther && !otherAccountTookOver) {
      savePendingConnectCleanup({
        reason,
        accountId: resolvedAccountId,
        environmentId: connect.environmentId,
        message: err.message,
        steps,
      });
    }
    throw Object.assign(err, { clearedRemoteCookie });
  }
}
