import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomic, convert, edit, waveform } from './audio.mjs';
import { assertGpuBudget, budgetSettings, estimateSongCost, recordGpuActivity, startIdleGpuMonitor, stopIdleGpuMonitor } from './gpu-infra.mjs';
import { r2Status, restoreFileFromR2, syncFileToR2 } from './storage-r2.mjs';
import { addTake, canInterrupt, data, db, getJob, getTake, local, localEdits, now, tx } from './store.mjs';
import { HttpError } from './validation.mjs';

export const inferenceURL = process.env.INFERENCE_URL || 'http://127.0.0.1:7863';
export const cloudEnabled = Boolean(process.env.ELEVENLABS_API_KEY);
let busy = false;
let closing = false;

function inferenceHeaders(extra = {}) {
  const token = process.env.INFERENCE_TOKEN?.trim();
  const cfId = process.env.CF_ACCESS_CLIENT_ID?.trim();
  const cfSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(cfId && cfSecret ? { 'CF-Access-Client-Id': cfId, 'CF-Access-Client-Secret': cfSecret } : {}),
    ...extra,
  };
}

function isRemoteInference() {
  try {
    const parsed = new URL(inferenceURL);
    return !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) || process.env.INFERENCE_FORCE_HTTP === '1';
  } catch {
    return false;
  }
}

function setJob(id, state, result = null, error = null) {
  db.prepare('UPDATE jobs SET state=?, result=?, error=?, updated=? WHERE id=?')
    .run(state, result ? JSON.stringify(result) : null, error, now(), id);
}

const cancellationRequested = id => db.prepare("SELECT 1 FROM jobs WHERE id=? AND state='cancelling'").get(id);

function progress(id, phase, value = null) {
  const fraction = Number.isFinite(value) ? Math.max(0, Math.min(.99, value)) : null;
  db.prepare("UPDATE jobs SET phase=?,progress=? WHERE id=? AND state='running'").run(phase, fraction, id);
}

export function cancelJob(job) {
  if (job.state === 'queued') setJob(job.id, 'cancelled');
  else if (job.state === 'running' && canInterrupt(job)) setJob(job.id, 'cancelling');
  else if (!['cancelling', 'cancelled'].includes(job.state)) throw new HttpError(409, 'This job cannot be cancelled at its current stage.');
  return getJob(job.id);
}

export async function health() {
  let inference;
  try {
    const response = await fetch(new URL('/health', inferenceURL), {
      headers: inferenceHeaders(),
      signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) throw new Error('Inference is unavailable.');
    inference = await response.json();
  } catch {
    inference = { engine: process.env.ENGINE || 'ace-step', configured: false, device: 'unknown', selectedModel: null };
  }
  return { inference, elevenlabs: cloudEnabled, r2: r2Status(), remoteInference: isRemoteInference() };
}

async function inferenceRequest(path, options = {}) {
  const result = await fetch(new URL(path, inferenceURL), {
    signal: AbortSignal.timeout(15000),
    ...options,
    headers: inferenceHeaders(options.headers || {}),
  });
  const body = await result.json();
  if (!result.ok) throw new Error(body.error || 'The inference service rejected the job.');
  return body;
}

async function stageInputToInference(jobId, label, localFilePath) {
  if (!localFilePath) return null;
  const rel = relative(data, localFilePath);
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    await restoreFileFromR2(rel, localFilePath).catch(() => {});
  }
  if (!isRemoteInference()) return localFilePath;
  const bytes = await readFile(localFilePath);
  const uploaded = await inferenceRequest(`/inputs/${jobId}/${label}.wav`, {
    method: 'PUT',
    headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(bytes.byteLength) },
    body: bytes,
  });
  return uploaded.path;
}

