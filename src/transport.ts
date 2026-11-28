import { useCallback, useEffect, useRef, useState } from 'react';
import { media, timelineLength, type Take, type Track, type TimeRange } from './types';

type Plan = { take: Take; tracks: Track[] | null; range?: TimeRange; auditionGain?: number };
const total = (value: Plan | null) => value ? (value.tracks ? timelineLength(value.tracks) : value.take.duration) : 0;

function offsetFor(plan: Plan, offset: number) {
  if (plan.range && (offset < plan.range.start || offset >= plan.range.end)) return plan.range.start;
  return Math.max(0, Math.min(offset, total(plan)));
}

function cachedAudio(context: AudioContext, cache: Map<string, Promise<AudioBuffer>>, path: string) {
  const location = media(path);
  const existing = cache.get(location);
  if (existing) return existing;
  const load = fetch(location).then(response => {
    if (!response.ok) throw new Error('An audio source could not be loaded.');
    return response.arrayBuffer();
  }).then(buffer => context.decodeAudioData(buffer)).catch(error => {
    if (cache.get(location) === load) cache.delete(location);
    throw error;
  });
  if (cache.size >= 12) cache.delete(cache.keys().next().value!);
  cache.set(location, load);
  return load;
}

export function useTransport(report: (message: string) => void) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [position, setPosition] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const engine = useRef<{
    context?: AudioContext; master?: GainNode; nodes: AudioNode[]; buffers: Map<string, Promise<AudioBuffer>>;
    plan: Plan | null; running: boolean; pending: boolean; token: number; offset: number; since: number; frame: number; volume: number; switchRequest: number;
  }>({ nodes: [], buffers: new Map(), plan: null, running: false, pending: false, token: 0, offset: 0, since: 0, frame: 0, volume: 0.8, switchRequest: 0 });

  const current = useCallback(() => {
    const state = engine.current;
    const elapsed = state.running && state.context ? Math.max(0, state.context.currentTime - state.since) : 0;
    const at = state.offset + elapsed;
    const range = state.plan?.range;
    return range && at >= range.end
      ? range.start + (at - range.start) % (range.end - range.start)
      : at;
  }, []);

  const halt = useCallback(() => {
    const state = engine.current;
    state.offset = current();
    state.token++;
    state.running = false;
    state.pending = false;
    cancelAnimationFrame(state.frame);
    for (const node of state.nodes) {
      if (node instanceof AudioBufferSourceNode) {
        try { node.stop(); } catch { /* The node ended before the transport stopped. */ }
      }
      node.disconnect();
    }
    state.nodes = [];
    setPlaying(false);
    setLoading(false);
  }, [current]);

  const start = useCallback(async (next: Plan, at: number) => {
    halt();
    const state = engine.current;
    const seconds = total(next);
    if (!seconds) return;
    state.plan = next;
    state.offset = offsetFor(next, at >= seconds && !next.range ? 0 : at);
    setPlan(next);
    setPosition(state.offset);
    setLoading(true);
    state.pending = true;
    const token = state.token;
    try {
      const context = state.context ??= new AudioContext();
      await context.resume();
      if (!state.master) {
        state.master = context.createGain();
        state.master.connect(context.destination);
      }
      state.master.gain.value = state.volume;
      const tracks: Track[] = next.tracks || [{
        id: 'mix', source: 'mix', volume: 1, pan: 0, mute: false, solo: false,
        eq: 0, reverb: 0, compressor: false, clips: [{ id: 'full', at: 0, start: 0, length: next.take.duration, loop: 1 }],
      }];
      const solo = tracks.some(track => track.solo);
      const audible = tracks.filter(track => !track.mute && (!solo || track.solo) && track.clips.length);
      const buffers = await Promise.all(audible.map(track => cachedAudio(context, state.buffers,
        track.source === 'mix' ? next.take.audio : next.take.stems[track.source])));
      if (state.token !== token) return;

      const when = context.currentTime + (next.tracks ? 0.035 : 0.01);
      for (const [index, track] of audible.entries()) {
        const gain = context.createGain();
        gain.gain.value = track.volume * (next.auditionGain ?? 1);
        const split = context.createChannelSplitter(2);
        const merge = context.createChannelMerger(2);
        const left = context.createGain();
        const right = context.createGain();
        left.gain.value = 1 - Math.max(0, track.pan);
        right.gain.value = 1 + Math.min(0, track.pan);
        split.connect(left, 0);
        split.connect(right, 1);
        left.connect(merge, 0, 0);
        right.connect(merge, 0, 1);
        const eq = context.createBiquadFilter();
        eq.type = 'peaking';
        eq.frequency.value = 1000;
        eq.Q.value = 0.9;
        eq.gain.value = track.eq;
        gain.connect(eq).connect(split);
        state.nodes.push(gain, eq, split, merge, left, right);
        let out: AudioNode = merge;
        if (track.compressor) {
          const compressor = context.createDynamicsCompressor();
          compressor.threshold.value = -18;
          compressor.ratio.value = 4;
          compressor.knee.value = 9;
          compressor.attack.value = .020;
          compressor.release.value = .250;
          out.connect(compressor);
          out = compressor;
          state.nodes.push(compressor);
        }
        out.connect(state.master);
        if (track.reverb) {
          for (const [ms, multiplier] of [[35, 0.33], [76, 0.23], [121, 0.14]]) {
            const delay = context.createDelay();
            delay.delayTime.value = ms / 1000;
            const wet = context.createGain();
            wet.gain.value = multiplier * track.reverb;
            out.connect(delay).connect(wet).connect(state.master);
            state.nodes.push(delay, wet);
          }
        }
        if (next.range) {
          const source = context.createBufferSource();
          source.buffer = buffers[index];
          source.loop = true;
          source.loopStart = next.range.start;
          source.loopEnd = next.range.end;
          source.connect(gain);
          source.start(when, state.offset);
          state.nodes.push(source);
          continue;
        }
        for (const clip of track.clips) {
          for (let repeat = 0; repeat < clip.loop; repeat++) {
            const begins = clip.at + clip.length * repeat;
            const elapsed = Math.max(0, state.offset - begins);
            const buffer = buffers[index];
            const sourceOffset = clip.start + elapsed;
            const available = Math.min(clip.length - elapsed, buffer.duration - sourceOffset);
            if (available <= 0) continue;
            const source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(gain);
            source.start(when + Math.max(0, begins - state.offset), sourceOffset, available);
            state.nodes.push(source);
          }
        }
      }
      state.since = when;
      state.running = true;
      state.pending = false;
      setPlaying(true);
      setLoading(false);
      function tick() {
        const time = current();
        if (time >= seconds) {
          halt();
          state.offset = 0;
          setPosition(0);
          return;
        }
        setPosition(time);
        state.frame = requestAnimationFrame(tick);
      }
      tick();
    } catch (error) {
      if (state.token === token) {
        halt();
        report(error instanceof Error ? error.message : 'Audio playback could not start.');
      }
    }
  }, [current, halt, report]);

  function choose(take: Take, tracks: Track[] | null = null, autoplay = false) {
    const next = { take, tracks };
    if (autoplay) return void start(next, 0);
    cue(next, 0);
  }
  function cue(next: Plan, offset: number) {
    halt();
    engine.current.plan = next;
    engine.current.offset = offsetFor(next, offset);
    setPlan(next);
    setPosition(engine.current.offset);
  }
  function toggle() {
    const state = engine.current;
    if (state.running || state.pending) halt();
    else if (state.plan) void start(state.plan, state.offset);
  }
  function seek(seconds: number) {
    const state = engine.current;
    if (state.plan && (state.running || state.pending)) void start(state.plan, seconds);
    else {
      state.offset = state.plan ? offsetFor(state.plan, seconds) : 0;
      setPosition(state.offset);
    }
  }
  function changeVolume(value: number) {
    engine.current.volume = value;
    if (engine.current.master) engine.current.master.gain.value = value;
    setVolume(value);
  }
  function update(take: Take, tracks: Track[], autoplay = false) {
    const state = engine.current;
    const next = { take, tracks };
    const same = state.plan?.take.id === take.id;
    if (autoplay || (same && (state.running || state.pending))) {
      void start(next, same ? current() : 0);
    } else if (same) {
      state.plan = next;
      setPlan(next);
    } else {
      choose(take, tracks);
    }
  }

  const warm = useCallback((take: Take) => {
    const state = engine.current;
    if (state.context) void cachedAudio(state.context, state.buffers, take.audio).catch(() => {});
  }, []);

  async function audition(take: Take, range?: TimeRange, at?: number, autoplay?: boolean, auditionGain?: number) {
    const state = engine.current;
    const next: Plan = { take, tracks: null, range, auditionGain };
    const resume = autoplay ?? (state.running || state.pending);
    if (!resume) return cue(next, at ?? current());

    // Decode the other take while the current one keeps playing.
    if (state.running && state.context) {
      const token = state.token;
      const request = ++state.switchRequest;
      try { await cachedAudio(state.context, state.buffers, take.audio); }
      catch (error) {
        if (token === state.token && request === state.switchRequest) {
          report(error instanceof Error ? error.message : 'Audio playback could not start.');
        }
        return;
      }
      if (token !== state.token || request !== state.switchRequest) return;
    }
    const position = at ?? current();
    await start(next, Math.min(position, Math.max(0, take.duration - 1 / 48000)));
  }

  useEffect(() => {
    const state = engine.current;
    return () => {
      cancelAnimationFrame(state.frame);
      if (state.context) void state.context.close();
    };
  }, []);

  return { plan, playing, loading, position, length: total(plan), volume, choose, toggle, seek, changeVolume, update, audition, warm };
}
export type Transport = ReturnType<typeof useTransport>;
