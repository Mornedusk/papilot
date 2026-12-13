import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CLERK_JWT_TEMPLATE = 'papilot-relay';
export const DEFAULT_STAGING_RELAY_URL = 'https://relay-staging.papilot.ai';
export const DEFAULT_PROD_RELAY_URL = 'https://relay.papilot.ai';
export const DEFAULT_PROD_CLERK_HOST = 'clerk.papilot.ai';
export const DEFAULT_PROD_CLERK_PUBLISHABLE_KEY = 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ';
export const DEFAULT_PROD_OAUTH_CLIENT_ID = '2BkqyZw2BSho5PCV';

export interface ConnectPublicConfig {
  enabled: boolean;
  clerkPublishableKey: string;
  clerkFrontendApiUrl: string;
  clerkJwtTemplate: string;
  clerkOAuthClientId: string;
  relayUrl: string;
  hostedAppUrl: string;
}

export interface PersistedConnectConfig {
  enabled?: boolean;
  label?: string;
  clerkPublishableKey?: string;
  clerkJwtTemplate?: string;
  clerkOAuthClientId?: string;
  relayUrl?: string;
  hostedAppUrl?: string;
}

export function connectConfigPath(dataDir: string): string {
  return path.join(dataDir, 'connect', 'config.json');
}

export function readPersistedConnectConfig(dataDir: string): PersistedConnectConfig | null {
  const filePath = connectConfigPath(dataDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const result: PersistedConnectConfig = {};
    if (typeof parsed.enabled === 'boolean') result.enabled = parsed.enabled;
    if (typeof parsed.label === 'string' && parsed.label.trim()) result.label = parsed.label.trim().slice(0, 64);
    if (typeof parsed.clerkPublishableKey === 'string' && parsed.clerkPublishableKey.trim()) {
      result.clerkPublishableKey = parsed.clerkPublishableKey.trim();
    }
    if (typeof parsed.clerkJwtTemplate === 'string' && parsed.clerkJwtTemplate.trim()) {
      result.clerkJwtTemplate = parsed.clerkJwtTemplate.trim();
    }
    if (typeof parsed.clerkOAuthClientId === 'string' && parsed.clerkOAuthClientId.trim()) {
      result.clerkOAuthClientId = parsed.clerkOAuthClientId.trim();
    }
    if (typeof parsed.relayUrl === 'string' && parsed.relayUrl.trim()) {
      result.relayUrl = parsed.relayUrl.trim();
    }
    if (typeof parsed.hostedAppUrl === 'string' && parsed.hostedAppUrl.trim()) {
      result.hostedAppUrl = parsed.hostedAppUrl.trim();
    }
    return result;
  } catch {
    return null;
  }
}

export function writePersistedConnectConfig(dataDir: string, config: PersistedConnectConfig): void {
  const filePath = connectConfigPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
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

/** Parses simple dotenv syntax without overriding already-set process environment values. */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(' #');
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    result[key] = value;
  }
  return result;
}

/** Loads `.env` and `.env.local` from `root` with precedence: process.env > .env.local > .env. */
export function readEnvWithFiles(root: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const file of ['.env', '.env.local']) {
    const filePath = path.join(root, file);
    if (!fs.existsSync(filePath)) continue;
    try {
      Object.assign(merged, parseDotEnv(fs.readFileSync(filePath, 'utf8')));
    } catch {
      // Ignore unreadable optional env files.
    }
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * Loads Connect environment variables with precedence:
 * process.env > root/.env.local > root/.env > dataDir/connect/config.json.
 * Persisted opt-in config in `dataDir/connect/config.json` lets headless and globally
 * installed CLI servers keep their Connect settings outside read-only package directories.
 */
export function readEnvWithFilesAndData(
  root: string,
  dataDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const merged = readEnvWithFiles(root, baseEnv);
  const persisted = readPersistedConnectConfig(dataDir);
  if (!persisted) return merged;
  if (persisted.label && !merged.PAPILOT_CONNECT_LABEL) {
    merged.PAPILOT_CONNECT_LABEL = persisted.label;
  }
  if (persisted.enabled) {
    const explicitKey = (merged.PAPILOT_CLERK_PUBLISHABLE_KEY || merged.VITE_PAPILOT_CLERK_PUBLISHABLE_KEY || '').trim();
    const persistedKey = persisted.clerkPublishableKey || DEFAULT_PROD_CLERK_PUBLISHABLE_KEY;
    if (!explicitKey) {
      merged.PAPILOT_CLERK_PUBLISHABLE_KEY = persistedKey;
    }
    // Only inherit persisted Relay / OAuth / template fields when the active publishable key
    // matches the persisted environment so explicit staging overrides never mix with prod.
    const sameClerkEnvironment = !explicitKey || explicitKey === persistedKey;
    if (sameClerkEnvironment) {
      if (persisted.relayUrl && !merged.PAPILOT_RELAY_URL && !merged.VITE_PAPILOT_RELAY_URL) {
        merged.PAPILOT_RELAY_URL = persisted.relayUrl;
      }
      if (persisted.clerkJwtTemplate && !merged.PAPILOT_CLERK_JWT_TEMPLATE && !merged.VITE_PAPILOT_CLERK_JWT_TEMPLATE) {
        merged.PAPILOT_CLERK_JWT_TEMPLATE = persisted.clerkJwtTemplate;
      }
      if (persisted.clerkOAuthClientId && !merged.PAPILOT_CLERK_OAUTH_CLIENT_ID && !merged.VITE_PAPILOT_CLERK_OAUTH_CLIENT_ID) {
        merged.PAPILOT_CLERK_OAUTH_CLIENT_ID = persisted.clerkOAuthClientId;
      }
      if (persisted.hostedAppUrl && !merged.PAPILOT_HOSTED_APP_URL && !merged.VITE_PAPILOT_HOSTED_APP_URL) {
        merged.PAPILOT_HOSTED_APP_URL = persisted.hostedAppUrl;
      }
    }
  }
  return merged;
}

/** Resolves Connect config for CLI commands using env > .env.local > .env > persisted config > production defaults. */
export function resolveConnectConfigForCli(
  root: string,
  dataDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: { allowDefaultProd?: boolean; allowHttpLocalhost?: boolean },
): { env: Record<string, string | undefined>; config: ConnectPublicConfig } {
  const env = readEnvWithFilesAndData(root, dataDir, baseEnv);
  const config = readConnectPublicConfig(env, { allowHttpLocalhost: options?.allowHttpLocalhost });
  return { env, config };
}

/** Returns true when running explicitly headless or on a Linux host with no desktop display. */
export function isHeadlessEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.PAPILOT_HEADLESS === '1') return true;
  if (env.PAPILOT_HEADLESS === '0' || env.PAPILOT_DESKTOP === '1') return false;
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

