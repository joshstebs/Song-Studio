import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, AudioLines, Download, FolderArchive, Check, Clock3, Cpu, Disc3, HardDrive, Heart, LoaderCircle, Mic, Pause, Play, Plus, Search, Upload, X } from 'lucide-react';
import { api, duration, humanKind, takeOrigin, type Health, type Job, type Persona, type Project, type Snapshot, type Take } from './types';
import type { Transport } from './transport';
import { Artwork, Empty, Modal, Wave } from './ui';

export function Library({ projects, takes, filter, setFilter, search, setSearch, transport, play, open, favorite, create, currentProject, flushDraft, restored, imported }:
  { projects: Project[]; takes: Take[]; filter: string; setFilter: (value: string) => void; search: string;
    setSearch: (value: string) => void; transport: Transport; play: (take: Take) => void; open: (take: Take) => void;
    favorite: (take: Take) => void; create: () => void; currentProject?: string;
    flushDraft: (id: string) => Promise<void>; restored: (project: Project) => Promise<void>; imported: (take: Take) => Promise<void> }) {
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const results = takes.filter(take => (!filter || take.project_id === filter) && (!onlyFavorites || take.favorite)
    && [take.name, take.info.key, take.info.prompt, take.info.review?.notes, ...(take.info.tags || []), projects.find(project => project.id === take.project_id)?.name]
      .join(' ').toLowerCase().includes(search.toLowerCase().trim()));
  return <div className="editor-page"><div className="page-heading"><div><h1>Library</h1><p>Find your songs, compare takes, and pick up where you left off.</p></div>
    <div className="tool-buttons"><AudioImport projects={projects} selected={filter || currentProject} imported={imported} /><ProjectBackups projects={projects} selected={filter || currentProject} flushDraft={flushDraft} restored={restored} />
      <button className="primary" onClick={create}><Plus size={17} /> Create a song</button></div></div>
    <div className="library-controls"><label className="library-search"><Search size={17} /><input aria-label="Search takes" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search takes or tags…" /></label>
      <select aria-label="Filter by project" value={filter} onChange={e => setFilter(e.target.value)}><option value="">All projects</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select>
      <button className={`secondary ${onlyFavorites ? 'is-active' : ''}`} onClick={() => setOnlyFavorites(!onlyFavorites)} aria-pressed={onlyFavorites}><Heart size={16} fill={onlyFavorites ? 'currentColor' : 'none'} /> Favorites</button></div>
    {results.length ? <section className="panel library-table">
      <div className="library-list-head"><span>Take</span><span>Preview</span><span>Duration</span><span /></div>
      {results.map(take => {
        const live = transport.plan?.take.id === take.id && transport.playing;
        return <div className="library-take" key={take.id}>
          <div className="library-take-main"><button className="cover-button" aria-label={`${live ? 'Pause' : 'Play'} ${take.name}`} onClick={() => play(take)}><Artwork take={take} /><span>{live ? <Pause fill="currentColor" size={14} /> : <Play fill="currentColor" size={14} />}</span></button>
            <button className="recent-name" onClick={() => open(take)}><strong>{take.name}</strong><small>{takeOrigin(take)}{take.kind !== 'import' ? ' · ' + humanKind(take.kind) : ''}{take.info.review?.rating ? ` · ★ ${take.info.review.rating}/5` : ''}</small></button></div>
          <button className="wave-play" onClick={() => play(take)} aria-label={live ? 'Pause waveform' : 'Play waveform'}><Wave values={take.waveform.slice(0, 84)} progress={live ? transport.position / transport.length : undefined} /></button>
          <span className="take-time">{duration(take.duration)}</span>
          <div className="library-item-actions"><button className={`icon-btn ${take.favorite ? 'favorite' : ''}`} title="Favorite take" aria-label={take.favorite ? 'Remove favorite' : 'Favorite take'} onClick={() => favorite(take)}><Heart size={17} fill={take.favorite ? 'currentColor' : 'none'} /></button>
            <button className="icon-btn" title="Open in studio" aria-label={`Open ${take.name} in studio`} onClick={() => open(take)}><ArrowUpRight size={17} /></button></div>
        </div>;
      })}
    </section> : <Empty title="No matching takes" text={search || onlyFavorites ? 'Try another search or clear your filters.' : 'Generate a song and its takes will appear here.'} />}
  </div>;
}

