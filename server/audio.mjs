import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
const rate = 48000;
const finite = (n, low, high) => typeof n === 'number' && Number.isFinite(n) && n >= low && n <= high;

const MASTER_FILTERS = {
  streaming: 'highpass=f=28,equalizer=f=120:t=q:w=0.8:g=1.0,equalizer=f=9500:t=h:w=2000:g=1.2,acompressor=threshold=-16dB:ratio=2.5:attack=18:release=180:makeup=1.5dB,loudnorm=I=-14:TP=-1.0:LRA=11',
  warm: 'highpass=f=26,equalizer=f=160:t=q:w=0.7:g=2.0,equalizer=f=4500:t=q:w=1.2:g=-1.0,acompressor=threshold=-18dB:ratio=3:attack=22:release=220:makeup=2dB,loudnorm=I=-14:TP=-1.0:LRA=10',
  bright: 'highpass=f=32,equalizer=f=3200:t=q:w=1.0:g=1.6,equalizer=f=11000:t=h:w=2500:g=2.2,acompressor=threshold=-16dB:ratio=2.5:attack=15:release=160:makeup=1.5dB,loudnorm=I=-14:TP=-1.0:LRA=11',
  club: 'highpass=f=30,equalizer=f=65:t=q:w=0.9:g=2.2,acompressor=threshold=-14dB:ratio=3.5:attack=10:release=120:makeup=2.5dB,loudnorm=I=-11:TP=-0.8:LRA=8',
};

export async function probe(path) {
  if ((await stat(path)).size <= 44) throw new Error('Audio file is empty.');
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration', '-of', 'json', path]);
  const result = JSON.parse(stdout);
  const duration = Number(result.format?.duration);
  const stream = result.streams?.[0];
  if (!stream || !Number.isFinite(duration) || duration <= 0) throw new Error('Audio could not be verified.');
  return { duration, ...stream };
}

async function safeFsyncFile(path) {
  try {
    const file = await open(path, 'r+');
    try { await file.sync(); } finally { await file.close(); }
  } catch { /* Windows read-only/locked handle fallback */ }
}

async function safeFsyncDir(path) {
  if (process.platform === 'win32') return;
  try {
    const directory = await open(path, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch { /* Non-POSIX filesystems may not support directory fsync */ }
}

export async function atomic(path, writer) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + '.partial';
  try {
    const result = await writer(temporary);
    await safeFsyncFile(temporary);
    await rename(temporary, path);
    await safeFsyncDir(dirname(path));
    return result;
  } finally {
    await rm(temporary, { force: true });
  }
}

function ff(args) {
  return run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args], { maxBuffer: 2 * 1024 * 1024, timeout: 300000 });
}

export async function convert(source, target, format = 'wav', title = '', example = false) {
  const comment = example === 'imported' ? 'Imported audio edited with Song Studio'
    : example ? 'Synthetic demo audio from Song Studio' : 'AI-generated with Song Studio';
  const metadata = title ? ['-metadata', 'title=' + title, '-metadata', 'comment=' + comment] : [];
  return atomic(target, async temporary => {
    if (format === 'wav') {
      const audio = await probe(source);
      if (!title && audio.codec_name === 'pcm_s16le' && Number(audio.sample_rate) === rate && audio.channels === 2) {
        await pipeline(createReadStream(source), createWriteStream(temporary));
      } else {
        await ff(['-i', source, '-vn', ...metadata, '-ar', String(rate), '-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', temporary]);
      }
    } else {
      await ff(['-i', source, '-vn', ...metadata, '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3', temporary]);
    }
    return probe(temporary);
  });
}

export async function waveform(path, width = 128) {
  const { stdout } = await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '800', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 60000 });
  const samples = Math.floor(stdout.length / 2);
  if (!samples) throw new Error('No audio samples could be decoded.');
  return Array.from({ length: width }, (_, index) => {
    let peak = 0;
    for (let i = Math.floor(samples * index / width); i < Math.floor(samples * (index + 1) / width); i++) {
      peak = Math.max(peak, Math.abs(stdout.readInt16LE(i * 2)));
    }
    return Math.round(100 * peak / 32768) / 100;
  });
}

