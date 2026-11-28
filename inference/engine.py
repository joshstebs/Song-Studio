"""Model adapters. No product code imports this module."""
import os
import re
import subprocess
import sys
import threading
import time
import traceback
import wave
from pathlib import Path

import numpy as np

from fixture import RATE, STEMS, fixture_timings, render, save_pcm

MODE = os.environ.get('ENGINE', 'ace-step')
ROOT = Path(os.environ.get('ACESTEP_REPO_DIR', '.engine/ACE-Step-1.5')).resolve()
DATA = Path(os.environ.get('SONG_STUDIO_DATA', 'data')).resolve()
_loaded = None
_lm = None
_gpu = None
_gpu_lock = threading.Lock()
_fp32_bridged = False

QUALITY_STEPS = {
    'base': {'fast': 28, 'balanced': 50, 'quality': 80},
    'turbo': {'fast': 4, 'balanced': 8, 'quality': 12},
}


def hardware():
    global _gpu
    if _gpu is None:
        with _gpu_lock:
            if _gpu is None:
                detected = {'device': 'cpu', 'gpu': None, 'vramGiB': 0, 'smMajor': 0, 'dtype': 'float32'}
                if MODE != 'fixture':
                    try:
                        import torch
                        if torch.cuda.is_available():
                            p = torch.cuda.get_device_properties(0)
                            sm_major = int(getattr(p, 'major', 0) or torch.cuda.get_device_capability(0)[0])
                            forced = os.environ.get('ACESTEP_DTYPE', '').strip().lower()
                            use_fp32 = forced in ('float32', 'fp32') or (not forced and sm_major < 8)
                            detected = {
                                'device': 'cuda',
                                'gpu': p.name,
                                'vramGiB': round(p.total_memory / 2 ** 30, 1),
                                'smMajor': sm_major,
                                'dtype': 'float32' if use_fp32 else 'bfloat16',
                            }
                        elif torch.backends.mps.is_available():
                            detected = {'device': 'mps', 'gpu': 'Apple Metal', 'vramGiB': 0, 'smMajor': 0, 'dtype': 'float32'}
                    except (ImportError, OSError, RuntimeError, AttributeError):
                        pass
                _gpu = detected
    return _gpu


def variant():
    requested = os.getenv('MODEL_VARIANT', 'auto')
    if requested != 'auto':
        return requested
    gpu = hardware()
    return 'acestep-v15-xl-base' if gpu['dtype'] != 'float32' and gpu['vramGiB'] >= 19.5 else 'acestep-v15-base'


def steps_for(quality, model_name):
    tier = quality if quality in ('fast', 'balanced', 'quality') else 'balanced'
    family = 'turbo' if 'turbo' in (model_name or '') else 'base'
    return QUALITY_STEPS[family][tier]


def health():
    gpu = hardware()
    use_fp32 = gpu['dtype'] == 'float32'
    offload = MODE != 'fixture' and gpu['device'] == 'cuda' and gpu['vramGiB'] < (24 if use_fp32 else 12)
    return {
        'engine': MODE,
        'selectedModel': 'offline-score-v1' if MODE == 'fixture' else variant(),
        'loadedModel': 'offline-score-v1' if MODE == 'fixture' else (_loaded[0] if _loaded else None),
        'configured': MODE == 'fixture' or (ROOT / 'acestep').is_dir(),
        'separation': 'fixture' if MODE == 'fixture' else ('demucs' if os.environ.get('DEMUCS_WEIGHTS') else 'ace-extract'),
        'offload': offload,
        **gpu,
    }


