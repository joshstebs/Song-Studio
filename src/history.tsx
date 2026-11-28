import { ChevronRight, GitBranch, Heart } from 'lucide-react';
import { duration, humanKind, type Project, type Take } from './types';
import { Artwork } from './ui';
import { timecode } from './waveform-editor';

function lineage(versions: Take[]) {
  const ids = new Set(versions.map(take => take.id));
  const children = new Map<string | null, Take[]>();
  for (const take of [...versions].sort((a, b) => b.created - a.created)) {
    const parent = take.parent_id && ids.has(take.parent_id) ? take.parent_id : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(take);
  }
  const rows: { take: Take; depth: number }[] = [];
  const stack = (children.get(null) || []).map(take => ({ take, depth: 0 })).reverse();
  while (stack.length) {
    const row = stack.pop()!;
    rows.push(row);
    for (const child of [...(children.get(row.take.id) || [])].reverse()) stack.push({ take: child, depth: row.depth + 1 });
  }
  return rows;
}

const fields: { label: string; value: (take: Take) => string | number | undefined }[] = [
  { label: 'Rating', value: take => take.info.review?.rating ? take.info.review.rating + ' / 5' : undefined },
  { label: 'Notes', value: take => take.info.review?.notes },
  { label: 'Edit', value: value => humanKind(value.kind) },
  { label: 'Duration', value: value => duration(value.duration) },
  { label: 'Model', value: value => value.model },
  { label: 'Quality', value: value => value.info.quality || value.info.telemetry?.quality },
  { label: 'Gen time', value: value => value.info.telemetry?.generation_seconds !== undefined ? `${value.info.telemetry.generation_seconds}s` : undefined },
  { label: 'Peak VRAM', value: value => value.info.telemetry?.peak_vram_gib ? `${value.info.telemetry.peak_vram_gib} GiB` : undefined },
  { label: 'Est. GPU cost', value: value => value.info.telemetry?.estimated_gpu_cost_usd !== undefined ? `$${value.info.telemetry.estimated_gpu_cost_usd.toFixed(4)}` : undefined },
  { label: 'Tempo', value: value => value.info.bpm && `${value.info.bpm} BPM` },
  { label: 'Key', value: value => value.info.key },
  { label: 'Time signature', value: value => value.info.signature },
  { label: 'Seed', value: value => value.seed },
  { label: 'Style tags', value: value => value.info.tags?.join(', ') },
  { label: 'Section', value: value => value.info.start !== undefined && value.info.end !== undefined
    ? `${timecode(value.info.start)} – ${timecode(value.info.end)}` : undefined },
  { label: 'Prompt', value: value => value.info.prompt },
  { label: 'Lyrics', value: value => value.info.manualLyrics?.map(line => line.text).join('\n') || value.info.lyrics },
];

export function TakeHistory({ current, project, versions, comparison, chooseComparison, open, favorite, prefer, audition }:
  { current: Take; project: Project; versions: Take[]; comparison?: Take; chooseComparison: (id: string) => void;
    open: (take: Take) => void; favorite: (take: Take) => void; prefer: (take: Take) => Promise<void>; audition: () => void }) {
  const names = new Map(versions.map(take => [take.id, take.name]));
  return <>
    <section className="panel tool-panel take-history">
      <div className="panel-heading"><div className="panel-title"><GitBranch size={17} /><h2>Take history</h2></div></div>
      {lineage(versions).map(({ take, depth }) => <div key={take.id} className="history-row" style={{ '--depth': Math.min(depth, 3) } as React.CSSProperties}>
        {depth > 0 && <ChevronRight className="history-branch" size={14} />}
        <Artwork take={take} />
        <button className="history-name" onClick={() => open(take)}><strong>{take.name}</strong><small>{humanKind(take.kind)}
          {take.parent_id && names.has(take.parent_id) && ` · From ${names.get(take.parent_id)}`}</small></button>
        <div className="history-tags">
          {!!take.info.review?.rating && <span className="pill">{take.info.review.rating} / 5</span>}
          {take.id === current.id && <span className="pill">Current</span>}
          {take.id === project.active_take && <span className="pill">Preferred</span>}
          {take.id === comparison?.id && <span className="pill">Take B</span>}
        </div>
        <div className="history-actions">
          <button className={`icon-btn ${take.favorite ? 'favorite' : ''}`} aria-pressed={take.favorite}
            aria-label={`${take.favorite ? 'Unfavorite' : 'Favorite'} ${take.name}`} onClick={() => favorite(take)}>
            <Heart size={16} fill={take.favorite ? 'currentColor' : 'none'} /></button>
          {take.id !== current.id && <button className="secondary" onClick={() => chooseComparison(take.id)} aria-pressed={take.id === comparison?.id}>Compare</button>}
          <button className="secondary" disabled={take.id === project.active_take} onClick={() => void prefer(take)}>Make preferred</button>
        </div>
      </div>)}
    </section>
    {comparison && <section className="panel tool-panel take-settings">
      <div className="panel-heading"><div className="panel-title"><h2>Compare take settings</h2></div><button className="secondary" onClick={audition}>Open A/B player</button></div>
      <div className="take-settings-scroll"><table><thead><tr><th scope="col">Setting</th><th scope="col">A · {current.name}</th><th scope="col">B · {comparison.name}</th></tr></thead>
        <tbody>{fields.map(field => {
          const a = field.value(current);
          const b = field.value(comparison);
          return <tr key={field.label} className={a !== b ? 'setting-difference' : ''}><th scope="row">{field.label}</th><td>{a || a === 0 ? a : '—'}</td><td>{b || b === 0 ? b : '—'}</td></tr>;
        })}</tbody>
      </table></div>
    </section>}
  </>;
}
