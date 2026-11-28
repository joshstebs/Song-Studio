/**
 * Zero-dependency Cloudflare R2 object storage client (S3 Signature V4 over Node 24 fetch).
 * Mirrors generated audio, stems, exports, and uploads to private R2 storage when configured,
 * and restores missing local files lazily across ephemeral backend restarts.
 */
import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { atomic } from './audio.mjs';

const SAFE_KEY = /^[a-z0-9:_-]+(?:\/[a-z0-9._-]+)+$/i;
const MAX_OBJECT_BYTES = 128 * 1024 ** 2;

const mimeByExt = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.json': 'application/json',
  '.zip': 'application/zip',
};

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function amzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { dateStamp: iso.slice(0, 8), amzDateTime: iso };
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

export function r2Config(env = process.env) {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const bucket = env.R2_BUCKET_NAME?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return null;
  const endpoint = (env.R2_ENDPOINT?.trim() || `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  const prefix = (env.R2_KEY_PREFIX?.trim() || 'song-studio').replace(/^\/+|\/+$/g, '');
  const maxBytes = Number(env.R2_MAX_BYTES || String(20 * 1024 ** 3));
  return {
    accountId,
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint,
    prefix,
    maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 20 * 1024 ** 3,
  };
}

export function r2Status(env = process.env) {
  const cfg = r2Config(env);
  return cfg
    ? { configured: true, bucket: cfg.bucket, prefix: cfg.prefix, maxGiB: Math.round((cfg.maxBytes / 2 ** 30) * 10) / 10 }
    : { configured: false, bucket: null, prefix: null, maxGiB: null };
}

function objectKey(cfg, relativePath) {
  const normalized = String(relativePath).replaceAll('\\', '/').replace(/^\/+/, '');
  const full = `${cfg.prefix}/${normalized}`;
  if (!SAFE_KEY.test(full) || full.includes('..')) throw new Error('Invalid R2 storage key.');
  return full;
}

function signedRequest(cfg, method, key, payloadHash, extraHeaders = {}) {
  const { dateStamp, amzDateTime } = amzDate();
  const url = new URL(`${cfg.endpoint}/${encodeRfc3986(cfg.bucket)}/${key.split('/').map(encodeRfc3986).join('/')}`);
  const headers = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDateTime,
    ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])),
  };
  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map(k => `${k}:${String(headers[k]).trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [method, url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDateTime, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + cfg.secretAccessKey, dateStamp), 'auto'), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const fetchHeaders = { ...headers, authorization };
  delete fetchHeaders.host;
  return { url: url.toString(), headers: fetchHeaders };
}

let uploadedSessionBytes = 0;

export async function syncFileToR2(relativePath, localPath, env = process.env) {
  const cfg = r2Config(env);
  if (!cfg) return false;
  const info = await stat(localPath);
  if (info.size <= 0 || info.size > MAX_OBJECT_BYTES) throw new Error('Audio file exceeds private R2 object limit.');
  if (uploadedSessionBytes + info.size > cfg.maxBytes) {
    throw new Error('Private R2 session write budget reached.');
  }
  const body = await readFile(localPath);
  const key = objectKey(cfg, relativePath);
  const contentType = mimeByExt[extname(localPath).toLowerCase()] || 'application/octet-stream';
  const signed = signedRequest(cfg, 'PUT', key, sha256Hex(body), {
    'content-type': contentType,
    'content-length': String(body.byteLength),
  });
  const response = await fetch(signed.url, {
    method: 'PUT',
    headers: signed.headers,
    body,
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    throw new Error(`R2 upload failed with HTTP ${response.status}.`);
  }
  uploadedSessionBytes += body.byteLength;
  return true;
}

export async function restoreFileFromR2(relativePath, localPath, env = process.env) {
  if (existsSync(localPath)) return true;
  const cfg = r2Config(env);
  if (!cfg) return false;
  const key = objectKey(cfg, relativePath);
  const signed = signedRequest(cfg, 'GET', key, 'UNSIGNED-PAYLOAD');
  const response = await fetch(signed.url, {
    method: 'GET',
    headers: signed.headers,
    signal: AbortSignal.timeout(60000),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`R2 download failed with HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  await mkdir(dirname(localPath), { recursive: true });
  await atomic(localPath, temporary => writeFile(temporary, bytes));
  return true;
}
