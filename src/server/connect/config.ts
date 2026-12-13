import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CLERK_JWT_TEMPLATE = 'papilot-relay';
export const DEFAULT_STAGING_RELAY_URL = 'https://relay-staging.papilot.ai';
export const DEFAULT_PROD_RELAY_URL = 'https://relay.papilot.ai';
export const DEFAULT_PROD_CLERK_HOST = 'clerk.papilot.ai';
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

export function readConnectPublicConfig(env: Record<string, string | undefined> = process.env, options?: { allowHttpLocalhost?: boolean }): ConnectPublicConfig {
  const publishableKey = (env.PAPILOT_CLERK_PUBLISHABLE_KEY || env.VITE_PAPILOT_CLERK_PUBLISHABLE_KEY || '').trim();
  const frontendApi = publishableKey ? clerkFrontendApiFromPublishableKey(publishableKey) : null;
  const rawRelay = (env.PAPILOT_RELAY_URL || env.VITE_PAPILOT_RELAY_URL || '').trim();
  const defaultRelay = frontendApi
    ? (publishableKey.startsWith('pk_live_') ? DEFAULT_PROD_RELAY_URL : DEFAULT_STAGING_RELAY_URL)
    : '';
  const relayUrl = normalizeSecureRelayUrl(rawRelay || defaultRelay, options) || '';
  const clerkJwtTemplate = (env.PAPILOT_CLERK_JWT_TEMPLATE || env.VITE_PAPILOT_CLERK_JWT_TEMPLATE || DEFAULT_CLERK_JWT_TEMPLATE).trim() || DEFAULT_CLERK_JWT_TEMPLATE;
  const defaultOAuthClientId = frontendApi?.hostname === DEFAULT_PROD_CLERK_HOST ? DEFAULT_PROD_OAUTH_CLIENT_ID : '';
  const clerkOAuthClientId = (env.PAPILOT_CLERK_OAUTH_CLIENT_ID || env.VITE_PAPILOT_CLERK_OAUTH_CLIENT_ID || defaultOAuthClientId).trim();
  const hostedAppUrl = normalizeSecureRelayUrl(env.PAPILOT_HOSTED_APP_URL || env.VITE_PAPILOT_HOSTED_APP_URL || '', options) || '';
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
