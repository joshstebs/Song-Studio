export type Page = 'Create' | 'Library' | 'Personas' | 'Job queue' | 'Studio' | 'Settings';
export type Project = { id: string; name: string; note: string; active_take: string | null; created: number };
export type TimeRange = { start: number; end: number };
export type LyricLine = { text: string; start: number | null };
export type QualityTier = 'fast' | 'balanced' | 'quality';
export type ComposeSettings = {
  mode: 'generate' | 'cover' | 'lego' | 'vocal-to-bgm'; engine: 'local' | 'elevenlabs'; quality?: QualityTier; tags: string[];
  length: string; bpm: string; count: '2' | '3' | '4'; key: string; signature: string; language: string; seed: string; instrumental: boolean;
};
export type Draft = ComposeSettings & { title: string; prompt: string; lyrics: string; persona: string; source: string;
  upload: { id: string; name: string } | null };
export type Preset = { id: string; name: string; settings: ComposeSettings; created: number };
export const blankDraft: Draft = {
  mode: 'generate', engine: 'local', quality: 'balanced', tags: [], length: '30', bpm: '', count: '2', key: '', signature: '4/4',
  language: 'unknown', seed: '', instrumental: false, title: '', prompt: '', lyrics: '', persona: '', source: '', upload: null,
};
export type Clip = { id: string; at: number; start: number; length: number; loop: number };
export type Track = {
  id: string; source: string; volume: number; pan: number; mute: boolean; solo: boolean;
  eq: number; reverb: number; compressor: boolean; clips: Clip[];
};
export type TakeTelemetry = {
  generation_seconds: number; peak_vram_gib?: number | null; steps?: number;
  quality?: QualityTier; dtype?: string; device?: string; estimated_gpu_cost_usd?: number;
};
export type Take = {
  id: string; project_id: string; parent_id: string | null; name: string; kind: string; engine: string; model: string;
  seed: number; duration: number; audio: string; stems: Record<string, string>; waveform: number[];
  timeline: Track[] | null; favorite: boolean; created: number;
  info: { imported?: boolean; review?: { notes: string; rating: number }; lyrics?: string; prompt?: string; tags?: string[]; cover?: string; key?: string; bpm?: number; signature?: string;
    quality?: QualityTier; profile?: string; telemetry?: TakeTelemetry;
    preview?: boolean; instrumental?: boolean; persona_id?: string; language?: string; start?: number; end?: number; manualLyrics?: LyricLine[]; timings?: { text: string; start: number; end?: number; tokens?: { text: string; start: number; end: number }[] }[] };
};
export type Persona = { id: string; project_id: string; name: string; reference_take: string; tags: string[]; adapter: string | null };
export type Job = {
  id: string; project_id: string; state: 'queued' | 'running' | 'cancelling' | 'cancelled' | 'done' | 'failed';
  options: { op: string; name: string; count: number; quality?: QualityTier }; result: { take_ids?: string[]; lyrics?: string } | null;
  error: string | null; created: number; updated: number; started: number | null; phase: string | null; progress: number | null; cancellable: boolean;
};
export type Snapshot = { projects: Project[]; drafts: Record<string, Draft>; presets: Preset[]; takes: Take[]; personas: Persona[]; jobs: Job[];
  exports: { id: string; take_id: string; format: string; path: string; created: number }[];
  usage: { job_id: string; take_index: number; engine?: string; seconds: number; estimate: number | null; state: string; created: number }[] };
export type Health = {
  inference: {
    engine: string; configured: boolean; selectedModel: string | null; loadedModel?: string;
    device: string; gpu?: string; vramGiB?: number; dtype?: string; offload?: boolean; separation?: string;
  };
  elevenlabs: boolean;
  remoteInference?: boolean;
  r2?: { configured: boolean; bucket: string | null; prefix: string | null; maxGiB: number | null };
};
export type GpuProviderStatus = {
  provider: 'vast' | 'gcp'; configured: boolean; name: string; status: string; hourlyUsd: number | null;
  zone?: string; machineType?: string; startedAt?: string | null; autoStopAt?: string | null;
  elapsedMinutes?: number; estimatedCostUsd?: number; startBlockedReason?: string;
  canStart?: boolean; canStop?: boolean; error?: string;
};
export type GpuOverview = {
  providers: { vast: GpuProviderStatus; gcp: GpuProviderStatus };
  budget: {
    dailySpentUsd: number; lifetimeSpentUsd: number; maxSessionUsd: number | null;
    dailyBudgetUsd: number | null; defaultHourlyUsd: number; idleShutdownMinutes: number; idleMinutes: number;
  };
};
export type JobInput = { op: string; project_id: string; [key: string]: unknown };

export const API_BASE = ((import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_BASE || '').replace(/\/+$/, '');
export const apiUrl = (path: string) => (path.startsWith('http://') || path.startsWith('https://') ? path : API_BASE + path);

export async function api<T>(path: string, data?: unknown, method = 'POST', headers?: Record<string, string>): Promise<T> {
  const response = await fetch(apiUrl('/api' + path), data !== undefined || method !== 'POST'
    ? { method, headers: { 'Content-Type': 'application/json', ...headers }, body: data === undefined ? undefined : JSON.stringify(data) }
    : undefined);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'The studio request failed.');
  return payload;
}
export const media = (path: string) => apiUrl('/media/' + path);
export function duration(seconds: number) {
  const n = Math.max(0, Math.round(seconds));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}
export function timelineFor(take: Take): Track[] {
  if (take.timeline) return take.timeline;
  const sources = Object.keys(take.stems).length ? ['vocals', 'drums', 'bass', 'other'].filter(key => take.stems[key]) : ['mix'];
  return sources.map(source => ({
    id: source, source, volume: 1, pan: 0, mute: false, solo: false, eq: 0, reverb: 0, compressor: false,
    clips: [{ id: source + '-1', at: 0, start: 0, length: take.duration, loop: 1 }],
  }));
}
export const timelineLength = (tracks: Track[]) => Math.max(0, ...tracks.flatMap(track => track.clips.map(clip => clip.at + clip.loop * clip.length)));
export const humanKind = (kind: string) => ({
  import: 'Imported audio', generate: 'Original', example: 'Example', lego: 'Layered', cover: 'Cover', extend: 'Extension', repaint: 'Repaint',
  separate: 'Stems', 'replace-stem': 'Stem replacement', crop: 'Crop', split: 'Split', fade: 'Fade', master: 'Mastered', arrangement: 'Arrangement',
  'vocal-to-bgm': 'Vocal to backing track', lyrics: 'Lyrics assist', mix: 'Mix', vocals: 'Vocals', drums: 'Drums', bass: 'Bass', other: 'Harmony / other',
}[kind] || kind);

export const takeOrigin = (take: Take) => take.info.imported ? 'Imported audio' : take.info.preview ? 'Offline example' : 'AI-generated';
