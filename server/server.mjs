import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { authorizeRequest } from './access-auth.mjs';
import { atomic, convert, measureLoudness, mix, probe, validateTimeline, waveform } from './audio.mjs';
import { downloadBackup, restoreBackup } from './backups.mjs';
import { compositionDraft, compositionSettings, lyricLines, putDraft } from './compositions.mjs';
import { changeGpuInstance, estimateSongCost, fullGpuOverview } from './gpu-infra.mjs';
import { cancelJob, cloudEnabled, health, startJobs, stopJobs, wakeJobs } from './jobs.mjs';
import { restoreFileFromR2, syncFileToR2 } from './storage-r2.mjs';
import { addTake, db, getJob, getPersona, getProject, getTake, local, now, overview, tx } from './store.mjs';
import { bad, HttpError, jobOptions, number, string, tags } from './validation.mjs';

const dist = resolve('dist');
const allowedCorsOrigin = process.env.CORS_ORIGIN?.trim() || '';

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!allowedCorsOrigin || !origin || origin !== allowedCorsOrigin) return false;
  res.setHeader('Access-Control-Allow-Origin', allowedCorsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, CF-Access-Jwt-Assertion');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Disposition');
  res.setHeader('Vary', 'Origin');
  return true;
}

const json = (res, value, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};

async function body(req) {
  const buffer = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > 65536) throw new HttpError(413, 'Request is too large.');
    buffer.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(buffer).toString() || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { bad('Invalid JSON request.'); }
}

function find(value, label) {
  if (!value) throw new HttpError(404, `${label} not found.`);
  return value;
}

const suffixes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

async function sendFile(req, res, file, download) {
  let length;
  try { length = (await stat(file)).size; }
  catch { throw new HttpError(404, 'File not found.'); }
  const headers = { 'Content-Type': suffixes[extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download).replaceAll("'", '%27')}`;
  const range = req.headers.range;
  let start = 0;
  let end = length - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), end);
    } else if (match?.[2]) {
      start = Math.max(0, length - Number(match[2]));
    } else {
      start = length;
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${length}` }).end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${length}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD' || !length) res.end();
  else createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

function bundle(take, timeline) {
  const project = find(getProject(take.project_id), 'Project');
  const snapshot = overview();
  return { format: 'song-studio-project-v1', selected_take: take.id, arrangement: timeline,
    project, takes: snapshot.takes.filter(item => item.project_id === project.id).map(item => ({
      ...item, audio: `/media/${item.audio}`, stems: Object.fromEntries(Object.entries(item.stems).map(([key, path]) => [key, `/media/${path}`])),
    })), personas: snapshot.personas.filter(item => item.project_id === project.id),
  };
}

function originHost(origin) {
  try { return new URL(origin).host; }
  catch { return null; }
}

