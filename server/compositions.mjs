import { db, now } from './store.mjs';
import { bad, number, tags } from './validation.mjs';

function text(value, max, label) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max) bad(`Enter ${label} (up to ${max} characters).`);
  return value;
}

function setting(value, fallback, choices) {
  if (value == null) return fallback;
  if (!choices.includes(value)) bad('A composition setting is invalid.');
  return value;
}

export function compositionSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('A composition is required.');
  return {
    tags: tags(value.tags),
    mode: setting(value.mode, 'generate', ['generate', 'cover', 'lego', 'vocal-to-bgm']),
    engine: setting(value.engine, 'local', ['local', 'elevenlabs']),
    quality: setting(value.quality, 'balanced', ['fast', 'balanced', 'quality']),
    length: text(value.length ?? '30', 16, 'a duration'),
    bpm: text(value.bpm, 16, 'a tempo'),
    count: setting(value.count, '2', ['2', '3', '4']),
    key: text(value.key, 16, 'a key'),
    signature: setting(value.signature, '4/4', ['2/4', '3/4', '4/4', '6/8']),
    language: text(value.language ?? 'unknown', 12, 'a language'),
    seed: text(value.seed, 16, 'a seed'),
    instrumental: value.instrumental === true,
  };
}

export function compositionDraft(value) {
  return {
    ...compositionSettings(value),
    title: text(value.title, 100, 'a title'),
    prompt: text(value.prompt, 480, 'a prompt'),
    lyrics: text(value.lyrics, 4096, 'lyrics'),
    persona: text(value.persona, 72, 'a persona'),
    source: text(value.source, 72, 'a source take'),
    upload: value.upload ? {
      id: text(value.upload.id, 72, 'an upload ID'),
      name: text(value.upload.name, 190, 'a filename'),
    } : null,
  };
}

export function putDraft(projectId, draft) {
  db.prepare(`INSERT INTO project_drafts VALUES (?,?,?)
    ON CONFLICT(project_id) DO UPDATE SET draft=excluded.draft, updated=excluded.updated`)
    .run(projectId, JSON.stringify(draft), now());
}

export function lyricLines(lines, duration) {
  if (!Array.isArray(lines) || lines.length > 512) bad('Enter up to 512 lyric lines.');
  let previous = -1;
  let characters = 0;
  return lines.map(line => {
    if (!line || typeof line !== 'object') bad('A lyric line is invalid.');
    const lyric = text(line.text, 4096, 'a lyric line').trim();
    if (!lyric || lyric.includes('\n') || lyric.includes('\r')) bad('Each lyric marker needs a single line of text.');
    characters += lyric.length + 1;
    if (characters > 4097) bad('Enter up to 4096 characters of lyrics.');
    const start = line.start === null ? null : number(line.start, 0, duration, 'Lyric time');
    if (start !== null) {
      if (start >= duration || start <= previous) bad('Timed lyrics must be in playback order and before the end of the take.');
      previous = start;
    }
    return { text: lyric, start };
  });
}
