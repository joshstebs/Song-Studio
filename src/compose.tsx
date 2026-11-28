import { useRef, useState, type FormEvent } from 'react';
import { AudioLines, Bookmark, ChevronDown, Disc3, Layers3, Mic, Music2, Plus, SlidersHorizontal, Sparkles, Upload, X } from 'lucide-react';
import { api, apiUrl, type Draft, type Health, type Job, type JobInput, type Persona, type Preset, type Project, type QualityTier, type Take } from './types';
import { Modal, SignalArt } from './ui';

const suggestions = ['Dream pop', 'Indie', 'Electronic', 'Acoustic', 'Soul', ' Hip-hop', 'Folk-rock', 'Synthwave'].map(s => s.trim());
const durationChips = [
  { label: '30s', seconds: '30' },
  { label: '1m', seconds: '60' },
  { label: '2m', seconds: '120' },
  { label: '3m', seconds: '180' },
  { label: '4m', seconds: '240' },
];
const modes = [
  { id: 'generate', label: 'Song', icon: Music2 }, { id: 'cover', label: 'Cover', icon: Disc3 },
  { id: 'lego', label: 'Layers', icon: Layers3 },
] as const;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
const languageCodes = 'ar az bg bn ca cs da de el en es fa fi fr he hi hr ht hu id is it ja ko la lt ms ne nl no pa pl pt ro ru sa sk sr sv sw ta te th tl tr uk ur vi yue zh';
const languages = [['unknown', 'Auto-detect'], ...languageCodes.split(' ').map(code => [code, languageNames.of(code) || code]).sort((a, b) => a[1].localeCompare(b[1]))];

