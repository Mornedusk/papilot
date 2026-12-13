import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { brotliDecompress, gunzip, inflate, inflateRaw } from 'node:zlib';
import { promisify } from 'node:util';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import { publicAddress, publicLookup } from '../paper-download.ts';
import { toolError } from './policy.ts';

export type WebpageFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchWebpageOptions {
  fetch?: WebpageFetch;
  signal?: AbortSignal;
  limit?: number;
  timeoutMs?: number;
}

export interface WebpageResult {
  url: URL;
  contentType: string;
  body: string;
}

export const WEBPAGE_LIMIT = 4 * 1024 * 1024;
export const WEBPAGE_MAX_REDIRECTS = 5;
const WEBPAGE_TIMEOUT = 30_000;
const USER_AGENT = 'Papilot (https://papilot.ai)';
const ACCEPT = 'text/html,text/plain;q=0.9,*/*;q=0.5';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const INVALID_URL = 'Use a public HTTP or HTTPS URL without a username or password.';
const TOO_LARGE = 'The webpage response is too large to read.';
const TOO_MANY_REDIRECTS = 'The webpage redirected too many times.';

const gunzipAsync = promisify(gunzip);
const inflateAsync = promisify(inflate);
const inflateRawAsync = promisify(inflateRaw);
const brotliAsync = promisify(brotliDecompress);

/** Validates that a URL targets a public HTTP or HTTPS webpage without credentials or local/private hosts. */
export function webpageAddress(value: string | URL): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw toolError(INVALID_URL); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw toolError(INVALID_URL);
  if (url.username || url.password || url.port === '0') throw toolError(INVALID_URL);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const bare = host.replace(/\.+$/, '');
  if (!bare) throw toolError(INVALID_URL);
  if (isIP(host)) {
    if (!publicAddress(host)) throw toolError(INVALID_URL);
    return url;
  }
  if (isIP(bare)) throw toolError(INVALID_URL);
  if (bare === 'localhost' || /\.(?:localhost|local|internal)$/.test(bare) || !bare.includes('.')) {
    throw toolError(INVALID_URL);
  }
  return url;
}

