/**
 * GPU Infrastructure & Spend Controls adapted from JoshBox (lib/instance-controls.mts & lib/cloud-gpu.ts).
 * Supports Local GPU, Vast.ai, and Google Cloud Compute Engine with:
 * - Fixed-target env-configured instance IDs (never arbitrary user-supplied targets)
 * - Mandatory GCP recurring Compute Engine STOP runtime guard
 * - Session & daily USD spend limits + per-song cost estimation
 * - Automatic idle GPU shutdown timer when no jobs are active
 */
import { HttpError } from './validation.mjs';

const b64url = bytes => Buffer.from(bytes).toString('base64url');

export function managedProvider(value) {
  if (value === 'gcp' || value === 'vast') return value;
  throw new HttpError(400, 'Select Google Cloud or Vast.ai.');
}

export function instanceAction(value) {
  if (value === 'start' || value === 'stop') return value;
  throw new HttpError(400, 'Only start and stop are supported.');
}

export function gcpInstanceUrl(project, zone, name) {
  if (
    !/^[a-z][a-z0-9-]{3,61}[a-z0-9]$/.test(project) ||
    !/^[a-z]+-[a-z]+[0-9]-[a-z]$/.test(zone) ||
    !/^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(name)
  ) {
    throw new RangeError('GCP instance configuration is invalid.');
  }
  return `https://compute.googleapis.com/compute/v1/projects/${project}/zones/${zone}/instances/${name}`;
}

export function vastInstanceUrl(id) {
  if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new RangeError('Vast instance ID is invalid.');
  return `https://cloud.vast.ai/api/v0/instances/${id}/`;
}

export function actionAllowed(provider, action, status) {
  const s = String(status || '').toLowerCase();
  return provider === 'gcp'
    ? action === 'start' ? s === 'terminated' : s === 'running'
    : action === 'start' ? s === 'stopped' : s === 'running';
}

export function runtimeState(startedAt, nowMs, maxRuntimeMinutes) {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(start) || !(maxRuntimeMinutes > 0)) {
    return { startedAt: null, autoStopAt: null, overdue: false, elapsedMinutes: 0 };
  }
  const autoStopAt = start + maxRuntimeMinutes * 60_000;
  return {
    startedAt: new Date(start).toISOString(),
    autoStopAt: new Date(autoStopAt).toISOString(),
    overdue: nowMs > autoStopAt,
    elapsedMinutes: Math.max(0, Math.round((nowMs - start) / 60_000)),
  };
}

export function estimatedCostUsd(startedAt, nowMs, hourlyUsd) {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(hourlyUsd) || hourlyUsd < 0) return 0;
  return Math.round(((nowMs - start) / 3_600_000) * hourlyUsd * 100 + 1e-9) / 100;
}

export function gcpRuntimeGuard(instance, maxMinutes) {
  const scheduling = instance?.scheduling;
  const raw = scheduling?.maxRunDuration?.seconds;
  const seconds = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : NaN;
  const nanos = scheduling?.maxRunDuration?.nanos ?? 0;
  const configured =
    scheduling?.instanceTerminationAction === 'STOP' &&
    Number.isSafeInteger(seconds) &&
    seconds >= 30 &&
    typeof nanos === 'number' &&
    Number.isInteger(nanos) &&
    nanos >= 0 &&
    nanos < 1e9 &&
    seconds + nanos / 1e9 <= maxMinutes * 60;
  const rawDeadline = instance?.resourceStatus?.terminationTimestamp;
  const deadline = typeof rawDeadline === 'string' ? Date.parse(rawDeadline) : NaN;
  return {
    configured,
    deadline: instance?.status === 'RUNNING' && Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
  };
}

export function budgetSettings(env = process.env) {
  const maxRuntimeMinutes = Number(env.GCP_MAX_RUNTIME_MINUTES || '90');
  const gcpHourlyUsd = Number(env.GCP_HOURLY_USD || '0.75');
  const defaultHourlyUsd = Number(env.GPU_HOURLY_USD || '0.35');
  const maxSessionUsd = env.GPU_MAX_SESSION_USD ? Number(env.GPU_MAX_SESSION_USD) : null;
  const dailyBudgetUsd = env.GPU_DAILY_BUDGET_USD ? Number(env.GPU_DAILY_BUDGET_USD) : null;
  const idleShutdownMinutes = env.GPU_IDLE_SHUTDOWN_MINUTES ? Number(env.GPU_IDLE_SHUTDOWN_MINUTES) : 0;
  return {
    maxRuntimeMinutes: Number.isFinite(maxRuntimeMinutes) && maxRuntimeMinutes > 0 ? maxRuntimeMinutes : 90,
    gcpHourlyUsd: Number.isFinite(gcpHourlyUsd) && gcpHourlyUsd >= 0 ? gcpHourlyUsd : 0.75,
    defaultHourlyUsd: Number.isFinite(defaultHourlyUsd) && defaultHourlyUsd >= 0 ? defaultHourlyUsd : 0.35,
    maxSessionUsd: Number.isFinite(maxSessionUsd) && maxSessionUsd > 0 ? maxSessionUsd : null,
    dailyBudgetUsd: Number.isFinite(dailyBudgetUsd) && dailyBudgetUsd > 0 ? dailyBudgetUsd : null,
    idleShutdownMinutes: Number.isFinite(idleShutdownMinutes) && idleShutdownMinutes > 0 ? idleShutdownMinutes : 0,
  };
}

