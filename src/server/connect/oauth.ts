import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ConnectPublicConfig } from './config.ts';
import { ConnectFilesystemError } from './pending-unlink.ts';

const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const OAUTH_SCOPES = 'openid profile email offline_access';
const REFRESH_EARLY_MS = 5 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const SLOW_DOWN_INCREMENT_SECONDS = 5;
const MAX_PENDING_FLOWS = 16;

export interface ConnectOAuthUser {
  id: string;
  name: string;
  email: string;
  imageUrl: string;
}

export interface PersistedOAuthAccount {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  user: ConnectOAuthUser;
}

export interface DeviceAuthorizationStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalSeconds: number;
}

export type DeviceAuthorizationPollResult =
  | { status: 'pending'; intervalSeconds: number }
  | { status: 'authorized'; user: ConnectOAuthUser }
  | { status: 'expired' | 'denied'; error: string };

interface PendingDeviceFlow {
  flowId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAtMs: number;
  intervalSeconds: number;
}

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

function decodeJwtPayloadUnverified(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractUserFromClaims(claims: Record<string, unknown> | null): ConnectOAuthUser | null {
  if (!claims || typeof claims.sub !== 'string' || !claims.sub.trim()) return null;
  const email = typeof claims.email === 'string' ? claims.email.trim() : '';
  const name = (
    typeof claims.name === 'string' && claims.name.trim()
      ? claims.name.trim()
      : typeof claims.preferred_username === 'string' && claims.preferred_username.trim()
        ? claims.preferred_username.trim()
        : email
  );
  const imageUrl = typeof claims.picture === 'string' ? claims.picture.trim() : '';
  return { id: claims.sub.trim(), name, email, imageUrl };
}

export interface ConnectOAuthHooks {
  onSessionCleared?: () => void;
  onAccountSignedIn?: (user: ConnectOAuthUser, previousUserId: string | null) => void;
  beforeAccountPersist?: (user: ConnectOAuthUser) => Promise<void> | void;
  commitAccountPersist?: (user: ConnectOAuthUser, persistOAuth: () => void) => void;
}

export type OAuthFileProbe =
  | { status: 'absent' }
  | { status: 'readable'; account: PersistedOAuthAccount }
  | { status: 'corrupt'; reason: string }
  | { status: 'unreadable'; reason: string };

export function probeOAuthFile(dataDir: string): OAuthFileProbe {
  const filePath = path.join(dataDir, 'connect', 'oauth.json');
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedOAuthAccount>;
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      typeof parsed.accessToken === 'string' && parsed.accessToken.trim() &&
      typeof parsed.refreshToken === 'string' &&
      typeof parsed.expiresAtMs === 'number' && Number.isFinite(parsed.expiresAtMs) &&
      parsed.user && typeof parsed.user.id === 'string' && parsed.user.id.trim()
    ) {
      return {
        status: 'readable',
        account: {
          accessToken: parsed.accessToken,
          refreshToken: parsed.refreshToken,
          expiresAtMs: parsed.expiresAtMs,
          user: {
            id: parsed.user.id,
            name: typeof parsed.user.name === 'string' ? parsed.user.name : '',
            email: typeof parsed.user.email === 'string' ? parsed.user.email : '',
            imageUrl: typeof parsed.user.imageUrl === 'string' ? parsed.user.imageUrl : '',
          },
        },
      };
    }
    return { status: 'corrupt', reason: 'oauth.json is missing required fields.' };
  } catch (error) {
    return { status: 'corrupt', reason: error instanceof Error ? error.message : String(error) };
  }
}

export class ConnectOAuthManager {
  private readonly filePath: string;
  private account: PersistedOAuthAccount | null;
  private loadError: string | null = null;
  private pendingDiskClearAccountId: string | null = null;
  private readonly pendingFlows = new Map<string, PendingDeviceFlow>();
  private readonly pollInFlight = new Map<string, Promise<DeviceAuthorizationPollResult>>();
  private refreshInFlight: Promise<PersistedOAuthAccount> | null = null;
  private authGeneration = 0;

  constructor(
    dataDir: string,
    private readonly config: ConnectPublicConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly hooks?: ConnectOAuthHooks & { preOAuthProbe?: OAuthFileProbe },
  ) {
    this.filePath = path.join(dataDir, 'connect', 'oauth.json');
    const probe = hooks?.preOAuthProbe ?? probeOAuthFile(dataDir);
    if (probe.status === 'readable') {
      this.account = probe.account;
      this.loadError = null;
    } else if (probe.status === 'unreadable') {
      this.account = null;
      this.loadError = probe.reason;
    } else {
      this.account = null;
      this.loadError = null;
    }
  }

