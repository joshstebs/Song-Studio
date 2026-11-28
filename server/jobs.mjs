import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomic, convert, edit, waveform } from './audio.mjs';
import { HttpError } from './validation.mjs';
import { addTake, canInterrupt, localEdits, data, db, getJob, getTake, local, now, tx } from './store.mjs';

export const inferenceURL = process.env.INFERENCE_URL || 'http://127.0.0.1:7863';
export const cloudEnabled = Boolean(process.env.ELEVENLABS_API_KEY);
let busy = false;
let closing = false;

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
    const response = await fetch(new URL('/health', inferenceURL), { signal: AbortSignal.timeout(2500) });
    if (!response.ok) throw new Error('Inference is unavailable.');
    inference = await response.json();
  } catch {
    inference = { engine: process.env.ENGINE || 'ace-step', configured: false, device: 'unknown', selectedModel: null };
  }
  return { inference, elevenlabs: cloudEnabled };
}

async function inferenceRequest(path, options) {
  const result = await fetch(new URL(path, inferenceURL), { signal: AbortSignal.timeout(12000), ...options });
  const body = await result.json();
  if (!result.ok) throw new Error(body.error || 'The inference service rejected the job.');
  return body;
}

async function infer(job) {
  progress(job.id, 'Connecting to inference');
  let status;
  for (let attempt = 0; attempt < 12 && !status; attempt++) {
    try {
      status = await inferenceRequest('/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...job.options, id: job.id }),
      });
    } catch (error) {
      if (attempt === 11 || closing) throw new Error(`Local inference is unavailable: ${error.message}`);
      await sleep(750);
    }
  }
  const deadline = Date.now() + 6 * 60 * 60 * 1000;
  let cancellationSent = false;
  while (['queued', 'running', 'cancelling'].includes(status.state)) {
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
    return { prompt: [options.prompt, ...options.tags, options.key, options.bpm && `${options.bpm} BPM`].filter(Boolean).join(', '),
      music_length_ms: Math.round(options.duration * 1000), force_instrumental: true };
  }
  const blocks = options.lyrics.split(/(?=^\[[^\n\]]+\])/m).filter(x => x.trim());
  const count = Math.max(blocks.length, Math.ceil(options.duration / 120));
  const duration = Math.round(options.duration * 1000);
  if (duration < count * 3000) throw new Error('ElevenLabs needs at least three seconds per lyrics section.');
  while (blocks.length < count) blocks.push('[Instrumental]');
  const styles = [options.prompt, ...options.tags, options.key, options.bpm && `${options.bpm} BPM`, options.signature].filter(Boolean);
  return { composition_plan: { chunks: blocks.map((text, i) => ({
    text: text.trim(), positive_styles: styles,
    duration_ms: Math.floor(duration / count) + (i < duration % count ? 1 : 0),
  })) } };
}

async function cloud(job) {
  const options = job.options;
  const plan = cloudPlan(options);
  const cost = process.env.ELEVENLABS_COST_PER_MINUTE;
  const rate = cost ? +cost : NaN;
  const price = Number.isFinite(rate) && rate >= 0 ? rate * options.duration / 60 : null;
  const takes = [];
  for (let i = 0; i < options.count; i++) {
    if (closing) return null;
    progress(job.id, `Waiting for ElevenLabs · Take ${i + 1} of ${options.count}`, i / options.count);
    const seed = (options.seed + i) % 2147483648;
    const file = local(`storage/work/${job.id}/eleven-${i}.mp3`);
    db.prepare(`INSERT INTO usage VALUES (?,?,'elevenlabs','submitted',?,?,?)`).run(job.id, i, options.duration, price, now());
    try {
      const response = await fetch('https://api.elevenlabs.io/v1/music?output_format=mp3_48000_192', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'xi-api-key': process.env.ELEVENLABS_API_KEY },
        signal: AbortSignal.timeout(600000),
        body: JSON.stringify({ ...plan, model_id: 'music_v2_5', ...(options.instrumental ? {} : { seed }) }),
      });
      if (!response.ok) {
        const message = (await response.text()).slice(0, 500);
        throw new Error(`ElevenLabs (${response.status}): ${message}`);
      }
      await atomic(file, temporary => pipeline(response.body, createWriteStream(temporary)));
      db.prepare("UPDATE usage SET state='received' WHERE job_id=? AND take_index=?").run(job.id, i);
      takes.push({ audio: file, stems: {}, seed });
    } catch (error) {
      db.prepare("UPDATE usage SET state='failed-or-unknown' WHERE job_id=? AND take_index=?").run(job.id, i);
      throw error;
    }
  }
  return { model: 'music_v2_5', takes };
}

async function destructiveCopy(job) {
  const options = job.options;
  const parent = getTake(options.parent_id);
  const source = local(parent.audio);
  const segments = options.op === 'split'
    ? [{ start: 0, end: options.start }, { start: options.start, end: parent.duration }]
    : [options];
  const takes = [];
  for (const [index, range] of segments.entries()) {
    const directory = local(`storage/work/${job.id}/${index}`);
    await mkdir(directory, { recursive: true });
    const audio = directory + '/mix.wav';
    await edit(source, audio, options.op, range, parent.duration);
    const stems = {};
    for (const [name, path] of Object.entries(parent.stems)) {
      const target = directory + '/' + name + '.wav';
      await edit(local(path), target, options.op, range, parent.duration);
      stems[name] = target;
    }
    takes.push({ audio, stems, seed: parent.seed });
  }
  return { model: parent.model, takes, engine: parent.engine };
}

async function execute(job) {
  const opts = job.options;
  const localEdit = localEdits.includes(opts.op);
  if (localEdit) progress(job.id, 'Editing audio');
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
  for (const [index, item] of output.takes.entries()) {
    if (cancellationRequested(job.id)) break;
    const id = `${job.id}-${index + 1}`;
    const root = `storage/takes/${id}`;
    const audio = `${root}/mix.wav`;
    const { duration } = await convert(local(relative(data, item.audio)), local(audio));
    const stems = {};
    for (const [name, path] of Object.entries(item.stems || {})) {
      if (!['drums', 'bass', 'vocals', 'other'].includes(name)) continue;
      stems[name] = `${root}/${name}.wav`;
      await convert(local(relative(data, path)), local(stems[name]));
    }
    const { source, reference, lora, stems: inputStems, ...info } = opts;
    result.push({ id, project_id: job.project_id, parent_id: opts.parent_id,
      name: output.takes.length > 1 ? `${opts.name} · ${opts.op === 'split' ? 'Part' : 'Take'} ${index + 1}` : opts.name,
      kind: opts.op, engine: output.engine || (output.model === 'offline-score-v1' ? 'fixture' : opts.engine),
      model: output.model, seed: item.seed, info: { ...info, imported, ai_generated: output.model !== 'offline-score-v1' && !imported,
        preview: output.model === 'offline-score-v1' && !imported,
        timings: item.timings || [] },
      duration, audio, stems, waveform: await waveform(local(audio)),
      timeline: opts.op === 'replace-stem' ? parent?.timeline : null });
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
  await Promise.allSettled([rm(work, { recursive: true, force: true }), rm(inferenceWork, { recursive: true, force: true })]);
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
  queueMicrotask(processJobs);
}
export function wakeJobs() { queueMicrotask(processJobs); }
export function stopJobs() { closing = true; }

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