export function validateTimeline(input, take) {
  if (!Array.isArray(input) || !input.length || ! (input.length <= 8)) throw new Error('The arrangement requires one to eight tracks.');
  const ids = new Set();
  return input.map(track => {
    if (!track || typeof track.id !== 'string' || !track.id || ids.has(track.id) || !['mix', ...Object.keys(take.stems)].includes(track.source)) throw new Error('A track uses an invalid source.');
    ids.add(track.id);
    if (!finite(track.volume, 0, 2) || !finite(track.pan, -1, 1) || !finite(track.eq, -18, 18) || !finite(track.reverb, 0, 1)) throw new Error('A mixer value is out of range.');
    if (!Array.isArray(track.clips) || track.clips.length > 30) throw new Error('Each track supports up to 30 clips.');
    const clipIds = new Set();
    const clips = track.clips.map(clip => {
      if (!clip || typeof clip.id !== 'string' || !clip.id || clipIds.has(clip.id) || !finite(clip.at, 0, 600)
        || !finite(clip.start, 0, take.duration) || !finite(clip.length, 0.01, take.duration + 0.001)
        || clip.start + clip.length > take.duration + 0.002 || !Number.isInteger(clip.loop) || !finite(clip.loop, 1, 8)
        || clip.at + clip.length * clip.loop > 600.01) throw new Error('A clip is outside its source or the timeline limit.');
      clipIds.add(clip.id);
      return { id: clip.id, at: clip.at, start: clip.start, length: clip.length, loop: clip.loop };
    });
    return { id: track.id, source: track.source, clips, volume: track.volume, pan: track.pan, eq: track.eq,
      reverb: track.reverb, mute: !!track.mute, solo: !!track.solo, compressor: !!track.compressor };
  });
}

export async function mix(take, timeline, resolve, target) {
  const solo = timeline.some(track => track.solo);
  const audible = timeline.filter(track => !track.mute && (!solo || track.solo));
  const duration = Math.max(0.02, ...timeline.flatMap(track => track.clips.map(clip => clip.at + clip.length * clip.loop)));
  const args = [];
  const filters = [];
  const outputs = [];
  let input = 0;
  for (const track of audible) {
    for (const clip of track.clips) {
      args.push('-i', resolve(track.source === 'mix' ? take.audio : take.stems[track.source]));
      const chain = [
        'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo',
        `atrim=start=${clip.start}:duration=${clip.length}`, 'asetpts=PTS-STARTPTS',
        ...(clip.loop > 1 ? [`aloop=loop=${clip.loop - 1}:size=${Math.round(rate * clip.length)}`, 'asetpts=N/SR/TB'] : []),
        `volume=${track.volume}`,
        `pan=stereo|c0=${1 - Math.max(0, track.pan)}*c0|c1=${1 + Math.min(0, track.pan)}*c1`,
        ...(track.eq ? [`equalizer=f=1000:t=o:w=2:g=${track.eq}`] : []),
        ...(track.compressor ? ['acompressor=threshold=0.125:ratio=4'] : []),
        ...(track.reverb ? [`aecho=1:1:35|76|121:${0.33 * track.reverb}|${0.23 * track.reverb}|${0.14 * track.reverb}`] : []),
        `adelay=${Math.round(clip.at * rate)}S:all=1`,
      ];
      filters.push(`[${input}:a]${chain.join(',')}[c${input}]`);
      outputs.push(`[c${input++}]`);
    }
  }
  return atomic(target, async temporary => {
    if (outputs.length) {
      filters.push(`${outputs.join('')}amix=inputs=${outputs.length}:normalize=0:dropout_transition=0,apad,atrim=duration=${duration}[out]`);
      await ff([...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-ac', '2', '-ar', String(rate), '-c:a', 'pcm_s16le', '-f', 'wav', temporary]);
    } else {
      await ff(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(duration), '-c:a', 'pcm_s16le', '-f', 'wav', temporary]);
    }
    return probe(temporary);
  });
}

export async function edit(source, target, op, options, duration) {
  const crops = ({ start, end }) => `atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS`;
  let filter;
  if (op === 'crop' || op === 'split') filter = crops(options);
  if (op === 'fade') {
    const start = options.fadeIn ? `afade=t=in:st=0:d=${options.fadeIn}` : '';
    const end = options.fadeOut ? `afade=t=out:st=${duration - options.fadeOut}:d=${options.fadeOut}` : '';
    filter = [start, end].filter(Boolean).join(',');
  }
  if (op === 'master') {
    const profile = MASTER_FILTERS[options.profile] || MASTER_FILTERS.streaming;
    filter = `${profile},atrim=duration=${duration},asetpts=PTS-STARTPTS`;
  }
  return atomic(target, async temporary => {
    await ff(['-i', source, ...(filter ? ['-af', filter] : []), '-ar', String(rate), '-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', temporary]);
    return probe(temporary);
  });
}

const loudnessCache = new Map();
export async function measureLoudness(path) {
  if (loudnessCache.has(path)) return loudnessCache.get(path);
  if (loudnessCache.size >= 64) loudnessCache.delete(loudnessCache.keys().next().value);
  const measurement = run('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-af',
    'loudnorm=print_format=json', '-f', 'null', '-'], { timeout: 120000, maxBuffer: 1024 * 1024 })
    .then(({ stderr }) => {
      const lufs = Number(stderr.match(/"input_i"\s*:\s*"([^"]+)"/)?.[1]);
      return Number.isFinite(lufs) ? lufs : null;
    }).catch(error => { loudnessCache.delete(path); throw error; });
  loudnessCache.set(path, measurement);
  return measurement;
}
