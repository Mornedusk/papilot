import { createHmac, generateKeyPairSync } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { checkServerIdentity } from 'node:tls';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpsProxyAgent } from 'https-proxy-agent';
import ipaddr from 'ipaddr.js';
import { getProxyForUrl } from 'proxy-from-env';
import type { ConnectState } from '../../shared.ts';
import {
  computeDpopJwkThumbprint,
  normalizeRelayIssuer,
  sha256Hex,
  signDpopProof,
  type DpopPublicJwk,
} from './crypto.ts';

export const REMOTE_ENV_COOKIE = 'papilot_env';

export interface ActiveRemoteInfo {
  environmentId: string;
  label: string;
}

interface RemoteEnvironmentSession {
  environmentId: string;
  label: string;
  httpBaseUrl: string;
  accessToken: string;
  expiresAtMs: number;
}

interface CachedRelayDpopToken {
  relayUrl: string;
  tokenHash: string;
  accessToken: string;
  expiresAtMs: number;
}

export interface ValidatedRemoteAddress {
  address: string;
  family: 4 | 6;
}

export interface RemoteProxyOptions {
  getRelayUrl: () => string;
  getLocalEnvironmentId: () => string;
  isSignOutLocked?: () => boolean;
  fetcher?: typeof fetch;
  dnsLookup?: typeof dnsLookup;
  pinnedFetch?: (
    targetUrl: string,
    init: { method: string; headers: Headers; body?: Uint8Array; signal?: AbortSignal },
    addresses: readonly ValidatedRemoteAddress[],
    proxyUrl?: string,
  ) => Promise<Response>;
}

/** Derives an environment-scoped CSRF token so a stale tab's token cannot mutate another computer. */
export function deriveRemoteCsrf(localCsrf: string, environmentId: string): string {
  return createHmac('sha256', localCsrf).update(`papilot-env:${environmentId}`).digest('hex');
}