async function downloadRemoteOutput(remoteUrlPath, targetPath) {
  const response = await fetch(new URL(remoteUrlPath, inferenceURL), {
    headers: inferenceHeaders(),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(`Failed to fetch generated audio from remote inference (${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  await atomic(targetPath, temporary => writeFile(temporary, bytes));
}

function hasLocalFile(candidatePath) {
  if (!candidatePath) return false;
  try {
    const rel = relative(data, candidatePath);
    if (rel.startsWith('..') || isAbsolute(rel)) return false;
    return existsSync(local(rel));
  } catch {
    return false;
  }
}

async function infer(job) {
  recordGpuActivity();
  progress(job.id, 'Connecting to inference');
  const payload = { ...job.options };
  if (payload.source) payload.source = await stageInputToInference(job.id, 'source', payload.source);
  if (payload.reference) payload.reference = await stageInputToInference(job.id, 'reference', payload.reference);
  if (payload.stems) {
    const stagedStems = {};
    for (const [stemName, stemPath] of Object.entries(payload.stems)) {
      stagedStems[stemName] = await stageInputToInference(job.id, `stem-${stemName}`, stemPath);
    }
    payload.stems = stagedStems;
  }

  let status;
  for (let attempt = 0; attempt < 12 && !status; attempt++) {
    try {
      status = await inferenceRequest('/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, id: job.id }),
      });
    } catch (error) {
      if (attempt === 11 || closing) throw new Error(`Local inference is unavailable: ${error.message}`);
      await sleep(750);
    }
  }
  const deadline = Date.now() + 6 * 60 * 60 * 1000;
  let cancellationSent = false;
  while (['queued', 'running', 'cancelling'].includes(status.state)) {
    recordGpuActivity();
    progress(job.id, status.phase || (status.state === 'queued' ? 'Waiting for inference' : 'Processing audio'), status.progress);
    if (closing) return null;
    if (Date.now() > deadline) throw new Error('Local inference exceeded the six-hour job limit.');
    const sendCancellation = !cancellationSent && cancellationRequested(job.id);
    const method = sendCancellation ? 'DELETE' : 'GET';
    if (!sendCancellation) await sleep(800);
    try {
      status = await inferenceRequest(`/jobs/${job.id}`, { method });
    } catch (error) {
      let reconnected = false;
      for (let attempt = 0; attempt < 25 && !closing; attempt++) {
        await sleep(1000);
        try {
          status = await inferenceRequest(`/jobs/${job.id}`, { method });
          reconnected = true;
          break;
        } catch { /* Inference may be restarting. */ }
      }
      if (closing) return null;
      if (!reconnected) throw new Error(`Lost contact with local inference: ${error.message}`);
    }
    if (sendCancellation) cancellationSent = true;
  }
  if (status.state === 'cancelled' || cancellationRequested(job.id)) return null;
  if (status.state !== 'done') throw new Error(status.error || 'Generation did not complete.');
  return status.result;
}

function cloudPlan(options) {
  if (options.instrumental) {
    return {
      prompt: [options.prompt, ...options.tags, options.key, options.bpm && `${options.bpm} BPM`].filter(Boolean).join(', '),
      music_length_ms: Math.round(options.duration * 1000),
      force_instrumental: true,
    };
  }
  const blocks = options.lyrics.split(/(?=^\[[^\n\]]+\])/m).filter(x => x.trim());
  const count = Math.max(blocks.length, Math.ceil(options.duration / 120));
  const duration = Math.round(options.duration * 1000);
  if (duration < count * 3000) throw new Error('ElevenLabs needs at least 3 seconds per lyric section.');
  const base = Math.floor(duration / count);
  const style = [options.prompt, ...options.tags, options.key, options.bpm && `${options.bpm} BPM`].filter(Boolean);
  const chunks = Array.from({ length: count }, (_, index) => {
    const raw = blocks[index] || '';
    const match = /^\[([^\n\]]+)\]\s*/.exec(raw);
    const lines = (match ? raw.slice(match[0].length) : raw).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return {
      section_name: match ? match[1].slice(0, 60) : `Part ${index + 1}`,
      positive_local_styles: style.slice(0, 8),
      negative_local_styles: [],
      duration_ms: index === count - 1 ? duration - base * (count - 1) : base,
      lines: lines.length ? lines : ['(Instrumental)'],
    };
  });
  return {
    composition_plan: {
      positive_global_styles: style.slice(0, 12),
      negative_global_styles: [],
      chunks,
    },
  };
}

async function cloud(job) {
  const options = job.options;
  const plan = cloudPlan(options);
  const rate = Number(process.env.ELEVENLABS_COST_PER_MINUTE);
  const estimate = Number.isFinite(rate) && rate >= 0 ? Math.round((options.duration / 60) * rate * 10000) / 10000 : null;
  const work = local(`storage/work/${job.id}`);
  await mkdir(work, { recursive: true });
  const takes = [];
  for (let index = 0; index < options.count; index++) {
    if (cancellationRequested(job.id)) break;
    progress(job.id, `Requesting ElevenLabs take ${index + 1} of ${options.count}`, index / options.count);
    db.prepare('INSERT OR REPLACE INTO usage VALUES (?,?,?,?,?,?,?)')
      .run(job.id, index, 'elevenlabs', 'requested', options.duration, estimate, now());
    const response = await fetch('https://api.elevenlabs.io/v1/music/compose?output_format=mp3_44100_192', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': process.env.ELEVENLABS_API_KEY },
      body: JSON.stringify({ model_id: 'music_v2_5', ...plan }),
      signal: AbortSignal.timeout(300000),
    });
    if (!response.ok) {
      db.prepare('UPDATE usage SET state=? WHERE job_id=? AND take_index=?').run('failed', job.id, index);
      const detail = (await response.text()).slice(0, 400);
      throw new Error(`ElevenLabs returned ${response.status}: ${detail}`);
    }
    const raw = `${work}/cloud-${index}.mp3`;
    const wav = `${work}/take-${index}.wav`;
    await pipeline(response.body, createWriteStream(raw));
    await convert(raw, wav);
    db.prepare('UPDATE usage SET state=? WHERE job_id=? AND take_index=?').run('received', job.id, index);
    takes.push({ audio: wav, stems: {}, seed: (options.seed + index) % 2147483648 });
  }
  return { model: 'music_v2_5', engine: 'elevenlabs', takes };
}

async function destructiveCopy(job) {
  const options = job.options;
  const parent = getTake(options.parent_id);
  const parentRel = parent.audio;
  await restoreFileFromR2(parentRel, local(parentRel)).catch(() => {});
  const work = local(`storage/work/${job.id}`);
  await mkdir(work, { recursive: true });
  const intervals = options.op === 'split'
    ? [{ start: 0, end: options.start }, { start: options.start, end: parent.duration }]
    : [options];
  const takes = [];
  for (const [index, range] of intervals.entries()) {
    const directory = `${work}/${index}`;
    await mkdir(directory, { recursive: true });
    const audio = `${directory}/mix.wav`;
    await edit(local(parent.audio), audio, options.op, range, parent.duration);
    const stems = {};
    for (const [name, path] of Object.entries(parent.stems)) {
      await restoreFileFromR2(path, local(path)).catch(() => {});
      const target = directory + '/' + name + '.wav';
      await edit(local(path), target, options.op, range, parent.duration);
      stems[name] = target;
    }
    takes.push({
      audio,
      stems,
      seed: parent.seed,
      timings: options.op === 'master' || options.op === 'fade' ? (parent.info.timings || []) : [],
    });
  }
  return { model: parent.model, takes, engine: parent.engine };
}

async function materializeOutputAudio(sourcePath, remoteOutputPath, targetPath) {
  if (hasLocalFile(sourcePath)) {
    return convert(local(relative(data, sourcePath)), targetPath);
  }
  if (remoteOutputPath) {
    const staging = targetPath + '.remote.wav';
    try {
      await downloadRemoteOutput(remoteOutputPath, staging);
      return await convert(staging, targetPath);
    } finally {
      await rm(staging, { force: true });
    }
  }
  throw new Error('Generated audio output could not be located.');
}

async function execute(job) {
  const opts = job.options;
  const localEdit = localEdits.includes(opts.op);
  if (!localEdit && opts.engine !== 'elevenlabs') {
    const est = estimateSongCost(opts);
    assertGpuBudget(db, est.estimatedUsd);
  }
  if (localEdit) progress(job.id, opts.op === 'master' ? 'Mastering audio' : 'Editing audio');
  const output = localEdit ? await destructiveCopy(job) : opts.engine === 'elevenlabs' ? await cloud(job) : await infer(job);
  if (!output || cancellationRequested(job.id)) return;
  progress(job.id, 'Saving audio', .99);
  if (opts.op === 'lyrics') {
    setJob(job.id, 'done', { lyrics: output.lyrics });
    return;
  }
  const result = [];
  const parent = opts.parent_id ? getTake(opts.parent_id) : null;
  const imported = parent?.info.imported === true && (localEdit || opts.op === 'separate');
  const hourlyRate = budgetSettings().defaultHourlyUsd;

  for (const [index, item] of output.takes.entries()) {
    if (cancellationRequested(job.id)) break;
    const id = `${job.id}-${index + 1}`;
    const root = `storage/takes/${id}`;
    const audio = `${root}/mix.wav`;
    const { duration } = await materializeOutputAudio(item.audio, item.remote_outputs?.audio, local(audio));
    await syncFileToR2(audio, local(audio)).catch(err => console.error('R2 sync warning:', err.message));
    const stems = {};
    for (const [name, path] of Object.entries(item.stems || {})) {
      if (!['drums', 'bass', 'vocals', 'other'].includes(name)) continue;
      stems[name] = `${root}/${name}.wav`;
      await materializeOutputAudio(path, item.remote_outputs?.stems?.[name], local(stems[name]));
      await syncFileToR2(stems[name], local(stems[name])).catch(err => console.error('R2 stem sync warning:', err.message));
    }
    const telemetry = item.telemetry ? { ...item.telemetry } : undefined;
    if (telemetry && typeof telemetry.generation_seconds === 'number' && telemetry.device === 'cuda') {
      const gpuCost = Math.round((telemetry.generation_seconds / 3600) * hourlyRate * 10000) / 10000;
      telemetry.estimated_gpu_cost_usd = gpuCost;
      db.prepare('INSERT OR REPLACE INTO usage VALUES (?,?,?,?,?,?,?)')
        .run(job.id, index, 'local-gpu', 'completed', telemetry.generation_seconds, gpuCost, now());
    }
    const { source, reference, lora, stems: inputStems, prior_timings, ...info } = opts;
    const suffixLabel = opts.op === 'split' ? 'Part' : 'Take';
    const takeName = output.takes.length > 1
      ? `${opts.name} · ${suffixLabel} ${index + 1}`
      : opts.op === 'master'
        ? `${opts.name} · Master (${opts.profile})`
        : opts.name;
    result.push({
      id,
      project_id: job.project_id,
      parent_id: opts.parent_id,
      name: takeName,
      kind: opts.op,
      engine: output.engine || (output.model === 'offline-score-v1' ? 'fixture' : opts.engine),
      model: output.model,
      seed: item.seed,
      info: {
        ...info,
        imported,
        ai_generated: output.model !== 'offline-score-v1' && !imported,
        preview: output.model === 'offline-score-v1' && !imported,
        timings: item.timings || [],
        ...(telemetry ? { telemetry } : {}),
      },
      duration,
      audio,
      stems,
      waveform: await waveform(local(audio)),
      timeline: opts.op === 'replace-stem' || opts.op === 'master' ? parent?.timeline : null,
    });
  }
  if (cancellationRequested(job.id)) return;
  if (!result.length) throw new Error('The engine returned zero takes.');
  tx(() => {
    for (const take of result) addTake(take);
    db.prepare('UPDATE projects SET active_take=? WHERE id=?').run(result[0].id, job.project_id);
    setJob(job.id, 'done', { take_ids: result.map(take => take.id) });
  });
  const work = local(`storage/work/${job.id}`);
  const inferenceWork = local(`inference/${job.id}`);
  await Promise.allSettled([
    rm(work, { recursive: true, force: true }),
    rm(inferenceWork, { recursive: true, force: true }),
    ...(isRemoteInference() ? [inferenceRequest(`/outputs/${job.id}`, { method: 'DELETE' })] : []),
  ]);
}

export function hasActiveJobs() {
  return Boolean(db.prepare("SELECT 1 FROM jobs WHERE state IN ('queued','running','cancelling') LIMIT 1").get());
}

export function startJobs() {
  const interrupted = db.prepare("SELECT id,options,state FROM jobs WHERE state IN ('running','cancelling')").all();
  for (const row of interrupted) {
    const options = JSON.parse(row.options);
    if (row.state === 'cancelling') {
      setJob(row.id, 'queued');
      db.prepare("UPDATE jobs SET phase='Resume cancellation' WHERE id=?").run(row.id);
    } else if (options.engine === 'elevenlabs') {
      setJob(row.id, 'failed', null, 'The server stopped during a paid job. Check the usage log before submitting another.');
    } else {
      setJob(row.id, 'queued');
    }
  }
  startIdleGpuMonitor(hasActiveJobs);
  queueMicrotask(processJobs);
}

export function wakeJobs() { queueMicrotask(processJobs); }
export function stopJobs() {
  closing = true;
  stopIdleGpuMonitor();
}

async function processJobs() {
  if (busy || closing) return;
  busy = true;
  try {
    while (!closing) {
      const row = db.prepare("SELECT id,phase FROM jobs WHERE state='queued' ORDER BY created LIMIT 1").get();
      if (!row) return;
      db.prepare('UPDATE jobs SET state=?, started=COALESCE(started,?), updated=?,phase=?,progress=NULL WHERE id=?')
        .run(row.phase === 'Resume cancellation' ? 'cancelling' : 'running', now(), now(), 'Starting job', row.id);
      try {
        await execute(getJob(row.id));
      } catch (error) {
        if (!closing && !cancellationRequested(row.id)) {
          const safe = String(error.message || error).replaceAll(process.env.ELEVENLABS_API_KEY || '\u0000', '[redacted]');
          setJob(row.id, 'failed', null, safe.slice(0, 1800));
          console.error('Job failed', row.id, safe);
        }
      } finally {
        if (!closing && cancellationRequested(row.id)) {
          setJob(row.id, 'cancelled');
          await Promise.allSettled(Array.from({ length: 4 }, (_, index) =>
            rm(local(`storage/takes/${row.id}-${index + 1}`), { recursive: true, force: true })));
        }
      }
    }
  } finally {
    busy = false;
  }
}