def _bridge_acestep_fp32():
    """Patch ACE-Step-1.5 files on disk BEFORE importing any acestep module so mixins bind float32."""
    global _fp32_bridged
    if _fp32_bridged:
        return
    import torch
    try:
        handler_dir = ROOT / 'acestep' / 'core' / 'generation' / 'handler'
        orch_file = handler_dir / 'init_service_orchestrator.py'
        if orch_file.is_file():
            src = orch_file.read_text(encoding='utf-8')
            if 'ACESTEP_DTYPE' not in src:
                patched, count = re.subn(
                    r'^([ \t]*)if gpu_config\.cuda_supports_bfloat16\(\):\r?\n'
                    r'\1([ \t]+)self\.dtype = torch\.bfloat16\r?\n'
                    r'\1else:\r?\n'
                    r'\1\2self\.dtype = torch\.float16',
                    r'\1if __import__("os").environ.get("ACESTEP_DTYPE", "").strip().lower() in ("float32", "fp32"):\n'
                    r'\1\2self.dtype = torch.float32\n'
                    r'\1elif gpu_config.cuda_supports_bfloat16():\n'
                    r'\1\2self.dtype = torch.bfloat16\n'
                    r'\1else:\n'
                    r'\1\2self.dtype = torch.float16',
                    src,
                    count=1,
                    flags=re.MULTILINE,
                )
                if count:
                    orch_file.write_text(patched, encoding='utf-8')

        mem_file = handler_dir / 'memory_utils.py'
        if mem_file.is_file():
            msrc = mem_file.read_text(encoding='utf-8')
            if 'ACESTEP_DTYPE' not in msrc and 'def _get_vae_dtype' in msrc:
                mpatched, mcount = re.subn(
                    r'(def _get_vae_dtype\([^)]*\)[^:]*:\r?\n)',
                    r'\1        if __import__("os").environ.get("ACESTEP_DTYPE", "").strip().lower() in ("float32", "fp32"):\n'
                    r'            return torch.float32\n',
                    msrc,
                    count=1,
                )
                if mcount:
                    mem_file.write_text(mpatched, encoding='utf-8')

        # Also wrap _get_vae_dtype in memory in case ACE-Step is installed read-only
        from acestep.core.generation.handler import memory_utils as mem
        orig_vae_dtype = getattr(mem, '_get_vae_dtype', None)
        if callable(orig_vae_dtype) and not getattr(orig_vae_dtype, '_song_studio_wrapped', False):
            def _wrapped_vae_dtype(self_or_device, *args, **kwargs):
                if os.environ.get('ACESTEP_DTYPE', '').strip().lower() in ('float32', 'fp32'):
                    return torch.float32
                return orig_vae_dtype(self_or_device, *args, **kwargs)
            _wrapped_vae_dtype._song_studio_wrapped = True
            mem._get_vae_dtype = _wrapped_vae_dtype
            if hasattr(mem, 'MemoryUtilsMixin'):
                mem.MemoryUtilsMixin._get_vae_dtype = _wrapped_vae_dtype
    except Exception:
        traceback.print_exc()
    _fp32_bridged = True


def model():
    global _loaded
    if _loaded:
        return _loaded[1]
    if not (ROOT / 'acestep').is_dir():
        raise RuntimeError('ACE-Step is not installed. Follow RUNBOOK.md or start the Offline Demo.')
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    gpu = hardware()
    use_fp32 = gpu['device'] == 'cuda' and (
        gpu.get('smMajor', 8) < 8 or os.environ.get('ACESTEP_DTYPE', '').strip().lower() in ('float32', 'fp32')
    )
    if use_fp32:
        os.environ.setdefault('ACESTEP_DTYPE', 'float32')
        _bridge_acestep_fp32()
    try:
        from acestep.handler import AceStepHandler
    except ImportError as error:
        raise RuntimeError(f'ACE-Step dependencies are missing: {error}. Use the engine Python environment.') from error
    handler = AceStepHandler()
    name = variant()
    offload = gpu['device'] == 'cuda' and gpu['vramGiB'] < (24 if use_fp32 else 12)
    status, ok = handler.initialize_service(
        project_root=str(ROOT),
        config_path=name,
        device=gpu['device'],
        offload_to_cpu=offload,
    )
    if not ok:
        raise RuntimeError(f'Could not load {name}: {status}')
    _loaded = (name, handler)
    return handler


def language_model():
    global _lm
    if _lm is None:
        model()
        from acestep.llm_inference import LLMHandler
        handler = LLMHandler()
        status, ok = handler.initialize(
            checkpoint_dir=os.getenv('ACESTEP_CHECKPOINTS_DIR', str(ROOT / 'checkpoints')),
            lm_model_path=os.getenv('ACE_LM_MODEL', 'acestep-5Hz-lm-0.6B'),
            device=hardware()['device'],
            backend='pt',
        )
        if not ok:
            raise RuntimeError(f'Could not load the lyrics model: {status}')
        _lm = handler
    return _lm


def local_path(value):
    if not value:
        return None
    candidate = Path(value)
    path = (candidate if candidate.is_absolute() else DATA / candidate).resolve()
    if not path.is_relative_to(DATA) or not path.exists():
        raise ValueError('An input is missing from the studio data directory.')
    return path


