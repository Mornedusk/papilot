import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errorText, t } from '../i18n.ts';
import type {
  ConnectAccountUser,
  ConnectApiFn,
  ConnectAuthValue,
} from './provider.tsx';
import { bindClientSyncAccount } from './settings-sync.ts';

interface DeviceStartResponse {
  flowId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalSeconds: number;
}

type DevicePollResponse =
  | { status: 'pending'; intervalSeconds: number }
  | { status: 'authorized'; user: ConnectAccountUser }
  | { status: 'expired' | 'denied'; error: string };

interface SessionResponse {
  available: boolean;
  signedIn: boolean;
  user: ConnectAccountUser | null;
}

function DeviceSignInPanel({
  api,
  onAuthorized,
}: {
  api: ConnectApiFn;
  onAuthorized: (user: ConnectAccountUser) => void;
}) {
  const [flow, setFlow] = useState<DeviceStartResponse | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const flowIdRef = useRef('');
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    setFlow(null);
    setError('');
    flowIdRef.current = '';

    const cancelOnServer = (id: string) => {
      if (!id) return;
      void api('/connect/oauth/device/cancel', { flowId: id }).catch(() => undefined);
    };

    const start = async () => {
      try {
        const started = await api<DeviceStartResponse>('/connect/oauth/device/start', {});
        if (cancelled) {
          cancelOnServer(started.flowId);
          return;
        }
        let safeVerifyUrl = '';
        try {
          const parsed = new URL(started.verificationUriComplete);
          if (parsed.protocol === 'https:') safeVerifyUrl = parsed.toString();
        } catch { /* invalid */ }
        if (!safeVerifyUrl) {
          cancelOnServer(started.flowId);
          throw new Error(t('Could not start sign-in.'));
        }
        const safeStarted: DeviceStartResponse = { ...started, verificationUriComplete: safeVerifyUrl };
        flowIdRef.current = safeStarted.flowId;
        setFlow(safeStarted);
        try {
          window.open(safeVerifyUrl, '_blank', 'noopener,noreferrer');
        } catch {
          // Popup blocked; the explicit link button remains immediately clickable.
        }

        const schedulePoll = (delaySeconds: number) => {
          if (cancelled) return;
          pollTimer = setTimeout(async () => {
            if (cancelled) return;
            try {
              const res = await api<DevicePollResponse>('/connect/oauth/device/poll', { flowId: started.flowId });
              if (cancelled) return;
              if (res.status === 'authorized') {
                flowIdRef.current = '';
                setError('');
                onAuthorized(res.user);
                return;
              }
              if (res.status === 'pending') {
                setError('');
                schedulePoll(Math.max(2, res.intervalSeconds || started.intervalSeconds));
                return;
              }
              flowIdRef.current = '';
              setError(res.error ? errorText(res.error) : t('Sign-in expired. Try again.'));
            } catch (err) {
              if (cancelled) return;
              const status = (err as { status?: number })?.status;
              if (err instanceof Error && err.message) setError(err.message);
              // Stop polling on non-retryable 4xx client errors so users can explicitly retry.
              if (typeof status === 'number' && status >= 400 && status < 500) {
                flowIdRef.current = '';
                return;
              }
              schedulePoll(Math.max(3, started.intervalSeconds));
            }
          }, Math.max(2, delaySeconds) * 1000);
        };

        schedulePoll(started.intervalSeconds);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      cancelOnServer(flowIdRef.current);
      flowIdRef.current = '';
    };
  }, [api, attempt, onAuthorized]);

  const copyCode = async () => {
    if (!flow) return;
    try {
      await navigator.clipboard.writeText(flow.userCode);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // Ignore clipboard permission denial.
    }
  };

  if (error && !flow) {
    return (
      <div className="connect-device-card">
        <p className="connect-inline-error" role="alert">{error}</p>
        <button type="button" className="button secondary compact" onClick={() => setAttempt(n => n + 1)}>
          {t('Try again')}
        </button>
      </div>
    );
  }

  if (!flow) {
    return (
      <div className="connect-device-card">
        <div className="connect-loading-row">
          <span className="spinner" />
          <span>{t('Preparing sign-in…')}</span>
        </div>
      </div>
    );
  }

  let verifyHost = 'accounts.papilot.ai';
  try {
    verifyHost = new URL(flow.verificationUri).host;
  } catch {
    // Keep default label.
  }

  return (
    <div className="connect-device-card">
      <p className="connect-device-hint">
        {t('Confirm this code on {host} to sign in.', { host: verifyHost })}
      </p>
      <div className="connect-device-code-row">
        <code className="connect-device-code" aria-label={t('Verification code')}>{flow.userCode}</code>
        <button type="button" className="button secondary compact" onClick={() => void copyCode()}>
          {copied ? t('Copied') : t('Copy')}
        </button>
      </div>
      <div className="connect-device-actions">
        <a
          className="button primary compact"
          href={flow.verificationUriComplete}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('Open {host}', { host: verifyHost })}
        </a>
        {error ? (
          <button type="button" className="button secondary compact" onClick={() => setAttempt(n => n + 1)}>
            {t('Try again')}
          </button>
        ) : (
          <span className="connect-loading-row" role="status">
            <span className="spinner" />
            <span>{t('Waiting for confirmation…')}</span>
          </span>
        )}
      </div>
      {error && <p className="connect-inline-error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * Local-browser / Desktop auth shell for Production Clerk (`pk_live_*`) running on private/loopback
 * origins where Clerk's Frontend API restricts browser cookies to the production domain.
 * Uses RFC 8628 OAuth Device Authorization against Clerk Production directly.
 */
export default function DeviceOAuthShell({
  api,
  onSignOut,
  onAuthChange,
}: {
  api: ConnectApiFn;
  onSignOut: () => void;
  onAuthChange: (value: ConnectAuthValue) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [user, setUser] = useState<ConnectAccountUser | null>(null);
  const userRef = useRef<ConnectAccountUser | null>(null);
  userRef.current = user;
  const sessionReqGenRef = useRef(0);

  const refreshSession = useCallback(async () => {
    const gen = ++sessionReqGenRef.current;
    try {
      const res = await api<SessionResponse>('/connect/oauth/session');
      if (sessionReqGenRef.current !== gen) return;
      const nextUser = res.signedIn ? res.user : null;
      if (userRef.current?.id && userRef.current.id !== nextUser?.id) {
        bindClientSyncAccount(nextUser?.id ?? null);
        onSignOut();
      } else if (nextUser?.id) {
        bindClientSyncAccount(nextUser.id);
      }
      setLoadError(undefined);
      setUser(nextUser);
      setLoaded(true);
    } catch (error) {
      if (sessionReqGenRef.current !== gen) return;
      // Preserve any known signed-in user and mark `loadError` so transient server hiccups
      // on focus/visibility refresh never look like a confirmed sign-out or wipe sync baselines.
      setLoadError(error instanceof Error ? error.message : String(error));
      setLoaded(true);
    }
  }, [api, onSignOut]);

  useEffect(() => {
    void refreshSession();
    const onFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshSession();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      sessionReqGenRef.current += 1;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [refreshSession]);

  const handleAuthorized = useCallback((nextUser: ConnectAccountUser) => {
    sessionReqGenRef.current += 1;
    bindClientSyncAccount(nextUser.id);
    onSignOut();
    setLoadError(undefined);
    setUser(nextUser);
    setLoaded(true);
  }, [onSignOut]);

  const getRelayToken = useCallback(async (_template: string, expectedUserId?: string) => {
    const targetUserId = expectedUserId ?? userRef.current?.id;
    try {
      const res = await api<{ token: string }>('/connect/oauth/token', {
        ...(targetUserId ? { expectedUserId: targetUserId } : {}),
      });
      if (!res.token) throw new Error(t('Sign in with Papilot Connect first.'));
      return res.token;
    } catch (error) {
      if ((error as { status?: number })?.status === 409) {
        void refreshSession();
      }
      throw error;
    }
  }, [api, refreshSession]);

  const signOut = useCallback(async (expectedUserId?: string) => {
    const signOutGen = ++sessionReqGenRef.current;
    const targetUserId = expectedUserId ?? userRef.current?.id ?? null;
    try {
      await api('/connect/oauth/sign-out', {
        ...(targetUserId ? { expectedUserId: targetUserId } : {}),
      });
      if (
        sessionReqGenRef.current !== signOutGen
        || (targetUserId && userRef.current?.id && userRef.current.id !== targetUserId)
      ) {
        // A newer refresh or sign-in superseded this sign-out while it was in flight; never clear
        // the newer account — reconcile with authoritative server state instead.
        void refreshSession();
        return;
      }
      sessionReqGenRef.current += 1;
      onSignOut();
      setLoadError(undefined);
      setUser(null);
    } catch (error) {
      const stillCurrent =
        sessionReqGenRef.current === signOutGen
        && (!targetUserId || !userRef.current?.id || userRef.current.id === targetUserId);
      if (stillCurrent && (error as { status?: number })?.status !== 409) {
        onSignOut();
      }
      // Refresh session so UI reflects the actual active account or whether oauth.json was cleared.
      await refreshSession().catch(() => undefined);
      throw error;
    }
  }, [api, onSignOut, refreshSession]);

  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  activeUserIdRef.current = user?.id ?? null;

  const updateUser = useCallback(async (patch: Partial<ConnectAccountUser>) => {
    const expectedUserId = patch.id?.trim() || activeUserIdRef.current || '';
    if (!expectedUserId || (activeUserIdRef.current && activeUserIdRef.current !== expectedUserId)) {
      return;
    }
    setUser(prev => (prev && prev.id === expectedUserId ? { ...prev, ...patch, id: prev.id } : prev));
    try {
      const res = await api<{ user: ConnectAccountUser | null }>('/connect/oauth/user', {
        ...patch,
        expectedUserId,
      });
      if (res?.user && activeUserIdRef.current === res.user.id) {
        setUser(res.user);
      }
    } catch {
      // Keep optimistic state if disk cache update fails (or ignore 409 after account switch).
    }
  }, [api]);

  const renderSignIn = useCallback(
    () => <DeviceSignInPanel api={api} onAuthorized={handleAuthorized} />,
    [api, handleAuthorized],
  );

  const value = useMemo<ConnectAuthValue>(() => ({
    configured: true,
    loaded,
    ...(loadError ? { loadError } : {}),
    signedIn: Boolean(user),
    user,
    getRelayToken,
    openSignIn: () => undefined,
    renderSignIn,
    updateUser,
    signOut,
  }), [loaded, loadError, user, getRelayToken, renderSignIn, updateUser, signOut]);

  useEffect(() => {
    onAuthChange(value);
  }, [value, onAuthChange]);

  return null;
}
