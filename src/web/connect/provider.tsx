import { Component, createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { t } from '../i18n.ts';
import { clearRelayDpopTokenCache } from './relay-client.ts';

export type ConnectApiFn = <T = any>(route: string, body?: unknown) => Promise<T>;

export interface ConnectAccountUser {
  id: string;
  name: string;
  email: string;
  imageUrl: string;
}

export interface ConnectAuthValue {
  configured: boolean;
  loaded: boolean;
  loadError?: string;
  signedIn: boolean;
  user: ConnectAccountUser | null;
  getRelayToken: (template: string, expectedUserId?: string) => Promise<string>;
  openSignIn: () => void;
  renderSignIn: (() => ReactNode) | null;
  updateUser?: (patch: Partial<ConnectAccountUser>) => Promise<void> | void;
  signOut: (expectedUserId?: string) => Promise<void>;
}

const DEFAULT_VALUE: ConnectAuthValue = {
  configured: false,
  loaded: true,
  signedIn: false,
  user: null,
  getRelayToken: async () => { throw new Error(t('Papilot Connect is not configured')); },
  openSignIn: () => undefined,
  renderSignIn: null,
  signOut: async () => undefined,
};

export const ConnectAuthContext = createContext<ConnectAuthValue>(DEFAULT_VALUE);

export function useConnectAuth(): ConnectAuthValue {
  return useContext(ConnectAuthContext);
}

const BrowserClerkShell = lazy(() => import('./browser-clerk-shell.tsx'));
const DeviceOAuthShell = lazy(() => import('./device-oauth-shell.tsx'));

class ConnectAuthErrorBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    this.props.onError();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Extracts the root domain (e.g. "papilot.ai") from a Clerk publishable key. */
export function decodeClerkDomain(publishableKey: string): string | null {
  const trimmed = publishableKey.trim();
  if (!trimmed.startsWith('pk_test_') && !trimmed.startsWith('pk_live_')) return null;
  const encoded = trimmed.split('_').slice(2).join('_');
  if (!encoded) return null;
  try {
    const decoded = atob(encoded).replace(/\$$/, '');
    if (!decoded || decoded.includes('/')) return null;
    return decoded.replace(/^clerk\./i, '').toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Clerk Production keys (`pk_live_*`) only allow browser clerk-js requests from the
 * production domain (e.g. `https://papilot.ai` or `https://*.papilot.ai`). On local
 * loopback or private origins, Papilot uses Clerk's RFC 8628 OAuth Device Flow instead.
 */
export function canUseBrowserClerk(publishableKey: string): boolean {
  if (!publishableKey.startsWith('pk_live_')) return true;
  if (typeof window === 'undefined') return false;
  const domain = decodeClerkDomain(publishableKey);
  if (!domain) return false;
  const { protocol, hostname, port } = window.location;
  const host = hostname.toLowerCase();
  return protocol === 'https:' && port === '' && (host === domain || host.endsWith(`.${domain}`));
}

/**
 * Lazily mounts the appropriate headless auth runtime only when a publishable key is configured
 * (and never in playground or hosted HostChrome mode), keeping `{children}` stably mounted
 * across startup and chunk loading so the workspace never remounts.
 */
export function ConnectAuthProvider({
  publishableKey,
  clerkJwtTemplate,
  dark,
  remote = false,
  api,
  children,
}: {
  publishableKey: string;
  clerkJwtTemplate?: string;
  dark: boolean;
  remote?: boolean;
  api?: ConnectApiFn;
  children: ReactNode;
}) {
  const key = publishableKey.trim();
  const browserClerkAllowed = useMemo(() => canUseBrowserClerk(key), [key]);
  const useDeviceOAuth = Boolean(key && !remote && !browserClerkAllowed && api);
  const useBrowserClerk = Boolean(key && browserClerkAllowed);
  const shellKey = useDeviceOAuth ? `${key}:oauth` : useBrowserClerk ? `${key}:clerk` : '';
  const [shellState, setShellState] = useState<{ key: string; value: ConnectAuthValue } | null>(null);
  const [shellFailedKey, setShellFailedKey] = useState('');

  useEffect(() => {
    if (!shellKey) setShellState(null);
  }, [shellKey]);

  const handleShellChange = useCallback((value: ConnectAuthValue) => {
    setShellState({ key: shellKey, value });
  }, [shellKey]);

  const handleShellError = useCallback(() => {
    setShellFailedKey(shellKey);
  }, [shellKey]);

  const effectiveValue = useMemo<ConnectAuthValue>(() => {
    if (!key) return DEFAULT_VALUE;
    if (!shellKey) {
      // Production tunnel origins (e.g. https://relay-*.papilot.app) cannot run Clerk's
      // primary-domain browser SDK directly; authentication uses the DPoP-bound remote OAuth
      // device flow on ConnectSignInGate instead.
      return { ...DEFAULT_VALUE, configured: true, loaded: true };
    }
    if (shellFailedKey === shellKey) {
      return {
        ...DEFAULT_VALUE,
        configured: true,
        loaded: true,
        loadError: t('Could not load Papilot Connect sign-in. Check your network and try again.'),
      };
    }
    if (shellState && shellState.key === shellKey) return shellState.value;
    return { ...DEFAULT_VALUE, configured: true, loaded: false };
  }, [key, shellKey, shellFailedKey, shellState]);

  return (
    <>
      {shellKey && shellFailedKey !== shellKey && (
        <ConnectAuthErrorBoundary key={shellKey} onError={handleShellError}>
          <Suspense fallback={null}>
            {useDeviceOAuth && api ? (
              <DeviceOAuthShell
                api={api}
                onSignOut={clearRelayDpopTokenCache}
                onAuthChange={handleShellChange}
              />
            ) : (
              <BrowserClerkShell
                publishableKey={key}
                clerkJwtTemplate={clerkJwtTemplate}
                dark={dark}
                api={!remote ? api : undefined}
                onSignOut={clearRelayDpopTokenCache}
                onAuthChange={handleShellChange}
              />
            )}
          </Suspense>
        </ConnectAuthErrorBoundary>
      )}
      <ConnectAuthContext.Provider value={effectiveValue}>
        {children}
      </ConnectAuthContext.Provider>
    </>
  );
}