def pcm(path):
    with wave.open(str(path), 'rb') as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (RATE, 2, 2):
            raise ValueError('Expected 48 kHz stereo PCM for an edit.')
        return np.frombuffer(audio.readframes(audio.getnframes()), '<i2').reshape(-1, 2).copy()


def write_pcm(path, audio):
    with wave.open(str(path), 'wb') as file:
        file.setnchannels(2)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes(np.ascontiguousarray(audio, dtype='<i2').tobytes())


def wavify(path, out):
    subprocess.run([
        'ffmpeg', '-v', 'error', '-nostdin', '-y', '-i', str(path),
        '-ar', str(RATE), '-ac', '2', '-c:a', 'pcm_s16le', str(out),
    ], check=True, capture_output=True, timeout=600)


def fitted(audio, frames):
    if len(audio) >= frames:
        return audio[:frames]
    return np.pad(audio, ((0, frames - len(audio)), (0, 0)))


def sum_audio(paths, frames):
    mix = np.zeros((frames, 2), dtype=np.float32)
    for path in paths:
        mix += fitted(pcm(path), frames).astype(np.float32) / 32768
    return mix


def clean_lyric_cues(raw_cues, duration):
    """
    Normalize raw ACE-Step alignment cues:
    1. Drop structural section tags like [Verse], [Chorus], [Bridge].
    2. Strip pure-newline tokens and whitespace-only lines.
    3. Clamp pre-vocal instrumental silence absorbed into a cue's first token (> 1.1s span).
    4. Enforce strictly monotonic non-overlapping cue bounds within [0, duration].
    """
    cleaned = []
    last_start = -0.001
    for cue in raw_cues or []:
        text = str(cue.get('text', '')).strip()
        text = re.sub(r'^\s*\[[^\]]+\]\s*', '', text).strip()
        if not text or re.fullmatch(r'\[[^\]]+\]', text):
            continue
        raw_tokens = cue.get('tokens') or []
        tokens = []
        for tok in raw_tokens:
            tok_text = str(tok.get('text', ''))
            if not tok_text.strip() or re.fullmatch(r'[\[\]]+', tok_text.strip()):
                continue
            tok_clean = tok_text.replace('\r', '').replace('\n', '')
            if not tok_clean.strip():
                continue
            t_start = float(tok.get('start', 0.0))
            t_end = float(tok.get('end', t_start))
            tokens.append({'text': tok_clean, 'start': max(0.0, t_start), 'end': max(t_start, t_end)})

        if tokens and tokens[0]['end'] - tokens[0]['start'] > 1.1:
            tokens[0]['start'] = round(max(tokens[0]['start'], tokens[0]['end'] - 0.42), 3)

        c_start = tokens[0]['start'] if tokens else float(cue.get('start', 0.0))
        c_end = tokens[-1]['end'] if tokens else float(cue.get('end', c_start + 0.25))
        c_start = round(max(last_start + 0.01, min(duration - 0.02, c_start)), 3)
        c_end = round(min(duration, max(c_start + 0.02, c_end)), 3)
        if c_start >= duration or c_end <= c_start:
            continue
        for tok in tokens:
            tok['start'] = round(max(c_start, min(c_end, tok['start'])), 3)
            tok['end'] = round(max(tok['start'], min(c_end, tok['end'])), 3)
        cleaned.append({'text': re.sub(r'\s*\n\s*', ' ', text), 'start': c_start, 'end': c_end, 'tokens': tokens})
        last_start = c_start
    return cleaned


def merge_timings(prior_timings, updated_timings, edit_start, edit_end, duration):
    """Preserve existing lyric cues outside [edit_start, edit_end] and splice new cues inside the edited region."""
    before = [c for c in (prior_timings or []) if float(c.get('start', 0)) < edit_start - 0.05]
    inside = [
        c for c in (updated_timings or [])
        if edit_start - 0.15 <= float(c.get('start', 0)) <= edit_end + 0.15
    ]
    after = [
        c for c in (prior_timings or [])
        if float(c.get('start', 0)) >= edit_end - 0.05 and float(c.get('start', 0)) < duration
    ]
    return clean_lyric_cues([*before, *inside, *after], duration)


