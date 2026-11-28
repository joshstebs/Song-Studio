import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AudioLines, Check, ChevronRight, Command, Menu, Search, X } from 'lucide-react';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/space-grotesk';
import './style.css';
import { Compose } from './compose';
import { Library, Personas, Queue, Settings } from './library';
import { Studio } from './studio';
import { useDrafts } from './drafts';
import { useTransport } from './transport';
import { api, blankDraft, type Health, type Job, type JobInput, type Page, type Project, type Snapshot, type Take } from './types';
import { EngineStatus, Modal, Player, Recent, Sidebar } from './ui';

function App() {
  const [unassignedDraft, setUnassignedDraft] = useState(blankDraft);
  const [page, setPage] = useState<Page>(() => sessionStorage.getItem('song-studio-open-take') ? 'Studio' : 'Create');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [projectId, setProjectId] = useState(sessionStorage.getItem('song-studio-project') || '');
  const [libraryFilter, setLibraryFilter] = useState('');
  const [studioId, setStudioId] = useState(() => sessionStorage.getItem('song-studio-open-take') || '');
  const [search, setSearch] = useState('');
  const [globalSearch, setGlobalSearch] = useState('');
  const [toast, setToast] = useState('');
  const [issue, setIssue] = useState('');
  const [newProject, setNewProject] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const firstTrack = useRef(false);
  const projects = snapshot?.projects || [];
  const takes = snapshot?.takes || [];
  const personas = snapshot?.personas || [];
  const jobs = snapshot?.jobs || [];
  const current = projects.find(p => p.id === projectId) || projects[0];
  const studio = takes.find(take => take.id === studioId);
  const studioProject = projects.find(project => project.id === studio?.project_id);
  const running = jobs.filter(job => ['queued', 'running', 'cancelling'].includes(job.state)).length;

  const notify = useCallback((message: string) => {
    window.clearTimeout(timer.current);
    setToast(message);
    timer.current = window.setTimeout(() => setToast(''), 4700);
  }, []);
  const draftStore = useDrafts(notify);
  const currentDraft = current ? draftStore.drafts[current.id] ?? snapshot?.drafts[current.id] ?? blankDraft : unassignedDraft;
  const transport = useTransport(notify);
  const activePlayback = takes.find(take => take.id === transport.plan?.take.id);
  const display = activePlayback && transport.plan ? { ...transport, plan: { ...transport.plan, take: activePlayback } } : transport;

  const refresh = useCallback(async () => {
    const state = await api<Snapshot>('/studio');
    setSnapshot(state);
    setIssue('');
    if (!firstTrack.current && state.takes.length) {
      firstTrack.current = true;
      transport.choose(state.takes[0], state.takes[0].timeline);
    }
  }, []);
  const check = useCallback(async () => {
    try { setHealth(await api<Health>('/health')); }
    catch { setHealth(null); }
  }, []);
  useEffect(() => { void refresh().catch(error => setIssue(error.message)); void check(); }, [refresh, check]);
  useEffect(() => {
    if (!current) return;
    const legacy = sessionStorage.getItem('song-studio-draft');
    if (!legacy) return;
    try {
      if (currentDraft === blankDraft) {
        const { title = '', prompt = '', lyrics = '', tags = [] } = JSON.parse(legacy);
        draftStore.change(current.id, { ...blankDraft, title, prompt, lyrics, tags });
      }
    } catch { /* The previous session draft may be invalid. */ }
    finally {
      sessionStorage.removeItem('song-studio-draft');
    }
  }, [current, currentDraft, draftStore.change]);
  useEffect(() => {
    const tick = window.setInterval(() => {
      void refresh().catch(error => setIssue(error.message));
      if (!health?.inference.configured) void check();
    }, running ? 1000 : 5000);
    return () => window.clearInterval(tick);
  }, [refresh, check, running, health?.inference.configured]);

  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        input.current?.focus();
      }
      if (event.code === 'Space' && event.target === document.body) {
        event.preventDefault();
        transport.toggle();
      }
    }
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [transport.toggle]);

  const navigate = (next: Page) => {
    if (next !== 'Studio') sessionStorage.removeItem('song-studio-open-take');
    setPage(next); setRailOpen(false);
  };
  useEffect(() => {
    if (snapshot && page === 'Studio' && !studio) navigate('Create');
  }, [snapshot, page, studio]);
  const useProject = (id: string) => { setProjectId(id); sessionStorage.setItem('song-studio-project', id); };
  function openProject(project: Project) {
    useProject(project.id);
    setLibraryFilter(project.id);
    setSearch('');
    navigate('Library');
  }
  function openTake(take: Take) {
    sessionStorage.setItem('song-studio-open-take', take.id);
    setStudioId(take.id);
    useProject(take.project_id);
    if (transport.plan?.take.id !== take.id) transport.choose(take, take.timeline);
    navigate('Studio');
  }
  function play(take: Take) {
    if (transport.plan?.take.id === take.id) transport.toggle();
    else transport.choose(take, take.timeline, true);
  }
  async function favorite(take: Take) {
    try {
      await api(`/takes/${take.id}/favorite`, { favorite: !take.favorite });
      await refresh();
    } catch (cause) { notify((cause as Error).message); }
  }
  function library() {
    setLibraryFilter('');
    setSearch('');
    navigate('Library');
  }
  function stepTake(direction: number) {
    if (!takes.length) return;
    const index = takes.findIndex(take => take.id === transport.plan?.take.id);
    const picked = takes[(index + direction + takes.length) % takes.length];
    transport.choose(picked, picked.timeline, transport.playing);
  }
  async function enqueue(value: JobInput) {
    const key = crypto.randomUUID();
    let job: Job;
    try { job = await api<Job>('/jobs', value, 'POST', { 'Idempotency-Key': key }); }
    catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
      job = await api<Job>('/jobs', value, 'POST', { 'Idempotency-Key': key });
    }
    await refresh().catch(() => {});
    return job;
  }
  async function awaitJob(id: string) {
    const until = Date.now() + 15 * 60 * 1000;
    while (Date.now() < until) {
      const job = await api<Job>('/jobs/' + id);
      if (job.state === 'cancelled') throw new Error('Job cancelled.');
      if (job.state === 'failed' || job.state === 'done') return job;
      await new Promise(done => window.setTimeout(done, 1500));
    }
    throw new Error('The job is still processing. See the job queue for its status.');
  }
  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setLibraryFilter('');
    setSearch(globalSearch);
    navigate('Library');
    input.current?.blur();
  }

  return <div className="app">
    <Sidebar page={page} projects={projects} active={current?.id} busy={running} demo={health?.inference.engine === 'fixture'} closed={!railOpen}
      navigate={next => next === 'Library' ? library() : navigate(next)} openProject={openProject} addProject={() => setNewProject(true)} />
    {railOpen && <button className="rail-overlay" aria-label="Close navigation" onClick={() => setRailOpen(false)} />}
    <div className="work-area">
      <header className="topbar">
        <button className="mobile-menu icon-btn" onClick={() => setRailOpen(!railOpen)} aria-label="Open workspace navigation"><Menu size={22} /></button>
        <div className="crumb"><AudioLines size={16} /><span>Workspace</span><ChevronRight size={13} /><strong>{page}</strong></div>
        <div className="topbar-actions"><form className="global-search" onSubmit={submitSearch}><Search size={15} />
          <input ref={input} aria-label="Search library" value={globalSearch} onChange={e => setGlobalSearch(e.target.value)} placeholder="Search library" />
          <button type="submit" title="Search library" aria-label="Submit library search"><kbd><Command size={11} /> K</kbd></button></form>
          <EngineStatus health={health} onClick={() => navigate('Settings')} /></div>
      </header>
      <main className={`viewport ${page !== 'Create' ? 'viewport-wide' : ''}`}>
        {issue && <p className="error" role="alert">{issue} <button className="text-button" onClick={() => void refresh().catch(error => setIssue(error.message))}>Retry</button></p>}
        {page === 'Create' && <div className="create-layout"><Compose key={current?.id || 'new'} project={current} takes={takes} personas={personas} health={health}
          draft={currentDraft} changeDraft={value => current ? draftStore.change(current.id, value) : setUnassignedDraft(value)}
          presets={snapshot?.presets || []} refresh={refresh} enqueue={enqueue} awaitJob={awaitJob} notice={notify} addProject={() => setNewProject(true)} />
          <Recent takes={takes} projects={projects} transport={display} play={play} open={openTake} library={library} job={jobs[0]} /></div>}
        {page === 'Library' && <Library projects={projects} takes={takes} filter={libraryFilter} setFilter={setLibraryFilter} search={search}
          setSearch={setSearch} transport={display} play={play} open={openTake} favorite={favorite} create={() => navigate('Create')}
          imported={async take => { await refresh(); openTake(take); notify('Audio imported'); }} currentProject={current?.id} flushDraft={draftStore.flush} restored={async project => {
            await refresh(); openProject(project); notify('Project restored');
          }} />}
        {page === 'Personas' && <Personas projects={projects} project={current} takes={takes} personas={personas} changeProject={useProject}
          refresh={refresh} notice={notify} play={play} />}
        {page === 'Job queue' && <Queue jobs={jobs} takes={takes} open={openTake} refresh={refresh} />}
        {page === 'Settings' && <Settings health={health} snapshot={snapshot} check={() => void check()} />}
        {page === 'Studio' && studio && studioProject && <Studio key={studio.id} take={studio} project={studioProject}
          versions={takes.filter(take => take.project_id === studioProject.id)} transport={display} back={library} open={openTake}
          favorite={favorite} enqueue={enqueue} refresh={refresh} notice={notify} />}
      </main>
    </div>
    <Player transport={display} favorite={favorite} open={openTake} previous={() => stepTake(-1)} next={() => stepTake(1)} />
    {toast && <div className="toast" role="status"><Check size={17} /><span>{toast}</span><button className="icon-btn" onClick={() => setToast('')} aria-label="Dismiss status"><X size={16} /></button></div>}
    {newProject && <ProjectForm close={() => setNewProject(false)} save={async (name, note) => {
      const project = await api<Project>('/projects', { name, note });
      if (!current && unassignedDraft !== blankDraft) {
        draftStore.change(project.id, unassignedDraft);
        setUnassignedDraft(blankDraft);
      }
      await refresh();
      useProject(project.id);
      setNewProject(false);
      navigate('Create');
      notify(`${project.name} created`);
    }} />}
  </div>;
}

function ProjectForm({ close, save }: { close: () => void; save: (name: string, note: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { await save(name, note); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <Modal title="New project" close={() => !busy && close()}>
    <form onSubmit={submit} className="modal-form"><label className="stack-label">Project name<input autoFocus required maxLength={100} value={name} onChange={e => setName(e.target.value)} placeholder="Project title" /></label>
      <label className="stack-label">Notes (optional)<textarea className="paper" value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder="What are you working on?" /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" className="secondary" onClick={close} disabled={busy}>Cancel</button>
        <button className="primary" disabled={busy}>Create project</button></div></form>
  </Modal>;
}

createRoot(document.getElementById('root')!).render(<App />);
