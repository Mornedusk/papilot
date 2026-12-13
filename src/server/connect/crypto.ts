import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RELAY_LINK_PROOF_TYP = 't3-env-link+jwt';
export const RELAY_MINT_REQUEST_TYP = 't3-cloud-mint+jwt';
export const RELAY_HEALTH_REQUEST_TYP = 't3-cloud-health+jwt';
export const RELAY_MINT_RESPONSE_TYP = 't3-env-mint+jwt';
export const RELAY_HEALTH_RESPONSE_TYP = 't3-env-health+jwt';
export const RELAY_MANAGED_TUNNEL_RECOVERY_TYP = 't3-env-managed-tunnel-recovery+jwt';

export const CLOUD_PROOF_MAX_LIFETIME_SECONDS = 5 * 60;
export const CLOUD_PROOF_CLOCK_SKEW_SECONDS = 60;
export const DPOP_MAX_CLOCK_SKEW_SECONDS = 300;

export interface EnvironmentIdentity {
  environmentId: string;
  privateKeyPem: string;
  publicKeyPem: string;
}

export interface DpopPublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

export type DpopVerificationFailureCode =
  | 'missing_proof'
  | 'malformed_proof'
  | 'key_mismatch'
  | 'method_mismatch'
  | 'url_mismatch'
  | 'access_token_hash_mismatch'
  | 'time_window'
  | 'invalid_signature'
  | 'invalid_proof';

export type DpopVerificationResult =
  | { ok: true; thumbprint: string; jti: string; iat: number }
  | { ok: false; code: DpopVerificationFailureCode; reason: string };

export function normalizeRelayIssuer(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

export function normalizePem(value: string): string {
  return value.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function b64urlEncode(data: Buffer | string): string {
  return (typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString('base64url');
}

function b64urlDecode(value: string): Buffer {
  return Buffer.from(value, 'base64url');
}

export function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export type ReadEnvironmentIdentityResult =
  | { status: 'missing' }
  | { status: 'invalid'; ioError?: string }
  | { status: 'valid'; identity: EnvironmentIdentity };

/** Reads the persisted Ed25519 environment identity without creating or modifying files on disk. */
export function readEnvironmentIdentity(dataDir: string): ReadEnvironmentIdentityResult {
  const filePath = path.join(dataDir, 'connect', 'identity.json');
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', ioError: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<EnvironmentIdentity>;
    if (typeof parsed.environmentId === 'string' && parsed.environmentId.trim() && typeof parsed.privateKeyPem === 'string' && typeof parsed.publicKeyPem === 'string') {
      createPrivateKey(normalizePem(parsed.privateKeyPem));
      createPublicKey(normalizePem(parsed.publicKeyPem));
      return {
        status: 'valid',
        identity: {
          environmentId: parsed.environmentId.trim(),
          privateKeyPem: normalizePem(parsed.privateKeyPem),
          publicKeyPem: normalizePem(parsed.publicKeyPem),
        },
      };
    }
  } catch {
    // Malformed JSON or invalid PEM material.
  }
  return { status: 'invalid' };
}

/** Generates and persists a fresh Ed25519 environment identity stored with 0600 permissions. */
export function createAndPersistEnvironmentIdentity(dataDir: string): EnvironmentIdentity {
  const dir = path.join(dataDir, 'connect');
  const filePath = path.join(dir, 'identity.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const identity: EnvironmentIdentity = {
    environmentId: `env_${randomUUID().replace(/-/g, '')}`,
    privateKeyPem: normalizePem(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    publicKeyPem: normalizePem(publicKey.export({ type: 'spki', format: 'pem' }).toString()),
  };
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort temporary file cleanup on failed write/rename.
      }
    }
  }
  return identity;
}

/** Loads or generates a persistent Ed25519 environment identity stored with 0600 permissions. */
export function loadOrCreateEnvironmentIdentity(
  dataDir: string,
  preRead?: ReadEnvironmentIdentityResult,
): EnvironmentIdentity {
  const existing = preRead ?? readEnvironmentIdentity(dataDir);
  if (existing.status === 'valid') return existing.identity;
  return createAndPersistEnvironmentIdentity(dataDir);
}

/** Signs an EdDSA (Ed25519) compact JWS compatible with T3 Relay's `verifyRelayJwt`. */
export function signRelayJwt(input: {
  privateKeyPem: string;
  typ: string;
  payload: Record<string, unknown>;
}): string {
  const key = createPrivateKey(normalizePem(input.privateKeyPem));
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Relay signing key must be Ed25519.');
  }
  const headerPart = b64urlEncode(JSON.stringify({ alg: 'EdDSA', typ: input.typ }));
  const payloadPart = b64urlEncode(JSON.stringify(input.payload));
  const signingInput = `${headerPart}.${payloadPart}`;
  const signature = cryptoSign(null, Buffer.from(signingInput, 'utf8'), key);
  return `${signingInput}.${b64urlEncode(signature)}`;
}