def ace(options, work, target, seed, task='text2music', source=None, track=None):
    report = options.get('_progress', lambda *_: None)
    if not _loaded:
        report(f'Loading {variant()}')
    handler = model()
    model_name = variant()
    quality = options.get('quality', 'balanced')
    steps = steps_for(quality, model_name)
    report(options.get('_stage', 'Generating audio'), options.get('_base_progress'))
    from acestep.inference import GenerationConfig, GenerationParams, generate_music

    gpu = hardware()
    started_at = time.monotonic()
    if gpu['device'] == 'cuda':
        try:
            import torch
            torch.cuda.reset_peak_memory_stats()
        except Exception:
            pass

    caption = ', '.join(filter(None, [options.get('prompt'), ', '.join(options.get('tags', []))]))[:512]
    instrumental = options.get('instrumental', False) or bool(track and track != 'vocals')
    params = GenerationParams(
        task_type=task,
        caption=caption,
        global_caption=caption,
        lyrics='[Instrumental]' if instrumental else options.get('lyrics', ''),
        instrumental=instrumental,
        bpm=options.get('bpm'),
        keyscale=options.get('key') or '',
        timesignature=(options.get('signature') or '').split('/')[0],
        duration=options['duration'],
        vocal_language=options.get('language') or 'unknown',
        seed=seed,
        thinking=False,
        inference_steps=steps,
        reference_audio=str(local_path(options.get('reference'))) if options.get('reference') else None,
        src_audio=str(source) if source else None,
    )
    if task == 'repaint':
        params.repainting_start = options['start']
        params.repainting_end = options['end']
        params.chunk_mask_mode = 'explicit'
    elif task == 'cover':
        params.audio_cover_strength = options.get('strength', 0.75)
    elif task == 'lego':
        params.instruction = f'Generate the {track} track based on the audio context:'
    elif task == 'extract':
        params.instruction = f'Extract the {track} track from the audio:'

    adapter = local_path(options.get('lora'))
    if handler.lora_loaded:
        handler.unload_lora()
    if adapter:
        message = handler.load_lora(str(adapter))
        if not message.startswith('✅'):
            raise RuntimeError(message)
        handler.set_use_lora(True)
    try:
        output = generate_music(
            handler,
            None,
            params,
            GenerationConfig(batch_size=1, use_random_seed=False, seeds=[seed], audio_format='wav'),
            save_dir=str(work),
            progress=lambda value, desc=None: report(
                (options.get('_stage', 'Generating audio') + ' · ' + (desc or 'Processing')).strip(),
                options['_base_progress'] + min(1, max(0, float(value))) * options['_progress_share']
                if '_base_progress' in options else None,
            ),
        )
        if not output.success or not output.audios or not output.audios[0].get('path'):
            raise RuntimeError(output.error or output.status_message or 'The model did not return audio.')
        wavify(output.audios[0]['path'], target)
        elapsed = round(time.monotonic() - started_at, 2)
        peak_vram = None
        if gpu['device'] == 'cuda':
            try:
                import torch
                peak_vram = round(torch.cuda.max_memory_allocated() / 2 ** 30, 2)
            except Exception:
                pass
        telemetry = {
            'generation_seconds': elapsed,
            'peak_vram_gib': peak_vram,
            'steps': steps,
            'quality': quality if quality in ('fast', 'balanced', 'quality') else 'balanced',
            'dtype': gpu['dtype'],
            'device': gpu['device'],
        }
        cues = []
        if not instrumental and task in ('text2music', 'cover', 'repaint'):
            cues = lyric_cues(handler, output.extra_outputs, params, target)
        return cues, telemetry
    finally:
        if handler.lora_loaded:
            handler.unload_lora()


def lyric_cues(handler, outputs, params, target):
    keys = {
        'pred_latent': 'pred_latents',
        'encoder_hidden_states': 'encoder_hidden_states',
        'encoder_attention_mask': 'encoder_attention_mask',
        'context_latents': 'context_latents',
        'lyric_token_ids': 'lyric_token_idss',
    }
    if not outputs or any(outputs.get(key) is None for key in keys.values()):
        return []
    try:
        with wave.open(str(target)) as f:
            duration = f.getnframes() / f.getframerate()
        timings = handler.get_lyric_timestamp(
            **{argument: outputs[key] for argument, key in keys.items()},
            total_duration_seconds=duration,
            vocal_language=params.vocal_language if params.vocal_language != 'unknown' else 'en',
            inference_steps=params.inference_steps,
            seed=params.seed,
        )
        raw = [
            {
                'text': cue.text,
                'start': cue.start,
                'end': cue.end,
                'tokens': [{'text': token.text, 'start': token.start, 'end': token.end} for token in cue.tokens],
            }
            for cue in timings.get('sentence_timestamps', [])
            if cue.end > cue.start
        ]
        return clean_lyric_cues(raw, duration)
    except Exception:
        traceback.print_exc()
        return []


