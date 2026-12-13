import { t } from '../i18n.ts';

export interface BrowserDpopPublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

interface StoredDpopKey {
  keyPair: CryptoKeyPair;
  publicJwk: BrowserDpopPublicJwk;
  thumbprint: string;
}

const DB_NAME = 'papilot-connect-dpop';
const STORE_NAME = 'keys';
const KEY_ID = 'primary';

let cachedKeyPromise: Promise<StoredDpopKey> | null = null;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function stringToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

function fallbackUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function requireSubtleCrypto(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error(t('Papilot Connect requires a secure HTTPS or localhost origin.'));
  }
  return crypto.subtle;
}

export function normalizeDpopHtu(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString();
}

export async function computeDpopThumbprint(jwk: BrowserDpopPublicJwk): Promise<string> {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  const digest = await requireSubtleCrypto().digest('SHA-256', new TextEncoder().encode(canonical));
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function computeAccessTokenHash(accessToken: string): Promise<string> {
  const digest = await requireSubtleCrypto().digest('SHA-256', new TextEncoder().encode(accessToken));
  return bytesToBase64Url(new Uint8Array(digest));
}

function openKeyDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readStoredKeyPair(): Promise<CryptoKeyPair | null> {
  const db = await openKeyDb();
  if (!db) return null;
  try {
    return await new Promise(resolve => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(KEY_ID);
      req.onsuccess = () => {
        const val = req.result as CryptoKeyPair | undefined;
        resolve(val && val.privateKey && val.publicKey ? val : null);
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

async function saveStoredKeyPair(pair: CryptoKeyPair): Promise<void> {
  const db = await openKeyDb();
  if (!db) return;
  try {
    await new Promise<void>(resolve => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(pair, KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Keep the generated keypair in memory if IndexedDB transactions are unavailable.
  } finally {
    db.close();
  }
}

async function loadOrCreateDpopKey(): Promise<StoredDpopKey> {
  const subtle = requireSubtleCrypto();
  let keyPair = await readStoredKeyPair();
  if (!keyPair) {
    keyPair = await subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify'],
    );
    await saveStoredKeyPair(keyPair);
  }
  const exported = await subtle.exportKey('jwk', keyPair.publicKey);
  if (exported.kty !== 'EC' || exported.crv !== 'P-256' || !exported.x || !exported.y) {
    throw new Error(t('Could not export browser DPoP public key.'));
  }
  const publicJwk: BrowserDpopPublicJwk = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y };
  const thumbprint = await computeDpopThumbprint(publicJwk);
  return { keyPair, publicJwk, thumbprint };
}

export function getDpopKey(): Promise<StoredDpopKey> {
  if (!cachedKeyPromise) {
    cachedKeyPromise = loadOrCreateDpopKey().catch(error => {
      cachedKeyPromise = null;
      throw error;
    });
  }
  return cachedKeyPromise;
}

export async function getDpopThumbprint(): Promise<string> {
  return (await getDpopKey()).thumbprint;
}

export async function createDpopProof(input: {
  method: string;
  url: string;
  accessToken?: string;
}): Promise<string> {
  const subtle = requireSubtleCrypto();
  const { keyPair, publicJwk } = await getDpopKey();
  const headerPart = stringToBase64Url(JSON.stringify({
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: publicJwk,
  }));
  const payload: Record<string, unknown> = {
    htm: input.method.toUpperCase(),
    htu: normalizeDpopHtu(input.url),
    jti: fallbackUuid(),
    iat: Math.floor(Date.now() / 1000),
    ...(input.accessToken ? { ath: await computeAccessTokenHash(input.accessToken) } : {}),
  };
  const payloadPart = stringToBase64Url(JSON.stringify(payload));
  const signingInput = `${headerPart}.${payloadPart}`;
  const sigBuffer = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;
}
