import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from 'react';
import { ArrowUpRight, AudioLines, Check, ChevronRight, CloudOff, Disc3, HardDrive, Heart, LibraryBig, ListMusic,
  LoaderCircle, Music2, Pause, Play, Plus, Settings2, SkipBack, SkipForward, Sparkles, UserRound, Volume2, VolumeX, X } from 'lucide-react';
import { duration, humanKind, takeOrigin, type Health, type Job, type Page, type Project, type Take } from './types';
import type { Transport } from './transport';

export function Artwork({ take, className = '' }: { take?: Take | null; className?: string }) {
  const cover = take?.info.cover;
  const hues = ['#46513b', '#51414d', '#42445b', '#534c3b'];
  const index = (take?.name.charCodeAt(0) || 0) % hues.length;
  return cover ? <img className={'art ' + className} src={'/art/' + cover + '.webp'} alt="" /> :
    <span className={'art art-generic ' + className} style={{ '--art-color': hues[index] } as CSSProperties}><AudioLines size={20} /></span>;
}

export function Wave({ values, progress, className = '' }: { values: number[]; progress?: number; className?: string }) {
  return <div className={'wave ' + className} aria-hidden="true">
    {values.map((height, i) => <i key={i} className={progress !== undefined && i < progress * values.length ? 'elapsed' : ''} style={{ height: `${Math.max(8, height * 100)}%` }} />)}
  </div>;
}

export function SignalArt() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!canvas.current) return;
    const element = canvas.current;
    function draw() {
      const w = element.clientWidth;
      const h = element.clientHeight;
      const scale = window.devicePixelRatio || 1;
      element.width = w * scale;
      element.height = h * scale;
      const g = element.getContext('2d')!;
      g.scale(scale, scale);
      g.clearRect(0, 0, w, h);
      for (let x = 8; x < w; x += 13) {
        for (let y = 8; y < h; y += 13) {
          g.fillStyle = 'rgba(205,237,152,0.16)';
          g.fillRect(x, y, 1, 1);
        }
      }
      const spacing = 4.25;
      const lines = Math.ceil(w / spacing);
      for (let i = 0; i < lines; i++) {
        const x = i * spacing;
        const p = x / w;
        const mix = Math.exp(-((p - 0.63) ** 2) / 0.025) + 0.42 * Math.exp(-((p - 0.29) ** 2) / 0.012);
        const chord = Math.abs(Math.sin(i * 0.93) * 0.55 + Math.sin(i * 0.38 + 1.8) * 0.34 + Math.cos(i * 1.74) * 0.22);
        const amp = 1.5 + h * 0.37 * mix * (0.32 + chord * 0.83);
        const center = h * 0.50 + Math.sin(i * 0.08) * 2;
        g.strokeStyle = `rgba(204,241,124,${0.15 + Math.min(0.8, mix * (0.36 + chord * 0.53))})`;
        g.lineWidth = 1.6;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(x, center - amp);
        g.lineTo(x, center + amp * (0.75 + 0.2 * Math.cos(i * 0.23)));
        g.stroke();
      }
    }
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    draw();
    return () => observer.disconnect();
  }, []);
  return <div className="signal-art"><canvas ref={canvas} aria-hidden="true" /></div>;
}

const navs = [
  { name: 'Create', icon: Sparkles }, { name: 'Library', icon: LibraryBig },
  { name: 'Personas', icon: UserRound }, { name: 'Job queue', icon: ListMusic },
] as const;

export function Sidebar({ page, projects, active, busy, demo, closed, navigate, openProject, addProject }:
  { page: Page; projects: Project[]; active?: string; busy: number; demo: boolean; closed: boolean;
    navigate: (p: Page) => void; openProject: (p: Project) => void; addProject: () => void }) {
  return <aside className={`sidebar ${closed ? 'sidebar-closed' : ''}`}>
    <button className="brand" onClick={() => navigate('Create')}><span className="brand-logo"><AudioLines size={21} strokeWidth={2.6} /></span>
      <span>Song Studio</span>
    </button>
    <div className="nav-section"><div className="rail-label">Workspace</div>
      {navs.map(({ name, icon: Icon }) => <button key={name} className={`nav-button ${page === name || (name === 'Create' && page === 'Studio') ? 'nav-active' : ''}`} onClick={() => navigate(name)}>
        <Icon size={17} /><span>{name}</span>{name === 'Job queue' && busy > 0 && <span className="nav-count">{busy}</span>}
      </button>)}
    </div>
    <div className="nav-section project-section">
      <div className="rail-label project-label"><span>Projects</span><button title="New project" aria-label="New project" onClick={addProject}><Plus size={17} /></button></div>
      {!projects.length && <button className="nav-button" onClick={addProject}><Plus size={16} /> New project</button>}
      {projects.map((project, i) => <button key={project.id} className={`project-button ${project.id === active ? 'project-active' : ''}`} onClick={() => openProject(project)}>
        <span className={`project-dot dot-${i % 4}`} /><span>{project.name}</span>
      </button>)}
    </div>
    <div className="rail-bottom">
      <button className={`nav-button ${page === 'Settings' ? 'nav-active' : ''}`} onClick={() => navigate('Settings')}><Settings2 size={17} /> <span>Settings</span></button>
      <div className="rail-status"><HardDrive size={15} /><span>{demo ? 'Offline demo' : 'Local workspace'}</span><span className="status-dot" /></div>
    </div>
  </aside>;
}

export function EngineStatus({ health, onClick }: { health: Health | null; onClick: () => void }) {
  const engine = health?.inference;
  return <button onClick={onClick} className={'engine-status ' + (engine?.configured ? '' : 'not-ready')} title="Engine settings">
    {engine?.configured ? <span className="status-dot" /> : <CloudOff size={13} />}
    <span>{engine?.engine === 'fixture' ? 'Offline demo' : engine?.configured ? 'ACE-Step 1.5' : health ? 'Engine setup' : 'Checking engine'}</span>
  </button>;
}

