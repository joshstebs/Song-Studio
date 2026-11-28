import { randomInt } from 'node:crypto';
import { db, getPersona, getTake, local } from './store.mjs';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const bad = message => { throw new HttpError(400, message); };
export function string(value, max, name, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) bad(`Enter ${name} (up to ${max} characters).`);
  return value.trim();
}
export function number(value, min, max, name, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    bad(`${name} must be ${min}–${max}${integer ? ' (whole number)' : ''}.`);
  }
  return value;
}
export function tags(input) {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > 12) bad('Choose up to 12 style tags.');
  return [...new Set(input.map(tag => string(tag, 36, 'a style tag', true)))];
}
function originalPrompt(value) {
  if (/\b(in the style of|clone the voice of|copyrighted lyrics|copy the lyrics of)\s+\S/i.test(value)) {
    bad('Describe the musical qualities directly and use original lyrics and authorized references.');
  }
}
function upload(value) {
  const row = db.prepare('SELECT path FROM uploads WHERE id=?').get(value);
  if (!row) bad('The selected audio upload was not found.');
  return row.path;
}

export function jobOptions(raw, project, cloudEnabled) {
  const { op } = raw;
  const accepted = ['generate', 'lego', 'cover', 'vocal-to-bgm', 'repaint', 'extend', 'separate', 'replace-stem', 'crop', 'split', 'fade', 'master', 'lyrics'];
  if (!accepted.includes(op)) bad('Choose a supported operation.');
  const parent = typeof raw.parent_id === 'string' ? getTake(raw.parent_id) : null;
  if (raw.parent_id && (!parent || parent.project_id !== project.id)) bad('Choose a take in this project.');
  if (['repaint', 'extend', 'separate', 'replace-stem', 'crop', 'split', 'fade', 'master'].includes(op) && !parent) bad('Select a source take.');
  if (['cover', 'vocal-to-bgm'].includes(op) && !parent && !raw.upload_id) bad('Choose or upload a source for this operation.');
  const prompt = string(raw.prompt ?? parent?.info.prompt, 480, 'a music prompt', ['generate', 'lego', 'cover', 'vocal-to-bgm', 'lyrics'].includes(op));
  originalPrompt(prompt);
  const lyrics = string(raw.lyrics ?? parent?.info.lyrics, 4096, 'lyrics');
  const engine = raw.engine === 'elevenlabs' ? 'elevenlabs' : 'local';
  if (engine === 'elevenlabs' && (!cloudEnabled || !raw.approve_cost || op !== 'generate')) {
    bad('ElevenLabs needs a configured server key and explicit approval for this paid generation.');
  }
  const instrumental = raw.instrumental ?? parent?.info.instrumental ?? false;
  if (op === 'generate' && !instrumental && !lyrics) bad('Add original lyrics or enable Instrumental.');
  const count = ['generate', 'cover', 'vocal-to-bgm'].includes(op) ? number(raw.count ?? 2, 2, 4, 'Variations', true) : 1;
  const sourceDuration = parent?.duration;
  const duration = ['generate', 'lego', 'cover', 'vocal-to-bgm'].includes(op)
    ? number(raw.duration ?? 30, 10, 600, 'Duration')
    : sourceDuration ?? 30;
  const quality = raw.quality == null ? (parent?.info.quality || 'balanced') : string(raw.quality, 16, 'quality preset');
  if (!['fast', 'balanced', 'quality'].includes(quality)) bad('Choose fast, balanced, or quality.');
  const options = {
    op, engine, parent_id: parent?.id ?? null, prompt, lyrics, instrumental: !!instrumental,
    name: string(raw.name, 100, 'a title') || parent?.name || 'Untitled song',
    tags: tags(raw.tags ?? parent?.info.tags), key: string(raw.key ?? parent?.info.key, 16, 'key'),
    signature: string(raw.signature ?? parent?.info.signature, 4, 'time signature'),
    bpm: raw.bpm == null ? parent?.info.bpm ?? null : number(raw.bpm, 30, 300, 'BPM', true),
    language: string(raw.language ?? parent?.info.language, 12, 'language'),
    quality,
    duration, count, seed: raw.seed == null ? (sourceDuration ? parent.seed : randomInt(2147483648)) : number(raw.seed, 0, 2147483647, 'Seed', true),
  };
  if (options.signature && !['2/4', '3/4', '4/4', '6/8'].includes(options.signature)) bad('Choose a supported time signature.');
  if (op === 'vocal-to-bgm') options.instrumental = true;
  if (op === 'cover' && raw.strength != null) options.strength = number(raw.strength, 0, 1, 'Cover strength');
  if (raw.upload_id) {
    const path = upload(raw.upload_id);
    if (['cover', 'vocal-to-bgm'].includes(op)) options.source = local(path);
    else options.reference = local(path);
  }
  if (parent) {
    options.source ??= local(parent.audio);
    if (op === 'repaint' || op === 'extend') {
      options.prior_timings = parent.info.timings || [];
    }
    if (op === 'separate' || op === 'replace-stem') options.stems = Object.fromEntries(Object.entries(parent.stems).map(([key, path]) => [key, local(path)]));
    if (op === 'replace-stem') {
      options.stem = string(raw.stem, 16, 'a stem', true);
      if (!Object.hasOwn(parent.stems, options.stem)) bad('The selected take does not have that stem.');
    }
  }
  const personaId = raw.persona_id ?? parent?.info.persona_id;
  if (personaId && op !== 'lyrics') {
    const persona = getPersona(personaId);
    if (persona?.project_id !== project.id && raw.persona_id) bad('Choose a persona from this project.');
    if (persona?.project_id === project.id) {
      if (engine === 'elevenlabs') bad('Local personas require the local engine.');
      if (options.reference && raw.upload_id) bad('Choose either a vocal persona or an uploaded style reference.');
      const reference = getTake(persona.reference_take);
      options.reference = local(reference.stems.vocals || reference.audio);
      options.persona_id = persona.id;
      options.lora = persona.adapter ? local(persona.adapter) : null;
      options.tags = [...new Set([...options.tags, ...persona.tags])].slice(0, 12);
    }
  }

  if (['repaint', 'crop', 'split'].includes(op)) {
    const minStart = op === 'split' ? 0.02 : 0;
    options.start = number(raw.start ?? 0, minStart, sourceDuration - 0.02, 'Section start');
    options.end = number(raw.end ?? (op === 'split' ? sourceDuration : undefined), options.start + 0.02, sourceDuration, 'Section end');
  }
  if (op === 'extend') {
    options.start = sourceDuration;
    options.end = Math.round((sourceDuration + number(raw.extra, 5, 180, 'Extension')) * 48000) / 48000;
    options.duration = number(options.end, 10, 600, 'Total duration');
  }
  if (op === 'fade') {
    options.fadeIn = number(raw.fadeIn ?? 0, 0, sourceDuration, 'Fade in');
    options.fadeOut = number(raw.fadeOut ?? 0, 0, sourceDuration, 'Fade out');
  }
  if (op === 'master') {
    const profile = string(raw.profile || 'streaming', 24, 'mastering profile');
    if (!['streaming', 'warm', 'bright', 'club'].includes(profile)) bad('Choose streaming, warm, bright, or club mastering.');
    options.profile = profile;
  }
  return options;
}