async function handle(req, res) {
  const corsMatched = applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }

  const auth = await authorizeRequest(req);
  if (!auth.ok) throw new HttpError(401, 'Authentication required.');

  const url = new URL(req.url, 'http://127.0.0.1');
  let path;
  try { path = decodeURIComponent(url.pathname); }
  catch { throw new HttpError(400, 'Malformed URL.'); }
  const method = req.method;
  // Reject cross-origin browser writes unless explicitly matching CORS_ORIGIN.
  // An opaque origin ("null", from sandboxed frames or file: pages) cannot be parsed and is never the studio.
  const origin = req.headers.origin;
  if (origin && !corsMatched && !['GET', 'HEAD'].includes(method) && originHost(origin) !== req.headers.host) {
    throw new HttpError(403, 'Only the studio origin can edit local data.');
  }

  if (path === '/api/health' && method === 'GET') return json(res, await health());
  if (path === '/api/studio' && method === 'GET') return json(res, overview());
  if (path === '/api/gpu' && method === 'GET') return json(res, await fullGpuOverview(db));
  if (path === '/api/gpu' && method === 'POST') {
    const raw = await body(req);
    return json(res, await changeGpuInstance(raw.provider, raw.action, Boolean(raw.approve_spend), db));
  }
  if (path === '/api/gpu/estimate' && method === 'POST') {
    const raw = await body(req);
    return json(res, estimateSongCost({
      duration: Number(raw.duration || 30),
      count: Number(raw.count || 2),
      quality: String(raw.quality || 'balanced'),
      op: String(raw.op || 'generate'),
    }));
  }
  if (path === '/api/projects' && method === 'POST') {
    const raw = await body(req);
    const id = randomUUID();
    db.prepare('INSERT INTO projects (id,name,note,created) VALUES (?,?,?,?)').run(id,
      string(raw.name, 100, 'a project name', true), string(raw.note, 500, 'a project note'), now());
    return json(res, getProject(id), 201);
  }
  if (path === '/api/projects/restore' && method === 'POST') {
    return json(res, await restoreBackup(req), 201);
  }
  const projectAction = path.match(/^\/api\/projects\/([\w-]+)\/(draft|backup)$/);
  if (projectAction?.[2] === 'backup' && method === 'GET') {
    return downloadBackup(find(getProject(projectAction[1]), 'Project'), res);
  }
  if (projectAction?.[2] === 'draft' && method === 'PUT') {
    const project = find(getProject(projectAction[1]), 'Project');
    const draft = compositionDraft(await body(req));
    putDraft(project.id, draft);
    return json(res, draft);
  }
  if (path === '/api/presets' && method === 'POST') {
    const raw = await body(req);
    const name = string(raw.name, 60, 'a preset name', true);
    const settings = compositionSettings(raw.settings);
    if (db.prepare('SELECT 1 FROM presets WHERE name=?').get(name)) {
      throw new HttpError(409, 'A preset already has that name.');
    }
    const id = randomUUID();
    const created = now();
    db.prepare('INSERT INTO presets VALUES (?,?,?,?)').run(id, name, JSON.stringify(settings), created);
    return json(res, { id, name, settings, created }, 201);
  }
  const preset = path.match(/^\/api\/presets\/([\w-]+)$/);
  if (preset && method === 'DELETE') {
    if (!db.prepare('DELETE FROM presets WHERE id=?').run(preset[1]).changes) {
      throw new HttpError(404, 'Preset not found.');
    }
    return json(res, { deleted: true });
  }
  if (path === '/api/jobs' && method === 'POST') {
    const raw = await body(req);
    const key = string(req.headers['idempotency-key'], 128, 'an idempotency key', true);
    const canonical = JSON.stringify(raw, Object.keys(raw).sort());
    const fingerprint = createHash('sha256').update(canonical).digest('hex');
    const existing = db.prepare('SELECT id, fingerprint FROM jobs WHERE request_key=?').get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new HttpError(409, 'This idempotency key belongs to a different request.');
      return json(res, getJob(existing.id), 202);
    }
    const project = find(getProject(string(raw.project_id, 36, 'a project', true)), 'Project');
    const options = jobOptions(raw, project, cloudEnabled);
    const time = now();
    const id = randomUUID();
    db.prepare("INSERT INTO jobs (id,project_id,request_key,fingerprint,state,options,created,updated) VALUES (?,?,?,?,'queued',?,?,?)")
      .run(id, project.id, key, fingerprint, JSON.stringify(options), time, time);
    wakeJobs();
    return json(res, getJob(id), 202);
  }
  const job = path.match(/^\/api\/jobs\/([a-f0-9-]+)$/);
  if (job && method === 'DELETE') return json(res, cancelJob(find(getJob(job[1]), 'Job')));
  if (job && method === 'GET') return json(res, find(getJob(job[1]), 'Job'));
  const importMatch = path.match(/^\/api\/projects\/([\w-]+)\/import-audio$/);
  if ((path === '/api/uploads' || importMatch) && method === 'POST') {
    const project = importMatch && find(getProject(importMatch[1]), 'Project');
    const size = Number(req.headers['content-length']);
    if (!Number.isFinite(size) || size <= 0 || size > 100 * 1024 * 1024) throw new HttpError(413, 'Upload an audio file below 100 MB.');
    const name = string(url.searchParams.get('name'), 190, 'a filename', true);
    const tempo = url.searchParams.get('bpm');
    const bpm = tempo ? number(+tempo, 30, 300, 'Tempo') : undefined;
    const id = randomUUID();
    const directory = local(project ? `storage/takes/${id}` : 'storage/uploads');
    const raw = directory + '/' + id + '.input';
    const relative = project ? `storage/takes/${id}/mix.wav` : `storage/uploads/${id}.wav`;
    await mkdir(directory, { recursive: true });
    let saved = false;
    try {
      await pipeline(req, createWriteStream(raw, { flags: 'wx' }));
      if ((await probe(raw)).duration > 600) bad('Audio must be at most ten minutes.');
      const { duration } = await convert(raw, local(relative));
      await syncFileToR2(relative, local(relative)).catch(err => console.error('R2 upload sync warning:', err.message));
      if (!project) {
        db.prepare('INSERT INTO uploads VALUES (?,?,?,?)').run(id, name, relative, now());
        saved = true;
        return json(res, { id, name }, 201);
      }
      const peaks = await waveform(local(relative));
      if (duration < .02) bad('The recording must be at least 20 milliseconds long.');
      tx(() => {
        addTake({ id, project_id: project.id, name: name.replace(/\.[^.]+$/, '') || name,
          kind: 'import', engine: 'local', model: 'imported', seed: 0, duration, audio: relative,
          waveform: peaks, stems: {}, info: { imported: true, ai_generated: false, bpm } });
        db.prepare('UPDATE projects SET active_take=? WHERE id=?').run(id, project.id);
      });
      saved = true;
      return json(res, getTake(id), 201);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'The selected file could not be imported. Check that it is a readable audio file and that storage is available.');
    } finally {
      await rm(raw, { force: true });
      if (!saved) await rm(project ? directory : local(relative), { recursive: !!project, force: true });
    }
  }
  if (path === '/api/personas' && method === 'POST') {
    const raw = await body(req);
    const take = find(getTake(string(raw.reference_take, 72, 'a vocal reference', true)), 'Take');
    const adapter = string(raw.adapter, 140, 'a local LoRA folder');
    if (adapter && (!/^[\w-]+$/.test(adapter) || !existsSync(local(`adapters/${adapter}/adapter_model.safetensors`)))) {
      bad('Place a compatible safetensors LoRA under data/adapters and enter its folder name.');
    }
    const id = randomUUID();
    db.prepare('INSERT INTO personas VALUES (?,?,?,?,?,?,?)').run(id, take.project_id,
      string(raw.name, 60, 'a persona name', true), take.id, JSON.stringify(tags(raw.tags)), adapter ? `adapters/${adapter}` : null, now());
    return json(res, getPersona(id), 201);
  }
  const persona = path.match(/^\/api\/personas\/([a-f0-9-]+)$/);
  if (persona && ['PATCH', 'DELETE'].includes(method)) {
    find(getPersona(persona[1]), 'Persona');
    if (method === 'DELETE') {
      db.prepare('DELETE FROM personas WHERE id=?').run(persona[1]);
      return json(res, { deleted: true });
    }
    const raw = await body(req);
    db.prepare('UPDATE personas SET name=? WHERE id=?').run(string(raw.name, 60, 'a persona name', true), persona[1]);
    return json(res, getPersona(persona[1]));
  }
  const takeDetail = path.match(/^\/api\/takes\/([\w-]+)\/(review|loudness)$/);
  if (takeDetail?.[2] === 'review' && method === 'PATCH') {
    const take = find(getTake(takeDetail[1]), 'Take');
    const raw = await body(req);
    take.info.review = { notes: string(raw.notes, 2000, 'take notes'), rating: number(raw.rating, 0, 5, 'Rating', true) };
    db.prepare('UPDATE takes SET info=? WHERE id=?').run(JSON.stringify(take.info), take.id);
    return json(res, take);
  }
  if (takeDetail?.[2] === 'loudness' && method === 'GET') {
    const take = find(getTake(takeDetail[1]), 'Take');
    await restoreFileFromR2(take.audio, local(take.audio)).catch(() => {});
    return json(res, { lufs: await measureLoudness(local(take.audio)) });
  }
  const lyrics = path.match(/^\/api\/takes\/([\w-]+)\/lyrics$/);
  if (lyrics && method === 'PATCH') {
    const take = find(getTake(lyrics[1]), 'Take');
    const raw = await body(req);
    if (raw.lines === null) delete take.info.manualLyrics;
    else take.info.manualLyrics = lyricLines(raw.lines, take.duration);
    db.prepare('UPDATE takes SET info=? WHERE id=?').run(JSON.stringify(take.info), take.id);
    return json(res, take);
  }
  const match = path.match(/^\/api\/takes\/([\w-]+)\/(favorite|select|arrangement|exports)$/);
  if (match && method === 'POST') {
    const take = find(getTake(match[1]), 'Take');
    const raw = await body(req);
    if (match[2] === 'favorite') {
      db.prepare('UPDATE takes SET favorite=? WHERE id=?').run(raw.favorite ? 1 : 0, take.id);
      return json(res, getTake(take.id));
    }
    if (match[2] === 'select') {
      db.prepare('UPDATE projects SET active_take=? WHERE id=?').run(take.id, take.project_id);
      return json(res, { active_take: take.id });
    }
    if (match[2] === 'arrangement') {
      const arrangement = validateTimeline(raw.timeline, take);
      const id = randomUUID();
      tx(() => {
        addTake({ ...take, info: { ...take.info, review: undefined }, id, parent_id: take.id, kind: 'arrangement', name: `${take.name} · Arrangement`, timeline: arrangement });
        db.prepare('UPDATE projects SET active_take=? WHERE id=?').run(id, take.project_id);
      });
      return json(res, getTake(id), 201);
    }
    const format = raw.format;
    if (!['wav', 'mp3', 'json'].includes(format)) bad('Choose WAV, MP3 or project JSON.');
    const id = randomUUID();
    const relative = `storage/exports/${id}.${format}`;
    const target = local(relative);
    const arrangement = raw.timeline ? validateTimeline(raw.timeline, take) : take.timeline;
    if (format === 'json') {
      await atomic(target, temporary => writeFile(temporary, JSON.stringify(bundle(take, arrangement), null, 2)));
    } else {
      await restoreFileFromR2(take.audio, local(take.audio)).catch(() => {});
      for (const stemPath of Object.values(take.stems)) {
        await restoreFileFromR2(stemPath, local(stemPath)).catch(() => {});
      }
      const mixedFile = local(`storage/exports/${id}-mix.wav`);
      try {
        if (arrangement) await mix(take, arrangement, local, mixedFile);
        await convert(arrangement ? mixedFile : local(take.audio), target, format, take.name, take.info.imported ? 'imported' : !!take.info.preview);
      } finally { await rm(mixedFile, { force: true }); }
    }
    await syncFileToR2(relative, target).catch(err => console.error('R2 export sync warning:', err.message));
    db.prepare('INSERT INTO exports VALUES (?,?,?,?,?)').run(id, take.id, format, relative, now());
    return json(res, { id, format, url: `/media/${relative}?download=${encodeURIComponent(take.name + '.' + format)}` }, 201);
  }
  if (path.startsWith('/media/') && ['GET', 'HEAD'].includes(method)) {
    const relative = path.slice('/media/'.length);
    if (!/^storage\/(takes|exports)\/[\w./-]+\.(wav|mp3|json)$/.test(relative) || relative.includes('..')) {
      throw new HttpError(404, 'Audio not found.');
    }
    await restoreFileFromR2(relative, local(relative)).catch(() => {});
    return sendFile(req, res, local(relative), url.searchParams.get('download'));
  }
  if (path.startsWith('/api/')) throw new HttpError(404, 'API route not found.');
  if (process.env.SONG_STUDIO_API_ONLY === '1') throw new HttpError(404, 'Static frontend disabled on API-only server.');
  if (['GET', 'HEAD'].includes(method)) {
    const file = resolve(dist, '.' + path);
    if ((file === dist || file.startsWith(dist + sep)) && extname(file) && existsSync(file)) return sendFile(req, res, file);
    if (existsSync(resolve(dist, 'index.html'))) return sendFile(req, res, resolve(dist, 'index.html'));
    throw new HttpError(404, 'Frontend build not found. Run npm run build or start Vite.');
  }
  throw new HttpError(404, 'Page not found.');
}

