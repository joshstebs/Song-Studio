import { useEffect, useMemo, useState } from 'react';
import { AudioLines, Pause, Play, Repeat2, RotateCcw, WandSparkles } from 'lucide-react';
import type { Transport } from './transport';
import { api, humanKind, type Take, type TimeRange } from './types';
import { precision, timecode, WaveformEditor } from './waveform-editor';

export function SectionEditor({ take, candidates, comparison, chooseComparison, transport, section, setSection, repaint }:
  { take: Take; candidates: Take[]; comparison?: Take; chooseComparison: (id: string) => void; transport: Transport;
    section?: TimeRange; setSection: (range?: TimeRange) => void; repaint: () => void }) {
  const [context, setContext] = useState(2);
  const [match, setMatch] = useState<{ a: string; b: string; levels: [number, number] }>();
  const [measuring, setMeasuring] = useState(false);
  const [matchError, setMatchError] = useState('');
  const matched = match?.a === take.id && match.b === comparison?.id ? match : undefined;
  const active = transport.plan?.take.id;
  const side = active === comparison?.id && comparison ? comparison : take;
  const auditioning = active === take.id || !!comparison && active === comparison.id;
  const playing = auditioning && (transport.playing || transport.loading);
  const position = auditioning ? transport.position : 0;
  const range = auditioning ? transport.plan?.range : undefined;
  const manualEnd = Math.floor(take.duration * 1000) / 1000;
  const peaks = useMemo(() => {
    if (side.duration === take.duration) return side.waveform;
    return side.waveform.map((_, index) => side.waveform[Math.floor(index * take.duration / side.duration)] ?? 0);
  }, [side.duration, side.waveform, take.duration]);

  function windowFor(item: Take, selected: TimeRange, extra = context) {
    const start = Math.max(0, selected.start - extra);
    const end = Math.min(item.duration, take.duration, selected.end + extra);
    return selected.start + 0.02 <= item.duration && end - start >= 0.02 ? { start, end } : undefined;
  }
  function audition(item: Take, interval?: TimeRange, at?: number, autoplay?: boolean, levels = matched?.levels) {
    const gain = levels ? 10 ** ((Math.min(...levels) - levels[item.id === take.id ? 0 : 1]) / 20) : 1;
    return transport.audition(item, interval, at, autoplay, gain);
  }
  async function toggleMatch() {
    if (!comparison) return;
    if (matched) {
      setMatch(undefined);
      if (auditioning) void transport.audition(side, range);
      return;
    }
    setMeasuring(true); setMatchError('');
    try {
      const [first, second] = await Promise.all([take, comparison].map(item => api<{ lufs: number | null }>(`/takes/${item.id}/loudness`)));
      if (first.lufs === null || second.lufs === null) throw new Error('Loudness matching needs audible audio in both takes.');
      const levels: [number, number] = [first.lufs, second.lufs];
      setMatch({ a: take.id, b: comparison.id, levels });
    } catch (error) { setMatchError((error as Error).message); }
    finally { setMeasuring(false); }
  }
  function select(next?: TimeRange) {
    setSection(next);
    if (range) void audition(side, next && windowFor(side, next));
  }
  function bounds(edge: keyof TimeRange, raw: string) {
    if (!raw || !Number.isFinite(+raw)) return;
    const at = Math.max(0, Math.min(manualEnd, precision(+raw)));
    const previous = section ?? { start: 0, end: manualEnd };
    select(edge === 'start'
      ? { start: Math.min(at, precision(previous.end - 0.02)), end: previous.end }
      : { start: previous.start, end: Math.max(at, precision(previous.start + 0.02)) });
  }
  function switchTo(next: Take) {
    const nextRange = range && section ? windowFor(next, section) : undefined;
    void audition(next, nextRange, auditioning ? undefined : 0);
  }
  function changeComparison(id: string) {
    if (side.id !== take.id) switchTo(take);
    setMatch(undefined);
    setMatchError('');
    chooseComparison(id);
  }
  function play() {
    if (playing) transport.toggle();
    else void audition(side, range, position, true);
  }
  function loop() {
    if (range) void audition(side);
    else if (section) {
      const next = windowFor(side, section);
      if (next) void audition(side, next, next.start, true);
    }
  }

  useEffect(() => {
    if (matched && auditioning && transport.plan?.tracks === null) void audition(side, range);
  }, [matched]);

  const warm = transport.warm;
  const canWarm = transport.playing;
  useEffect(() => {
    if (!comparison || !canWarm) return;
    warm(take);
    warm(comparison);
  }, [comparison?.audio, take.audio, canWarm, warm]);

  const canLoop = !!section && !!windowFor(side, section);
  const canCompare = !range || !section || !comparison || !!windowFor(comparison, section);

  return <section id="section-editor" className="panel tool-panel section-editor">
    <div className="panel-heading"><div className="panel-title"><AudioLines size={17} /><h2>Section editor</h2></div>
      <span className="timeline-time">{timecode(position)} / {timecode(take.duration)}</span>
    </div>
    <div className="section-audition">
      <div className="section-ab" aria-label="A/B takes">
        <button className={`secondary ${side.id === take.id ? 'is-active' : ''}`} aria-pressed={side.id === take.id}
          onClick={() => switchTo(take)}>A <span>{take.name}{comparison?.name === take.name ? ' · ' + humanKind(take.kind) : ''}</span></button>
        <button className={`secondary ${comparison && side.id === comparison.id ? 'is-active' : ''}`}
          aria-pressed={!!comparison && side.id === comparison.id} disabled={!comparison || !canCompare}
          onClick={() => comparison && switchTo(comparison)}>B <span>{comparison?.name || 'No comparison take'}{comparison?.name === take.name ? ' · ' + humanKind(comparison.kind) : ''}</span></button>
      </div>
      {!!candidates.length && <label className="section-choice">Compare with<select value={comparison?.id || ''} aria-label="Compare with" disabled={measuring} onChange={event => changeComparison(event.target.value)}>
        {candidates.map(item => <option key={item.id} value={item.id}>{item.name}{item.id === take.parent_id ? ' · Parent' : ''}</option>)}
      </select></label>}
    </div>
    {comparison && <div className="tool-buttons">
      <button className="secondary" aria-pressed={!!matched} disabled={measuring} onClick={() => void toggleMatch()}>
        {measuring ? 'Measuring loudness…' : matched ? 'Loudness match on' : 'Match loudness'}</button>
      {matched && <span className="section-hint">Applies to source playback at the quieter take’s level.</span>}
      {matchError && <span className="error" role="alert">{matchError}</span>}
    </div>}
    <WaveformEditor peaks={peaks} length={take.duration} position={position} selection={section} loop={range}
      label="Section waveform playhead" seek={at => void audition(side, range, Math.min(side.duration, at), playing)} select={select} />
    <div className="section-tools">
      <button className="secondary" onClick={play} aria-label={playing ? 'Pause audition' : 'Play audition'}>
        {playing ? <Pause size={15} /> : <Play size={15} />} {playing ? 'Pause' : 'Play'}</button>
      <button className={`secondary ${range ? 'is-active' : ''}`} aria-pressed={!!range} disabled={!canLoop && !range} onClick={loop}><Repeat2 size={15} /> {range ? 'Stop loop' : 'Loop section'}</button>
      <label>Context<select value={context} onChange={event => {
        const seconds = +event.target.value;
        setContext(seconds);
        if (range && section) void audition(side, windowFor(side, section, seconds));
      }} aria-label="Loop context">
        {[0, 1, 2, 4].map(seconds => <option key={seconds} value={seconds}>{seconds} s</option>)}
      </select></label>
      <div className="section-times">
        <label>Start<input aria-label="Section start" type="number" step=".001" min="0" max={manualEnd} value={section?.start ?? ''} placeholder="0" onChange={event => bounds('start', event.target.value)} /></label>
        <label>End<input aria-label="Section end" type="number" step=".001" min="0.02" max={manualEnd} value={section?.end ?? ''} placeholder={String(manualEnd)} onChange={event => bounds('end', event.target.value)} /></label>
      </div>
      {section && <button className="icon-btn" title="Clear section" aria-label="Clear section" onClick={() => select()}><RotateCcw size={15} /></button>}
      <button className="primary section-repaint" onClick={repaint} disabled={!section}><WandSparkles size={15} /> Repaint selection</button>
    </div>
    <p className="section-hint">{!canCompare ? 'Take B ends before the selected section.' : section
      ? `${timecode(section.start)} to ${timecode(section.end)} selected on take A`
      : 'Drag across the source waveform or enter start and end times to select a section.'}</p>
  </section>;
}
