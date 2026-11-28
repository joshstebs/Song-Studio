import { useRef, useState, type CSSProperties, type FormEvent, type PointerEvent } from 'react';
import { ArrowDownToLine, ArrowLeft, ChevronRight, Download, Heart, Layers3,
  Move, Redo2, Undo2, Pause, Play, Repeat2, Save, Scissors, SlidersHorizontal, Sparkles, Volume2, WandSparkles } from 'lucide-react';
import { api, apiUrl, duration, humanKind, takeOrigin, media, timelineFor, timelineLength, type Clip, type Job, type JobInput, type Project, type Take, type TimeRange, type Track } from './types';
import type { Transport } from './transport';
import { useEditHistory, useEditShortcuts } from './edit-history';
import { TakeReview } from './take-review';
import { TakeHistory } from './history';
import { LyricsTiming } from './lyrics-timing';
import { SectionEditor } from './sections';
import { Artwork, Modal, Wave } from './ui';

type Edit = 'repaint' | 'extend' | 'master' | 'crop' | 'split' | 'fade' | 'replace-stem';
const editNames: Record<Edit, string> = { repaint: 'Repaint section', extend: 'Extend take', master: 'Master take', crop: 'Crop take',
  split: 'Split take', fade: 'Fade in / out', 'replace-stem': 'Replace stem' };
const colors = ['#94b56a', '#b785cc', '#dcad6d', '#6fafaa'];