export function Recent({ takes, projects, transport, play, open, library, job }: {
  takes: Take[]; projects: Project[]; transport: Transport; play: (take: Take) => void;
  open: (take: Take) => void; library: () => void; job?: Job;
}) {
  const recent = takes.slice(0, 4);
  return <aside className="side-stack">
    <section className="panel recent-panel">
      <div className="panel-heading"><div className="panel-title"><Disc3 size={17} /><h2>Recent takes</h2></div><button className="icon-btn" title="Open library" aria-label="Open library" onClick={library}><ArrowUpRight size={17} /></button></div>
      <div className="recent-list">
        {recent.length ? recent.map(take => {
          const isPlaying = transport.plan?.take.id === take.id && transport.playing;
          const project = projects.find(item => item.id === take.project_id);
          return <div className="recent-row" key={take.id}>
            <button className="cover-button" onClick={() => play(take)} aria-label={`${isPlaying ? 'Pause' : 'Play'} ${take.name}`}><Artwork take={take} /><span><Play fill="currentColor" size={14} /></span></button>
            <button className="recent-name" onClick={() => open(take)}><strong>{take.name}</strong>
              <small>{take.info.preview && take.kind === 'example' ? take.info.tags?.map(s => s[0].toUpperCase() + s.slice(1)).join(' · ') : project?.name || humanKind(take.kind)}</small></button>
            <small className="take-time">{duration(take.duration)}</small>
          </div>;
        }) : <p className="empty-small">Your takes will appear here after a generation.</p>}
      </div>
      <button className="library-link" onClick={library}>View library <ChevronRight size={15} /></button>
    </section>
    <section className="panel session-panel">
      <div className="panel-heading"><div className="panel-title"><ListMusic size={17} /><h2>Generation queue</h2></div></div>
      {job ? <div className="queue-note"><span className={`job-icon ${job.state}`}>{job.state === 'done' ? <Check size={15} /> : ['failed', 'cancelled'].includes(job.state) ? <X size={15} /> : <LoaderCircle className="spin" size={15} />}</span>
        <div><strong>{job.options.name}</strong><small>{job.state === 'done' ? 'Takes ready in your library' : job.state === 'failed' ? 'Open the job queue for details' : job.state === 'cancelled' ? 'Job cancelled' : job.state === 'running' && job.phase ? job.phase : `${humanKind(job.options.op)} · ${job.state}`}</small></div>
      </div> : <div className="queue-note"><span className="job-icon"><AudioLines size={16} /></span><div><strong>No active jobs</strong><small>Generations run one at a time.</small></div></div>}
    </section>
  </aside>;
}

export function Player({ transport, favorite, open, previous, next }: { transport: Transport; favorite: (take: Take) => void;
  open: (take: Take) => void; previous: () => void; next: () => void }) {
  const take = transport.plan?.take;
  const position = transport.position;
  const limit = transport.length;
  const played = limit ? (position / limit) * 100 : 0;
  const Volume = transport.volume ? Volume2 : VolumeX;
  return <footer className="player">
    <div className="player-title"><Artwork take={take} /><button className="player-name" onClick={() => take && open(take)} disabled={!take}>
      <strong>{take?.name || 'No take selected'}</strong><small>{take ? takeOrigin(take) : 'Select a take to listen'}</small></button>
      {take && <button className={`icon-btn heart ${take.favorite ? 'favorite' : ''}`} title={take.favorite ? 'Remove favorite' : 'Favorite take'} aria-label={take.favorite ? 'Remove favorite' : 'Favorite take'} onClick={() => favorite(take)}><Heart size={17} fill={take.favorite ? 'currentColor' : 'none'} /></button>}
    </div>
    <div className="transport">
      <div className="transport-buttons">
        <button aria-label="Previous take" title="Previous take" onClick={previous} disabled={!take}><SkipBack size={15} fill="currentColor" /></button>
        <button className="transport-play" aria-label={transport.playing ? 'Pause' : 'Play'} onClick={transport.toggle} disabled={!take}>
          {transport.loading ? <LoaderCircle className="spin" size={17} /> : transport.playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}</button>
        <button aria-label="Next take" title="Next take" onClick={next} disabled={!take}><SkipForward size={15} fill="currentColor" /></button>
      </div>
      <div className="transport-position"><span>{duration(position)}</span>
        <input className="range" style={{ '--fill': `${played}%` } as CSSProperties} type="range" min="0" max={limit || 1} step=".01" value={position} onChange={event => transport.seek(+event.target.value)} aria-label="Playback position" disabled={!take} />
        <span>{duration(limit)}</span></div>
    </div>
    <div className="player-volume"><button className="icon-btn" onClick={() => transport.changeVolume(transport.volume ? 0 : 0.8)} aria-label={transport.volume ? 'Mute master' : 'Unmute master'}><Volume size={17} /></button>
      <input className="range" style={{ '--fill': `${transport.volume * 100}%` } as CSSProperties} type="range" min="0" max="1" step=".01" value={transport.volume} onChange={event => transport.changeVolume(+event.target.value)} aria-label="Master volume" /></div>
  </footer>;
}

export function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog className="modal" ref={ref} aria-labelledby={label} onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === ref.current) close(); }}>
    <div className="modal-inside"><div className="panel-heading"><h2 id={label}>{title}</h2><button onClick={close} className="icon-btn" aria-label="Close dialog"><X size={20} /></button></div>{children}</div>
  </dialog>;
}

export function Empty({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return <div className="empty"><Music2 size={25} /><h3>{title}</h3><p>{text}</p>{action}</div>;
}