export function parseRemoteEnvCookie(cookieHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : (cookieHeader || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== REMOTE_ENV_COOKIE) continue;
    try {
      const value = decodeURIComponent(part.slice(idx + 1).trim()).trim();
      return value || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function formatRemoteEnvCookie(environmentId: string | null): string {
  if (!environmentId) {
    return `${REMOTE_ENV_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
  return `${REMOTE_ENV_COOKIE}=${encodeURIComponent(environmentId)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`;
}

export function shouldProxyToRemote(pathname: string): boolean {
  if (pathname === '/api/health' || pathname.startsWith('/api/health?')) return false;
  if (pathname === '/api/connect' || pathname.startsWith('/api/connect/')) return false;
  if (pathname === '/api/t3-connect' || pathname.startsWith('/api/t3-connect/')) return false;
  if (pathname === '/api/updates' || pathname.startsWith('/api/updates/')) return false;
  if (pathname === '/oauth' || pathname.startsWith('/oauth/')) return false;
  return pathname.startsWith('/api/') || pathname === '/review' || pathname.startsWith('/review/');
}

/**
 * Validates that a raw request URL is origin-form and free of dot-segment traversals,
 * backslashes, or percent-encoded `/api/` / `/review/` prefix smuggling (e.g. `/%61pi/state`
 * or `/review/x/../../api/tasks`), returning the decoded pathname when safe.
 */
export function validateRemoteProxyRequestUrl(
  rawUrl: string,
): { ok: true; pathname: string } | { ok: false } {
  if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) return { ok: false };
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  if (rawPath.includes('\\') || rawPath.includes('//')) return { ok: false };
  // Reject raw or percent-encoded dot-segments (`.` / `..`) and encoded slashes (`%2f` / `%5c`).
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath) || /%2f|%5c/i.test(rawPath)) {
    return { ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'http://localhost');
  } catch {
    return { ok: false };
  }
  if (parsed.origin !== 'http://localhost') return { ok: false };
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false };
  }
  if (decodedPathname.includes('\\') || decodedPathname.includes('//')) return { ok: false };
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(decodedPathname)) return { ok: false };
  // Reject percent-encoded characters inside the leading `/api` or `/review` segment so
  // `/%61pi/state` or `/%61pi/events` can never bypass rewrite/SSE handling.
  const firstSegmentRaw = rawPath.split('/')[1] || '';
  const firstSegmentDecoded = decodedPathname.split('/')[1] || '';
  if ((firstSegmentDecoded === 'api' || firstSegmentDecoded === 'review') && firstSegmentRaw.includes('%')) {
    return { ok: false };
  }
  return { ok: true, pathname: decodedPathname };
}

const FORWARD_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'if-none-match',
  'if-modified-since',
  'range',
  'last-event-id',
  'x-papilot-filename',
  'x-review-token',
] as const;

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'content-security-policy',
  'cross-origin-resource-policy',
  'cache-control',
  'etag',
  'last-modified',
  'vary',
  'accept-ranges',
  'content-range',
  'retry-after',
] as const;

// Cloudflare Tunnel enforces a ~100 MiB per-request body limit and the proxy
// buffers the body in memory so a 401 session refresh can retry once.
const MAX_PROXY_REQUEST_BYTES = 95 * 1024 * 1024;

export function normalizeRemoteHttpsBaseUrl(raw: string | undefined): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    if (!host || host.endsWith('.')) return null;
    const normalizedHost = host.replace(/\.+$/, '');
    if (
      !normalizedHost ||
      normalizedHost === 'localhost' ||
      normalizedHost.endsWith('.localhost') ||
      normalizedHost.endsWith('.local') ||
      normalizedHost.endsWith('.internal')
    ) {
      return null;
    }
    if (ipaddr.isValid(normalizedHost)) {
      if (ipaddr.process(normalizedHost).range() !== 'unicast') return null;
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

const BLOCKED_RESOLVED_IP_RANGES = new Set([
  'unspecified',
  'broadcast',
  'multicast',
  'linkLocal',
  'loopback',
  'carrierGradeNat',
  'private',
  'reserved',
  'uniqueLocal',
  'ipv4Mapped',
  'rfc6145',
  'rfc6052',
  '6to4',
  'teredo',
]);

export async function resolvePublicRemoteAddresses(
  httpBaseUrl: string,
  lookupFn: typeof dnsLookup = dnsLookup,
): Promise<ValidatedRemoteAddress[]> {
  const host = new URL(httpBaseUrl).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (ipaddr.isValid(host)) {
    if (ipaddr.process(host).range() !== 'unicast') {
      throw Object.assign(new Error('Remote computer address is not allowed.'), { statusCode: 400 });
    }
    return [{ address: host, family: host.includes(':') ? 6 : 4 }];
  }
  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error('Could not resolve remote computer address.'), { statusCode: 502 });
  }
  const validated: ValidatedRemoteAddress[] = [];
  for (const record of records) {
    if (!ipaddr.isValid(record.address)) continue;
    const range = ipaddr.process(record.address).range();
    if (BLOCKED_RESOLVED_IP_RANGES.has(range)) {
      throw Object.assign(new Error('Remote computer resolved to a private or loopback address.'), { statusCode: 400 });
    }
    const family: 4 | 6 = record.family === 6 || record.address.includes(':') ? 6 : 4;
    validated.push({ address: record.address, family });
  }
  if (validated.length === 0) {
    throw Object.assign(new Error('Could not resolve remote computer address.'), { statusCode: 502 });
  }
  return validated;
}

const BODY_FORBIDDEN_STATUSES = new Set([101, 204, 205, 304]);

export function fetchPinnedHttps(
  targetUrl: string,
  init: { method: string; headers: Headers; body?: Uint8Array; signal?: AbortSignal },
  addresses: readonly ValidatedRemoteAddress[],
  proxyUrl?: string,
): Promise<Response> {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'https:') {
    return Promise.reject(Object.assign(new Error('Remote computer address is not allowed.'), { statusCode: 400 }));
  }
  if (proxyUrl && !/^https?:\/\//i.test(proxyUrl)) {
    return Promise.reject(Object.assign(new Error('Remote computer address is not allowed.'), { statusCode: 400 }));
  }
  return new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const outHeaders: Record<string, string> = {};
    init.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    outHeaders.host = parsed.host;

    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl, { signal: init.signal }) : false;
    const req = https.request(
      {
        protocol: 'https:',
        // When routing through an HTTP(S) proxy, CONNECT targets the validated IP so
        // the proxy cannot re-resolve to a private address; SNI, cert verification, and Host retain the hostname.
        hostname: proxyUrl ? addresses[0]!.address : parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method,
        headers: outHeaders,
        servername: isIP(cleanHost) ? '' : cleanHost,
        ...(proxyUrl ? { checkServerIdentity: (_name: string, cert: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(cleanHost, cert) } : {}),
        agent,
        lookup: ((_hostname: string, options: unknown, callback?: unknown) => {
          const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
          const opts = typeof options === 'object' && options !== null ? (options as { all?: boolean; family?: number }) : {};
          const matching = opts.family ? addresses.filter(a => a.family === opts.family) : addresses;
          const chosen = matching.length > 0 ? matching : addresses;
          if (opts.all) {
            cb(null, chosen.map(a => ({ address: a.address, family: a.family })));
          } else {
            cb(null, chosen[0]!.address, chosen[0]!.family);
          }
        }) as never,
      },
      res => {
        if (init.signal) init.signal.removeEventListener('abort', onAbort);
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else {
            responseHeaders.append(key, value);
          }
        }
        if (init.method.toUpperCase() === 'HEAD' || BODY_FORBIDDEN_STATUSES.has(status)) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
          return;
        }
        if (init.signal) {
          init.signal.addEventListener('abort', () => res.destroy(), { once: true });
        }
        const webStream = Readable.toWeb(res) as unknown as ReadableStream;
        resolve(new Response(webStream, { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
      },
    );

    const onAbort = () => {
      req.destroy(init.signal?.reason instanceof Error ? init.signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (init.signal) init.signal.addEventListener('abort', onAbort, { once: true });

    req.on('error', err => {
      if (init.signal) init.signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    if (init.body && init.body.byteLength > 0) {
      req.end(Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength));
    } else {
      req.end();
    }
  });
}

async function readRawRequestBody(request: FastifyRequest): Promise<Buffer | undefined> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;
  const contentLengthHeader = request.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim()) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_REQUEST_BYTES) {
      throw Object.assign(new Error('Request body is too large to forward.'), { statusCode: 413 });
    }
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  for await (const chunk of request.raw) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_PROXY_REQUEST_BYTES) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    if (!exceeded) chunks.push(buf);
  }
  if (request.raw.aborted) {
    throw Object.assign(new Error('Request aborted before completion.'), { statusCode: 499 });
  }
  if (exceeded) {
    throw Object.assign(new Error('Request body is too large to forward.'), { statusCode: 413 });
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export class RemoteEnvironmentProxy {
  private readonly getRelayUrl: () => string;
  private readonly getLocalEnvironmentId: () => string;
  private readonly isSignOutLocked?: () => boolean;
  private readonly fetcher: typeof fetch;
  private readonly dnsLookupFn: typeof dnsLookup;
  private readonly pinnedFetchFn: NonNullable<RemoteProxyOptions['pinnedFetch']>;
  private readonly useCustomEndpointFetcher: boolean;
  private readonly privateKeyPem: string;
  private readonly publicJwk: DpopPublicJwk;
  private readonly thumbprint: string;
  private readonly sessions = new Map<string, RemoteEnvironmentSession>();
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly connectInFlight = new Map<string, Promise<RemoteEnvironmentSession>>();
  private readonly envGenerations = new Map<string, number>();
  private readonly relayTokenInFlight = new Map<string, Promise<string>>();
  private relayDpopToken: CachedRelayDpopToken | null = null;
  private generation = 0;

  constructor(options: RemoteProxyOptions) {
    this.getRelayUrl = options.getRelayUrl;
    this.getLocalEnvironmentId = options.getLocalEnvironmentId;
    this.isSignOutLocked = options.isSignOutLocked;
    this.fetcher = options.fetcher ?? fetch;
    this.dnsLookupFn = options.dnsLookup ?? dnsLookup;
    this.pinnedFetchFn = options.pinnedFetch ?? fetchPinnedHttps;
    this.useCustomEndpointFetcher = Boolean(
      options.fetcher && options.fetcher !== fetch && !options.pinnedFetch && !options.dnsLookup,
    );
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    this.publicJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: String(rawJwk.x || ''),
      y: String(rawJwk.y || ''),
    };
    this.thumbprint = computeDpopJwkThumbprint(this.publicJwk);
  }

  getActiveInfo(environmentId: string | null): ActiveRemoteInfo | null {
    if (!environmentId || environmentId === this.getLocalEnvironmentId()) return null;
    const session = this.sessions.get(environmentId);
    return session ? { environmentId: session.environmentId, label: session.label } : null;
  }

  private trackController(environmentId: string, controller: AbortController): () => void {
    let set = this.activeControllers.get(environmentId);
    if (!set) {
      set = new Set();
      this.activeControllers.set(environmentId, set);
    }
    set.add(controller);
    return () => {
      set?.delete(controller);
      if (set && set.size === 0 && this.activeControllers.get(environmentId) === set) {
        this.activeControllers.delete(environmentId);
      }
    };
  }

  clearSession(environmentId: string) {
    this.envGenerations.set(environmentId, (this.envGenerations.get(environmentId) ?? 0) + 1);
    this.sessions.delete(environmentId);
    this.connectInFlight.delete(environmentId);
    const set = this.activeControllers.get(environmentId);
    if (set) {
      for (const controller of set) {
        try { controller.abort(); } catch { /* ignore */ }
      }
      this.activeControllers.delete(environmentId);
    }
  }

  clearAll() {
    this.generation += 1;
    this.sessions.clear();
    this.connectInFlight.clear();
    this.envGenerations.clear();
    this.relayDpopToken = null;
    this.relayTokenInFlight.clear();
    for (const set of this.activeControllers.values()) {
      for (const controller of set) {
        try { controller.abort(); } catch { /* ignore */ }
      }
    }
    this.activeControllers.clear();
  }

  private signDpop(method: string, url: string, accessToken?: string): string {
    return signDpopProof({
      privateKeyPem: this.privateKeyPem,
      publicJwk: this.publicJwk,
      method,
      url,
      ...(accessToken ? { accessToken } : {}),
    });
  }

  private async getRelayDpopAccessToken(relayUrl: string, clerkToken: string): Promise<string> {
    const base = normalizeRelayIssuer(relayUrl);
    const tokenHash = sha256Hex(clerkToken);
    if (
      this.relayDpopToken &&
      this.relayDpopToken.relayUrl === base &&
      this.relayDpopToken.tokenHash === tokenHash &&
      this.relayDpopToken.expiresAtMs > Date.now() + 15_000
    ) {
      return this.relayDpopToken.accessToken;
    }
    const flightKey = `${base}:${tokenHash}`;
    const inflight = this.relayTokenInFlight.get(flightKey);
    if (inflight) return inflight;
    const gen = this.generation;
    const task = (async () => {
      const url = `${base}/v1/client/dpop-token`;
      const proof = this.signDpop('POST', url);
      const form = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: clerkToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        resource: base,
        scope: 'environment:connect environment:status',
        client_id: 't3-web',
      });
      const res = await this.fetcher(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          dpop: proof,
        },
        body: form.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; message?: string; code?: string };
      if (!res.ok || !data.access_token) {
        throw Object.assign(new Error(data.message || data.code || `Could not authorize with Relay (${res.status}).`), {
          statusCode: res.status === 401 ? 401 : 502,
        });
      }
      if (this.generation === gen) {
        this.relayDpopToken = {
          relayUrl: base,
          tokenHash,
          accessToken: data.access_token,
          expiresAtMs: Date.now() + Math.max(30, Number(data.expires_in) || 300) * 1000,
        };
      }
      return data.access_token;
    })();
    this.relayTokenInFlight.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (this.relayTokenInFlight.get(flightKey) === task) this.relayTokenInFlight.delete(flightKey);
    }
  }

  async connect(environmentId: string, clerkToken: string): Promise<ActiveRemoteInfo> {
    if (this.isSignOutLocked?.()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
    }
    const inflight = this.connectInFlight.get(environmentId);
    if (inflight) {
      const existing = await inflight;
      return { environmentId: existing.environmentId, label: existing.label };
    }
    const task = this.establishSession(environmentId, clerkToken);
    this.connectInFlight.set(environmentId, task);
    try {
      const session = await task;
      return { environmentId: session.environmentId, label: session.label };
    } finally {
      if (this.connectInFlight.get(environmentId) === task) {
        this.connectInFlight.delete(environmentId);
      }
    }
  }

  private async fetchRemoteEndpoint(
    targetUrl: string,
    init: { method: string; headers: Headers; body?: Uint8Array; signal?: AbortSignal },
  ): Promise<Response> {
    if (this.useCustomEndpointFetcher) {
      return this.fetcher(targetUrl, {
        method: init.method,
        headers: init.headers,
        body: init.body as BodyInit | undefined,
        redirect: 'manual',
        signal: init.signal,
      });
    }
    const proxyUrl = getProxyForUrl(targetUrl) || undefined;
    const addresses = await resolvePublicRemoteAddresses(targetUrl, this.dnsLookupFn);
    return this.pinnedFetchFn(targetUrl, init, addresses, proxyUrl);
  }

  private async establishSession(
    environmentId: string,
    clerkToken: string,
    expectedGen = this.generation,
    expectedEnvGen = this.envGenerations.get(environmentId) ?? 0,
  ): Promise<RemoteEnvironmentSession> {
    const gen = expectedGen;
    const envGen = expectedEnvGen;
    if (this.generation !== gen || (this.envGenerations.get(environmentId) ?? 0) !== envGen) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    const relayUrl = normalizeRelayIssuer(this.getRelayUrl());
    if (!relayUrl) {
      throw Object.assign(new Error('Papilot Connect relay URL is not configured.'), { statusCode: 400 });
    }
    if (!clerkToken) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    // 1. Resolve environment metadata from Relay.
    const envRes = await this.fetcher(`${relayUrl}/v1/environments`, {
      method: 'GET',
      headers: { authorization: `Bearer ${clerkToken}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const envBody = await envRes.json().catch(() => ({})) as {
      environments?: Array<{ environmentId: string; label: string; endpoint?: { httpBaseUrl?: string } }>;
      message?: string;
    };
    if (!envRes.ok) {
      throw Object.assign(new Error(envBody.message || `Could not load linked computers (${envRes.status}).`), {
        statusCode: envRes.status === 401 ? 401 : 502,
      });
    }
    const target = (envBody.environments || []).find(item => item.environmentId === environmentId);
    const httpBaseUrl = normalizeRemoteHttpsBaseUrl(target?.endpoint?.httpBaseUrl);
    if (!target || !httpBaseUrl) {
      this.sessions.delete(environmentId);
      throw Object.assign(new Error('That computer is no longer linked to your account.'), { statusCode: 404 });
    }

    // 2. Ask Relay to mint a one-time DPoP-bound bootstrap credential on the remote host.
    // Retry once if a cached Relay DPoP token was rejected with 401.
    const connectUrl = `${relayUrl}/v1/environments/${encodeURIComponent(environmentId)}/connect`;
    let usedCachedRelayToken = Boolean(
      this.relayDpopToken &&
      this.relayDpopToken.relayUrl === relayUrl &&
      this.relayDpopToken.expiresAtMs > Date.now() + 30_000,
    );
    const requestConnectCredential = async () => {
      const relayAccessToken = await this.getRelayDpopAccessToken(relayUrl, clerkToken);
      const connectProof = this.signDpop('POST', connectUrl, relayAccessToken);
      const res = await this.fetcher(connectUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `DPoP ${relayAccessToken}`,
          dpop: connectProof,
        },
        body: JSON.stringify({ clientProofKeyThumbprint: this.thumbprint }),
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json().catch(() => ({})) as {
        credential?: string;
        message?: string;
        code?: string;
      };
      return { res, data };
    };
    let { res: connectRes, data: connectData } = await requestConnectCredential();
    if (connectRes.status === 401 && usedCachedRelayToken) {
      this.relayDpopToken = null;
      usedCachedRelayToken = false;
      ({ res: connectRes, data: connectData } = await requestConnectCredential());
    }
    if (!connectRes.ok || !connectData.credential) {
      if (connectRes.status === 401) this.relayDpopToken = null;
      if (connectRes.status === 404) this.sessions.delete(environmentId);
      throw Object.assign(
        new Error(connectData.message || `Could not connect to ${target.label}. Check that Papilot is running there.`),
        { statusCode: connectRes.status === 401 ? 401 : connectRes.status === 404 ? 404 : 502 },
      );
    }

    // 3. Exchange the bootstrap credential for a 1-hour DPoP access token on the remote host
    // (pinning direct connections to the DNS-validated public IP addresses).
    const oauthUrl = `${httpBaseUrl}/oauth/token`;
    const oauthProof = this.signDpop('POST', oauthUrl);
    const oauthHeaders = new Headers({
      'content-type': 'application/x-www-form-urlencoded',
      dpop: oauthProof,
    });
    const oauthBody = new TextEncoder().encode(
      new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: connectData.credential,
      }).toString(),
    );
    const oauthRes = await this.fetchRemoteEndpoint(oauthUrl, {
      method: 'POST',
      headers: oauthHeaders,
      body: oauthBody,
      signal: AbortSignal.timeout(20_000),
    });
    const oauthData = await oauthRes.json().catch(() => ({})) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!oauthRes.ok || !oauthData.access_token) {
      throw Object.assign(
        new Error(oauthData.error || `Could not open session on ${target.label} (${oauthRes.status}).`),
        { statusCode: 502 },
      );
    }

    const session: RemoteEnvironmentSession = {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl,
      accessToken: oauthData.access_token,
      expiresAtMs: Date.now() + Math.max(60, Number(oauthData.expires_in) || 3600) * 1000,
    };
    if (this.isSignOutLocked?.()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
    }
    if (this.generation !== gen || (this.envGenerations.get(environmentId) ?? 0) !== envGen) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    this.sessions.set(environmentId, session);
    return session;
  }

  private async ensureSession(
    environmentId: string,
    getClerkToken: () => Promise<string>,
    failedAccessToken?: string,
    expectedGen?: number,
    expectedEnvGen?: number,
  ): Promise<RemoteEnvironmentSession> {
    const gen = expectedGen ?? this.generation;
    const envGen = expectedEnvGen ?? (this.envGenerations.get(environmentId) ?? 0);
    if (this.generation !== gen || (this.envGenerations.get(environmentId) ?? 0) !== envGen) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    const existing = this.sessions.get(environmentId);
    if (failedAccessToken && existing?.accessToken === failedAccessToken) {
      // Evict the known-revoked session immediately so concurrent callers await the refresh.
      this.sessions.delete(environmentId);
    } else if (existing && existing.expiresAtMs > Date.now() + 30_000) {
      return existing;
    }
    const inflight = this.connectInFlight.get(environmentId);
    if (inflight) return inflight;
    const task = (async () => {
      const clerkToken = await getClerkToken();
      if (this.generation !== gen || (this.envGenerations.get(environmentId) ?? 0) !== envGen) {
        throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
      }
      return this.establishSession(environmentId, clerkToken, gen, envGen);
    })();
    this.connectInFlight.set(environmentId, task);
    try {
      return await task;
    } finally {
      if (this.connectInFlight.get(environmentId) === task) {
        this.connectInFlight.delete(environmentId);
      }
    }
  }

  async forward(
    request: FastifyRequest,
    reply: FastifyReply,
    context: {
      environmentId: string;
      localCsrf: string;
      getLocalConnectState: () => ConnectState;
      getClerkToken: () => Promise<string>;
    },
  ): Promise<void> {
    const validated = validateRemoteProxyRequestUrl(request.url);
    if (!validated.ok) {
      reply.code(400).send({ error: 'Invalid request path.' });
      return;
    }
    const pathname = validated.pathname;
    const method = request.method.toUpperCase();
    const forwardGen = this.generation;
    const forwardEnvGen = this.envGenerations.get(context.environmentId) ?? 0;
    const scopedCsrf = deriveRemoteCsrf(context.localCsrf, context.environmentId);

    let session: RemoteEnvironmentSession;
    try {
      session = await this.ensureSession(context.environmentId, context.getClerkToken, undefined, forwardGen, forwardEnvGen);
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode;
      if (statusCode === 404) {
        this.clearSession(context.environmentId);
        reply.header('Set-Cookie', formatRemoteEnvCookie(null));
      }
      const cached = this.sessions.get(context.environmentId);
      const message = error instanceof Error ? error.message : 'Could not reach remote computer.';
      reply.code(502).send({
        error: message,
        remoteEnvironmentOffline: true,
        csrf: scopedCsrf,
        activeRemote: cached ? { environmentId: cached.environmentId, label: cached.label } : { environmentId: context.environmentId, label: '' },
      });
      return;
    }

    let body: Buffer | undefined;
    try {
      body = await readRawRequestBody(request);
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode || 400;
      if (statusCode === 413) reply.header('Connection', 'close');
      reply.code(statusCode).send({ error: error instanceof Error ? error.message : 'Invalid request body.' });
      return;
    }

    const assertGenerationCurrent = () => {
      if (this.generation !== forwardGen || (this.envGenerations.get(context.environmentId) ?? 0) !== forwardEnvGen) {
        throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
      }
    };

    try {
      assertGenerationCurrent();
    } catch (error) {
      reply.code(401).send({ error: error instanceof Error ? error.message : 'Sign in to Papilot Connect first.' });
      return;
    }

    const bodyView = body ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength) : undefined;
    const doUpstream = async (targetSession: RemoteEnvironmentSession, signal?: AbortSignal): Promise<Response> => {
      assertGenerationCurrent();
      const targetUrl = `${targetSession.httpBaseUrl}${request.url}`;
      const headers = new Headers();
      for (const name of FORWARD_REQUEST_HEADERS) {
        // Avoid 304 on /api/state because local Connect status is merged into the payload.
        if (name === 'if-none-match' && method === 'GET' && pathname === '/api/state') continue;
        const value = request.headers[name];
        if (typeof value === 'string' && value) headers.set(name, value);
      }
      headers.set('authorization', `DPoP ${targetSession.accessToken}`);
      headers.set('dpop', this.signDpop(method, targetUrl, targetSession.accessToken));
      return this.fetchRemoteEndpoint(targetUrl, {
        method,
        headers,
        body: bodyView,
        signal,
      });
    };

    // Stream SSE events directly when proxying /api/events.
    if (method === 'GET' && pathname === '/api/events') {
      const controller = new AbortController();
      const untrack = this.trackController(context.environmentId, controller);
      // In Node 16+, IncomingMessage 'close' fires as soon as the GET request body ends;
      // listen on ServerResponse 'close' so we abort upstream only when the client disconnects.
      reply.raw.once('close', () => controller.abort());
      let upstream: Response;
      const connectTimer = setTimeout(() => controller.abort(), 20_000);
      connectTimer.unref();
      try {
        upstream = await doUpstream(session, controller.signal);
        if (upstream.status === 401) {
          await upstream.body?.cancel().catch(() => undefined);
          session = await this.ensureSession(context.environmentId, context.getClerkToken, session.accessToken, forwardGen, forwardEnvGen);
          upstream = await doUpstream(session, controller.signal);
        }
      } catch (error) {
        clearTimeout(connectTimer);
        untrack();
        if ((error as { statusCode?: number })?.statusCode === 404) {
          this.clearSession(context.environmentId);
          reply.header('Set-Cookie', formatRemoteEnvCookie(null));
        }
        if (!reply.raw.destroyed) {
          reply.code(502).send({ error: `Could not reach ${session.label}.`, remoteEnvironmentOffline: true, csrf: scopedCsrf });
        }
        return;
      }
      clearTimeout(connectTimer);
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel().catch(() => undefined);
        untrack();
        if (!reply.raw.destroyed) {
          reply.code(upstream.status || 502).send({ error: `Could not stream events from ${session.label}.` });
        }
        return;
      }
      if (reply.raw.destroyed) {
        await upstream.body.cancel().catch(() => undefined);
        untrack();
        return;
      }
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        reply.hijack();
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        reader = upstream.body.getReader();
        while (!reply.raw.destroyed) {
          const { done, value } = await reader.read();
          if (done || reply.raw.destroyed) break;
          if (value) {
            reply.raw.write(Buffer.from(value));
          }
        }
      } catch {
        /* client disconnected or upstream closed */
      } finally {
        untrack();
        if (reader) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        } else {
          await upstream.body.cancel().catch(() => undefined);
        }
        if (!reply.raw.destroyed) reply.raw.end();
      }
      return;
    }

    // Standard HTTP proxy with automatic 1-time 401 token refresh, client-abort propagation,
    // and streaming response forwarding so large files never buffer unboundedly in memory.
    const requestController = new AbortController();
    const untrackRequest = this.trackController(context.environmentId, requestController);
    const onClientClose = () => requestController.abort();
    reply.raw.once('close', onClientClose);
    let requestTimedOut = false;
    const headersTimer = setTimeout(() => {
      requestTimedOut = true;
      requestController.abort();
    }, 120_000);
    headersTimer.unref();
    let upstream: Response;
    try {
      upstream = await doUpstream(session, requestController.signal);
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => undefined);
        session = await this.ensureSession(context.environmentId, context.getClerkToken, session.accessToken, forwardGen, forwardEnvGen);
        upstream = await doUpstream(session, requestController.signal);
      }
    } catch (error) {
      clearTimeout(headersTimer);
      untrackRequest();
      reply.raw.off('close', onClientClose);
      if (reply.raw.destroyed) return;
      const statusCode = (error as { statusCode?: number })?.statusCode;
      if (statusCode === 404) {
        this.clearSession(context.environmentId);
        reply.header('Set-Cookie', formatRemoteEnvCookie(null));
      }
      if (statusCode === 401) {
        reply.code(401).send({ error: error instanceof Error ? error.message : 'Sign in to Papilot Connect first.' });
        return;
      }
      const message = error instanceof Error ? error.message : `Could not reach ${session.label}.`;
      reply.code(502).send({
        error: message,
        remoteEnvironmentOffline: true,
        csrf: scopedCsrf,
        activeRemote: { environmentId: session.environmentId, label: session.label },
      });
      return;
    }

    // Merge environment-scoped CSRF + local Connect state into proxied /api/state so mutations stay bound to this computer.
    // Keep the request tracked and timed through body consumption and recheck generations before sending.
    if (method === 'GET' && pathname === '/api/state') {
      let remoteState: Record<string, unknown> | null = null;
      try {
        if (upstream.ok) {
          remoteState = await new Promise<Record<string, unknown> | null>((resolve) => {
            if (requestController.signal.aborted) {
              void upstream.body?.cancel().catch(() => undefined);
              resolve(null);
              return;
            }
            const onAbort = () => {
              void upstream.body?.cancel().catch(() => undefined);
              resolve(null);
            };
            requestController.signal.addEventListener('abort', onAbort, { once: true });
            upstream.json()
              .then((parsed) => resolve(parsed as Record<string, unknown> | null))
              .catch(() => resolve(null))
              .finally(() => {
                requestController.signal.removeEventListener('abort', onAbort);
              });
          });
        } else {
          await upstream.body?.cancel().catch(() => undefined);
        }
      } finally {
        clearTimeout(headersTimer);
        untrackRequest();
        reply.raw.off('close', onClientClose);
      }
      if (reply.raw.destroyed) return;
      if (
        this.generation !== forwardGen
        || (this.envGenerations.get(context.environmentId) ?? 0) !== forwardEnvGen
      ) {
        reply.code(401).send({ error: 'Sign in to Papilot Connect first.' });
        return;
      }
      if (
        !requestTimedOut
        && !requestController.signal.aborted
        && remoteState
        && typeof remoteState === 'object'
        && !Array.isArray(remoteState)
        && Array.isArray(remoteState.projects)
        && Array.isArray(remoteState.tasks)
        && Array.isArray(remoteState.requests)
        && remoteState.runtime
        && typeof remoteState.runtime === 'object'
        && !Array.isArray(remoteState.runtime)
      ) {
        const localConnect = context.getLocalConnectState();
        reply.code(200).send({
          ...remoteState,
          csrf: scopedCsrf,
          connect: {
            ...localConnect,
            activeRemote: {
              environmentId: session.environmentId,
              label: session.label,
            },
          },
        });
        return;
      }
      // Cloudflare Tunnel returns HTML 502/530 (or non-JSON 5xx) when the remote machine is offline.
      // Always respond with structured JSON + environment-scoped CSRF so the user can return to this computer.
      reply.code(502).send({
        error: `Could not reach ${session.label}.`,
        remoteEnvironmentOffline: true,
        csrf: scopedCsrf,
        activeRemote: { environmentId: session.environmentId, label: session.label },
      });
      return;
    }

    clearTimeout(headersTimer);
    reply.raw.once('close', untrackRequest);

    reply.code(upstream.status);
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) reply.header(name, value);
    }
    const location = upstream.headers.get('location');
    if (location) {
      // Rewrite same-origin remote redirects to stay on the local host without protocol-relative or unsafe schemes.
      try {
        const remoteOrigin = new URL(session.httpBaseUrl).origin;
        const resolved = new URL(location, session.httpBaseUrl);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
          if (resolved.origin === remoteOrigin) {
            const safePath = resolved.pathname.replace(/^\/+/, '/');
            reply.header('location', `${safePath}${resolved.search}${resolved.hash}` || '/');
          } else {
            reply.header('location', resolved.toString());
          }
        }
      } catch {
        // Drop unparseable Location headers rather than forwarding raw schemes.
      }
    }
    if (upstream.body && method !== 'HEAD') {
      const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
      reply.send(nodeStream);
      return;
    }
    untrackRequest();
    reply.raw.off('close', onClientClose);
    reply.send();
  }
}