  getLoadError(): string | null {
    return this.loadError;
  }

  private readFromDisk(): PersistedOAuthAccount | null {
    const probe = probeOAuthFile(path.dirname(path.dirname(this.filePath)));
    return probe.status === 'readable' ? probe.account : null;
  }

  /** Read-only snapshot for account switching — never touches disk, network, or sign-out hooks. */
  snapshotAccountForSwitch(): {
    userId: string;
    accessToken: string;
    expiresAtMs: number;
    refreshToken: string | null;
  } | null {
    if (!this.account) return null;
    return {
      userId: this.account.user.id,
      accessToken: this.account.accessToken,
      expiresAtMs: this.account.expiresAtMs,
      refreshToken: this.account.refreshToken || null,
    };
  }

  /** Stateless refresh-token exchange used after an account switch commits to clean up the previous account's Relay link. */
  async exchangeRefreshTokenReadOnly(refreshToken: string): Promise<string | null> {
    if (!refreshToken.trim()) return null;
    try {
      const { frontendApiUrl, clientId } = this.requireOAuthConfig();
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
      });
      const res = await this.fetcher(`${frontendApiUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const payload = (await res.json().catch(() => ({}))) as { access_token?: string };
      return typeof payload.access_token === 'string' && payload.access_token.trim() ? payload.access_token.trim() : null;
    } catch {
      return null;
    }
  }

  private saveToDisk(account: PersistedOAuthAccount): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      fs.writeFileSync(tmp, JSON.stringify(account, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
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
    this.pendingDiskClearAccountId = null;
    this.loadError = null;
    this.account = account;
  }

  pendingCredentialRemovalAccountId(): string | null {
    return this.pendingDiskClearAccountId;
  }

  private clearDisk(options?: { skipHooks?: boolean }): void {
    const prevAccountId = this.account?.user.id ?? this.pendingDiskClearAccountId;
    this.authGeneration += 1;
    this.account = null;
    this.refreshInFlight = null;
    const errors: Error[] = [];
    // Always attempt persistent credential removal first so a hook failure (e.g., sync cursor
    // write error) can never block removing oauth.json from disk.
    try {
      fs.rmSync(this.filePath, { force: true });
      this.pendingDiskClearAccountId = null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.pendingDiskClearAccountId = null;
      } else {
        this.pendingDiskClearAccountId = prevAccountId;
        errors.push(Object.assign(new Error('Could not remove saved Papilot Connect credentials.'), {
          statusCode: 500,
          cause: error,
        }));
      }
    }
    if (!options?.skipHooks) {
      try {
        this.hooks?.onSessionCleared?.();
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (errors.length > 0) {
      throw Object.assign(new Error(errors.map(e => e.message).join(' ')), { statusCode: 500 });
    }
  }

  updateCachedUser(patch: Partial<ConnectOAuthUser>, expectedUserId: string): ConnectOAuthUser | null {
    const expected = expectedUserId.trim();
    if (!expected) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 400 });
    }
    if (!this.account) return null;
    if (this.account.user.id !== expected) {
      throw Object.assign(
        new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
        { statusCode: 409 },
      );
    }
    const nextUser: ConnectOAuthUser = {
      id: this.account.user.id,
      name: typeof patch.name === 'string' ? patch.name.trim().slice(0, 128) : this.account.user.name,
      email: typeof patch.email === 'string' ? patch.email.trim().slice(0, 256) : this.account.user.email,
      imageUrl: typeof patch.imageUrl === 'string' ? patch.imageUrl.trim().slice(0, 1024) : this.account.user.imageUrl,
    };
    this.saveToDisk({ ...this.account, user: nextUser });
    return nextUser;
  }

  private requireOAuthConfig(): { frontendApiUrl: string; clientId: string } {
    const frontendApiUrl = this.config.clerkFrontendApiUrl.replace(/\/+$/, '');
    const clientId = this.config.clerkOAuthClientId.trim();
    if (!frontendApiUrl || !clientId) {
      throw Object.assign(
        new Error('Papilot Connect OAuth is not configured. Set PAPILOT_CLERK_OAUTH_CLIENT_ID in .env.'),
        { statusCode: 400 },
      );
    }
    return { frontendApiUrl, clientId };
  }

  private prunePendingFlows(nowMs = Date.now()): void {
    for (const [id, flow] of this.pendingFlows) {
      if (flow.expiresAtMs <= nowMs) this.pendingFlows.delete(id);
    }
    while (this.pendingFlows.size >= MAX_PENDING_FLOWS) {
      const oldest = this.pendingFlows.keys().next().value;
      if (!oldest) break;
      this.pendingFlows.delete(oldest);
    }
  }

  private async resolveUserProfile(frontendApiUrl: string, accessToken: string, idToken?: string): Promise<ConnectOAuthUser> {
    try {
      const res = await this.fetcher(`${frontendApiUrl}/oauth/userinfo`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const claims = (await res.json()) as Record<string, unknown>;
        const user = extractUserFromClaims(claims);
        if (user) return user;
      }
    } catch {
      // Fall back to id_token claims.
    }
    const fromIdToken = extractUserFromClaims(decodeJwtPayloadUnverified(idToken));
    if (fromIdToken) return fromIdToken;
    throw Object.assign(new Error('Could not read Papilot Connect account profile.'), { statusCode: 502 });
  }

  getSession(): { available: boolean; signedIn: boolean; user: ConnectOAuthUser | null } {
    const available = Boolean(this.config.clerkFrontendApiUrl && this.config.clerkOAuthClientId);
    if (!this.account) return { available, signedIn: false, user: null };
    return { available, signedIn: true, user: this.account.user };
  }

  hasSession(): boolean {
    return this.account !== null;
  }

  async startDeviceAuthorization(): Promise<DeviceAuthorizationStart> {
    const { frontendApiUrl, clientId } = this.requireOAuthConfig();
    this.prunePendingFlows();

    const body = new URLSearchParams({
      client_id: clientId,
      scope: OAUTH_SCOPES,
    });
    const res = await this.fetcher(`${frontendApiUrl}/oauth/device_authorization`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const payload = (await res.json().catch(() => ({}))) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !payload.device_code || !payload.user_code || !payload.verification_uri) {
      const detail = payload.error_description || payload.error || `HTTP ${res.status}`;
      throw Object.assign(new Error(`Could not start sign-in: ${detail}`), { statusCode: 502 });
    }
    const isHttpsUrl = (candidate: string) => {
      try { return new URL(candidate).protocol === 'https:'; } catch { return false; }
    };
    const verificationUriComplete = payload.verification_uri_complete || `${payload.verification_uri}?user_code=${encodeURIComponent(payload.user_code)}`;
    if (!isHttpsUrl(payload.verification_uri) || !isHttpsUrl(verificationUriComplete)) {
      throw Object.assign(new Error('Could not start sign-in: invalid verification URL.'), { statusCode: 502 });
    }

    const flowId = randomUUID();
    const expiresInSeconds = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 600;
    const intervalSeconds = typeof payload.interval === 'number' && payload.interval >= 1 ? payload.interval : DEFAULT_POLL_INTERVAL_SECONDS;
    const expiresAtMs = Date.now() + expiresInSeconds * 1000;
    this.pendingFlows.set(flowId, {
      flowId,
      deviceCode: payload.device_code,
      userCode: payload.user_code,
      verificationUri: payload.verification_uri,
      verificationUriComplete,
      expiresAtMs,
      intervalSeconds,
    });

    return {
      flowId,
      userCode: payload.user_code,
      verificationUri: payload.verification_uri,
      verificationUriComplete,
      expiresAt: new Date(expiresAtMs).toISOString(),
      intervalSeconds,
    };
  }

  cancelDeviceAuthorization(flowId: string): void {
    this.pendingFlows.delete(flowId);
    this.pollInFlight.delete(flowId);
  }

  invalidateInFlight(): void {
    this.authGeneration += 1;
    this.pendingFlows.clear();
    this.pollInFlight.clear();
    this.refreshInFlight = null;
  }

  async pollDeviceAuthorization(flowId: string): Promise<DeviceAuthorizationPollResult> {
    const inflight = this.pollInFlight.get(flowId);
    if (inflight) return inflight;
    const task = this.runPollDeviceAuthorization(flowId);
    this.pollInFlight.set(flowId, task);
    try {
      return await task;
    } finally {
      if (this.pollInFlight.get(flowId) === task) this.pollInFlight.delete(flowId);
    }
  }

  private async runPollDeviceAuthorization(flowId: string): Promise<DeviceAuthorizationPollResult> {
    const flow = this.pendingFlows.get(flowId);
    if (!flow) {
      return { status: 'expired', error: 'Sign-in code expired. Try signing in again.' };
    }
    if (Date.now() >= flow.expiresAtMs) {
      this.pendingFlows.delete(flowId);
      return { status: 'expired', error: 'Sign-in code expired. Try signing in again.' };
    }

    const generation = this.authGeneration;
    const { frontendApiUrl, clientId } = this.requireOAuthConfig();
    const body = new URLSearchParams({
      grant_type: DEVICE_CODE_GRANT_TYPE,
      device_code: flow.deviceCode,
      client_id: clientId,
    });
    let res: Response;
    try {
      res = await this.fetcher(`${frontendApiUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (error instanceof Error) {
        Object.assign(error, { retryable: true });
      }
      throw error;
    }
    const payload = (await res.json().catch(() => ({}))) as OAuthTokenResponse;
    if (!this.pendingFlows.has(flowId) || this.authGeneration !== generation) {
      return { status: 'denied', error: 'Sign-in was cancelled.' };
    }

    if (!res.ok) {
      const code = payload.error || '';
      if (code === 'authorization_pending') {
        return { status: 'pending', intervalSeconds: flow.intervalSeconds };
      }
      if (code === 'slow_down') {
        flow.intervalSeconds += SLOW_DOWN_INCREMENT_SECONDS;
        return { status: 'pending', intervalSeconds: flow.intervalSeconds };
      }
      if (res.status >= 500 || res.status === 429 || code === 'temporarily_unavailable') {
        return { status: 'pending', intervalSeconds: flow.intervalSeconds };
      }
      this.pendingFlows.delete(flowId);
      if (code === 'access_denied') {
        return { status: 'denied', error: 'Sign-in was cancelled.' };
      }
      return { status: 'expired', error: payload.error_description || 'Sign-in code expired. Try signing in again.' };
    }

    if (!payload.access_token) {
      this.pendingFlows.delete(flowId);
      return { status: 'expired', error: 'Clerk did not return an access token.' };
    }

    const user = await this.resolveUserProfile(frontendApiUrl, payload.access_token, payload.id_token);
    if (!this.pendingFlows.has(flowId) || this.authGeneration !== generation) {
      return { status: 'denied', error: 'Sign-in was cancelled.' };
    }
    if (this.hooks?.beforeAccountPersist) {
      await this.hooks.beforeAccountPersist(user);
    }
    if (!this.pendingFlows.delete(flowId) || this.authGeneration !== generation) {
      return { status: 'denied', error: 'Sign-in was cancelled.' };
    }
    const accessToken = payload.access_token;
    const refreshToken = payload.refresh_token || '';
    const expiresInSeconds = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 3600;
    if (this.loadError) {
      throw new ConnectFilesystemError(
        `Could not read saved oauth.json (${this.loadError}); refusing to overwrite unverified credentials.`,
      );
    }
    const previousAccount = this.account;
    const previousUserId = previousAccount?.user.id ?? null;
    const previousAuthGeneration = this.authGeneration;
    let persisted = false;
    let backupPath: string | null = null;
    const persistOAuth = () => {
      // Preserve the previous oauth.json inode via hardlink before replacement so rollback on
      // a subsequent SQLite COMMIT failure can restore atomically without allocating new blocks.
      if (this.hooks?.commitAccountPersist && previousAccount && fs.existsSync(this.filePath)) {
        const candidateBackup = `${this.filePath}.${randomUUID()}.bak`;
        try {
          fs.linkSync(this.filePath, candidateBackup);
        } catch {
          fs.copyFileSync(this.filePath, candidateBackup);
          if (process.platform !== 'win32') {
            try { fs.chmodSync(candidateBackup, 0o600); } catch { /* ignore */ }
          }
        }
        backupPath = candidateBackup;
      }
      // Invalidate any stale token refresh belonging to a previous account before saving the new sign-in.
      this.authGeneration += 1;
      this.refreshInFlight = null;
      this.saveToDisk({
        accessToken,
        refreshToken,
        expiresAtMs: Date.now() + expiresInSeconds * 1000,
        user,
      });
      persisted = true;
    };
    if (this.hooks?.commitAccountPersist) {
      try {
        this.hooks.commitAccountPersist(user, persistOAuth);
      } catch (error) {
        if (persisted) {
          const commitMsg = error instanceof Error ? error.message : String(error);
          if (previousAccount) {
            try {
              if (backupPath && fs.existsSync(backupPath)) {
                fs.renameSync(backupPath, this.filePath);
                backupPath = null;
                this.pendingDiskClearAccountId = null;
                this.account = previousAccount;
              } else {
                this.saveToDisk(previousAccount);
              }
              this.authGeneration = previousAuthGeneration;
            } catch (restoreError) {
              const restoreMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
              throw new ConnectFilesystemError(
                `${commitMsg} Could not restore previous Papilot Connect credentials (${restoreMsg}); run \`papilot connect logout\` before continuing.`,
              );
            }
          } else {
            try {
              this.clearDisk({ skipHooks: true });
              this.authGeneration = previousAuthGeneration;
            } catch (restoreError) {
              const restoreMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
              throw new ConnectFilesystemError(
                `${commitMsg} Could not remove uncommitted Papilot Connect credentials (${restoreMsg}); run \`papilot connect logout\` before continuing.`,
              );
            }
          }
        }
        throw error;
      } finally {
        if (backupPath) {
          try {
            fs.rmSync(backupPath, { force: true });
          } catch {
            // Best-effort temporary backup cleanup.
          }
        }
      }
    } else {
      persistOAuth();
    }
    this.hooks?.onAccountSignedIn?.(user, previousUserId);
    return { status: 'authorized', user };
  }

