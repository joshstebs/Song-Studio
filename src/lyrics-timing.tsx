import { useState } from 'react';
import { LocateFixed, Mic, Pause, Play, Save, Timer } from 'lucide-react';
import { api, type LyricLine, type Take } from './types';
import type { Transport } from './transport';
import { useEditHistory, useEditShortcuts } from './edit-history';
import { Empty } from './ui';
import { precision, timecode, WaveformEditor } from './waveform-editor';

const isSectionHeader = (text: string) => /^\[[^\]]+\]$/.test(text.trim());

function normalizedCues(take: Take) {
  if (take.info.manualLyrics) return [];
  return (take.info.timings || []).filter(cue => cue.text.trim() && !isSectionHeader(cue.text));
}

function fromLyrics(take: Take): LyricLine[] {
  if (take.info.manualLyrics) return take.info.manualLyrics;
  const cues = normalizedCues(take);
  if (cues.length) return cues.map(cue => ({ text: cue.text.trim().replace(/\s*\n\s*/g, ' '), start: cue.start }));
  return parseLines(take.info.lyrics || '');
}

function parseLines(text: string): LyricLine[] {
  return text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !isSectionHeader(line)).map(text => ({ text, start: null }));
}

export function LyricsTiming({ take, transport, refresh, notice }: { take: Take; transport: Transport;
  refresh: () => Promise<void>; notice: (message: string) => void }) {
  const [editing, setEditing] = useState(false);
  const history = useEditHistory<LyricLine[]>([], (next, previous) => {
    const text = next.map(line => line.text).join('\n');
    if (text !== previous.map(line => line.text).join('\n')) setEntry(text);
  });
  const lines = history.value;
  const [selected, setSelected] = useState(0);
  const [entry, setEntry] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEditShortcuts(editing && !busy, history.undo, history.redo);
  const here = transport.plan?.take.id === take.id;
  const position = here ? Math.min(transport.position, take.duration) : 0;
  const playing = here && (transport.playing || transport.loading);
  const linesToRead = editing ? lines : fromLyrics(take);
  const cues = normalizedCues(take);
  const active = linesToRead.reduce((last, line, i) => line.start !== null && position >= line.start ? i : last, -1);
  const timedCue = cues.findIndex((cue, i) => position >= cue.start && position < (cue.end ?? cues[i + 1]?.start ?? take.duration));

  function edit() {
    const current = fromLyrics(take);
    history.reset(current); setEntry(current.map(line => line.text).join('\n'));
    const untimed = current.findIndex(line => line.start === null);
    setSelected(untimed < 0 ? 0 : untimed);
    setError(''); setEditing(true);
  }
  function applyText() {
    const oldLines = new Map<string, (number | null)[]>();
    for (const line of lines) {
      if (!oldLines.has(line.text)) oldLines.set(line.text, []);
      oldLines.get(line.text)!.push(line.start);
    }
    const next = parseLines(entry).map(line => ({ ...line, start: oldLines.get(line.text)?.shift() ?? null }));
    history.change(next);
    setEntry(next.map(line => line.text).join('\n'));
    setSelected(Math.max(0, next.findIndex(line => line.start === null)));
    setError('');
    return next;
  }
  function setMarker(index: number, at: number | null) {
    if (at !== null) {
      const previous = lines.slice(0, index).reverse().find(line => line.start !== null)?.start;
      const next = lines.slice(index + 1).find(line => line.start !== null)?.start;
      const low = previous == null ? 0 : precision(previous + 0.001);
      const high = next == null ? Math.floor(take.duration * 1000) / 1000 - 0.001 : precision(next - 0.001);
      if (low > high) return;
      if (at > high || at < low) {
        setError('Keep the marker between the neighboring lyric lines.');
        return false;
      }
      at = Math.max(low, Math.min(high, precision(at)));
    }
    setError('');
    history.change(lines.map((line, i) => i === index ? { ...line, start: at } : line));
    return true;
  }
  function tap() {
    if (!lines[selected]) return;
    if (setMarker(selected, position) && selected < lines.length - 1) setSelected(selected + 1);
  }
  function seek(at: number) { void transport.audition(take, undefined, at, !!playing); }
  function play() {
    if (playing) transport.toggle();
    else void transport.audition(take, undefined, position, true);
  }
  async function save(reset = false) {
    setBusy(true); setError('');
    try {
      const content = entry === lines.map(line => line.text).join('\n') ? lines : applyText();
      await api(`/takes/${take.id}/lyrics`, { lines: reset ? null : content }, 'PATCH');
      await refresh(); setEditing(false);
      notice(reset ? 'Original lyrics restored' : 'Lyric timing saved');
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="panel tool-panel lyric-timing">
    <div className="panel-heading"><div className="panel-title"><Mic size={17} /><h2>{editing ? 'Manual lyric timing' : 'Lyrics'}</h2></div>
      {editing ? <span className="timeline-time">{timecode(position)}</span>
        : <button className="secondary" onClick={edit}><Timer size={15} /> Edit timing</button>}
    </div>
    {editing ? <>
      <label className="stack-label">Lyric lines<textarea className="paper" value={entry}
        maxLength={4096} placeholder={'One lyric line per row\nPaste or type lyrics here'}
        onChange={event => setEntry(event.target.value)} /></label>
      {entry !== lines.map(line => line.text).join('\n') && <button className="secondary" onClick={applyText}>Update lyric lines</button>}
      <WaveformEditor peaks={take.waveform} length={take.duration} position={position} seek={seek} label="Lyric waveform playhead"
        markers={lines.flatMap((line, index) => line.start === null ? [] : [{
          id: index, text: line.text, start: line.start, selected: selected === index,
          select: () => setSelected(index), move: at => setMarker(index, at),
        }])} />
      <div className="tool-buttons">
        <button className="secondary" disabled={!history.canUndo || busy} onClick={history.undo}>Undo</button>
        <button className="secondary" disabled={!history.canRedo || busy} onClick={history.redo}>Redo</button>
        <button className="secondary" onClick={play}>{playing ? <Pause size={15} /> : <Play size={15} />} {playing ? 'Pause audio' : 'Play audio'}</button>
        <button className="primary" disabled={!lines[selected]} onClick={tap}><LocateFixed size={15} /> Tap line at playhead</button>
      </div>
      <ol className="lyric-line-list">{lines.map((line, index) => <li className={selected === index ? 'lyric-line-selected' : ''} key={index}>
        <button className="lyric-line-text" type="button" aria-pressed={selected === index} onClick={() => setSelected(index)}>
          <span>{index + 1}</span> {line.text}</button>
        <input type="number" step=".001" min="0" max={take.duration} value={line.start ?? ''} placeholder="—"
          aria-label={`Lyric time ${index + 1}`} onChange={event => setMarker(index, event.target.value === '' ? null : +event.target.value)} />
      </li>)}</ol>
      {!!lines.length && <p className="muted">Tap along to place markers, then drag the numbered markers on the waveform or fine-tune their times in seconds.</p>}
      <div className="modal-actions">
        {!!take.info.manualLyrics && <button className="secondary" disabled={busy} onClick={() => void save(true)}>Restore original lyrics</button>}
        <button className="secondary" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void save()}><Save size={15} /> Save lyric timing</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </> : !take.info.manualLyrics && !cues.length && take.info.lyrics ? <div className="lyrics-view">
      {take.info.lyrics.split('\n').map((line, i) => <p className={line.startsWith('[') ? 'lyric-section' : ''} key={i}>{line || ' '}</p>)}
    </div> : linesToRead.length ? <div className="lyrics-view">
      {linesToRead.map((line, index) => {
        const cue = cues[index];
        const current = cue ? timedCue === index : !!take.info.manualLyrics && active === index;
        return line.start !== null ? <button className={current ? 'highlight-lyric' : ''} key={index} onClick={() => seek(line.start!)}>
          {current && cue?.tokens?.length && !cue.tokens.some(token => token.text.includes(''))
            ? cue.tokens.map((token, i) => <span key={i} className={position >= token.start && position < token.end ? 'highlight-token' : ''}
              title={`${token.start.toFixed(2)}s – ${token.end.toFixed(2)}s`}>{token.text}</span>) : line.text}
        </button> : <p key={index}>{line.text}</p>;
      })}
    </div> : <Empty title="No lyrics for this take" text="Add lyrics or timing markers with Edit timing." />}
  </section>;
}