async function seedLibrary() {
  if (process.env.SONG_STUDIO_EXAMPLES === '0') return;
  const examples = [
    { id: 'soft-focus', name: 'Soft Focus', bpm: 93, key: 'G Major', tags: ['ambient', 'lo-fi'], seed: 55 },
    { id: 'afterimage', name: 'Afterimage', bpm: 128, key: 'F Minor', tags: ['alt-pop', 'electronic'], seed: 42 },
    { id: 'night-drive', name: 'Night Drive', bpm: 112, key: 'A Minor', tags: ['synthwave', 'dream pop'], seed: 17 },
  ];
  for (const example of examples) {
    const id = example.id;
    if (getProject(id)) continue;
    const audio = `storage/takes/${id}/mix.wav`;
    const { duration } = await convert(resolve(`public/art/${id}.mp3`), local(audio));
    const peaks = await waveform(local(audio));
    tx(() => {
      db.prepare('INSERT INTO projects VALUES (?,?,?,?,?)').run(id, example.name, 'Example project', id, now());
      addTake({ id, project_id: id, name: example.name, kind: 'example', engine: 'fixture', model: 'offline-score-v1',
        seed: example.seed, duration, audio, stems: {}, waveform: peaks, info: { ...example, cover: id,
          ai_generated: false, preview: true, instrumental: false, lyrics: '', prompt: '', signature: '4/4' } });
    });
  }
  const count = db.prepare('SELECT COUNT(*) AS count FROM projects').get().count;
  if (count === 3) db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?,?,NULL,?)').run('drafts', 'Studio Drafts', 'Original songs and experiments', now());
}

const server = createServer((req, res) => {
  handle(req, res).catch(error => {
    if (res.headersSent) return res.destroy();
    if (!error.status) console.error(error.message);
    json(res, { error: String(error.message).slice(0, 1500) }, error.status || 500);
  });
});
await seedLibrary();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4173);
server.listen(port, host, () => { startJobs(); console.log(`Song Studio on http://${host}:${port}`); });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopJobs();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