/**
 * Estimate GPU inference seconds & USD cost for a song generation request.
 * Calibrated from verified Tesla T4 / L4 ACE-Step 1.5 benchmarks (~1.1s per 1s audio at 50 steps in fp32 on T4, ~0.35s on L4 bf16).
 */
export function estimateSongCost({ duration = 30, count = 2, quality = 'balanced', op = 'generate', hourlyUsd = null }, env = process.env) {
  const cfg = budgetSettings(env);
  const rate = hourlyUsd ?? cfg.defaultHourlyUsd;
  const stepScale = quality === 'fast' ? 0.56 : quality === 'quality' ? 1.6 : 1.0;
  const opMultiplier = op === 'separate' ? 2.4 : op === 'lego' ? 3.2 : 1.0;
  const baseSecondsPerAudioSec = 1.12;
  const estimatedSeconds = Math.max(8, Math.round(duration * count * baseSecondsPerAudioSec * stepScale * opMultiplier));
  const usd = Math.round((estimatedSeconds / 3600) * rate * 10000) / 10000;
  return { estimatedSeconds, hourlyUsd: rate, estimatedUsd: usd };
}

function gcpEnv(env = process.env) {
  if (!env.GCP_INSTANCE_PROJECT || !env.GCP_INSTANCE_ZONE || !env.GCP_INSTANCE_NAME) return null;
  return {
    project: env.GCP_INSTANCE_PROJECT.trim(),
    zone: env.GCP_INSTANCE_ZONE.trim(),
    name: env.GCP_INSTANCE_NAME.trim(),
    json: env.GCP_SERVICE_ACCOUNT_JSON || null,
  };
}

function vastEnv(env = process.env) {
  if (!env.VAST_API_KEY || !env.VAST_INSTANCE_ID) return null;
  return { key: env.VAST_API_KEY.trim(), id: env.VAST_INSTANCE_ID.trim() };
}