  async getAccessToken(): Promise<string> {
    const current = this.account;
    if (!current) {
      throw Object.assign(new Error('Sign in with Papilot Connect first.'), { statusCode: 401 });
    }
    if (current.expiresAtMs - REFRESH_EARLY_MS > Date.now()) {
      return current.accessToken;
    }
    if (!current.refreshToken) {
      if (current.expiresAtMs > Date.now()) {
        return current.accessToken;
      }
      this.clearDisk();
      throw Object.assign(new Error('Your Papilot Connect session expired. Sign in again.'), { statusCode: 401 });
    }
    const refreshed = await this.refreshAccount(current);
    return refreshed.accessToken;
  }

  private async refreshAccount(current: PersistedOAuthAccount): Promise<PersistedOAuthAccount> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const generation = this.authGeneration;
    const task = (async () => {
      const { frontendApiUrl, clientId } = this.requireOAuthConfig();
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
        client_id: clientId,
      });
      const res = await this.fetcher(`${frontendApiUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      const payload = (await res.json().catch(() => ({}))) as OAuthTokenResponse;
      if (this.authGeneration !== generation) {
        throw Object.assign(new Error('Sign in with Papilot Connect first.'), { statusCode: 401 });
      }
      if (!res.ok || !payload.access_token) {
        if (res.status === 400 || res.status === 401) {
          this.clearDisk();
          throw Object.assign(new Error('Your Papilot Connect session expired. Sign in again.'), { statusCode: 401 });
        }
        throw Object.assign(new Error(payload.error_description || `Could not refresh Connect session (HTTP ${res.status}).`), { statusCode: 502 });
      }
      const expiresInSeconds = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 3600;
      const next: PersistedOAuthAccount = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token || current.refreshToken,
        expiresAtMs: Date.now() + expiresInSeconds * 1000,
        user: this.account?.user ?? current.user,
      };
      this.saveToDisk(next);
      return next;
    })();
    this.refreshInFlight = task;
    try {
      return await task;
    } finally {
      if (this.refreshInFlight === task) this.refreshInFlight = null;
    }
  }

  async signOut(options?: { skipHooks?: boolean; expectedUserId?: string }): Promise<void> {
    const expected = options?.expectedUserId?.trim() || '';
    if (expected) {
      const activeId = this.account?.user.id ?? null;
      if (activeId && activeId !== expected) {
        throw Object.assign(
          new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
          { statusCode: 409 },
        );
      }
      if (!activeId && this.pendingDiskClearAccountId && this.pendingDiskClearAccountId !== expected) {
        throw Object.assign(
          new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
          { statusCode: 409 },
        );
      }
      if (!activeId && !this.pendingDiskClearAccountId) {
        const diskAccount = this.readFromDisk();
        if (diskAccount && diskAccount.user.id !== expected) {
          throw Object.assign(
            new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
            { statusCode: 409 },
          );
        }
      }
    }
    const current = this.account;
    this.pendingFlows.clear();
    this.pollInFlight.clear();
    let clearError: unknown = null;
    try {
      this.clearDisk(options);
    } catch (error) {
      clearError = error;
    }
    if (current && this.config.clerkFrontendApiUrl && this.config.clerkOAuthClientId) {
      const frontendApiUrl = this.config.clerkFrontendApiUrl.replace(/\/+$/, '');
      const tokenToRevoke = current.refreshToken || current.accessToken;
      if (tokenToRevoke) {
        try {
          const body = new URLSearchParams({
            token: tokenToRevoke,
            client_id: this.config.clerkOAuthClientId,
          });
          await this.fetcher(`${frontendApiUrl}/oauth/token/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          // Best-effort remote OAuth revocation; local credentials are already revoked in memory.
        }
      }
    }
    if (clearError) throw clearError;
  }
}
