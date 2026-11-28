/**
 * Cloudflare Worker gateway for music.harbourandmain.com.
 * - Serves the static Vite SPA via Cloudflare Assets
 * - Enforces Cloudflare Access RS256 JWT authentication at the edge
 * - Serves private R2 audio with byte-range streaming & atomic D1 budget reservations
 * - Proxies /api/* and fallback /media/* to the private Song Studio backend over Cloudflare Tunnel
 */
export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  MEDIA_BUCKET?: {
    head(key: string): Promise<{ size: number } | null>;
    get(key: string, options?: { range?: { offset: number; length: number } }): Promise<{
      body: ReadableStream;
      size: number;
      httpMetadata?: { contentType?: string };
    } | null>;
  };
  MEDIA_BUDGET?: {
    prepare(sql: string): {
      bind(...values: (string | number | null)[]): { first<T>(): Promise<T | null> };
    };
  };
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  SONG_STUDIO_OWNER_EMAIL?: string;
  SONG_STUDIO_RUNTIME_MODE?: string;
  SONG_STUDIO_TUNNEL_ORIGIN?: string;
  SONG_STUDIO_API_TOKEN?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
}

const RESERVE_READ_SQL = `
  UPDATE song_studio_media_budget
  SET reserved_reads = reserved_reads + ?1,
      reserved_daily_ops = CASE WHEN reserved_day = date('now')
                           THEN reserved_daily_ops + ?1 ELSE ?1 END,
      reserved_day = date('now')
  WHERE id = 1 AND enabled = 1
    AND reserved_reads + ?1 <= max_reads
    AND CASE WHEN reserved_day = date('now')
        THEN reserved_daily_ops + ?1 ELSE ?1 END <= max_daily_ops
  RETURNING id
`;

let cachedJwks: { origin: string; expiresAt: number; keys: Map<string, CryptoKey> } | null = null;

function decodePart(part: string) {
  const padded = part.replaceAll('-', '+').replaceAll('_', '/');
  return JSON.parse(atob(padded));
}

async function verifyAccessJwt(token: string | null, env: Env): Promise<{ email: string; sub: string } | null> {
  if (!token || token.length > 16000 || !env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD || !env.SONG_STUDIO_OWNER_EMAIL) {
    return null;
  }
  try {
    const issuer = new URL(env.CF_ACCESS_TEAM_DOMAIN);
    if (issuer.protocol !== 'https:' || !issuer.hostname.endsWith('.cloudflareaccess.com') || issuer.pathname !== '/') {
      return null;
    }
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const header = decodePart(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;

    const now = Date.now();
    if (!cachedJwks || cachedJwks.origin !== issuer.origin || cachedJwks.expiresAt <= now) {
      const certs = await fetch(new URL('/cdn-cgi/access/certs', issuer.origin));
      if (!certs.ok) return null;
      const body = (await certs.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
      const map = new Map<string, CryptoKey>();
      for (const jwk of body.keys || []) {
        if (jwk.kid && jwk.kty === 'RSA') {
          const imported = await crypto.subtle.importKey(
            'jwk',
            jwk,
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['verify'],
          );
          map.set(jwk.kid, imported);
        }
      }
      cachedJwks = { origin: issuer.origin, expiresAt: now + 15 * 60_000, keys: map };
    }
    const key = cachedJwks.keys.get(header.kid);
    if (!key) return null;
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sigBin = atob(parts[2].replaceAll('-', '+').replaceAll('_', '/'));
    const sig = Uint8Array.from(sigBin, ch => ch.charCodeAt(0));
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed))) return null;

    const payload = decodePart(parts[1]);
    const nowSec = Math.floor(now / 1000);
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (
      payload.iss !== issuer.origin ||
      !aud.includes(env.CF_ACCESS_AUD) ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec - 30 ||
      typeof payload.email !== 'string' ||
      payload.email.toLowerCase() !== env.SONG_STUDIO_OWNER_EMAIL.toLowerCase()
    ) {
      return null;
    }
    return { email: payload.email.toLowerCase(), sub: String(payload.sub) };
  } catch {
    return null;
  }
}

function parseByteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  const offset = first ?? Math.max(0, size - (last ?? 0));
  const end = first === null || last === null ? size - 1 : Math.min(last, size - 1);
  return end >= offset ? { offset, length: end - offset + 1 } : null;
}

async function serveR2Media(request: Request, env: Env, relativePath: string): Promise<Response | null> {
  if (!env.MEDIA_BUCKET || !env.MEDIA_BUDGET || env.SONG_STUDIO_RUNTIME_MODE !== 'metered') return null;
  if (!/^storage\/(takes|exports)\/[\w./-]+\.(wav|mp3|json)$/.test(relativePath) || relativePath.includes('..')) {
    return new Response(JSON.stringify({ error: 'Audio not found.' }), { status: 404 });
  }
  const key = `song-studio/${relativePath}`;
  const rangeHeader = request.headers.get('range');
  const permit = await env.MEDIA_BUDGET.prepare(RESERVE_READ_SQL).bind(rangeHeader ? 2 : 1).first<{ id: number }>();
  if (permit?.id !== 1) {
    return new Response(JSON.stringify({ error: 'Private R2 media read budget reached.' }), { status: 429 });
  }
  const meta = rangeHeader ? await env.MEDIA_BUCKET.head(key) : null;
  if (rangeHeader && !meta) return null;
  const range = meta && rangeHeader ? parseByteRange(rangeHeader, meta.size) : null;
  if (meta && !range) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${meta.size}` } });
  }
  const stored = range ? await env.MEDIA_BUCKET.get(key, { range }) : await env.MEDIA_BUCKET.get(key);
  if (!stored) return null;
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Type': stored.httpMetadata?.contentType || 'audio/wav',
    'Content-Length': String(range?.length ?? stored.size),
  });
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${stored.size}`);
  return new Response(request.method === 'HEAD' ? null : stored.body, { status: range ? 206 : 200, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const identity = await verifyAccessJwt(request.headers.get('cf-access-jwt-assertion'), env);
    if (!identity) {
      return new Response(JSON.stringify({ error: 'Authentication required via Cloudflare Access.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    if (url.pathname.startsWith('/media/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const fromR2 = await serveR2Media(request, env, decodeURIComponent(url.pathname.slice('/media/'.length)));
      if (fromR2) return fromR2;
    }

    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/')) {
      if (!env.SONG_STUDIO_TUNNEL_ORIGIN) {
        return new Response(JSON.stringify({ error: 'Song Studio backend tunnel is not configured.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const upstream = new URL(url.pathname + url.search, env.SONG_STUDIO_TUNNEL_ORIGIN);
      const headers = new Headers(request.headers);
      if (env.SONG_STUDIO_API_TOKEN) headers.set('Authorization', `Bearer ${env.SONG_STUDIO_API_TOKEN}`);
      if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
        headers.set('CF-Access-Client-Id', env.CF_ACCESS_CLIENT_ID);
        headers.set('CF-Access-Client-Secret', env.CF_ACCESS_CLIENT_SECRET);
      }
      return fetch(new Request(upstream.toString(), {
        method: request.method,
        headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
        redirect: 'manual',
      }));
    }

    return env.ASSETS.fetch(request);
  },
};