export function Compose({ project, takes, personas, health, enqueue, awaitJob, notice, addProject, draft, changeDraft, presets, refresh }:
  { project: Project | undefined; takes: Take[]; personas: Persona[]; health: Health | null;
    enqueue: (input: JobInput) => Promise<Job>; awaitJob: (id: string) => Promise<Job>; notice: (message: string) => void; addProject: () => void;
    draft: Draft; changeDraft: (value: Draft) => void; presets: Preset[]; refresh: () => Promise<void> }) {
  const { mode, persona, instrumental, length, bpm, count, key, signature, language, seed, source, upload } = draft;
  const quality: QualityTier = draft.quality || 'balanced';
  const engine = mode === 'generate' && health?.elevenlabs ? draft.engine : 'local';
  const [presetMenu, setPresetMenu] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [tag, setTag] = useState('');
  const [tagOpen, setTagOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [assist, setAssist] = useState(false);
  const [assistText, setAssistText] = useState('');
  const [assistBusy, setAssistBusy] = useState(false);
  const [rhyme, setRhyme] = useState<string[]>([]);
  const [approval, setApproval] = useState(false);
  const [error, setError] = useState('');
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const lyricsBox = useRef<HTMLTextAreaElement>(null);
  const isCover = mode === 'cover' || mode === 'vocal-to-bgm';
  const noVocals = instrumental || mode === 'vocal-to-bgm';

  const available = personas.filter(item => item.project_id === project?.id);
  const usablePersona = available.find(item => item.id === persona)?.id || '';
  const shownTags = [...new Set([...draft.tags, ...suggestions])];
  const demo = health?.inference.engine === 'fixture';

  function patch<K extends keyof Draft>(name: K, value: Draft[K]) {
    changeDraft({ ...latestDraft.current, [name]: value });
  }
  function addTag(value: string) {
    const code = value.trim().slice(0, 36);
    if (code && !draft.tags.includes(code) && draft.tags.length < 12) patch('tags', [...draft.tags, code]);
    setTag('');
    setTagOpen(false);
  }
  function appendSection(section: string) {
    const value = draft.lyrics.trimEnd();
    patch('lyrics', `${value ? value + '\n\n' : ''}[${section}]\n`.slice(0, 4096));
    requestAnimationFrame(() => {
      lyricsBox.current?.focus();
      lyricsBox.current?.setSelectionRange(lyricsBox.current.value.length, lyricsBox.current.value.length);
    });
  }
  async function fileSelected(file?: File) {
    if (!file) return;
    setError('');
    setUploading(true);
    try {
      const response = await fetch(apiUrl('/api/uploads?name=' + encodeURIComponent(file.name)), { method: 'POST', body: file });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      changeDraft({ ...latestDraft.current, upload: payload, source: '' });
    } catch (cause) { setError((cause as Error).message); }
    finally { setUploading(false); }
  }
  async function generate(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (!project) return addProject();
    if (!demo && engine === 'local' && health && !health.inference.configured) {
      setError('Set up ACE-Step in Settings or start the Offline Demo.');
      return;
    }
    setSubmitting(true);
    try {
      await enqueue({ op: mode, project_id: project.id, name: draft.title.trim() || project.name, prompt: draft.prompt,
        lyrics: draft.lyrics, tags: draft.tags, duration: +length, bpm: bpm ? +bpm : null,
        key, signature, seed: seed ? +seed : null, language, count: +count, quality, engine, approve_cost: approval,
        instrumental: noVocals, persona_id: usablePersona || undefined, parent_id: isCover && takes.some(item => item.id === source && item.project_id === project.id) ? source : undefined,
        upload_id: upload?.id });
      setApproval(false);
      notice(mode === 'lego' ? 'Layer generation queued' : `${count} takes queued`);
    } catch (cause) { setError((cause as Error).message); }
    finally { setSubmitting(false); }
  }
  async function writeLyrics(continueLyrics: boolean) {
    if (!project) return addProject();
    setAssistBusy(true); setError('');
    try {
      const job = await enqueue({ op: 'lyrics', project_id: project.id, name: 'Lyrics assist',
        prompt: assistText || draft.prompt || 'Write an original song about a late night turning into dawn.',
        lyrics: continueLyrics ? draft.lyrics : '', language });
      const done = await awaitJob(job.id);
      if (done.state === 'failed') throw new Error(done.error || 'Lyrics assist failed.');
      const text = done.result?.lyrics || '';
      patch('lyrics', (continueLyrics ? draft.lyrics.trimEnd() + '\n\n' + text : text).slice(0, 4096));
      setAssist(false);
      notice('Lyrics draft added');
    } catch (cause) { setError((cause as Error).message); }
    finally { setAssistBusy(false); }
  }
  function findRhymes() {
    const lines = draft.lyrics.split(/\n/).map(line => line.trim()).filter(line => line && !line.startsWith('['));
    const counts = new Map<string, Set<string>>();
    for (const line of lines) {
      const word = line.toLowerCase().match(/[a-z]+(?=[^a-z]*$)/)?.[0];
      if (!word || word.length < 2) continue;
      const ending = word.replace(/e$/, '').match(/[aeiouy][^aeiouy]*$/)?.[0] || word.slice(-2);
      if (!counts.has(ending)) counts.set(ending, new Set());
      counts.get(ending)!.add(word);
    }
    setRhyme([...counts.entries()].filter(([, words]) => words.size > 1).map(([, words]) => [...words].join(' / ')));
  }

  return <div className="compose">
    <section className="hero">
      <SignalArt />
      <div className="hero-content"><div className="hero-kicker"><AudioLines size={15} /> {project?.name || 'New project'}</div>
        <h1>Create a song<span>.</span></h1><p>Put an idea to music. Make it yours in the studio.</p></div>
    </section>
    <form className="composition" onSubmit={generate}>
      <div className="section-heading"><div><h2>Composition</h2><p>Use original lyrics and describe the sound you want.</p></div>
        <div className="segmented" aria-label="Composition mode">
          {modes.map(({ id, label, icon: Icon }) => <button type="button" key={id} className={mode === id || (id === 'cover' && isCover) ? 'selected' : ''}
            onClick={() => { setApproval(false); changeDraft({ ...draft, mode: id, upload: isCover === (id === 'cover') ? upload : null,
              engine: id === 'generate' ? draft.engine : 'local' }); }}><Icon size={14} /> {label}</button>)}
        </div>
      </div>
      {isCover && <div className="panel source-panel"><div className="field-row"><label>Operation<select value={mode} onChange={e => patch('mode', e.target.value as Draft['mode'])}><option value="cover">Restyle a song</option><option value="vocal-to-bgm">Vocal to backing track</option></select></label>
        <label>Source take<select value={source} onChange={e => changeDraft({ ...draft, source: e.target.value, upload: null })}>
          <option value="">Choose a take</option>{takes.filter(item => item.project_id === project?.id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label className="upload-btn"><Upload size={16} /> {uploading ? 'Reading audio…' : upload?.name || 'Upload audio'}<input type="file" accept="audio/*" onChange={e => void fileSelected(e.target.files?.[0])} /></label></div></div>}
      {mode === 'lego' && <div className="inline-note"><Layers3 size={16} /> Build drums, bass, harmony, then vocals in context. Each layer becomes a separate track.</div>}
      <div className="compose-fields">
        <section className="panel writing-panel prompt-panel">
          <div className="panel-heading"><div className="panel-title"><AudioLines size={17} /><h3>Music prompt</h3></div><span className="char-count">{draft.prompt.length} / 480</span></div>
          <textarea aria-label="Music prompt" className="paper" maxLength={480} value={draft.prompt} onChange={e => patch('prompt', e.target.value)}
            placeholder="A warm, late-night dream pop track with hazy synths, a steady drum groove, and intimate vocals…" required />
          <div className="tag-heading"><label>Style tags</label><button className="icon-btn" type="button" title="Add custom style tag" aria-label="Add custom style tag" onClick={() => setTagOpen(!tagOpen)}><Plus size={16} /></button></div>
          {tagOpen && <input autoFocus className="tag-entry" aria-label="Custom style tag" placeholder="Type a tag and press Enter" value={tag} onChange={e => setTag(e.target.value)} maxLength={36}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTag(tag); } if (e.key === 'Escape') setTagOpen(false); }} />}
          <div className="tags">{shownTags.map(item => <button type="button" key={item} className={`tag ${draft.tags.includes(item) ? 'tag-active' : ''}`} aria-pressed={draft.tags.includes(item)}
            onClick={() => draft.tags.includes(item) ? patch('tags', draft.tags.filter(value => value !== item)) : addTag(item)}>
            {item}{draft.tags.includes(item) && <X size={11} />}</button>)}</div>
        </section>
        <section className="panel writing-panel lyrics-panel">
          <div className="panel-heading"><div className="panel-title"><Mic size={17} /><h3>Lyrics</h3></div>
            <button type="button" className="text-button assist-button" onClick={() => { setAssist(true); setRhyme([]); }}><Sparkles size={14} /> AI assist</button></div>
          <textarea className="paper lyrics-paper" ref={lyricsBox} aria-label="Lyrics" value={draft.lyrics} maxLength={4096} disabled={noVocals}
            onChange={e => patch('lyrics', e.target.value)} placeholder={noVocals ? 'Instrumental mode is on.' : '[Verse 1]\nWrite or paste your original lyrics…\n\n[Chorus]\nGive your song a hook.'} />
          <div className="lyrics-tools"><div className="section-tags">
            {['Verse', 'Chorus', 'Bridge', 'Outro'].map(part => <button type="button" className="soft-button" disabled={noVocals} key={part} onClick={() => appendSection(part)}><Plus size={11} /> {part}</button>)}</div>
            <label className="switch-label"><input type="checkbox" role="switch" checked={noVocals} disabled={mode === 'vocal-to-bgm'} onChange={e => patch('instrumental', e.target.checked)} /><span>Instrumental</span></label>
          </div>
        </section>
      </div>
      <section className="panel generation-panel">
        <div className="panel-heading"><div className="panel-title"><SlidersHorizontal size={17} /><h3>Generation settings</h3></div>
          <div className="generation-actions">
            <div className="duration-chips" aria-label="Duration quick select">
              {durationChips.map(chip => <button type="button" key={chip.seconds} className={`soft-button ${length === chip.seconds ? 'chip-active' : ''}`} onClick={() => patch('length', chip.seconds)}>{chip.label}</button>)}
            </div>
            <button type="button" className="text-button secondary-text" onClick={() => setPresetMenu(true)}><Bookmark size={14} /> Presets</button>
            <button type="button" className="text-button secondary-text" onClick={() => setAdvanced(!advanced)} aria-expanded={advanced}>Advanced <ChevronDown size={14} className={advanced ? 'flip' : ''} /></button></div></div>
        <div className="field-row main-fields">
          <label>Engine<select aria-label="Engine" value={engine} onChange={e => { setApproval(false); patch('engine', e.target.value as Draft['engine']); }}><option value="local">{demo ? 'Offline Demo' : 'Local ACE-Step'}</option>
            {health?.elevenlabs && mode === 'generate' && <option value="elevenlabs">ElevenLabs Music 2.5</option>}</select></label>
          <label>Quality<select aria-label="Generation quality" value={quality} disabled={engine !== 'local'} onChange={e => patch('quality', e.target.value as QualityTier)}>
            <option value="fast">Fast (28 steps)</option>
            <option value="balanced">Balanced (50 steps)</option>
            <option value="quality">Quality (80 steps)</option>
          </select></label>
          <label>Duration <span className="input-unit"><input type="number" aria-label="Duration in seconds" min="10" max="600" value={length} onChange={e => patch('length', e.target.value)} required /><span>sec</span></span></label>
          <label>Tempo <span className="input-unit"><input type="number" aria-label="Tempo in BPM" min="30" max="300" value={bpm} placeholder="Auto" onChange={e => patch('bpm', e.target.value)} /><span>BPM</span></span></label>
          <label>Variations<select value={count} onChange={e => patch('count', e.target.value as Draft['count'])} disabled={mode === 'lego'}><option value="2">{mode === 'lego' ? '1 mix' : '2 takes'}</option><option value="3">3 takes</option><option value="4">4 takes</option></select></label>
        </div>
        {advanced && <div className="advanced">
          <div className="field-row">
            <label>Song title<input value={draft.title} maxLength={100} onChange={e => patch('title', e.target.value)} placeholder="Untitled song" /></label>
            <label>Key<input value={key} onChange={e => patch('key', e.target.value)} placeholder="Auto" maxLength={16} /></label>
            <label>Time signature<select value={signature} onChange={e => patch('signature', e.target.value)}>{['2/4', '3/4', '4/4', '6/8'].map(item => <option key={item}>{item}</option>)}</select></label>
            <label>Seed<input type="number" min="0" max="2147483647" value={seed} onChange={e => patch('seed', e.target.value)} placeholder="Random" /></label>
          </div>
          <div className="field-row">
            <label>Vocal language<select value={language} onChange={e => patch('language', e.target.value)}>{languages.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
            <label>Vocal persona<select value={usablePersona} onChange={e => patch('persona', e.target.value)} disabled={engine !== 'local'}><option value="">None</option>
              {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            {!isCover && <label className="upload-btn"><Upload size={15} />{upload?.name || (uploading ? 'Reading audio…' : 'Style reference')}<input type="file" accept="audio/*" onChange={e => void fileSelected(e.target.files?.[0])} /></label>}
            {upload && <button type="button" className="icon-btn" title="Remove uploaded reference" aria-label="Remove uploaded reference" onClick={() => patch('upload', null)}><X size={15} /></button>}
          </div>
        </div>}
      </section>
      {engine === 'elevenlabs' && <label className="inline-note cost-note"><input type="checkbox" checked={approval} onChange={e => setApproval(e.target.checked)} /> I approve sending these inputs to ElevenLabs and paying for this generation.</label>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="generate-row"><div className="generation-note"><span className="status-dot" /> {engine === 'elevenlabs' ? 'ElevenLabs · Paid API' : demo ? 'Offline demo · Sample audio' : `Local inference · ${quality[0].toUpperCase() + quality.slice(1)} · No API fees`}</div>
        <button className="primary" type="submit" disabled={submitting || uploading || (engine === 'elevenlabs' && !approval)}><Sparkles size={17} /> {submitting ? 'Queuing…' : mode === 'lego' ? 'Generate layers' : `Generate ${count} takes`}</button></div>
    </form>
    {presetMenu && <Presets draft={draft} presets={presets} refresh={refresh} notice={notice} close={() => setPresetMenu(false)}
      apply={preset => {
        const settings = preset.settings;
        const nextIsCover = settings.mode === 'cover' || settings.mode === 'vocal-to-bgm';
        changeDraft({ ...draft, ...settings, upload: isCover === nextIsCover ? upload : null });
        setApproval(false);
        setPresetMenu(false);
        notice(`Loaded ${preset.name}`);
      }} />}
    {assist && <Modal title="Lyrics assist" close={() => { if (!assistBusy) { setAssist(false); setError(''); } }}>
      <p className="muted">Draft lyrics from a theme, continue your verse, or review line endings.</p>
      <label className="stack-label">Theme<textarea className="paper" maxLength={400} value={assistText} onChange={e => setAssistText(e.target.value)} placeholder="A long drive toward a new beginning…" /></label>
      <div className="modal-actions"><button className="secondary" onClick={findRhymes} disabled={!draft.lyrics}>Check rhymes</button>
        <button className="secondary" onClick={() => void writeLyrics(true)} disabled={!draft.lyrics || assistBusy || demo}>Continue lyrics</button>
        <button className="primary" onClick={() => void writeLyrics(false)} disabled={assistBusy || demo}>{assistBusy ? 'Writing…' : 'Draft lyrics'}</button></div>
      {!!rhyme.length && <p className="muted">Possible rhymes by spelling: {rhyme.join(' · ')}</p>}
      {demo && <p className="muted">Draft and continue require the ACE-Step language model.</p>}
      <p className="muted">Dictation: focus the lyrics field and use OpenWispr’s system shortcut on a supported device.</p>
      {error && <p className="error" role="alert">{error}</p>}
    </Modal>}
  </div>;
}

function Presets({ draft, presets, refresh, notice, close, apply }: { draft: Draft; presets: Preset[];
  refresh: () => Promise<void>; notice: (message: string) => void; close: () => void; apply: (preset: Preset) => void }) {
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true); setError('');
    const { title, lyrics, prompt, persona, source, upload, ...settings } = draft;
    try {
      await api('/presets', { name, settings });
      setName('');
      await refresh();
      notice('Preset saved');
    } catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  }
  async function remove(preset: Preset) {
    setSaving(true); setError('');
    try { await api('/presets/' + preset.id, undefined, 'DELETE'); await refresh(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  }
  return <Modal title="Generation presets" close={() => { if (!saving) close(); }}>
    <p className="muted">Reuse generation settings and style tags across projects. Your title, prompt, and lyrics stay in the draft.</p>
    {presets.map(preset => <div className="preset-row" key={preset.id}>
      <strong>{preset.name}</strong><button type="button" className="secondary" disabled={saving} onClick={() => apply(preset)}>Apply</button>
      <button type="button" className="icon-btn" aria-label={`Delete preset ${preset.name}`} disabled={saving} onClick={() => void remove(preset)}><X size={17} /></button>
    </div>)}
    <form className="modal-form" onSubmit={save}><label className="stack-label">Preset name<input value={name} required maxLength={60} onChange={event => setName(event.target.value)} /></label>
      <div className="modal-actions"><button type="submit" className="primary" disabled={saving}><Bookmark size={15} /> Save current settings</button></div></form>
    {error && <p role="alert" className="error">{error}</p>}
  </Modal>;
}
