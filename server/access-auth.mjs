/**
 * Cryptographic Cloudflare Access JWT & API bearer verification using Node 24 built-in crypto.
 * Never trusts bare email headers when Access authentication is configured.
 */
import { createPublicKey, timingSafeEqual, verify } from 'node:crypto';

const jwksCache = new Map();
const JWKS_TTL_MS = 15 * 60 * 1000;

function decodeBase64UrlJson(segment) {
  const text = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(text);
}

async function getCertKeys(origin) {
  const now = Date.now();
  const cached = jwksCache.get(origin);
  if (cached && cached.expiresAt > now) return cached.keys;
  const response = await fetch(new URL('/cdn-cgi/access/certs', origin), {
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Could not fetch Cloudflare Access signing keys.');
  const payload = await response.json();
  const keys = new Map();
  for (const jwk of payload.keys || []) {
    if (jwk?.kid && jwk.kty === 'RSA') {
      keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
    }
  }
  jwksCache.set(origin, { keys, expiresAt: now + JWKS_TTL_MS });
  return keys;
}

export function authConfigured(env = process.env) {
  return Boolean(
    (env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD && (env.SONG_STUDIO_OWNER_EMAIL || env.SONG_STUDIO_ALLOWED_EMAILS)) ||
    env.SONG_STUDIO_API_TOKEN ||
    env.SONG_STUDIO_AUTH_REQUIRED === '1',
  );
}

function allowedEmails(env) {
  const list = [
    env.SONG_STUDIO_OWNER_EMAIL || '',
    ...(env.SONG_STUDIO_ALLOWED_EMAILS || '').split(','),
  ]
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  return new Set(list);
}

function safeBearerMatch(headerValue, expectedToken) {
  if (!expectedToken || typeof headerValue !== 'string' || !headerValue.startsWith('Bearer ')) return false;
  const actual = Buffer.from(headerValue.slice(7));
  const expected = Buffer.from(expectedToken);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function verifyAccessIdentity(token, env = process.env) {
  if (!token || typeof token !== 'string' || token.length > 16000) return null;
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return null;
  const allowed = allowedEmails(env);
  if (!allowed.size) return null;
  try {
    const issuer = new URL(env.CF_ACCESS_TEAM_DOMAIN);
    if (
      issuer.protocol !== 'https:' ||
      !issuer.hostname.endsWith('.cloudflareaccess.com') ||
      issuer.username ||
      issuer.password ||
      issuer.port ||
      issuer.search ||
      issuer.hash ||
      issuer.pathname !== '/'
    ) {
      return null;
    }
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const header = decodeBase64UrlJson(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
    const keys = await getCertKeys(issuer.origin);
    const key = keys.get(header.kid);
    if (!key) return null;
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const signature = Buffer.from(parts[2], 'base64url');
    if (!verify('RSA-SHA256', signed, key, signature)) return null;

    const payload = decodeBase64UrlJson(parts[1]);
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.iss !== issuer.origin) return null;
    const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audList.includes(env.CF_ACCESS_AUD)) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) return null;
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) return null;
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    if (!email || !allowed.has(email) || typeof payload.sub !== 'string') return null;
    return { userId: 'access:' + payload.sub, email };
  } catch {
    return null;
  }
}

export async function authorizeRequest(req, env = process.env) {
  if (!authConfigured(env)) return { ok: true, mode: 'local', identity: null };
  if (safeBearerMatch(req.headers.authorization, env.SONG_STUDIO_API_TOKEN)) {
    return { ok: true, mode: 'token', identity: { userId: 'token:api', email: null } };
  }
  const cfJwt = req.headers['cf-access-jwt-assertion'];
  const token = Array.isArray(cfJwt) ? cfJwt[0] : cfJwt;
  const identity = await verifyAccessIdentity(token, env);
  if (identity) return { ok: true, mode: 'cloudflare-access', identity };
  return { ok: false, mode: 'denied', identity: null };
}