def align_edit(source, generated, target, start, end):
    original = pcm(source)
    a, b = round(start * RATE), round(end * RATE)
    modified = pcm(generated)
    if len(modified) < b - RATE // 25:
        raise RuntimeError('The generated edit is shorter than the selected region.')
    out = fitted(original, max(len(original), b)).copy()
    out[a:min(b, len(modified))] = modified[a:b]
    # Crossfade inside the selected interval so the rest is sample-exact.
    edge = min(RATE // 100, (b - a) // 2)
    if edge and a < len(original):
        blend = np.linspace(0, 1, edge)[:, None]
        out[a:a + edge] = original[a:a + edge] * (1 - blend) + out[a:a + edge] * blend
        if b <= len(original):
            out[b - edge:b] = original[b - edge:b] * blend + out[b - edge:b] * (1 - blend)
    write_pcm(target, out)


def layer_jobs(options, work, seed, old_paths):
    layers = [('drums', 'drums'), ('bass', 'bass'), ('other', 'guitar'), ('vocals', 'vocals')]
    paths = dict(old_paths)
    frames = round(options['duration'] * RATE)
    selected = options.get('stem')
    demo = render(options, seed, options['duration']) if MODE == 'fixture' else None
    started_at = time.monotonic()
    for label, name in layers:
        if (selected and label != selected) or (not selected and name == 'vocals' and options.get('instrumental')):
            continue
        options.get('_progress', lambda *_: None)(f'Working on {name} stem')
        context = [path for key, path in paths.items() if key != label]
        target = work / f'{label}.wav'
        if demo is not None:
            save_pcm(target, demo[label])
        elif context:
            backing = work / f'context-{label}.wav'
            save_pcm(backing, sum_audio(context, frames))
            ace(options, work, target, seed, 'lego', backing, name)
        else:
            isolated = {**options, 'prompt': f'Isolated {name} only, {options["prompt"]}', 'instrumental': name != 'vocals'}
            sketch = work / f'sketch-{label}.wav'
            ace(isolated, work, sketch, seed)
            ace(options, work, target, seed, 'extract', sketch, name)
        audio = pcm(target)
        if len(audio) != frames:
            write_pcm(target, fitted(audio, frames))
        paths[label] = target
    mix = work / 'mix.wav'
    save_pcm(mix, sum_audio(paths.values(), frames))
    return {
        'audio': mix,
        'stems': paths,
        'seed': seed,
        'telemetry': {'generation_seconds': round(time.monotonic() - started_at, 2), 'device': hardware()['device']},
    }


def separate(options, work, source, seed):
    if MODE == 'fixture':
        paths = {name: local_path(path) for name, path in options.get('stems', {}).items()}
        if all(name in paths for name in STEMS):
            return paths
        if options.get('parent_id') not in ('night-drive', 'afterimage', 'soft-focus'):
            raise RuntimeError('The offline demo can recover its recorded stems only. Use ACE-Step or Demucs to separate a new mix.')
        fixture = render(options, seed, options['duration'])
        paths = {name: work / f'{name}.wav' for name in STEMS}
        for name, path in paths.items():
            save_pcm(path, fixture[name])
        return paths
    weights = os.environ.get('DEMUCS_WEIGHTS')
    if weights:
        options.get('_progress', lambda *_: None)('Separating stems with Demucs')
        result = subprocess.run([
            sys.executable, '-m', 'demucs.separate', '-n', 'htdemucs', '--repo', weights,
            '-d', hardware()['device'] if hardware()['device'] == 'cuda' else 'cpu',
            '-o', str(work), str(source),
        ], capture_output=True, text=True, timeout=7200)
        if result.returncode:
            raise RuntimeError(f'Demucs separation failed: {result.stderr.strip()[-900:]}')
        paths = {name: work / f'{name}.wav' for name in STEMS}
        for name, path in paths.items():
            wavify(work / 'htdemucs' / source.stem / f'{name}.wav', path)
        return paths
    paths = {}
    frames = len(pcm(source))
    for idx, name in enumerate(('drums', 'bass', 'vocals')):
        stage_opts = {
            **options,
            '_stage': f'Extracting {name}',
            '_base_progress': idx / 3,
            '_progress_share': 1 / 3,
        }
        target = work / f'{name}.wav'
        ace(stage_opts, work, target, seed, 'extract', source, name)
        paths[name] = target
    other = work / 'other.wav'
    save_pcm(other, pcm(source).astype(np.float32) / 32768 - sum_audio(paths.values(), frames))
    paths['other'] = other
    return paths


def run(options, work):
    report = options.get('_progress', lambda *_: None)
    op = options['op']
    if op == 'lyrics':
        if MODE == 'fixture':
            raise RuntimeError('AI lyrics assist requires the ACE-Step language model.')
        report('Loading lyrics model' if not _lm else 'Writing lyrics')
        from_model = language_model()
        report('Writing lyrics')
        from acestep.inference import create_sample
        query = 'Use original lyrics without existing artists, songs or quoted lyrics. ' + options['prompt']
        if options.get('lyrics'):
            query = f'Write the next section of these original lyrics. Only provide the new section. {query}\n{options["lyrics"]}'
        result = create_sample(from_model, query, vocal_language=options.get('language') or 'unknown')
        if not result.success or not result.lyrics:
            raise RuntimeError(result.error or 'The lyrics model returned no text.')
        return {'lyrics': result.lyrics}

    model_name = 'offline-score-v1' if MODE == 'fixture' else variant()
    source = local_path(options.get('source'))
    seed = options['seed']
    duration = options['duration']
    if op == 'separate':
        started_at = time.monotonic()
        stems = separate(options, work, source, seed)
        return {
            'model': model_name,
            'takes': [{
                'audio': source,
                'seed': seed,
                'stems': stems,
                'telemetry': {'generation_seconds': round(time.monotonic() - started_at, 2), 'device': hardware()['device']},
            }],
        }
    if op in ('lego', 'replace-stem'):
        paths = {label: local_path(path) for label, path in options.get('stems', {}).items()}
        return {'model': model_name, 'takes': [layer_jobs(options, work, seed, paths)]}

    takes = []
    count = options.get('count', 1)
    for i in range(count):
        stage = f'Generating take {i + 1} of {count}'
        report(stage, i / count)
        step_options = {**options, '_stage': stage, '_base_progress': i / count, '_progress_share': 1 / count}
        take_seed = (seed + i) % 2147483648
        target = work / f'take-{i}.wav'
        raw = work / f'raw-{i}.wav'
        tracks = {}
        timings = []
        telemetry = None
        if MODE == 'fixture':
            started_at = time.monotonic()
            fixture = render(step_options, take_seed, duration)
            save_pcm(raw, sum(fixture.values()))
            if op == 'generate':
                for name, samples in fixture.items():
                    track = work / f'{i}-{name}.wav'
                    save_pcm(track, samples)
                    tracks[name] = track
            if not step_options.get('instrumental'):
                if op in ('repaint', 'extend'):
                    new_cues = fixture_timings(step_options.get('lyrics'), duration, step_options['start'], step_options['end'])
                    timings = merge_timings(step_options.get('prior_timings'), new_cues, step_options['start'], step_options['end'], duration)
                else:
                    timings = fixture_timings(step_options.get('lyrics'), duration)
            telemetry = {
                'generation_seconds': round(time.monotonic() - started_at, 2),
                'peak_vram_gib': None,
                'steps': steps_for(step_options.get('quality'), model_name),
                'quality': step_options.get('quality', 'balanced'),
                'dtype': 'float32',
                'device': 'cpu',
            }
        else:
            task = 'text2music'
            conditioned = source
            if op in ('repaint', 'extend'):
                task = 'repaint'
                if op == 'extend':
                    conditioned = work / 'padded.wav'
                    write_pcm(conditioned, fitted(pcm(source), round(duration * RATE)))
            elif op in ('cover', 'vocal-to-bgm'):
                task = 'cover'
            raw_cues, telemetry = ace(step_options, work, raw, take_seed, task, conditioned)
            if op in ('repaint', 'extend'):
                timings = merge_timings(step_options.get('prior_timings'), raw_cues, step_options['start'], step_options['end'], duration)
            else:
                timings = raw_cues
        if op in ('repaint', 'extend'):
            align_edit(source, raw, target, step_options['start'], step_options['end'])
        else:
            raw.replace(target)
        takes.append({'audio': target, 'stems': tracks, 'seed': take_seed, 'timings': timings, 'telemetry': telemetry})
    return {'model': model_name, 'takes': takes}