/** Decodes claims without verifying signature. Never authorize on the result alone. */
export function decodeRelayJwtUnverified(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const parsed = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Verifies an EdDSA (Ed25519) Relay JWT, checking typ, iss, aud, iat/exp bounds, and signature. */
export function verifyRelayJwt<T extends Record<string, unknown>>(input: {
  publicKeyPem: string;
  token: string;
  typ: string;
  issuer: string;
  audience: string;
  nowSeconds?: number;
  maxTokenAgeSeconds?: number;
  clockToleranceSeconds?: number;
}): { ok: true; claims: T } | { ok: false; reason: string } {
  const parts = input.token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, reason: 'malformed_jwt' };
  }
  try {
    const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8')) as Record<string, unknown>;
    if (header.alg !== 'EdDSA' || header.typ !== input.typ) {
      return { ok: false, reason: 'invalid_header' };
    }
    const key = createPublicKey(normalizePem(input.publicKeyPem));
    if (key.asymmetricKeyType !== 'ed25519') {
      return { ok: false, reason: 'invalid_key_type' };
    }
    const signingInput = `${parts[0]}.${parts[1]}`;
    const signature = b64urlDecode(parts[2]);
    if (!cryptoVerify(null, Buffer.from(signingInput, 'utf8'), key, signature)) {
      return { ok: false, reason: 'invalid_signature' };
    }
    const claims = JSON.parse(b64urlDecode(parts[1]).toString('utf8')) as Record<string, unknown>;
    if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) {
      return { ok: false, reason: 'invalid_payload' };
    }
    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    const skew = input.clockToleranceSeconds ?? CLOUD_PROOF_CLOCK_SKEW_SECONDS;
    const maxAge = input.maxTokenAgeSeconds ?? CLOUD_PROOF_MAX_LIFETIME_SECONDS;
    if (claims.iss !== input.issuer) return { ok: false, reason: 'issuer_mismatch' };
    if (claims.aud !== input.audience) return { ok: false, reason: 'audience_mismatch' };
    if (typeof claims.sub !== 'string' || !claims.sub.trim()) return { ok: false, reason: 'missing_sub' };
    if (typeof claims.jti !== 'string' || !claims.jti.trim()) return { ok: false, reason: 'missing_jti' };
    if (typeof claims.iat !== 'number' || !Number.isInteger(claims.iat)) return { ok: false, reason: 'invalid_iat' };
    if (typeof claims.exp !== 'number' || !Number.isInteger(claims.exp)) return { ok: false, reason: 'invalid_exp' };
    if (claims.exp <= now - skew) return { ok: false, reason: 'expired' };
    if (claims.iat > now + skew) return { ok: false, reason: 'issued_in_future' };
    if (now - claims.iat > maxAge + skew) return { ok: false, reason: 'token_too_old' };
    return { ok: true, claims: claims as T };
  } catch {
    return { ok: false, reason: 'verification_error' };
  }
}

export function hasBoundedCloudProofLifetime(input: { iat: number; exp: number; nowSeconds: number }): boolean {
  return (
    input.exp > input.iat &&
    input.exp - input.iat <= CLOUD_PROOF_MAX_LIFETIME_SECONDS &&
    input.iat <= input.nowSeconds + CLOUD_PROOF_CLOCK_SKEW_SECONDS
  );
}

