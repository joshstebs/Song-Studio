import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

async function freePort() {
  const listener = createServer();
  await new Promise(done => listener.listen(0, '127.0.0.1', done));
  const { port } = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}

function pcm(file) {
  assert.equal(file.toString('ascii', 0, 4), 'RIFF');
  assert.equal(file.toString('ascii', 8, 12), 'WAVE');
  for (let pos = 12; pos + 8 <= file.length;) {
    const length = file.readUInt32LE(pos + 4);
    if (file.toString('ascii', pos, pos + 4) === 'data') return file.subarray(pos + 8, pos + 8 + length);
    pos += 8 + length + (length % 2);
  }
  throw new Error('No WAV sample chunk.');
}

test('offline fixture through product HTTP and inference, with durable jobs and playable outputs', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'song-studio-smoke-'));
  const port = await freePort();
  const inferencePort = await freePort();
  const env = { ...process.env, ENGINE: 'fixture', PORT: String(port), HOST: '127.0.0.1', INFERENCE_PORT: String(inferencePort),
    INFERENCE_URL: `http://127.0.0.1:${inferencePort}`, SONG_STUDIO_DATA: directory, SONG_STUDIO_EXAMPLES: '0',
    ELEVENLABS_API_KEY: '' };
  const workers = [];
  function start(command, args, overrides = {}) {
    const process = spawn(command, args, { env: { ...env, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'] });
    process.log = '';
    for (const stream of [process.stdout, process.stderr]) stream.on('data', chunk => { process.log += chunk; });
    workers.push(process);
    return process;
  }
  async function stop(process) {
    if (process.exitCode !== null || process.signalCode !== null) return;
    process.kill('SIGTERM');
    const end = new Promise(done => process.once('exit', done));
    await Promise.race([end, sleep(2000, null, { ref: false }).then(() => process.kill('SIGKILL'))]);
    await end;
  }
  t.after(async () => {
    await Promise.all(workers.map(stop));
    await rm(directory, { recursive: true, force: true });
  });
  start(process.env.PYTHON_BIN || 'python3', ['inference/service.py']);
  let server = start(process.execPath, ['server/server.mjs']);
  const base = `http://127.0.0.1:${port}`;
  const get = async path => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const request = async (path, data, headers = {}, method = 'POST') => {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
    });
    return { status: response.status, payload: await response.json() };
  };
  const post = async (path, data, headers, expected = 201) => {
    const result = await request(path, data, headers);
    assert.equal(result.status, expected, JSON.stringify(result.payload));
    return result.payload;
  };
  const snapshot = () => get('/api/studio');
  const takeOf = async (job, index = 0) => (await snapshot()).takes.find(take => take.id === job.result.take_ids[index]);
  const blob = async url => {
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const byTake = take => blob('/media/' + take.audio);
  async function ready() {
    for (let i = 0; i < 80; i++) {
      try {
        const status = await get('/api/health');
        if (status.inference.configured) return status;
      } catch { /* Wait for both child services to listen. */ }
      await sleep(100);
    }
    assert.fail(workers.map(worker => worker.log).join('\n'));
  }
  function enqueue(raw, key = randomUUID()) {
    return post('/api/jobs', raw, { 'Idempotency-Key': key }, 202);
  }
  async function finish(job, state = 'done') {
    for (let i = 0; i < 190; i++) {
      const current = await get('/api/jobs/' + job.id);
      if (['done', 'failed', 'cancelled'].includes(current.state)) {
        assert.equal(current.state, state, current.error);
        return current;
      }
      await sleep(150);
    }
    assert.fail(`Job ${job.id} did not settle. ${workers.map(worker => worker.log).join('\n')}`);
  }

  assert.equal((await ready()).elevenlabs, false);
  const project = await post('/api/projects', { name: 'Test collection' });
  const input = { op: 'generate', project_id: project.id, name: 'Glowing pavement', prompt: 'Warm keys over a soft drum pattern',
    lyrics: '[Verse]\nI follow the last of the rain\n[Chorus]\nThe windows are turning to gold', tags: ['dream pop'],
    bpm: 112, duration: 30, count: 2, seed: 11 };
  const key = randomUUID();
  const [first, duplicate] = await Promise.all([enqueue(input, key), enqueue(input, key)]);
  assert.equal(duplicate.id, first.id);
  assert.equal((await request('/api/jobs', { ...input, seed: 10 }, { 'Idempotency-Key': key })).status, 409);
  const generated = await finish(first);
  const original = await takeOf(generated);
  assert.equal(generated.result.take_ids.length, 2);
  assert(generated.started >= generated.created);
  assert.equal(generated.phase, 'Saving audio');
  const stopped = await enqueue({ ...input, duration: 120, seed: 190 });
  const queued = await enqueue({ ...input, seed: 191 });
  const cancel = id => request('/api/jobs/' + id, undefined, {}, 'DELETE');
  assert.equal((await cancel(queued.id)).payload.state, 'cancelled');
  assert(['cancelling', 'cancelled'].includes((await cancel(stopped.id)).payload.state));
  assert.equal((await finish(stopped, 'cancelled')).result, null);
  assert.equal((await finish(queued, 'cancelled')).result, null);
  assert(!(await snapshot()).takes.some(take => take.id.startsWith(stopped.id) || take.id.startsWith(queued.id)));

  assert.equal(original.duration, 30);
  assert.equal(original.info.preview, true);
  assert.equal(original.info.ai_generated, false);
  assert.equal(original.seed, 11);
  assert.notDeepEqual(await byTake(original), await byTake(await takeOf(generated, 1)));
  await post(`/api/takes/${generated.result.take_ids[1]}/select`, {}, undefined, 200);
  assert.equal((await snapshot()).projects[0].active_take, generated.result.take_ids[1]);

  const upload = await fetch(base + '/api/uploads?name=reference.wav', { method: 'POST', body: await byTake(original) });
  assert.equal(upload.status, 201);
  const importedAudio = await byTake(original);
  const imported = await fetch(base + `/api/projects/${project.id}/import-audio?name=Live%20guitar.wav&bpm=112`, {
    method: 'POST', body: importedAudio,
  });
  assert.equal(imported.status, 201);
  const recording = await imported.json();
  assert.equal(recording.kind, 'import');
  assert.equal(recording.info.ai_generated, false);
  assert.equal(recording.info.bpm, 112);
  assert.deepEqual(pcm(await byTake(recording)), pcm(importedAudio));
  const recordingExport = await post(`/api/takes/${recording.id}/exports`, { format: 'wav' });
  const recordingWav = await blob(recordingExport.url);
  assert(recordingWav.includes('Imported audio edited with Song Studio'));
  assert.deepEqual(pcm(recordingWav), pcm(importedAudio));

  const measurement = await get(`/api/takes/${recording.id}/loudness`);
  assert(Number.isFinite(measurement.lufs));
  assert.deepEqual(measurement, await get(`/api/takes/${original.id}/loudness`));
  const review = await request(`/api/takes/${recording.id}/review`, { rating: 4, notes: 'Keep the guitar.' }, {}, 'PATCH');
  assert.deepEqual(review.payload.info.review, { rating: 4, notes: 'Keep the guitar.' });

  const uploaded = await upload.json();
  const cover = await takeOf(await finish(await enqueue({ ...input, op: 'cover', upload_id: uploaded.id, duration: 12 })));
  assert.equal(cover.kind, 'cover');
  assert.equal(cover.duration, 12);

  const persona = await post('/api/personas', { name: 'Warm voice', reference_take: original.id, tags: ['close vocal'] });
  await request('/api/personas/' + persona.id, { name: 'Close voice' }, undefined, 'PATCH');
  const personaTakes = await Promise.all(['Last streetlight', 'Daybreak'].map((name, i) =>
    enqueue({ ...input, name, lyrics: `[Chorus]\nThe morning breaks ${i + 1} streets away`, persona_id: persona.id, seed: 22 + i })));
  const personaSongs = await Promise.all(personaTakes.map(async job => takeOf(await finish(job))));
  assert(personaSongs.every(take => take.info.persona_id === persona.id && take.info.tags.includes('close vocal')));

  const repaint = await takeOf(await finish(await enqueue({ op: 'repaint', project_id: project.id, parent_id: original.id,
    start: 9, end: 16, seed: 12, lyrics: '[Chorus]\nA bright new chorus' })));
  assert.equal(repaint.parent_id, original.id);
  const previousSamples = pcm(await byTake(original));
  const repaintSamples = pcm(await byTake(repaint));
  const byte = seconds => seconds * 48000 * 4;
  assert.deepEqual(repaintSamples.subarray(0, byte(9)), previousSamples.subarray(0, byte(9)));
  assert.deepEqual(repaintSamples.subarray(byte(16)), previousSamples.subarray(byte(16)));
  assert.notDeepEqual(repaintSamples.subarray(byte(9), byte(16)), previousSamples.subarray(byte(9), byte(16)));

  const extended = await takeOf(await finish(await enqueue({ op: 'extend', project_id: project.id, parent_id: original.id, extra: 6 })));
  assert.equal(extended.parent_id, original.id);
  assert.equal(extended.duration, 36);
  const extendedSamples = pcm(await byTake(extended));
  assert.deepEqual(extendedSamples.subarray(0, byte(30)), previousSamples);
  assert(extendedSamples.subarray(byte(30)).some(value => value !== 0));

  const stemTake = await takeOf(await finish(await enqueue({ op: 'separate', project_id: project.id, parent_id: original.id })));
  assert.equal(stemTake.parent_id, original.id);
  assert.deepEqual(Object.keys(stemTake.stems).sort(), ['bass', 'drums', 'other', 'vocals']);
  for (const path of Object.values(stemTake.stems)) {
    const audio = pcm(await blob('/media/' + path));
    assert.equal(audio.length, byte(30));
    assert(audio.some(value => value !== 0));
  }
  await finish(await enqueue({ op: 'separate', project_id: project.id, parent_id: repaint.id }), 'failed');

  const timeline = Object.keys(stemTake.stems).map(source => ({ id: source, source, volume: 1, pan: 0,
    mute: false, solo: source === 'vocals', eq: 0, reverb: 0, compressor: false,
    clips: [{ id: source, start: 0, at: 0, length: 30, loop: 1 }] }));
  const arrangement = await post(`/api/takes/${stemTake.id}/arrangement`, { timeline });
  assert.equal(arrangement.parent_id, stemTake.id);

  const wav = await post(`/api/takes/${arrangement.id}/exports`, { format: 'wav' });
  const wavFile = await blob(wav.url);
  const wavAudio = pcm(wavFile);
  assert.equal(wavAudio.length, byte(30));
  assert(wavFile.includes('Synthetic demo audio from Song Studio'));
  assert.deepEqual(wavAudio, pcm(await blob('/media/' + stemTake.stems.vocals)));
  const silent = await post(`/api/takes/${arrangement.id}/exports`, { format: 'wav',
    timeline: timeline.map(track => ({ ...track, mute: true })) });
  assert(pcm(await blob(silent.url)).every(value => value === 0));
  const mp3 = await post(`/api/takes/${arrangement.id}/exports`, { format: 'mp3' });
  assert((await blob(mp3.url)).length > 1024);
  const bundle = await post(`/api/takes/${arrangement.id}/exports`, { format: 'json' });
  const manifest = JSON.parse(await blob(bundle.url));
  assert.equal(manifest.project.id, project.id);
  assert.equal(manifest.selected_take, arrangement.id);
  assert.equal(manifest.takes.find(take => take.id === original.id).info.lyrics, input.lyrics);

  const layered = await takeOf(await finish(await enqueue({ ...input, op: 'lego', duration: 12, count: 1 })));
  assert.equal(Object.keys(layered.stems).length, 4);
  const replaced = await takeOf(await finish(await enqueue({ op: 'replace-stem', project_id: project.id,
    parent_id: layered.id, stem: 'bass', seed: 19 })));
  assert.equal(replaced.parent_id, layered.id);
  for (const name of ['drums', 'vocals', 'other']) {
    assert.deepEqual(await blob('/media/' + replaced.stems[name]), await blob('/media/' + layered.stems[name]));
  }
  assert.notDeepEqual(await blob('/media/' + replaced.stems.bass), await blob('/media/' + layered.stems.bass));

  const draft = { title: 'A project draft', prompt: 'Acoustic accompaniment ',
    lyrics: '[Verse]\nA line still in progress\n', length: '30', bpm: '107', count: '2', source: original.id,
    persona: persona.id, tags: ['folk'], upload: uploaded };
  const updatedDraft = await request(`/api/projects/${project.id}/draft`, draft, {}, 'PUT');
  assert.equal(updatedDraft.status, 200);
  assert.equal(updatedDraft.payload.lyrics, draft.lyrics);
  assert.equal((await snapshot()).drafts[project.id].bpm, draft.bpm);
  assert.equal((await snapshot()).drafts[project.id].upload.id, uploaded.id);
  const preset = await post('/api/presets', { name: 'Close vocal', settings: draft });
  assert.equal(preset.settings.bpm, draft.bpm);
  assert.equal(preset.settings.lyrics, undefined);
  assert.equal((await request('/api/presets', { name: 'close VOCAL', settings: draft })).status, 409);

  const manual = [{ text: 'A lyric', start: 2 }, { text: 'The next line', start: 10 }, { text: 'Untimed line', start: null }];
  const timingPath = `/api/takes/${original.id}/lyrics`;
  const timing = await request(timingPath, { lines: manual }, {}, 'PATCH');
  assert.equal(timing.status, 200);
  assert.deepEqual(timing.payload.info.manualLyrics, manual);
  assert.equal((await request(timingPath, { lines: manual.toReversed() }, {}, 'PATCH')).status, 400);
  await post(`/api/takes/${original.id}/favorite`, { favorite: true }, undefined, 200);

  const archive = await blob(`/api/projects/${project.id}/backup`);
  assert.equal(archive.subarray(0, 2).toString(), 'PK');
  const restored = await fetch(base + '/api/projects/restore', { method: 'POST', body: archive });
  assert.equal(restored.status, 201, restored.status === 201 ? undefined : await restored.text());
  const copy = await restored.json();
  assert.notEqual(copy.id, project.id);
  assert.equal(copy.name, project.name + ' (restored)');
  const withCopies = await snapshot();
  const backupTake = withCopies.takes.find(take => take.project_id === copy.id && take.name === original.name && take.kind === original.kind);
  assert.deepEqual(withCopies.takes.find(take => take.project_id === copy.id && take.kind === 'import').info.review,
    { rating: 4, notes: 'Keep the guitar.' });
  const backupArrangement = withCopies.takes.find(take => take.project_id === copy.id && take.kind === 'arrangement');
  const backupSource = withCopies.takes.find(take => take.id === backupArrangement.parent_id);
  assert.equal(backupSource.parent_id, backupTake.id);
  assert.equal(backupTake.favorite, true);
  assert.deepEqual(backupTake.info.manualLyrics, manual);
  assert.deepEqual(backupArrangement.timeline, arrangement.timeline);
  assert.deepEqual(await byTake(backupTake), await byTake(original));
  assert.deepEqual(await blob('/media/' + backupSource.stems.vocals), await blob('/media/' + stemTake.stems.vocals));
  assert.equal(withCopies.drafts[copy.id].source, backupTake.id);
  assert.notEqual(withCopies.drafts[copy.id].upload.id, uploaded.id);
  assert.equal(withCopies.personas.find(item => item.id === withCopies.drafts[copy.id].persona).reference_take, backupTake.id);
  const damaged = Buffer.from(archive);
  const waveOffset = damaged.indexOf('RIFF');
  assert(waveOffset > 0);
  damaged[waveOffset + 100] ^= 127;
  assert.equal((await fetch(base + '/api/projects/restore', { method: 'POST', body: damaged })).status, 400);
  assert.equal((await snapshot()).projects.length, withCopies.projects.length);

  const crop = await takeOf(await finish(await enqueue({ op: 'crop', project_id: project.id, parent_id: original.id, start: 2, end: 7 })));
  assert.equal(crop.duration, 5);
  assert.deepEqual(pcm(await byTake(crop)), previousSamples.subarray(byte(2), byte(7)));
  const split = await finish(await enqueue({ op: 'split', project_id: project.id, parent_id: original.id, start: 11 }));
  assert.equal((await takeOf(split)).duration, 11);
  assert.equal((await takeOf(split, 1)).duration, 19);
  const fade = await takeOf(await finish(await enqueue({ op: 'fade', project_id: project.id, parent_id: original.id,
    fadeIn: 1, fadeOut: 2 })));
  assert.equal(fade.duration, 30);
  assert.notDeepEqual(await byTake(fade), await byTake(original));

  await stop(server);
  server = start(process.execPath, ['server/server.mjs']);
  await ready();
  assert.equal((await enqueue(input, key)).id, generated.id);
  assert.equal((await get('/api/jobs/' + generated.id)).state, 'done');
  assert.equal((await snapshot()).usage.length, 0);
  const afterRestart = await snapshot();
  assert.equal(afterRestart.drafts[project.id].lyrics, draft.lyrics);
  assert.equal(afterRestart.presets[0].id, preset.id);
  assert.deepEqual(afterRestart.takes.find(take => take.id === original.id).info.manualLyrics, manual);
  assert.equal((await request('/api/jobs', { ...input, engine: 'elevenlabs', approve_cost: true },
    { 'Idempotency-Key': randomUUID() })).status, 400);

  await stop(server);
  const mockedFetch = join(directory, 'mock-elevenlabs.mjs');
  await writeFile(mockedFetch, `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (!String(url).startsWith('https://api.elevenlabs.io/')) return realFetch(url, options);
      assert.equal(options.headers['xi-api-key'], 'mock-key-for-test');
      const body = JSON.parse(options.body);
      assert.equal(body.model_id, 'music_v2_5');
      assert.equal(body.composition_plan.chunks.length, 2);
      assert.equal(body.composition_plan.chunks[1].duration_ms, 15000);
      return new Response(await readFile('public/art/night-drive.mp3'), { headers: { 'Content-Type': 'audio/mpeg' } });
    };
  `);
  server = start(process.execPath, ['--import', mockedFetch, 'server/server.mjs'], {
    ELEVENLABS_API_KEY: 'mock-key-for-test', ELEVENLABS_COST_PER_MINUTE: '0.4',
  });
  assert.equal((await ready()).elevenlabs, true);
  const cloudInput = { ...input, engine: 'elevenlabs', approve_cost: true };
  const paidKey = randomUUID();
  assert.equal((await request('/api/jobs', { ...cloudInput, approve_cost: false },
    { 'Idempotency-Key': randomUUID() })).status, 400);
  const simulated = await finish(await enqueue(cloudInput, paidKey));
  assert.equal(simulated.result.take_ids.length, 2);
  assert.equal((await takeOf(simulated)).engine, 'elevenlabs');
  assert.equal((await takeOf(simulated)).info.ai_generated, true);
  assert.equal((await enqueue(cloudInput, paidKey)).id, simulated.id);
  const usage = (await snapshot()).usage;
  assert.equal(usage.length, 2);
  assert(usage.every(row => row.estimate === 0.2 && row.state === 'received'));
  assert(!(JSON.stringify(await snapshot()).includes('mock-key-for-test')));
});