export function Studio({ take, project, versions, transport, back, open, favorite, enqueue, refresh, notice }:
  { take: Take; project: Project; versions: Take[]; transport: Transport; back: () => void; open: (take: Take) => void;
    favorite: (take: Take) => void; enqueue: (input: JobInput) => Promise<Job>; refresh: () => Promise<void>; notice: (message: string) => void }) {
  const [saved] = useState(() => timelineFor(take));
  const draftKey = 'song-studio-arrangement:' + take.id;
  const [recovered] = useState<Track[] | null>(() => {
    try {
      const draft = JSON.parse(localStorage.getItem(draftKey) || 'null');
      return Array.isArray(draft) && draft.length && draft.every(track => saved.some(original => original.id === track.id && original.source === track.source)
        && Array.isArray(track.clips)) ? draft : null;
    } catch { return null; }
  });
  const [recoveryVisible, setRecoveryVisible] = useState(!!recovered);
  const [recoveryError, setRecoveryError] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [snap, setSnap] = useState('off');
  const scroll = useRef<HTMLDivElement>(null);
  const edits = useEditHistory(recovered || saved, next => {
    try {
      if (JSON.stringify(next) === JSON.stringify(saved)) localStorage.removeItem(draftKey);
      else localStorage.setItem(draftKey, JSON.stringify(next));
      setRecoveryError(false);
    } catch { setRecoveryError(true); }
    if (transport.plan?.take.id === take.id && transport.plan.tracks) transport.update(take, next);
  });
  const tracks = edits.value;
  const dirty = JSON.stringify(tracks) !== JSON.stringify(saved);
  const [selected, setSelected] = useState<{ track: string; clip: string } | null>(null);
  const [section, setSection] = useState<TimeRange | undefined>(() => {
    const { start, end } = take.info;
    if (take.kind === 'repaint' && start !== undefined && end !== undefined && end - start >= .02) {
      return { start, end: Math.min(end, take.duration) };
    }
  });
  const [comparisonId, setComparisonId] = useState('');
  const candidates = versions.filter(item => item.id !== take.id);
  const comparison = candidates.find(item => item.id === comparisonId) ?? candidates.find(item => item.id === take.parent_id)
    ?? candidates.find(item => item.parent_id === take.id) ?? candidates[0];
  const [tab, setTab] = useState<'Timeline' | 'Lyrics' | 'History'>('Timeline');
  const [modal, setModal] = useState<Edit | 'export' | null>(null);
  const [replace, setReplace] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const thisPlan = transport.plan?.take.id === take.id;
  const position = thisPlan ? transport.position : 0;
  const span = Math.max(10, Math.min(600, Math.ceil(Math.max(take.duration, timelineLength(tracks)) / 5) * 5 + 5));
  useEditShortcuts(tab === 'Timeline' && !modal && !busy, edits.undo, edits.redo);
  const bpm = take.info.bpm;
  const beat = bpm ? 60 / bpm * (take.info.signature === '6/8' ? .5 : 1) : 0;
  const step = snap === 'off' ? 0 : beat * (snap === 'bar' ? Number(take.info.signature?.split('/')[0] || 4) : 1);
  const grid = step || span / 5;
  const rulerStep = grid * Math.max(1, Math.ceil(span / (grid * zoom * 8)));
  const ticks = Array.from({ length: Math.floor(span / rulerStep) + 1 }, (_, i) => i * rulerStep);
  function quantize(at: number, maximum: number, minimum = 0) {
    const last = Math.floor(maximum / (step || 1) + 1e-8) * step;
    const first = Math.ceil(minimum / (step || 1) - 1e-8) * step;
    const value = step && last >= first ? Math.max(first, Math.min(last, Math.round(at / step) * step)) : at;
    return Math.max(minimum, Math.min(maximum, Math.round(value * 10000) / 10000));
  }
  const durationSeconds = Math.max(0, timelineLength(tracks));
  const track = tracks.find(item => selected?.track === item.id);
  const clip = track?.clips.find(item => selected?.clip === item.id);
  const drag = useRef<{ id: string; track: string; first: number; width: number; at: number } | null>(null);
  const [ghost, setGhost] = useState<{ id: string; at: number } | null>(null);

  const arrange = edits.change;
  function updateTrack(id: string, patch: Partial<Track>) {
    arrange(tracks.map(item => item.id === id ? { ...item, ...patch } : item));
  }
  function updateClip(parent: Track, id: string, patch: Partial<Clip>) {
    updateTrack(parent.id, { clips: parent.clips.map(item => item.id === id ? { ...item, ...patch } : item) });
  }
  function play() {
    if (thisPlan && transport.playing) transport.toggle();
    else transport.update(take, tracks, true);
  }
  function seek(at: number) {
    if (!thisPlan) transport.choose(take, tracks);
    transport.seek(Math.min(at, durationSeconds));
  }
  function beginClip(event: PointerEvent<HTMLButtonElement>, parent: Track, item: Clip) {
    setSelected({ track: parent.id, clip: item.id });
    if (event.button !== 0) return;
    const width = event.currentTarget.parentElement!.getBoundingClientRect().width;
    drag.current = { id: item.id, track: parent.id, first: event.clientX, width, at: item.at };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveClip(event: PointerEvent<HTMLButtonElement>, item: Clip) {
    if (!drag.current) return;
    const { first, width, at } = drag.current;
    if (Math.abs(event.clientX - first) < 3 && !ghost) return;
    const target = Math.min(600 - item.length * item.loop, span, Math.max(0, at + (event.clientX - first) / width * span));
    setGhost({ id: item.id, at: quantize(target, Math.min(span, 600 - item.length * item.loop)) });
  }
  function placeClip(parent: Track, item: Clip) {
    if (ghost?.id === item.id) updateClip(parent, item.id, { at: ghost.at });
    setGhost(null);
    drag.current = null;
  }
  function splitClip(parent: Track, item: Clip) {
    const at = position > item.at && position < item.at + item.length ? position : item.at + item.length / 2;
    const split = (step ? quantize(at, item.at + item.length, item.at) : at) - item.at;
    if (split < 0.02 || item.length - split < 0.02 || parent.clips.length >= 30) return;
    updateTrack(parent.id, { clips: parent.clips.flatMap(original => original.id !== item.id ? [original] : [
      { ...item, length: split, loop: 1 },
      { id: crypto.randomUUID(), at: item.at + split, start: item.start + split, length: item.length - split, loop: 1 },
    ]) });
  }

  async function saveArrangement() {
    setBusy(true); setError('');
    try {
      const savedTake = await api<Take>(`/takes/${take.id}/arrangement`, { timeline: tracks });
      try { localStorage.removeItem(draftKey); } catch { /* Storage may be unavailable. */ }
      await refresh();
      open(savedTake);
      notice('Arrangement saved as a new take');
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  async function separate() {
    setBusy(true); setError('');
    try {
      await enqueue({ op: 'separate', project_id: take.project_id, parent_id: take.id });
      notice('Stem separation queued');
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  async function exportFile(format: string) {
    setBusy(true); setError('');
    try {
      const output = await api<{ url: string }>(`/takes/${take.id}/exports`, { format, timeline: tracks });
      const link = document.createElement('a');
      link.href = apiUrl(output.url);
      link.download = take.name + '.' + format;
      link.click();
      await refresh();
      notice(`${format.toUpperCase()} ready`);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  async function prefer(item: Take) {
    try {
      await api(`/takes/${item.id}/select`, {});
      await refresh();
      notice('Preferred take selected');
    } catch (cause) { setError((cause as Error).message); }
  }

  return <div className="editor-page">
    <button className="back-button" onClick={back}><ArrowLeft size={16} /> Library</button>
    <div className="editor-title"><Artwork take={take} /><div><div className="eyeline">{project.name} <ChevronRight size={12} /> {humanKind(take.kind)}</div>
      <h1>{take.name}</h1><p>{duration(take.duration)}{take.info.bpm ? ` · ${take.info.bpm} BPM` : ''}{take.info.key ? ` · ${take.info.key}` : ''} · {takeOrigin(take)}</p></div>
      <div className="editor-actions"><TakeReview take={take} refresh={refresh} notice={notice} /><button className="secondary fav-button" onClick={() => favorite(take)} aria-label={take.favorite ? 'Remove favorite' : 'Favorite take'}><Heart size={17} fill={take.favorite ? 'currentColor' : 'none'} /></button>
        <button className="primary" onClick={() => { setModal('export'); setError(''); }}><Download size={16} /> Export</button></div></div>
    <div className="view-tabs">{(['Timeline', 'Lyrics', 'History'] as const).map(item => <button key={item} className={tab === item ? 'tab-active' : ''} onClick={() => setTab(item)}>{item}</button>)}</div>
    {tab === 'Timeline' && <>
      <SectionEditor take={take} candidates={candidates} comparison={comparison} chooseComparison={setComparisonId}
        transport={transport} section={section} setSection={setSection} repaint={() => { setError(''); setModal('repaint'); }} />
      <section className="panel timeline-panel">
        <div className="timeline-bar">
          <button className="secondary" onClick={play}>{thisPlan && transport.playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />} Play mix</button>
          <span className="timeline-time">{duration(position)} / {duration(durationSeconds)}</span>
          <div className="timeline-tools"><button className="secondary" disabled={busy} onClick={() => void separate()}><Layers3 size={16} /> Separate stems</button>
            <button className="secondary" disabled={!dirty || busy} onClick={() => void saveArrangement()}><Save size={16} /> Save arrangement</button></div>
        </div>
        <div className="timeline-controls">
          <button className="secondary" disabled={!edits.canUndo || busy} onClick={edits.undo}><Undo2 size={15} /> Undo</button>
          <button className="secondary" disabled={!edits.canRedo || busy} onClick={edits.redo}><Redo2 size={15} /> Redo</button>
          <label>Zoom<select aria-label="Zoom" value={zoom} onChange={event => {
            const next = +event.target.value;
            const offset = scroll.current?.scrollLeft || 0;
            setZoom(next);
            requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollLeft = offset * next / zoom; });
          }}>{[1, 2, 4, 8, 16].map(value => <option key={value} value={value}>{value === 1 ? 'Fit' : value + '×'}</option>)}</select></label>
          <label>Snap<select aria-label="Snap" value={snap} disabled={!beat} onChange={event => setSnap(event.target.value)}>
            <option value="off">{beat ? 'Off' : 'Off · no BPM'}</option><option value="beat">Beats</option><option value="bar">Bars</option>
          </select></label>
          {dirty && <button className="secondary" disabled={busy} onClick={() => { edits.change(saved); setRecoveryVisible(false); }}>Discard edits</button>}
        </div>
        {recoveryVisible && dirty && <p className="timeline-recovery" role="status">Recovered an unsaved arrangement.</p>}
        {recoveryError && <p className="error" role="alert">Browser storage is unavailable. Save the arrangement to keep these edits.</p>}
        <div className="timeline-scroll" ref={scroll}><div className="timeline-content" style={{ width: 'calc(137px + (100% - 137px) * ' + zoom + ')', minWidth: 137 + 288 * zoom }}>
          <div className="ruler-head"><span>Tracks</span><div className="ruler" onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            seek((event.clientX - rect.left) / rect.width * span);
          }}>
            {ticks.map(at => <span key={at} style={{ left: `${at / span * 100}%` }}>{at.toFixed(at % 1 && rulerStep < 5 ? 1 : 0)}s</span>)}
          </div></div>
          {tracks.map((item, i) => <div className="timeline-row" key={item.id} style={{ '--track-color': colors[i % 4] } as CSSProperties}>
            <div className="track-controls"><strong><span />{humanKind(item.source)}</strong>
              <div className="track-actions">
                <button title="Mute track" aria-label={`Mute ${humanKind(item.source)}`} aria-pressed={item.mute} className={item.mute ? 'track-active' : ''} onClick={() => updateTrack(item.id, { mute: !item.mute })}>M</button>
                <button title="Solo track" aria-label={`Solo ${humanKind(item.source)}`} aria-pressed={item.solo} className={item.solo ? 'track-active' : ''} onClick={() => updateTrack(item.id, { solo: !item.solo })}>S</button>
                <input type="range" onPointerDown={edits.beginGesture} min="0" max="2" step=".02" value={item.volume} onChange={e => updateTrack(item.id, { volume: +e.target.value })} aria-label={`${humanKind(item.source)} volume`} />
              </div></div>
            <div className="track-lane" style={{ backgroundSize: `${rulerStep / span * 100}% 100%` }}><div className="timeline-playhead" style={{ left: `${position / span * 100}%` }} />
              {item.clips.map(piece => <button key={piece.id} className={`audio-clip ${selected?.clip === piece.id ? 'clip-selected' : ''}`}
                style={{ left: `${(ghost?.id === piece.id ? ghost.at : piece.at) / span * 100}%`, width: `${piece.length * piece.loop / span * 100}%` }}
                onClick={() => setSelected({ track: item.id, clip: piece.id })}
                onPointerDown={e => beginClip(e, item, piece)} onPointerMove={e => moveClip(e, piece)} onPointerUp={() => placeClip(item, piece)}
                onPointerCancel={() => { drag.current = null; setGhost(null); }}
                aria-label={`Select ${humanKind(item.source)} clip at ${duration(piece.at)}`}>
                <span>{humanKind(item.source)} {piece.loop > 1 && `×${piece.loop}`}</span><Wave values={take.waveform.slice(0, 72)} /></button>)}</div>
          </div>)}
        </div></div>
        {track && clip && <div className="clip-settings"><div className="panel-title"><Move size={16} /><h3>Clip controls</h3></div><div className="field-row">
          <label>Position (s)<input type="number" step=".1" min="0" max={600 - clip.length * clip.loop} value={clip.at} onChange={e => updateClip(track, clip.id, { at: quantize(+e.target.value, 600 - clip.length * clip.loop) })} /></label>
          <label>Trim start (s)<input type="number" step=".1" min="0" max={take.duration - clip.length} value={clip.start} onChange={e => updateClip(track, clip.id, { start: quantize(+e.target.value, take.duration - clip.length) })} /></label>
          <label>Length (s)<input type="number" step=".1" min=".02" max={take.duration - clip.start} value={clip.length} onChange={e => updateClip(track, clip.id, { length: quantize(+e.target.value, Math.min(take.duration - clip.start, (600 - clip.at) / clip.loop), .02) })} /></label>
          <button className="secondary" disabled={clip.loop >= 8 || clip.at + clip.length * (clip.loop + 1) > 600} onClick={() => updateClip(track, clip.id, { loop: clip.loop + 1 })}><Repeat2 size={15} /> Loop ×{clip.loop}</button>
          {clip.loop > 1 && <button className="secondary" onClick={() => updateClip(track, clip.id, { loop: 1 })}>Reset loop</button>}
          <button className="secondary" onClick={() => splitClip(track, clip)}><Scissors size={15} /> Split clip</button>
        </div></div>}
      </section>
      <div className="editor-grid">
        <section className="panel tool-panel"><div className="panel-heading"><div className="panel-title"><WandSparkles size={17} /><h2>Take edits</h2></div></div>
          <div className="tool-buttons">{(['repaint', 'extend', 'master', 'crop', 'split', 'fade'] as Edit[]).map(op => <button key={op} className="secondary" onClick={() => { setError(''); setModal(op); }}>{editNames[op]}</button>)}</div>
          <p className="muted">Each edit saves a new take in History.</p>
        </section>
        <section className="panel tool-panel"><div className="panel-heading"><div className="panel-title"><SlidersHorizontal size={17} /><h2>Mixer</h2></div></div>
          {tracks.map(item => <details className="mixer-track" key={item.id}><summary><Volume2 size={15} /> {humanKind(item.source)}</summary>
            <div className="mixer-controls">
              <label>Pan <input type="range" onPointerDown={edits.beginGesture} min="-1" max="1" step=".05" value={item.pan} onChange={e => updateTrack(item.id, { pan: +e.target.value })} /></label>
              <label>EQ <input type="range" onPointerDown={edits.beginGesture} min="-18" max="18" step="1" value={item.eq} onChange={e => updateTrack(item.id, { eq: +e.target.value })} /></label>
              <label>Reverb <input type="range" onPointerDown={edits.beginGesture} min="0" max="1" step=".05" value={item.reverb} onChange={e => updateTrack(item.id, { reverb: +e.target.value })} /></label>
              <label><input type="checkbox" checked={item.compressor} onChange={e => updateTrack(item.id, { compressor: e.target.checked })} /> Compressor</label>
            </div>
            {take.stems[item.source] && <div className="tool-buttons"><a className="secondary" download={`${take.name} - ${item.source}.wav`} href={media(take.stems[item.source])}><ArrowDownToLine size={14} /> WAV</a>
              <button className="secondary" onClick={() => { setReplace(item.source); setError(''); setModal('replace-stem'); }}>Replace stem</button></div>}
          </details>)}</section>
      </div>
    </>}
    {tab === 'Lyrics' && <LyricsTiming take={take} transport={transport} refresh={refresh} notice={notice} />}
    {tab === 'History' && <TakeHistory current={take} project={project} versions={versions} comparison={comparison}
      chooseComparison={setComparisonId} open={open} favorite={favorite} prefer={prefer} audition={() => {
        setTab('Timeline');
        requestAnimationFrame(() => document.getElementById('section-editor')?.scrollIntoView({ block: 'start' }));
      }} />}
    {error && !modal && <p className="error" role="alert">{error}</p>}
    {modal === 'export' && <Modal title="Export take" close={() => !busy && setModal(null)}>
      <p className="muted">WAV and MP3 render the current track settings. Project JSON contains the take history, lyrics, and settings.</p>
      <div className="modal-actions"><button className="secondary" disabled={busy} onClick={() => void exportFile('json')}>Project JSON</button>
        <button className="secondary" disabled={busy} onClick={() => void exportFile('mp3')}>MP3</button>
        <button className="primary" disabled={busy} onClick={() => void exportFile('wav')}><Download size={16} /> {busy ? 'Rendering…' : 'WAV'}</button></div>
      <p className="muted">MIDI export is unavailable for generated audio.</p>{error && <p className="error" role="alert">{error}</p>}
    </Modal>}
    {modal && modal !== 'export' && <EditDialog operation={modal} take={take} at={position} selection={section} stem={replace} close={() => setModal(null)} enqueue={async input => {
      await enqueue(input); setModal(null); notice(`${editNames[modal]} queued`);
    }} />}
  </div>;
}

function EditDialog({ operation, take, at, selection, stem, close, enqueue }: { operation: Edit; take: Take; at: number; selection?: TimeRange; stem: string;
  close: () => void; enqueue: (input: JobInput) => Promise<void> }) {
  const duration = take.duration;
  const interval = operation === 'repaint' || operation === 'crop' ? selection : undefined;
  const defaultEnd = operation === 'repaint' && at < duration * .66 - .02 ? duration * .66 : duration;
  const [start, setStart] = useState(interval?.start ?? Math.floor(Math.min(duration - .02, at || (operation === 'split' ? duration / 2 : duration / 3)) * 1000) / 1000);
  const [end, setEnd] = useState(interval?.end ?? Math.floor(defaultEnd * 1000) / 1000);
  const [extra, setExtra] = useState(30);
  const [fadeIn, setFadeIn] = useState(1);
  const [fadeOut, setFadeOut] = useState(2);
  const [profile, setProfile] = useState('streaming');
  const [prompt, setPrompt] = useState(take.info.prompt || '');
  const [lyrics, setLyrics] = useState(take.info.lyrics || '');
  const [sectionIndex, setSectionIndex] = useState(-1);
  const sections = [...lyrics.matchAll(/^\[([^\]\n]+)\][ \t]*$/gm)];
  const section = sections[sectionIndex];
  const sectionStart = section ? section.index + section[0].length : 0;
  const sectionEnd = section ? sections[sectionIndex + 1]?.index ?? lyrics.length : lyrics.length;
  function changeLyrics(text: string) {
    if (!section) setLyrics(text);
    else setLyrics((lyrics.slice(0, sectionStart).trimEnd() + '\n' + text + '\n\n' + lyrics.slice(sectionEnd)).slice(0, 4096));
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { await enqueue({ op: operation, project_id: take.project_id, parent_id: take.id,
      start: operation === 'crop' || operation === 'repaint' ? start : Math.max(0.02, start), end: Math.min(end, duration),
      extra, fadeIn, fadeOut, profile, prompt, lyrics, stem: stem || undefined, seed: operation === 'repaint' || operation === 'replace-stem' ? (take.seed + 1) % 2147483648 : undefined }); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <Modal title={editNames[operation]} close={() => !busy && close()}>
    <form className="modal-form" onSubmit={send}>
      {operation === 'repaint' && <p className="muted">Mark the section in seconds. Update the prompt or replace its lyrics below.</p>}
      {operation === 'master' && <><p className="muted">Apply high-pass cleanup, tonal shaping, gentle bus compression, and EBU R128 loudness normalization.</p>
        <label className="stack-label">Mastering profile<select aria-label="Mastering profile" value={profile} onChange={e => setProfile(e.target.value)}>
          <option value="streaming">Streaming · -14 LUFS balanced</option>
          <option value="warm">Warm · Low-mid body & smooth highs</option>
          <option value="bright">Bright · Vocal presence & air</option>
          <option value="club">Club · -11 LUFS punchy master</option>
        </select></label></>}
      {['repaint', 'crop', 'split'].includes(operation) && <div className="field-row">
        <label>{operation === 'split' ? 'Split at (seconds)' : 'Start (seconds)'}<input type="number" min={operation === 'split' ? '.02' : '0'} max={duration - 0.02} step=".001" value={start} onChange={e => setStart(+e.target.value)} required /></label>
        {operation !== 'split' && <label>End (seconds)<input type="number" min={start + 0.02} max={Math.ceil(duration * 1000) / 1000} step=".001" value={end} onChange={e => setEnd(+e.target.value)} required /></label>}
      </div>}
      {operation === 'extend' && <label className="stack-label">Additional seconds<input type="number" min="5" max={Math.min(180, 600 - duration)} value={extra} onChange={e => setExtra(+e.target.value)} required /></label>}
      {operation === 'fade' && <div className="field-row">
        <label>Fade in (seconds)<input type="number" min="0" max={duration} step=".01" value={fadeIn} onChange={e => setFadeIn(+e.target.value)} /></label>
        <label>Fade out (seconds)<input type="number" min="0" max={duration} step=".01" value={fadeOut} onChange={e => setFadeOut(+e.target.value)} /></label>
      </div>}
      {['repaint', 'extend', 'replace-stem'].includes(operation) && <><label className="stack-label">{operation === 'replace-stem' ? `Directions for ${humanKind(stem).toLowerCase()}` : 'Music prompt'}<textarea className="paper" maxLength={480} value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
        {operation === 'repaint' && !!sections.length && <label className="stack-label">Lyrics section<select value={sectionIndex} onChange={e => setSectionIndex(+e.target.value)}>
          <option value={-1}>All lyrics</option>{sections.map((item, index) => <option key={index} value={index}>{item[1]}</option>)}</select></label>}
        <label className="stack-label">Lyrics<textarea className="paper" maxLength={4096} value={section ? lyrics.slice(sectionStart, sectionEnd).replace(/^\r?\n/, '').replace(/\r?\n\r?\n$/, '') : lyrics} onChange={e => changeLyrics(e.target.value)} /></label></>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" className="secondary" onClick={close} disabled={busy}>Cancel</button>
        <button className="primary" type="submit" disabled={busy}><Sparkles size={16} /> {busy ? 'Queuing…' : editNames[operation]}</button></div>
    </form>
  </Modal>;
}
