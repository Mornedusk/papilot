import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, t } from '../i18n.ts';
import { Icon } from '../icons.tsx';
import { PapilotMark } from '../papilot-mark.tsx';
import { canUseBrowserClerk, useConnectAuth } from './provider.tsx';
import {
  cancelRemoteBrowserAuth,
  connectRelayEnvironment,
  pollRemoteBrowserAuth,
  redeemTunnelSession,
  startRemoteBrowserAuth,
  type RemoteBrowserAuthStartResult,
} from './relay-client.ts';

export interface ConnectSessionBootstrap {
  authenticated: boolean;
  remote: boolean;
  enabled: boolean;
  environmentId: string;
  label: string;
  clerkPublishableKey: string;
  clerkJwtTemplate: string;
  relayUrl: string;
  remoteOAuthAvailable?: boolean;
  expiresAt: string | null;
}

function RemoteBrowserDeviceSignIn({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [flow, setFlow] = useState<RemoteBrowserAuthStartResult | null>(null);
  const [redeeming, setRedeeming] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const flowIdRef = useRef('');
  const copyTimerRef = useRef<number | null>(null);
  const onAuthenticatedRef = useRef(onAuthenticated);
  onAuthenticatedRef.current = onAuthenticated;

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    setFlow(null);
    setRedeeming(false);
    setError('');
    flowIdRef.current = '';

    const cancelOnServer = (id: string) => {
      if (!id) return;
      void cancelRemoteBrowserAuth(id);
    };

    const start = async () => {
      try {
        const started = await startRemoteBrowserAuth();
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
        const safeStarted: RemoteBrowserAuthStartResult = { ...started, verificationUriComplete: safeVerifyUrl };
        flowIdRef.current = safeStarted.flowId;
        setFlow(safeStarted);
        try {
          window.open(safeVerifyUrl, '_blank', 'noopener,noreferrer');
        } catch {
          // Popup blocked; explicit link button remains clickable.
        }

        const schedulePoll = (delaySeconds: number) => {
          if (cancelled) return;
          pollTimer = setTimeout(async () => {
            if (cancelled) return;
            try {
              const res = await pollRemoteBrowserAuth(safeStarted.flowId);
              if (cancelled) return;
              if (res.status === 'authorized') {
                flowIdRef.current = '';
                setError('');
                setRedeeming(true);
                await redeemTunnelSession(res.credential);
                if (cancelled) return;
                onAuthenticatedRef.current();
                return;
              }
              if (res.status === 'pending') {
                setError('');
                schedulePoll(Math.max(1, res.intervalSeconds || safeStarted.intervalSeconds));
                return;
              }
              flowIdRef.current = '';
              setRedeeming(false);
              setError(res.error ? errorText(res.error) : t('Sign-in expired. Try again.'));
            } catch (err) {
              if (cancelled) return;
              setRedeeming(false);
              const status = (err as { status?: number })?.status;
              if (err instanceof Error && err.message) setError(err.message);
              if (typeof status === 'number' && status >= 400 && status < 500) {
                flowIdRef.current = '';
                return;
              }
              schedulePoll(Math.max(3, safeStarted.intervalSeconds));
            }
          }, Math.max(1, delaySeconds) * 1000);
        };

        schedulePoll(safeStarted.intervalSeconds);
      } catch (err) {
        if (!cancelled) {
          setRedeeming(false);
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
  }, [attempt]);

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

  if (redeeming) {
    return (
      <div className="connect-gate-status" role="status">
        <span className="spinner" />
        <span>{t('Verifying access with Papilot Connect…')}</span>
      </div>
    );
  }

  if (error && !flow) {
    return (
      <div className="connect-gate-error-box">
        <div className="connect-banner is-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{error}</span>
        </div>
        <div className="connect-gate-actions">
          <button type="button" className="button primary" onClick={() => setAttempt(n => n + 1)}>
            {t('Try again')}
          </button>
        </div>
      </div>
    );
  }

  if (!flow) {
    return (
      <div className="connect-gate-status" role="status">
        <span className="spinner" />
        <span>{t('Preparing sign-in…')}</span>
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
 * Full-screen authentication gate shown when visiting a remote Papilot Connect tunnel
 * URL without an active 1-hour Connect session cookie.
 */
export function ConnectSignInGate({
  bootstrap,
  onAuthenticated,
}: {
  bootstrap: ConnectSessionBootstrap;
  onAuthenticated: () => void;
}) {
  const auth = useConnectAuth();
  const useRemoteDeviceOAuth = bootstrap.remote && !canUseBrowserClerk(bootstrap.clerkPublishableKey);
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'error'>('idle');
  const [error, setError] = useState('');
  const [showSignIn, setShowSignIn] = useState(false);
  const attemptedForUser = useRef<string>('');
  const attemptGenRef = useRef(0);
  const attemptAbortRef = useRef<AbortController | null>(null);
  const getRelayTokenRef = useRef(auth.getRelayToken);
  getRelayTokenRef.current = auth.getRelayToken;
  const onAuthenticatedRef = useRef(onAuthenticated);
  onAuthenticatedRef.current = onAuthenticated;

  useEffect(() => () => {
    attemptGenRef.current += 1;
    attemptAbortRef.current?.abort();
    attemptAbortRef.current = null;
  }, []);

  const establishSession = useCallback(async () => {
    if (useRemoteDeviceOAuth || !auth.signedIn || !bootstrap.relayUrl || !bootstrap.environmentId) return;
    attemptAbortRef.current?.abort();
    const controller = new AbortController();
    attemptAbortRef.current = controller;
    const gen = ++attemptGenRef.current;
    setPhase('connecting');
    setError('');
    try {
      const clerkToken = await getRelayTokenRef.current(bootstrap.clerkJwtTemplate);
      if (attemptGenRef.current !== gen || controller.signal.aborted) return;
      const minted = await connectRelayEnvironment(bootstrap.relayUrl, clerkToken, bootstrap.environmentId, controller.signal);
      if (attemptGenRef.current !== gen || controller.signal.aborted) return;
      await redeemTunnelSession(minted.credential, controller.signal);
      if (attemptGenRef.current !== gen || controller.signal.aborted) return;
      onAuthenticatedRef.current();
    } catch (e) {
      if (attemptGenRef.current !== gen || controller.signal.aborted) return;
      setPhase('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [useRemoteDeviceOAuth, auth.signedIn, bootstrap.relayUrl, bootstrap.clerkJwtTemplate, bootstrap.environmentId]);

  useEffect(() => {
    if (useRemoteDeviceOAuth || !auth.loaded || !auth.signedIn || !auth.user?.id) {
      attemptGenRef.current += 1;
      attemptAbortRef.current?.abort();
      attemptAbortRef.current = null;
      attemptedForUser.current = '';
      return;
    }
    const attemptKey = `${auth.user.id}:${bootstrap.environmentId}`;
    if (attemptedForUser.current === attemptKey) return;
    attemptGenRef.current += 1;
    attemptAbortRef.current?.abort();
    attemptAbortRef.current = null;
    attemptedForUser.current = attemptKey;
    void establishSession();
  }, [useRemoteDeviceOAuth, auth.loaded, auth.signedIn, auth.user?.id, bootstrap.environmentId, establishSession]);

  return (
    <main className="connect-gate">
      <section className="connect-gate-card" aria-labelledby="connect-gate-title">
        <div className="connect-gate-brand">
          <PapilotMark size={40} />
          <h1 id="connect-gate-title">{bootstrap.label || 'Papilot'}</h1>
          <p>{t('Sign in with Papilot Connect to open this remote workspace.')}</p>
        </div>

        {useRemoteDeviceOAuth ? (
          !bootstrap.remoteOAuthAvailable ? (
            <div className="connect-gate-error-box">
              <div className="connect-banner is-error" role="alert">
                <Icon name="alert" size={15} />
                <span>{t('Browser sign-in is not configured on this computer.')}</span>
              </div>
            </div>
          ) : showSignIn ? (
            <RemoteBrowserDeviceSignIn onAuthenticated={onAuthenticated} />
          ) : (
            <div className="connect-gate-actions">
              <button
                type="button"
                className="button primary"
                onClick={() => setShowSignIn(true)}
              >
                {t('Sign in with Papilot Connect')}
              </button>
            </div>
          )
        ) : !auth.loaded ? (
          <div className="connect-gate-status" role="status">
            <span className="spinner" />
            <span>{t('Loading Papilot Connect…')}</span>
          </div>
        ) : !auth.signedIn ? (
          auth.loadError ? (
            <div className="connect-gate-error-box">
              <div className="connect-banner is-error" role="alert">
                <Icon name="alert" size={15} />
                <span>{auth.loadError}</span>
              </div>
              <div className="connect-gate-actions">
                <button type="button" className="button primary" onClick={() => window.location.reload()}>
                  {t('Try again')}
                </button>
              </div>
            </div>
          ) : showSignIn && auth.renderSignIn ? (
            auth.renderSignIn()
          ) : (
            <div className="connect-gate-actions">
              <button
                type="button"
                className="button primary"
                onClick={() => {
                  if (auth.renderSignIn) setShowSignIn(true);
                  else auth.openSignIn();
                }}
              >
                {t('Sign in with Papilot Connect')}
              </button>
            </div>
          )
        ) : phase !== 'error' ? (
          <div className="connect-gate-status" role="status">
            <span className="spinner" />
            <span>{t('Verifying access with Papilot Connect…')}</span>
          </div>
        ) : (
          <div className="connect-gate-error-box">
            {error && (
              <div className="connect-banner is-error" role="alert">
                <Icon name="alert" size={15} />
                <span>{error}</span>
              </div>
            )}
            <div className="connect-gate-actions">
              <button type="button" className="button primary" onClick={() => void establishSession()}>
                {t('Try again')}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={async () => {
                  const gen = ++attemptGenRef.current;
                  attemptedForUser.current = '';
                  setError('');
                  setPhase('idle');
                  try {
                    await auth.signOut();
                  } catch (e) {
                    if (attemptGenRef.current !== gen) return;
                    setPhase('error');
                    setError(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                {t('Switch account')}
              </button>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
