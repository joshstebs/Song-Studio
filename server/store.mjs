import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const data = resolve(process.env.SONG_STUDIO_DATA || 'data');
export const storage = join(data, 'storage');
mkdirSync(storage, { recursive: true });
export const db = new DatabaseSync(join(data, 'studio.sqlite'));
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', active_take TEXT, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_drafts (
    project_id TEXT PRIMARY KEY REFERENCES projects(id), draft TEXT NOT NULL, updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS presets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, settings TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), request_key TEXT UNIQUE NOT NULL,
    fingerprint TEXT NOT NULL, state TEXT NOT NULL, options TEXT NOT NULL, result TEXT, error TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS takes (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), parent_id TEXT REFERENCES takes(id),
    name TEXT NOT NULL, kind TEXT NOT NULL, engine TEXT NOT NULL, model TEXT NOT NULL, seed INTEGER NOT NULL,
    info TEXT NOT NULL, duration REAL NOT NULL, audio TEXT NOT NULL, stems TEXT NOT NULL, waveform TEXT NOT NULL,
    timeline TEXT, favorite INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
    reference_take TEXT NOT NULL REFERENCES takes(id), tags TEXT NOT NULL, adapter TEXT, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS exports (
    id TEXT PRIMARY KEY, take_id TEXT NOT NULL REFERENCES takes(id), format TEXT NOT NULL, path TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS usage (
    job_id TEXT NOT NULL REFERENCES jobs(id), take_index INTEGER NOT NULL, engine TEXT NOT NULL,
    state TEXT NOT NULL, seconds REAL NOT NULL, estimate REAL, created INTEGER NOT NULL,
    PRIMARY KEY (job_id, take_index)
  );
`);

const jobColumns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map(column => column.name));
for (const [column, type] of [['started', 'INTEGER'], ['phase', 'TEXT'], ['progress', 'REAL']]) {
  if (!jobColumns.has(column)) db.exec(`ALTER TABLE jobs ADD COLUMN ${column} ${type}`);
}

export const now = () => Date.now();
const parse = JSON.parse;
export const getProject = id => db.prepare('SELECT * FROM projects WHERE id=?').get(id);
export const getTake = id => readTake(db.prepare('SELECT * FROM takes WHERE id=?').get(id));
export const getJob = id => readJob(db.prepare('SELECT * FROM jobs WHERE id=?').get(id));
export const getDraft = id => {
  const row = db.prepare('SELECT draft FROM project_drafts WHERE project_id=?').get(id);
  return row && parse(row.draft);
};
export const getPersona = id => readPersona(db.prepare('SELECT * FROM personas WHERE id=?').get(id));

export function local(path) {
  const result = resolve(data, path);
  if (result !== data && !relative(data, result).startsWith('..') && !isAbsolute(relative(data, result))) return result;
  throw new Error('Invalid audio storage path.');
}

export function readTake(row) {
  return row && { ...row, favorite: !!row.favorite, info: parse(row.info), stems: parse(row.stems),
    waveform: parse(row.waveform), timeline: row.timeline ? parse(row.timeline) : null };
}
export const localEdits = ['crop', 'split', 'fade', 'master'];
export const canInterrupt = job => job.options.engine !== 'elevenlabs' && !localEdits.includes(job.options.op);

export function readJob(row) {
  if (!row) return row;
  const { request_key, fingerprint, ...values } = row;
  const options = parse(row.options);
  return { ...values, options, cancellable: row.state === 'queued' || row.state === 'running' && canInterrupt({ options }), result: row.result ? parse(row.result) : null };
}
export function readPersona(row) {
  return row && { ...row, tags: parse(row.tags) };
}
export function tx(callback) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = callback();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
export function addTake(take) {
  db.prepare(`INSERT OR IGNORE INTO takes (id, project_id, parent_id, name, kind, engine, model, seed, info,
    duration, audio, stems, waveform, timeline, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(take.id, take.project_id, take.parent_id || null, take.name, take.kind, take.engine, take.model,
      take.seed, JSON.stringify(take.info), take.duration, take.audio, JSON.stringify(take.stems),
      JSON.stringify(take.waveform), take.timeline ? JSON.stringify(take.timeline) : null, now());
}
export function overview() {
  return {
    drafts: Object.fromEntries(db.prepare('SELECT project_id,draft FROM project_drafts').all().map(row => [row.project_id, parse(row.draft)])),
    presets: db.prepare('SELECT * FROM presets ORDER BY name').all().map(row => ({ ...row, settings: parse(row.settings) })),
    projects: db.prepare('SELECT * FROM projects ORDER BY created DESC').all(),
    takes: db.prepare('SELECT * FROM takes ORDER BY created DESC, id').all().map(readTake),
    personas: db.prepare('SELECT * FROM personas ORDER BY created DESC').all().map(readPersona),
    jobs: db.prepare('SELECT * FROM jobs ORDER BY created DESC LIMIT 25').all().map(readJob),
    exports: db.prepare('SELECT * FROM exports ORDER BY created DESC LIMIT 100').all(),
    usage: db.prepare('SELECT * FROM usage ORDER BY created DESC LIMIT 100').all(),
  };
}