export function normalizeSecureRelayUrl(value: string | undefined, options?: { allowHttpLocalhost?: boolean }): string | null {
  const trimmed = (value || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocalHttp = options?.allowHttpLocalhost && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (parsed.protocol !== 'https:' && !isLocalHttp) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

export function clerkFrontendApiFromPublishableKey(publishableKey: string): { hostname: string; url: string } | null {
  const trimmed = publishableKey.trim();
  if (!trimmed.startsWith('pk_test_') && !trimmed.startsWith('pk_live_')) return null;
  const encoded = trimmed.split('_').slice(2).join('_');
  if (!encoded) return null;
  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8').replace(/\$$/, '');
    if (!decoded || decoded.includes('/')) return null;
    const parsed = new URL(`https://${decoded}`);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') return null;
    return { hostname: parsed.hostname, url: parsed.origin };
  } catch {
    return null;
  }
}

function isConnectExplicitlyDisabled(env: Record<string, string | undefined>): boolean {
  const disabled = (env.PAPILOT_CONNECT_DISABLED || env.VITE_PAPILOT_CONNECT_DISABLED || '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true' || disabled === 'yes') return true;
  const enabled = (env.PAPILOT_CONNECT_ENABLED || env.VITE_PAPILOT_CONNECT_ENABLED || '').trim().toLowerCase();
  if (enabled === '0' || enabled === 'false' || enabled === 'no') return true;
  return false;
}

export function readConnectPublicConfig(env: Record<string, string | undefined> = process.env, options?: { allowHttpLocalhost?: boolean }): ConnectPublicConfig {
  const clerkJwtTemplate = (env.PAPILOT_CLERK_JWT_TEMPLATE || env.VITE_PAPILOT_CLERK_JWT_TEMPLATE || DEFAULT_CLERK_JWT_TEMPLATE).trim() || DEFAULT_CLERK_JWT_TEMPLATE;
  const hostedAppUrl = normalizeSecureRelayUrl(env.PAPILOT_HOSTED_APP_URL || env.VITE_PAPILOT_HOSTED_APP_URL || '', options) || '';
  if (isConnectExplicitlyDisabled(env)) {
    return {
      enabled: false,
      clerkPublishableKey: '',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate,
      clerkOAuthClientId: '',
      relayUrl: '',
      hostedAppUrl,
    };
  }
  const explicitKey = (env.PAPILOT_CLERK_PUBLISHABLE_KEY || env.VITE_PAPILOT_CLERK_PUBLISHABLE_KEY || '').trim();
  const publishableKey = explicitKey || DEFAULT_PROD_CLERK_PUBLISHABLE_KEY;
  const frontendApi = clerkFrontendApiFromPublishableKey(publishableKey);
  const rawRelay = (env.PAPILOT_RELAY_URL || env.VITE_PAPILOT_RELAY_URL || '').trim();
  const defaultRelay = frontendApi
    ? (publishableKey.startsWith('pk_live_') ? DEFAULT_PROD_RELAY_URL : DEFAULT_STAGING_RELAY_URL)
    : '';
  const relayUrl = normalizeSecureRelayUrl(rawRelay || defaultRelay, options) || '';
  const defaultOAuthClientId = frontendApi?.hostname === DEFAULT_PROD_CLERK_HOST ? DEFAULT_PROD_OAUTH_CLIENT_ID : '';
  const clerkOAuthClientId = (env.PAPILOT_CLERK_OAUTH_CLIENT_ID || env.VITE_PAPILOT_CLERK_OAUTH_CLIENT_ID || defaultOAuthClientId).trim();
  const enabled = Boolean(frontendApi && relayUrl);
  return {
    enabled,
    clerkPublishableKey: enabled ? publishableKey : '',
    clerkFrontendApiUrl: frontendApi?.url || '',
    clerkJwtTemplate,
    clerkOAuthClientId: enabled ? clerkOAuthClientId : '',
    relayUrl: enabled ? relayUrl : '',
    hostedAppUrl,
  };
}