async function gcpAccessToken(serviceAccountJson, expectedProject) {
  if (!serviceAccountJson) throw new HttpError(503, 'Google Cloud instance control needs GCP_SERVICE_ACCOUNT_JSON.');
  let account;
  try { account = JSON.parse(serviceAccountJson); }
  catch { throw new HttpError(503, 'Google Cloud service account JSON is invalid.'); }
  if (account.type !== 'service_account' || !account.client_email || !account.private_key) {
    throw new HttpError(503, 'Google Cloud needs a service account credential.');
  }
  if (account.project_id && expectedProject && account.project_id !== expectedProject) {
    throw new HttpError(503, 'Service account belongs to a different Google Cloud project than the configured instance.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/compute',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 900,
  }));
  const pemBody = account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const pkcs8 = Buffer.from(pemBody, 'base64');
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${payload}`)));
  const assertion = `${header}.${payload}.${b64url(sig)}`;
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new HttpError(502, 'Google Cloud OAuth refused the service account.');
  const data = await response.json();
  if (!data.access_token) throw new HttpError(502, 'Google Cloud returned no access token.');
  return data.access_token;
}

async function providerFetch(url, init, provider) {
  try {
    return await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const label = provider === 'vast' ? 'Vast.ai' : 'Google Cloud';
    throw new HttpError(timeout ? 504 : 502, `${label} did not respond in time.`);
  }
}

async function checkedJson(response, provider) {
  if (!response.ok) {
    const label = provider === 'vast' ? 'Vast.ai API' : 'Google Cloud API';
    throw new HttpError(502, `${label} returned HTTP ${response.status}.`);
  }
  return response.json();
}

async function gcpRequest(action, env = process.env) {
  const c = gcpEnv(env);
  if (!c) throw new HttpError(503, 'Google Cloud instance control is not configured.');
  let base;
  try { base = gcpInstanceUrl(c.project, c.zone, c.name); }
  catch { throw new HttpError(503, 'Google Cloud instance target is invalid.'); }
  const token = await gcpAccessToken(c.json, c.project);
  const response = await providerFetch(base + (action ? '/' + action : ''), {
    method: action ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token },
  }, 'gcp');
  return checkedJson(response, 'gcp');
}

async function vastRequest(action, env = process.env) {
  const c = vastEnv(env);
  if (!c) throw new HttpError(503, 'Vast.ai instance control is not configured.');
  let url;
  try { url = vastInstanceUrl(c.id); }
  catch { throw new HttpError(503, 'Vast.ai instance target is invalid.'); }
  const response = await providerFetch(url, {
    method: action ? 'PUT' : 'GET',
    headers: { Authorization: 'Bearer ' + c.key, ...(action ? { 'Content-Type': 'application/json' } : {}) },
    ...(action ? { body: JSON.stringify({ state: action === 'start' ? 'running' : 'stopped' }) } : {}),
  }, 'vast');
  const result = await checkedJson(response, 'vast');
  if (action && result.success === false) throw new HttpError(409, 'Vast.ai refused the operation.');
  return result;
}

export async function providerStatus(provider, env = process.env) {
  const limits = budgetSettings(env);
  if (provider === 'gcp') {
    const cfg = gcpEnv(env);
    if (!cfg || !cfg.json) return { provider: 'gcp', configured: false, name: 'Google Cloud GPU', status: 'unconfigured', hourlyUsd: null };
    const result = await gcpRequest(undefined, env);
    const status = String(result.status || 'unknown');
    const startedAt = typeof result.lastStartTimestamp === 'string' ? result.lastStartTimestamp : null;
    const runtime = runtimeState(startedAt, Date.now(), limits.maxRuntimeMinutes);
    const guard = gcpRuntimeGuard(result, limits.maxRuntimeMinutes);
    return {
      provider: 'gcp',
      configured: true,
      name: String(result.name || cfg.name),
      zone: cfg.zone,
      machineType: result.machineType ? String(result.machineType).split('/').pop() : undefined,
      status,
      hourlyUsd: limits.gcpHourlyUsd,
      startedAt: runtime.startedAt,
      autoStopAt: runtime.autoStopAt,
      elapsedMinutes: status === 'RUNNING' ? runtime.elapsedMinutes : 0,
      estimatedCostUsd: status === 'RUNNING' ? estimatedCostUsd(runtime.startedAt, Date.now(), limits.gcpHourlyUsd) : 0,
      runtimeGuard: guard,
      startBlockedReason: guard.configured ? undefined : `Configure a Compute Engine STOP limit <= ${limits.maxRuntimeMinutes} min before starting.`,
      canStart: guard.configured && actionAllowed('gcp', 'start', status),
      canStop: actionAllowed('gcp', 'stop', status),
    };
  }
  const cfg = vastEnv(env);
  if (!cfg) return { provider: 'vast', configured: false, name: 'Vast.ai GPU', status: 'unconfigured', hourlyUsd: null };
  const response = await vastRequest(undefined, env);
  const data = response.instances ?? response.instance ?? response;
  const instance = Array.isArray(data) ? data[0] : data;
  if (!instance || typeof instance !== 'object') throw new HttpError(502, 'Vast.ai returned no instance details.');
  const rate = Number(instance.dph_total);
  const hourlyUsd = Number.isFinite(rate) && rate >= 0 ? rate : limits.defaultHourlyUsd;
  const status = String(instance.actual_status || instance.status || 'unknown');
  const rawStart = Number(instance.start_date);
  const startedAt = Number.isFinite(rawStart) && rawStart > 0 ? new Date(rawStart * 1000).toISOString() : null;
  const runtime = runtimeState(startedAt, Date.now(), limits.maxRuntimeMinutes);
  const running = status.toLowerCase() === 'running';
  return {
    provider: 'vast',
    configured: true,
    name: String(instance.label || instance.gpu_name || 'Vast.ai GPU'),
    status,
    hourlyUsd,
    startedAt: runtime.startedAt,
    autoStopAt: runtime.autoStopAt,
    elapsedMinutes: running ? runtime.elapsedMinutes : 0,
    estimatedCostUsd: running ? estimatedCostUsd(runtime.startedAt, Date.now(), hourlyUsd) : 0,
    canStart: actionAllowed('vast', 'start', status),
    canStop: actionAllowed('vast', 'stop', status),
  };
}

let lastActivityAt = Date.now();
let idleTimer = null;

export function recordGpuActivity() {
  lastActivityAt = Date.now();
}

export function spendSummary(db, env = process.env) {
  const cfg = budgetSettings(env);
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const dailyRow = db.prepare("SELECT COALESCE(SUM(estimate), 0) AS total FROM usage WHERE engine='local-gpu' AND created >= ?").get(startOfDay.getTime());
  const totalRow = db.prepare("SELECT COALESCE(SUM(estimate), 0) AS total FROM usage WHERE engine='local-gpu'").get();
  const dailySpentUsd = Math.round(Number(dailyRow?.total || 0) * 10000) / 10000;
  const lifetimeSpentUsd = Math.round(Number(totalRow?.total || 0) * 10000) / 10000;
  return {
    dailySpentUsd,
    lifetimeSpentUsd,
    maxSessionUsd: cfg.maxSessionUsd,
    dailyBudgetUsd: cfg.dailyBudgetUsd,
    defaultHourlyUsd: cfg.defaultHourlyUsd,
    idleShutdownMinutes: cfg.idleShutdownMinutes,
    idleMinutes: Math.floor((Date.now() - lastActivityAt) / 60_000),
  };
}

export function assertGpuBudget(db, estimatedAdditionalUsd = 0, env = process.env) {
  const summary = spendSummary(db, env);
  if (summary.dailyBudgetUsd !== null && summary.dailySpentUsd + estimatedAdditionalUsd > summary.dailyBudgetUsd) {
    throw new HttpError(402, `Daily GPU spending limit ($${summary.dailyBudgetUsd.toFixed(2)}) reached.`);
  }
  if (summary.maxSessionUsd !== null && summary.lifetimeSpentUsd + estimatedAdditionalUsd > summary.maxSessionUsd) {
    throw new HttpError(402, `Configured GPU session spending limit ($${summary.maxSessionUsd.toFixed(2)}) reached.`);
  }
}

export async function changeGpuInstance(providerRaw, actionRaw, approveSpend, db, env = process.env) {
  const provider = managedProvider(providerRaw);
  const action = instanceAction(actionRaw);
  if (action === 'start') {
    if (!approveSpend) throw new HttpError(400, 'Confirm spend approval before starting a billed cloud GPU instance.');
    assertGpuBudget(db, 0.01, env);
  }
  const status = await providerStatus(provider, env);
  if (!status.configured) throw new HttpError(503, `${provider === 'gcp' ? 'Google Cloud' : 'Vast.ai'} instance controls are not configured.`);
  if (provider === 'gcp' && action === 'start' && status.startBlockedReason) {
    throw new HttpError(409, status.startBlockedReason);
  }
  if (!actionAllowed(provider, action, status.status)) {
    throw new HttpError(409, `Instance is currently ${status.status}. Refresh status before retrying.`);
  }
  if (provider === 'gcp') await gcpRequest(action, env);
  else await vastRequest(action, env);
  recordGpuActivity();
  return {
    provider,
    action,
    accepted: true,
    message: action === 'start'
      ? 'Instance start requested. Wait for the Cloudflare Tunnel / inference endpoint to report ready.'
      : 'Instance stop requested. Compute billing stops once terminated; disk storage may still bill.',
  };
}

export async function fullGpuOverview(db, env = process.env) {
  const [vast, gcp] = await Promise.all([
    providerStatus('vast', env).catch(error => ({ provider: 'vast', configured: Boolean(vastEnv(env)), name: 'Vast.ai GPU', status: 'error', error: error.message, hourlyUsd: null })),
    providerStatus('gcp', env).catch(error => ({ provider: 'gcp', configured: Boolean(gcpEnv(env)), name: 'Google Cloud GPU', status: 'error', error: error.message, hourlyUsd: null })),
  ]);
  return {
    providers: { vast, gcp },
    budget: spendSummary(db, env),
  };
}

export function startIdleGpuMonitor(hasActiveJobs, env = process.env) {
  const { idleShutdownMinutes } = budgetSettings(env);
  if (!idleShutdownMinutes || idleTimer) return;
  idleTimer = setInterval(async () => {
    try {
      if (hasActiveJobs()) {
        recordGpuActivity();
        return;
      }
      const idleMs = Date.now() - lastActivityAt;
      if (idleMs < idleShutdownMinutes * 60_000) return;
      for (const provider of ['vast', 'gcp']) {
        const status = await providerStatus(provider, env).catch(() => null);
        if (status?.configured && status.canStop) {
          if (provider === 'gcp') await gcpRequest('stop', env);
          else await vastRequest('stop', env);
          console.log(`Auto-stopped idle ${provider} GPU after ${idleShutdownMinutes} minutes of inactivity.`);
        }
      }
      recordGpuActivity();
    } catch (error) {
      console.error('Idle GPU monitor check failed:', error.message);
    }
  }, 60_000);
  idleTimer.unref?.();
}

export function stopIdleGpuMonitor() {
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
}