export function normalizeDpopHtu(url: string): string | null {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.search = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function computeDpopJwkThumbprint(jwk: DpopPublicJwk): string {
  const canonical = stableStringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return sha256Base64Url(canonical);
}

export function computeDpopAccessTokenHash(accessToken: string): string {
  return sha256Base64Url(accessToken);
}

/** Verifies an RFC 9449 ES256 DPoP proof JWT using Node's native WebCrypto/node:crypto. */
export function verifyDpopProof(input: {
  proof: string | null | undefined;
  method: string;
  url: string;
  nowEpochSeconds?: number;
  expectedThumbprint?: string;
  expectedAccessToken?: string;
  maxAgeSeconds?: number;
}): DpopVerificationResult {
  if (!input.proof?.trim()) {
    return { ok: false, code: 'missing_proof', reason: 'Missing DPoP proof.' };
  }
  const parts = input.proof.trim().split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, code: 'malformed_proof', reason: 'Invalid DPoP compact JWT.' };
  }
  try {
    const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8')) as Record<string, unknown>;
    const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8')) as Record<string, unknown>;
    if (header.typ !== 'dpop+jwt' || header.alg !== 'ES256' || typeof header.jwk !== 'object' || header.jwk === null) {
      return { ok: false, code: 'malformed_proof', reason: 'Invalid DPoP JWT header.' };
    }
    const jwkRaw = header.jwk as Record<string, unknown>;
    if (jwkRaw.kty !== 'EC' || jwkRaw.crv !== 'P-256' || typeof jwkRaw.x !== 'string' || !jwkRaw.x || typeof jwkRaw.y !== 'string' || !jwkRaw.y || 'd' in jwkRaw) {
      return { ok: false, code: 'malformed_proof', reason: 'Invalid DPoP public JWK.' };
    }
    const jwk: DpopPublicJwk = { kty: 'EC', crv: 'P-256', x: jwkRaw.x, y: jwkRaw.y };
    if (typeof payload.htm !== 'string' || !payload.htm || typeof payload.htu !== 'string' || !payload.htu || typeof payload.jti !== 'string' || !payload.jti || typeof payload.iat !== 'number' || !Number.isInteger(payload.iat)) {
      return { ok: false, code: 'malformed_proof', reason: 'Invalid DPoP JWT payload.' };
    }
    const constantTimeEq = (left: string, right: string) => {
      const a = Buffer.from(left, 'utf8');
      const b = Buffer.from(right, 'utf8');
      return a.length === b.length && timingSafeEqual(a, b);
    };
    const thumbprint = computeDpopJwkThumbprint(jwk);
    if (input.expectedThumbprint && !constantTimeEq(thumbprint, input.expectedThumbprint)) {
      return { ok: false, code: 'key_mismatch', reason: 'DPoP key thumbprint mismatch.' };
    }
    if (payload.htm.toUpperCase() !== input.method.toUpperCase()) {
      return { ok: false, code: 'method_mismatch', reason: 'DPoP method mismatch.' };
    }
    const normalizedHtu = normalizeDpopHtu(input.url);
    if (!normalizedHtu || payload.htu !== normalizedHtu) {
      return { ok: false, code: 'url_mismatch', reason: 'DPoP URL mismatch.' };
    }
    if (input.expectedAccessToken) {
      const expectedAth = computeDpopAccessTokenHash(input.expectedAccessToken);
      if (typeof payload.ath !== 'string' || !constantTimeEq(payload.ath, expectedAth)) {
        return { ok: false, code: 'access_token_hash_mismatch', reason: 'DPoP access token hash mismatch.' };
      }
    }
    const publicKey = createPublicKey({ key: { ...jwk }, format: 'jwk' });
    const signature = b64urlDecode(parts[2]);
    if (signature.length !== 64) {
      return { ok: false, code: 'invalid_signature', reason: 'Invalid ES256 signature length.' };
    }
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const verified = cryptoVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
    if (!verified) {
      return { ok: false, code: 'invalid_signature', reason: 'Invalid DPoP signature.' };
    }
    const nowEpochSeconds = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    const maxAgeSeconds = input.maxAgeSeconds ?? DPOP_MAX_CLOCK_SKEW_SECONDS;
    if (Math.abs(nowEpochSeconds - payload.iat) > maxAgeSeconds) {
      return { ok: false, code: 'time_window', reason: 'DPoP proof is outside the allowed time window.' };
    }
    return { ok: true, thumbprint, jti: payload.jti, iat: payload.iat };
  } catch {
    return { ok: false, code: 'invalid_proof', reason: 'Invalid DPoP proof.' };
  }
}

/** Test/client helper to sign a P-256 ES256 DPoP proof JWT. */
export function signDpopProof(input: {
  privateKeyPem: string;
  publicJwk: DpopPublicJwk;
  method: string;
  url: string;
  jti?: string;
  iat?: number;
  accessToken?: string;
}): string {
  const htu = normalizeDpopHtu(input.url);
  if (!htu) throw new Error('Invalid DPoP htu URL.');
  const headerPart = b64urlEncode(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: input.publicJwk }));
  const payload: Record<string, unknown> = {
    htm: input.method.toUpperCase(),
    htu,
    jti: input.jti ?? randomUUID(),
    iat: input.iat ?? Math.floor(Date.now() / 1000),
    ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
  };
  const payloadPart = b64urlEncode(JSON.stringify(payload));
  const signingInput = `${headerPart}.${payloadPart}`;
  const privateKey = createPrivateKey(normalizePem(input.privateKeyPem));
  const signature = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64urlEncode(signature)}`;
}