function AudioImport({ projects, selected, imported }: { projects: Project[]; selected?: string; imported: (take: Take) => Promise<void> }) {
  const [projectId, setProject] = useState(selected || '');
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File>();
  const [tempo, setTempo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <>
    <button className="secondary" disabled={!projects.length} onClick={() => {
      setProject(selected || projects[0]?.id || ''); setError(''); setFile(undefined); setTempo(''); setOpen(true);
    }}><Upload size={16} /> Import audio</button>
    {open && <Modal title="Import audio into a project" close={() => !busy && setOpen(false)}>
      <form className="modal-form" onSubmit={async event => {
        event.preventDefault();
        if (!file || !projectId) return;
        setBusy(true); setError('');
        try {
          const params = new URLSearchParams({ name: file.name, bpm: tempo });
          const response = await fetch(`/api/projects/${projectId}/import-audio?${params}`, { method: 'POST', body: file });
          const take = await response.json();
          if (!response.ok) throw new Error(take.error);
          await imported(take); setOpen(false);
        } catch (cause) { setError((cause as Error).message); }
        finally { setBusy(false); }
      }}>
        <label className="stack-label">Project<select value={projectId} onChange={event => setProject(event.target.value)}>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <label className="stack-label">Audio file<input type="file" accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.aiff,.opus" required onChange={event => setFile(event.target.files?.[0])} /></label>
        <label className="stack-label">Tempo (optional BPM)<input type="number" min={30} max={300} step="any" value={tempo} onChange={event => setTempo(event.target.value)} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="modal-actions"><button className="primary" disabled={busy || !file}>{busy ? 'Importing…' : 'Import take'}</button></div>
      </form>
    </Modal>}
  </>;
}

function ProjectBackups({ projects, selected, flushDraft, restored }: { projects: Project[]; selected?: string;
  flushDraft: (id: string) => Promise<void>; restored: (project: Project) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  async function download() {
    setBusy(true); setError('');
    try {
      await flushDraft(projectId);
      const link = document.createElement('a');
      link.href = `/api/projects/${projectId}/backup`;
      link.download = 'song-studio.zip';
      link.click();
      setOpen(false);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  async function restore(file?: File) {
    if (!file) return;
    setBusy(true); setError('');
    try {
      const result = await fetch('/api/projects/restore', { method: 'POST', body: file });
      const answer = await result.json();
      if (!result.ok) throw new Error(answer.error);
      await restored(answer);
      setOpen(false);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    <button className="secondary" onClick={() => { setProjectId(selected || projects[0]?.id || ''); setError(''); setOpen(true); }}><FolderArchive size={16} /> Project backups</button>
    {open && <Modal title="Project backups" close={() => { if (!busy) setOpen(false); }}>
      <p className="muted">Save your takes, stems, saved arrangements, lyrics, and draft in one ZIP. Restoring creates a separate project.</p>
      <label className="stack-label">Project to back up<select value={projectId} disabled={!projects.length || busy} onChange={event => setProjectId(event.target.value)}>
        {!projects.length && <option value="">No projects yet</option>}
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <input ref={input} type="file" accept=".zip,application/zip" hidden aria-label="Project backup file" onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; void restore(file);
      }} />
      {busy && <p className="muted" role="status">Working with the project backup…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="secondary" disabled={busy} onClick={() => input.current?.click()}>Restore ZIP</button>
        <button className="primary" disabled={busy || !projectId} onClick={() => void download()}><Download size={16} /> Download ZIP</button>
      </div>
    </Modal>}
  </>;
}

export function Personas({ projects, project, takes, personas, changeProject, refresh, notice, play }:
  { projects: Project[]; project?: Project; takes: Take[]; personas: Persona[]; changeProject: (id: string) => void;
    refresh: () => Promise<void>; notice: (message: string) => void; play: (take: Take) => void }) {
  const [modal, setModal] = useState<'new' | 'edit' | 'delete' | null>(null);
  const [selected, setSelected] = useState<Persona | null>(null);
  const [name, setName] = useState('');
  const [reference, setReference] = useState('');
  const [tags, setTags] = useState('');
  const [adapter, setAdapter] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const currentTakes = takes.filter(take => take.project_id === project?.id);
  const current = personas.filter(item => item.project_id === project?.id);
  function open(mode: typeof modal, item: Persona | null = null) {
    setModal(mode); setSelected(item); setName(item?.name || ''); setReference(item?.reference_take || currentTakes[0]?.id || '');
    setTags(item?.tags.join(', ') || ''); setAdapter(''); setError('');
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setError(''); setBusy(true);
    try {
      if (modal === 'new') await api('/personas', { name, reference_take: reference, tags: tags.split(',').map(tag => tag.trim()).filter(Boolean), adapter });
      else if (modal === 'edit') await api(`/personas/${selected?.id}`, { name }, 'PATCH');
      else if (modal === 'delete') await api(`/personas/${selected?.id}`, undefined, 'DELETE');
      await refresh();
      notice(modal === 'delete' ? 'Persona removed' : 'Persona saved');
      setModal(null);
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="editor-page"><div className="page-heading"><div><h1>Personas</h1><p>Save a vocal reference and reuse it across songs in a project.</p></div>
    <button className="primary" disabled={!currentTakes.length} onClick={() => open('new')}><Plus size={17} /> New persona</button></div>
    <div className="library-controls"><select aria-label="Persona project" value={project?.id || ''} onChange={e => changeProject(e.target.value)}>
      {!projects.length && <option value="">No projects</option>}{projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
    {current.length ? <div className="persona-grid">{current.map(item => {
      const take = takes.find(candidate => candidate.id === item.reference_take);
      return <section className="panel persona-card" key={item.id}><div className="persona-mark"><Mic size={26} /></div>
        <h2>{item.name}</h2><p>{item.adapter ? 'LoRA + reference' : 'Reference conditioning'}</p>
        <div className="tags">{item.tags.map(tag => <span key={tag} className="tag">{tag}</span>)}</div>
        {take && <button className="secondary persona-preview" onClick={() => play(take)}><Play size={15} /> {take.name}</button>}
        <div className="tool-buttons"><button className="secondary" onClick={() => open('edit', item)}>Rename</button><button className="secondary" onClick={() => open('delete', item)}>Delete</button></div>
      </section>;
    })}</div> : <Empty title="No personas in this project" text={currentTakes.length ? 'Choose a take with vocals to create a reusable reference.' : 'Generate a take with vocals in this project first.'} />}
    {modal && <Modal title={modal === 'new' ? 'New vocal persona' : modal === 'edit' ? 'Rename persona' : 'Delete persona'} close={() => !busy && setModal(null)}>
      <form className="modal-form" onSubmit={submit}>
        {modal !== 'delete' && <label className="stack-label">Name<input value={name} onChange={e => setName(e.target.value)} placeholder="Vocal persona name" maxLength={60} required autoFocus /></label>}
        {modal === 'new' && <>
          <label className="stack-label">Reference take<select value={reference} required onChange={e => setReference(e.target.value)}>{currentTakes.map(take => <option key={take.id} value={take.id}>{take.name}</option>)}</select></label>
          <label className="stack-label">Style tags<input value={tags} onChange={e => setTags(e.target.value)} placeholder="Warm, intimate, airy" /></label>
          <label className="stack-label">Local LoRA folder (optional)<input value={adapter} onChange={e => setAdapter(e.target.value)} placeholder="Folder in data/adapters" /></label>
          <p className="muted">Use an original voice or a reference you have permission to use.</p>
        </>}
        {modal === 'delete' && <p className="muted">Remove {selected?.name} from this project? The takes already created are kept.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="modal-actions"><button type="button" className="secondary" disabled={busy} onClick={() => setModal(null)}>Cancel</button><button className="primary" disabled={busy}>{modal === 'delete' ? 'Delete persona' : 'Save persona'}</button></div>
      </form>
    </Modal>}
  </div>;
}

export function Queue({ jobs, takes, open, refresh }: { jobs: Job[]; takes: Take[]; open: (take: Take) => void; refresh: () => Promise<void> }) {
  const icons = { done: Check, failed: X, running: LoaderCircle, queued: Clock3, cancelling: LoaderCircle, cancelled: X };
  const [clock, setClock] = useState(Date.now);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const ticking = jobs.some(job => ['queued', 'running', 'cancelling'].includes(job.state));
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  async function cancel(job: Job) {
    setPending(job.id); setError('');
    try { await api(`/jobs/${job.id}`, undefined, 'DELETE'); await refresh(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setPending(''); }
  }
  return <div className="editor-page"><div className="page-heading"><div><h1>Job queue</h1><p>Track generations and open completed takes.</p></div></div>
    {error && <p className="error" role="alert">{error}</p>}
    {jobs.length ? <section className="panel queue-list">{jobs.map(job => {
      const Icon = icons[job.state];
      const active = ['running', 'cancelling'].includes(job.state);
      const elapsed = Math.max(0, ((active || job.state === 'queued' ? clock : job.updated) - (job.started || job.created)) / 1000);
      const phase = job.state === 'cancelling' ? 'Stopping at the next available checkpoint'
        : job.state === 'queued' ? 'Waiting in queue' : job.phase || 'Processing audio';
      return <div className="queue-entry" key={job.id}><span className={`job-icon ${job.state}`}><Icon className={active ? 'spin' : ''} size={17} /></span><div>
        <strong>{job.options.name}</strong><small>{humanKind(job.options.op)} · {new Date(job.created).toLocaleString()}</small>
        <small>{active || job.state === 'queued' ? phase + ' · ' : ''}{duration(elapsed)} {job.state === 'queued' ? 'waiting' : 'elapsed'}</small>
        {job.state === 'running' && job.progress !== null && <div className="job-progress">
          <progress aria-label="Estimated job progress" value={job.progress} max={1} /><small>{Math.round(job.progress * 100)}% estimated</small>
        </div>}
        {job.error && <div className="error">
          {job.phase && <small>Last stage · {job.phase}</small>}
          <p>{job.error}</p>
        </div>}
        {!!job.result?.take_ids?.length && <div className="tool-buttons">{job.result.take_ids.map((id, index) => {
          const take = takes.find(item => item.id === id);
          return take && <button className="secondary" key={id} onClick={() => open(take)}><Disc3 size={14} /> {job.result!.take_ids!.length > 1 ? `Open take ${index + 1}` : 'Open result'}</button>;
        })}</div>}</div><div className="job-actions"><span className={`pill job-state ${job.state}`}>${job.state}</span>
          {job.cancellable && <button className="secondary" disabled={!!pending} onClick={() => void cancel(job)}>Cancel job</button>}
        </div></div>;
    })}</section> : <Empty title="No jobs yet" text="Your generations, edits, and stem separation requests will appear here." />}
  </div>;
}

export function Settings({ health, snapshot, check }: { health: Health | null; snapshot: Snapshot | null; check: () => void }) {
  const engine = health?.inference;
  return <div className="editor-page"><div className="page-heading"><div><h1>Settings</h1><p>Check local inference and review optional API usage.</p></div>
    <button className="secondary" onClick={check}><AudioLines size={17} /> Refresh engine status</button></div>
    <div className="editor-grid">
      <section className="panel tool-panel"><div className="panel-heading"><div className="panel-title"><Cpu size={18} /><h2>Inference</h2></div></div>
        <dl className="settings-grid"><dt>Engine</dt><dd>{engine?.engine === 'fixture' ? 'Offline Demo' : 'ACE-Step 1.5'}</dd>
          <dt>Selected model</dt><dd>{engine?.selectedModel || 'Unavailable'}</dd><dt>Loaded model</dt><dd>{engine?.loadedModel || 'Loads on first job'}</dd>
          <dt>Compute</dt><dd>{engine?.gpu || engine?.device || 'Unavailable'}{engine?.vramGiB ? ` · ${engine.vramGiB} GiB VRAM` : ''}</dd><dt>Separation</dt><dd>{engine?.separation || 'Unavailable'}</dd></dl>
        {engine?.engine === 'fixture' ? <p className="muted">Demo generations play an original synthetic score. Set up ACE-Step to generate music from prompts and sing lyrics.</p> :
          !engine?.configured && <p className="muted">Install ACE-Step and restart the app using the setup in RUNBOOK.md.</p>}
      </section>
      <section className="panel tool-panel"><div className="panel-heading"><div className="panel-title"><HardDrive size={18} /><h2>Storage and usage</h2></div></div>
        <dl className="settings-grid"><dt>Projects, takes, and exports</dt><dd>Local SQLite and audio files</dd><dt>ElevenLabs Music 2.5</dt><dd>{health?.elevenlabs ? 'Available with approval per job' : 'Disabled'}</dd></dl>
        {snapshot?.usage.length ? <div className="usage-list">{snapshot.usage.map(item => <div key={item.job_id + '-' + item.take_index}><span>{new Date(item.created).toLocaleDateString()}</span><span>{item.seconds}s · {item.state}</span><span>{item.estimate === null ? 'Estimate unavailable' : `$${item.estimate.toFixed(2)} est.`}</span></div>)}</div> :
          <p className="muted">No external music requests have been recorded.</p>}
      </section>
    </div>
  </div>;
}