/** Strips HTML markup and decodes common entities into readable plain text. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n');
}

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(', ') : value || '';
}

function assertReadableContentType(contentType: string) {
  if (!/text|json|xml/i.test(contentType)) {
    throw toolError(`The page is ${contentType || 'not text'}; only text pages can be read.`);
  }
}

function assertContentLength(raw: string | null | undefined, limit: number) {
  if (!raw) return;
  for (const part of raw.split(',')) {
    const declared = Number(part.trim());
    if (Number.isFinite(declared) && declared > limit) throw toolError(TOO_LARGE);
  }
}

function resolveRedirect(location: string, current: URL): URL {
  let next: URL;
  try { next = new URL(location, current); } catch { throw toolError(INVALID_URL); }
  return webpageAddress(next);
}

function normalizeLookupError(error: unknown): never {
  if (error instanceof Error && /public HTTPS link/i.test(error.message)) {
    throw toolError(INVALID_URL);
  }
  throw error;
}

function requestSignal(signal?: AbortSignal, timeoutMs = WEBPAGE_TIMEOUT) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal!.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new DOMException('The request timed out.', 'TimeoutError')), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function resolvePublicAddress(hostname: string, signal: AbortSignal): Promise<string> {
  if (isIP(hostname)) {
    if (!publicAddress(hostname)) throw toolError(INVALID_URL);
    return hostname;
  }
  signal.throwIfAborted();
  try {
    return await new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      publicLookup(hostname, { all: true }, (error, addresses) => {
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(addresses[0].address);
      });
    });
  } catch (error) {
    normalizeLookupError(error);
  }
}

function parseProxy(proxy: string): URL {
  let parsed: URL;
  try { parsed = new URL(proxy); } catch { throw toolError('Reading webpages requires a valid HTTP or HTTPS proxy. Check the configured proxy.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw toolError('Reading webpages requires an HTTP or HTTPS proxy. Check the configured proxy.');
  }
  return parsed;
}

const safeDecode = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };

async function decompressBody(data: Buffer, header: string | string[] | undefined, limit: number): Promise<Buffer> {
  const encoding = (Array.isArray(header) ? header.join(',') : header || '').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return data;
  if (encoding !== 'gzip' && encoding !== 'x-gzip' && encoding !== 'deflate' && encoding !== 'br') {
    throw toolError(`The webpage returned an unsupported encoding (${encoding}).`);
  }
  if (!data.length) return data;
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return await gunzipAsync(data, { maxOutputLength: limit });
    if (encoding === 'br') return await brotliAsync(data, { maxOutputLength: limit });
    try {
      return await inflateAsync(data, { maxOutputLength: limit });
    } catch (error: any) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw error;
      return await inflateRawAsync(data, { maxOutputLength: limit });
    }
  } catch (error: any) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw toolError(TOO_LARGE);
    throw toolError('The webpage response could not be decompressed.');
  }
}

async function readResponseText(response: Response, limit: number, signal: AbortSignal): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value?.byteLength) continue;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw toolError(TOO_LARGE);
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks, size));
}

async function fetchViaInjected(initial: URL, fetcher: WebpageFetch, limit: number, signal: AbortSignal): Promise<WebpageResult> {
  let url = webpageAddress(initial);
  for (let hop = 0; hop <= WEBPAGE_MAX_REDIRECTS; hop++) {
    url = webpageAddress(url);
    signal.throwIfAborted();
    const response = await fetcher(url.href, {
      headers: { 'User-Agent': USER_AGENT, Accept: ACCEPT },
      redirect: 'manual',
      signal,
    });
    const location = response.headers.get('location');
    if (REDIRECT_STATUSES.has(response.status) && location) {
      await response.body?.cancel().catch(() => {});
      const next = resolveRedirect(location, url);
      if (hop === WEBPAGE_MAX_REDIRECTS) throw toolError(TOO_MANY_REDIRECTS);
      url = next;
      continue;
    }
    try {
      if (response.url) webpageAddress(response.url);
      if (!response.ok) throw toolError(`${url.hostname} answered ${response.status}.`);
      const contentType = response.headers.get('content-type') || '';
      assertReadableContentType(contentType);
      assertContentLength(response.headers.get('content-length'), limit);
      const body = await readResponseText(response, limit, signal);
      return { url, contentType, body };
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
  }
  throw toolError(TOO_MANY_REDIRECTS);
}

async function fetchViaNode(initial: URL, limit: number, signal: AbortSignal): Promise<WebpageResult> {
  let url = webpageAddress(initial);
  const baseHeaders: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: ACCEPT,
    'Accept-Encoding': 'gzip, deflate, br',
  };
  for (let hop = 0; hop <= WEBPAGE_MAX_REDIRECTS; hop++) {
    url = webpageAddress(url);
    signal.throwIfAborted();
    const proxy = getProxyForUrl(url.href);
    let agent: HttpsProxyAgent<string> | undefined;
    let req: http.ClientRequest | undefined;
    let response: http.IncomingMessage | undefined;
    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
      response?.destroy(reason);
      req?.destroy?.(reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (proxy) {
        const proxyUrl = parseProxy(proxy);
        const hostname = url.hostname.replace(/^\[|\]$/g, '');
        const address = await resolvePublicAddress(hostname, signal);
        if (url.protocol === 'https:') {
          agent = new HttpsProxyAgent(proxy, { signal });
          const destination: Pick<https.RequestOptions, 'hostname' | 'port' | 'servername' | 'checkServerIdentity'> = {
            hostname: address,
            port: url.port ? Number(url.port) : 443,
            servername: isIP(hostname) ? '' : hostname,
            checkServerIdentity: (_name: string, cert: PeerCertificate) => checkServerIdentity(hostname, cert),
          };
          response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            req = https.request(url, { ...destination, method: 'GET', headers: { ...baseHeaders, Host: url.host }, signal, lookup: publicLookup, agent }, resolve);
            req.on('error', reject);
            req.end();
          });
        } else {
          const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '');
          const pinnedHost = isIP(address) === 6 ? `[${address}]` : address;
          const targetUri = `http://${pinnedHost}${url.port ? `:${url.port}` : ''}${url.pathname}${url.search}`;
          const proxyHeaders: Record<string, string> = { ...baseHeaders, Host: url.host };
          if (proxyUrl.username || proxyUrl.password) {
            proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${safeDecode(proxyUrl.username)}:${safeDecode(proxyUrl.password)}`).toString('base64')}`;
          }
          const proxyBase = {
            protocol: proxyUrl.protocol,
            hostname: proxyHost,
            port: proxyUrl.port ? Number(proxyUrl.port) : (proxyUrl.protocol === 'https:' ? 443 : 80),
            method: 'GET',
            path: targetUri,
            headers: proxyHeaders,
            signal,
            agent: false as const,
          };
          response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            req = proxyUrl.protocol === 'https:'
              ? https.request({ ...proxyBase, servername: isIP(proxyHost) ? '' : proxyHost, checkServerIdentity: (_name: string, cert: PeerCertificate) => checkServerIdentity(proxyHost, cert) }, resolve)
              : http.request(proxyBase, resolve);
            req.on('error', reject);
            req.end();
          });
        }
      } else {
        const transport = url.protocol === 'https:' ? https : http;
        response = await new Promise<http.IncomingMessage>((resolve, reject) => {
          req = transport.request(url, { method: 'GET', headers: baseHeaders, signal, lookup: publicLookup, agent: false }, resolve);
          req.on('error', reject);
          req.end();
        });
      }

      const status = response.statusCode ?? 0;
      const location = Array.isArray(response.headers.location) ? response.headers.location[0] : response.headers.location;
      if (REDIRECT_STATUSES.has(status) && location) {
        const next = resolveRedirect(location, url);
        if (hop === WEBPAGE_MAX_REDIRECTS) throw toolError(TOO_MANY_REDIRECTS);
        url = next;
        continue;
      }
      if (status < 200 || status >= 300) throw toolError(`${url.hostname} answered ${status}.`);
      const contentType = headerValue(response.headers['content-type']);
      assertReadableContentType(contentType);
      assertContentLength(headerValue(response.headers['content-length']), limit);

      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        signal.throwIfAborted();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > limit) throw toolError(TOO_LARGE);
        chunks.push(buf);
      }
      signal.throwIfAborted();
      const raw = Buffer.concat(chunks, size);
      const data = await decompressBody(raw, response.headers['content-encoding'], limit);
      return { url, contentType, body: new TextDecoder('utf-8').decode(data) };
    } catch (error) {
      normalizeLookupError(error);
    } finally {
      signal.removeEventListener('abort', onAbort);
      response?.destroy();
      req?.destroy?.();
      agent?.destroy();
    }
  }
  throw toolError(TOO_MANY_REDIRECTS);
}

/** Fetches a public HTTP(S) text webpage with SSRF protection, manual redirect validation, and a strict byte cap. */
export async function fetchWebpage(initial: string | URL, options: FetchWebpageOptions = {}): Promise<WebpageResult> {
  const url = webpageAddress(initial);
  const limit = options.limit ?? WEBPAGE_LIMIT;
  const { signal, cleanup } = requestSignal(options.signal, options.timeoutMs ?? WEBPAGE_TIMEOUT);
  try {
    return options.fetch
      ? await fetchViaInjected(url, options.fetch, limit, signal)
      : await fetchViaNode(url, limit, signal);
  } finally {
    cleanup();
  }
}
