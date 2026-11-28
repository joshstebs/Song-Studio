import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { probe, validateTimeline, waveform } from './audio.mjs';
import { compositionDraft, lyricLines, putDraft } from './compositions.mjs';
import { addTake, db, getDraft, getProject, local, now, readPersona, readTake, tx } from './store.mjs';
import { bad, HttpError, number, string, tags } from './validation.mjs';

const format = 'song-studio-backup-v1';
const maxManifest = 32 * 1024 ** 2;
const maxWav = 128 * 1024 ** 2; // 10 minutes of stereo 48 kHz PCM plus headers.
const samplePath = /^audio\/[1-9]\d{0,7}\.wav$/;

export async function downloadBackup(project, res) {
  const files = new Map();
  function record(path) {
    if (!files.has(path)) files.set(path, `audio/${files.size + 1}.wav`);
    return files.get(path);
  }
  const takes = db.prepare('SELECT * FROM takes WHERE project_id=? ORDER BY created,id').all(project.id).map(readTake).map(take => ({
    ...take, audio: record(take.audio),
    stems: Object.fromEntries(Object.entries(take.stems).map(([key, path]) => [key, record(path)])),
  }));
  const personas = db.prepare('SELECT * FROM personas WHERE project_id=?').all(project.id).map(readPersona)
    .map(({ adapter, ...persona }) => persona);
  const draft = getDraft(project.id);
  const upload = draft?.upload && db.prepare('SELECT name,path FROM uploads WHERE id=?').get(draft.upload.id);
  const reference = upload ? { name: upload.name, audio: record(upload.path) } : null;
  const manifest = Buffer.from(JSON.stringify({ format, project, takes, personas, draft, reference }));
  if (manifest.length > maxManifest) throw new HttpError(413, 'The project manifest is too large to back up.');
  for (const path of files.keys()) {
    if (!(await stat(local(path))).isFile()) throw new Error('A project audio file is missing.');
  }
  const zip = new yazl.ZipFile();
  zip.addBuffer(manifest, 'manifest.json');
  for (const [path, name] of files) zip.addFile(local(path), name, { compress: false });
  const filename = encodeURIComponent(project.name + '.song-studio.zip').replaceAll("'", '%27');
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${filename}` });
  const transfer = pipeline(zip.outputStream, res);
  zip.on('error', error => zip.outputStream.destroy(error));
  zip.end();
  await transfer;
}

const openZip = promisify(yauzl.open);
const entryStream = (zip, entry) => new Promise((resolve, reject) => {
  zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream));
});

async function readArchive(path, staging) {
  const zip = await openZip(path, { lazyEntries: true, autoClose: false });
  let manifest;
  const audio = new Map();
  try {
    await new Promise((resolve, reject) => {
      zip.once('error', reject);
      zip.once('end', resolve);
      zip.on('entry', entry => {
        (async () => {
          const name = entry.fileName;
          if (name === 'manifest.json') {
            if (manifest || entry.uncompressedSize > maxManifest) bad('The backup manifest is invalid.');
            const chunks = [];
            for await (const chunk of await entryStream(zip, entry)) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            if (crc32(bytes) !== entry.crc32) bad('The backup manifest checksum does not match.');
            manifest = JSON.parse(bytes.toString());
          } else {
            if (!samplePath.test(name) || audio.has(name) || entry.uncompressedSize > maxWav || entry.compressionMethod !== 0) {
              bad('The backup contains an invalid audio entry.');
            }
            const saved = staging + '/' + name.slice(6);
            let checksum = 0;
            const check = new Transform({ transform(chunk, encoding, callback) {
              checksum = crc32(chunk, checksum);
              callback(null, chunk);
            } });
            await pipeline(await entryStream(zip, entry), check, createWriteStream(saved, { flags: 'wx' }));
            if (checksum !== entry.crc32) bad('An audio checksum does not match the backup.');
            const details = await probe(saved);
            if (details.codec_name !== 'pcm_s16le' || +details.sample_rate !== 48000 || details.channels !== 2
              || details.duration > 600.05) bad('Backup audio must be stereo 48 kHz PCM.');
            audio.set(name, { ...details, peaks: await waveform(saved) });
          }
          zip.readEntry();
        })().catch(reject);
      });
      zip.readEntry();
    });
    return { manifest, audio };
  } finally {
    zip.close();
  }
}

function restoreMetadata(manifest, audio, id, relative) {
  if (manifest?.format !== format || !manifest.project || !Array.isArray(manifest.takes)
    || !Array.isArray(manifest.personas)) bad('Choose a Song Studio project ZIP backup.');
  const root = manifest.project;
  const name = string(root.name, 100, 'a project name', true);
  const takeIds = new Map();
  for (const item of manifest.takes) {
    if (!item || !/^[\w-]{1,72}$/.test(item.id || '') || takeIds.has(item.id)) bad('The backup has invalid take IDs.');
    takeIds.set(item.id, randomUUID());
  }
  const personaIds = new Map();
  const personas = manifest.personas.map(item => {
    if (!item || !/^[\w-]{1,72}$/.test(item.id || '') || personaIds.has(item.id) || !takeIds.has(item.reference_take)) {
      bad('The backup has an invalid vocal persona.');
    }
    const personaId = randomUUID();
    personaIds.set(item.id, personaId);
    return { id: personaId, name: string(item.name, 60, 'a persona name', true),
      reference: takeIds.get(item.reference_take), tags: tags(item.tags) };
  });
  const usedAudio = new Set();
  function file(path) {
    if (!audio.has(path)) bad('A project audio file is missing from the backup.');
    usedAudio.add(path);
    return relative + '/' + path.slice(6);
  }
  const byParent = new Map();
  for (const item of manifest.takes) {
    const takeId = takeIds.get(item.id);
    const parentId = item.parent_id == null ? null : takeIds.get(item.parent_id);
    if (parentId === undefined) bad('The backup has a missing parent take.');
    const path = file(item.audio);
    const wav = audio.get(item.audio);
    const stems = {};
    for (const [kind, value] of Object.entries(item.stems || {})) {
      if (!['drums', 'bass', 'vocals', 'other'].includes(kind)) bad('The backup has an unknown stem.');
      stems[kind] = file(value);
    }
    const info = item.info && typeof item.info === 'object' && !Array.isArray(item.info) ? { ...item.info } : {};
    info.lyrics = string(info.lyrics, 4096, 'lyrics');
    info.prompt = string(info.prompt, 480, 'a music prompt');
    info.tags = tags(info.tags);
    for (const key of ['key', 'signature', 'language']) {
      if (typeof info[key] !== 'string') delete info[key];
    }
    for (const key of ['bpm', 'start', 'end']) {
      if (!Number.isFinite(info[key])) delete info[key];
    }
    if (info.cover && !/^[\w-]{1,72}$/.test(info.cover)) delete info.cover;
    delete info.source;
    delete info.reference;
    delete info.lora;
    if (info.persona_id) info.persona_id = personaIds.get(info.persona_id) || null;
    if (info.review != null) info.review = {
      notes: string(info.review.notes, 2000, 'take notes'), rating: number(info.review.rating, 0, 5, 'Rating', true),
    };
    if (info.manualLyrics != null) info.manualLyrics = lyricLines(info.manualLyrics, wav.duration);
    if (info.timings != null) {
      const hasTiming = cue => cue && typeof cue.text === 'string' && Number.isFinite(cue.start)
        && cue.start >= 0 && (cue.end == null || Number.isFinite(cue.end) && cue.end >= cue.start);
      if (!Array.isArray(info.timings) || !info.timings.every(cue => hasTiming(cue) &&
        (cue.tokens == null || Array.isArray(cue.tokens) && cue.tokens.every(hasTiming)))) bad('The backup includes invalid lyric alignment.');
    }
    if (info.parent_id) info.parent_id = takeIds.get(info.parent_id) || null;
    const take = { id: takeId, project_id: id, parent_id: parentId,
      name: string(item.name, 4096, 'a take name', true), kind: string(item.kind, 40, 'a take type', true),
      model: string(item.model, 100, 'a model', true), engine: string(item.engine, 40, 'an engine', true),
      seed: number(item.seed, 0, 2147483647, 'Seed', true),
      audio: path, duration: wav.duration, stems, waveform: wav.peaks, info, timeline: null,
      favorite: item.favorite === true, created: number(item.created, 0, Number.MAX_SAFE_INTEGER, 'Creation time', true) };
    if (item.timeline) take.timeline = validateTimeline(item.timeline, take);
    if (!byParent.has(parentId)) byParent.set(parentId, []);
    byParent.get(parentId).push(take);
  }
  const takes = [...(byParent.get(null) || [])];
  for (let index = 0; index < takes.length; index++) {
    for (const child of byParent.get(takes[index].id) || []) takes.push(child);
  }
  if (takes.length !== takeIds.size) bad('The backup contains circular take history.');
  const draft = manifest.draft ? compositionDraft(manifest.draft) : null;
  let reference;
  if (draft) {
    draft.persona = personaIds.get(draft.persona) || '';
    draft.source = takeIds.get(draft.source) || '';
    reference = manifest.reference && { id: randomUUID(), name: string(manifest.reference.name, 190, 'a reference name', true),
      path: file(manifest.reference.audio) };
    draft.upload = reference ? { id: reference.id, name: reference.name } : null;
  }
  if (usedAudio.size !== audio.size) bad('The backup includes unreferenced audio.');
  return { name, note: string(root.note, 500, 'project notes'), takes, personas, draft, reference,
    active: takeIds.get(root.active_take) || null };
}

export async function restoreBackup(req) {
  const id = randomUUID();
  const workspace = local(`storage/work/restore-${id}`);
  const input = workspace + '/project.zip';
  const staging = workspace + '/audio';
  const relative = `storage/takes/${id}`;
  const destination = local(relative);
  await mkdir(staging, { recursive: true });
  let moved = false;
  let imported = false;
  try {
    await pipeline(req, createWriteStream(input, { flags: 'wx' }));
    const { manifest, audio } = await readArchive(input, staging);
    const backup = restoreMetadata(manifest, audio, id, relative);
    const exists = db.prepare('SELECT 1 FROM projects WHERE lower(name)=lower(?)').get(backup.name);
    const name = exists ? backup.name.slice(0, 89) + ' (restored)' : backup.name;
    await mkdir(local('storage/takes'), { recursive: true });
    await rename(staging, destination);
    moved = true;
    tx(() => {
      db.prepare('INSERT INTO projects VALUES (?,?,?,?,?)').run(id, name, backup.note, backup.active, now());
      for (const take of backup.takes) {
        addTake(take);
        db.prepare('UPDATE takes SET favorite=?,created=? WHERE id=?').run(+take.favorite, take.created, take.id);
      }
      for (const persona of backup.personas) {
        db.prepare('INSERT INTO personas VALUES (?,?,?,?,?,NULL,?)')
          .run(persona.id, id, persona.name, persona.reference, JSON.stringify(persona.tags), now());
      }
      if (backup.reference) {
        db.prepare('INSERT INTO uploads VALUES (?,?,?,?)').run(backup.reference.id, backup.reference.name, backup.reference.path, now());
      }
      if (backup.draft) putDraft(id, backup.draft);
    });
    imported = true;
    return getProject(id);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.code === 'ENOSPC' || error.code === 'EACCES') throw error;
    throw new HttpError(400, 'This Song Studio backup could not be restored. Check that the ZIP is intact.');
  } finally {
    if (moved && !imported) await rm(destination, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
}
