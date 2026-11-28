import { useRef, useState, type PointerEvent } from 'react';
import type { TimeRange } from './types';
import { Wave } from './ui';

export const precision = (time: number) => Math.round(time * 1000) / 1000;

export function timecode(seconds: number) {
  const milliseconds = Math.max(0, Math.round(seconds * 1000));
  const minutes = Math.floor(milliseconds / 60000);
  return `${minutes}:${String(Math.floor(milliseconds / 1000) % 60).padStart(2, '0')}.${String(milliseconds % 1000).padStart(3, '0')}`;
}

type Marker = { id: number; start: number; text: string; selected: boolean; select: () => void; move: (at: number) => void };
type Drag = { start: number; pixel: number; edge?: 'start' | 'end' };

export function WaveformEditor({ peaks, length, position, selection, loop, markers, seek, select, label }:
  { peaks: number[]; length: number; position: number; selection?: TimeRange; loop?: TimeRange; markers?: Marker[];
    seek: (at: number) => void; select?: (range: TimeRange) => void; label: string }) {
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<TimeRange>();
  const visible = preview ?? selection;
  const ratio = (at: number) => Math.max(0, Math.min(100, 100 * at / length));
  const max = Math.floor(length * 1000) / 1000;
  const timeAt = (clientX: number) => {
    const box = surface.current!.getBoundingClientRect();
    return precision(Math.max(0, Math.min(max, (clientX - box.left) / box.width * length)));
  };

  function begin(event: PointerEvent<HTMLElement>, edge?: Drag['edge']) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    drag.current = { start: timeAt(event.clientX), pixel: event.clientX, edge };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function rangeAt(at: number, gesture: Drag) {
    if (gesture.edge && selection) {
      return gesture.edge === 'start'
        ? { start: Math.min(at, precision(selection.end - 0.02)), end: selection.end }
        : { start: selection.start, end: Math.max(at, precision(selection.start + 0.02)) };
    }
    return { start: Math.min(gesture.start, at), end: Math.max(gesture.start, at) };
  }
  function move(event: PointerEvent<HTMLElement>) {
    const gesture = drag.current;
    if (!gesture || !select || Math.abs(event.clientX - gesture.pixel) < 3) return;
    setPreview(rangeAt(timeAt(event.clientX), gesture));
  }
  function finish(event: PointerEvent<HTMLElement>) {
    const gesture = drag.current;
    drag.current = null;
    setPreview(undefined);
    if (!gesture) return;
    const at = timeAt(event.clientX);
    const range = rangeAt(at, gesture);
    if (select && Math.abs(event.clientX - gesture.pixel) >= 3 && range.end - range.start >= 0.01999) select(range);
    else if (!gesture.edge) seek(at);
  }
  function cancel() { drag.current = null; setPreview(undefined); }

  return <div className="waveform-editor">
    <div className="waveform-surface" ref={surface}>
      <Wave values={peaks} className="source-wave" />
      {loop && <span aria-hidden="true" className="wave-context" style={{ left: `${ratio(loop.start)}%`, width: `${ratio(loop.end) - ratio(loop.start)}%` }} />}
      {visible && <span aria-hidden="true" className="wave-selection" style={{ left: `${ratio(visible.start)}%`, width: `${ratio(visible.end) - ratio(visible.start)}%` }} />}
      <span aria-hidden="true" className="wave-playhead" style={{ left: `${ratio(position)}%` }} />
      <div role="slider" tabIndex={0} className="wave-scrubber" aria-label={label} aria-valuemin={0} aria-valuemax={max}
        aria-valuenow={precision(Math.min(position, max))} aria-valuetext={timecode(position)}
        onPointerDown={event => begin(event)} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancel}
        onKeyDown={event => {
          const amount = event.shiftKey ? 5 : 0.5;
          const next = { ArrowLeft: position - amount, ArrowRight: position + amount, Home: 0, End: max }[event.key];
          if (next === undefined) return;
          event.preventDefault(); seek(Math.max(0, Math.min(max, next)));
        }} />
      {visible && selection && (['start', 'end'] as const).map(edge => <button key={edge} type="button" className="wave-handle"
        aria-label={`Drag section ${edge}`} style={{ left: `${ratio(visible[edge])}%` }}
        onPointerDown={event => begin(event, edge)} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancel}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const step = (event.shiftKey ? 1 : 0.05) * (event.key === 'ArrowLeft' ? -1 : 1);
          select?.(rangeAt(Math.max(0, Math.min(max, precision(selection[edge] + step))), { start: 0, pixel: 0, edge }));
        }} />)}
      {markers?.map(marker => <button type="button" key={marker.id}
        title={`${timecode(marker.start)} · ${marker.text}`} aria-label={`Lyric marker ${marker.id + 1}`}
        className={`lyric-pin ${marker.selected ? 'lyric-pin-selected' : ''}`} style={{ left: `${ratio(marker.start)}%` }}
        onPointerDown={event => begin(event)} onPointerCancel={cancel}
        onPointerUp={event => {
          const gesture = drag.current;
          drag.current = null;
          marker.select();
          if (gesture && Math.abs(event.clientX - gesture.pixel) >= 3) marker.move(timeAt(event.clientX));
          else seek(marker.start);
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault(); marker.select(); seek(marker.start);
          }
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault(); marker.select();
            marker.move(precision(marker.start + (event.key === 'ArrowLeft' ? -0.1 : 0.1)));
          }
        }}>{marker.id + 1}</button>)}
    </div>
    <div className="wave-axis" aria-hidden="true">{[0, .25, .5, .75, 1].map(part => <span key={part}>{timecode(length * part).split('.')[0]}</span>)}</div>
  </div>;
}
