"""Model adapters. No product code imports this module."""
import os
import subprocess
import sys
import traceback
import wave
from pathlib import Path

import numpy as np

from fixture import RATE, STEMS, render, save_pcm

MODE = os.environ.get('ENGINE', 'ace-step')
ROOT = Path(os.environ.get('ACESTEP_REPO_DIR', '.engine/ACE-Step-1.5')).resolve()
DATA = Path(os.environ.get('SONG_STUDIO_DATA', 'data')).resolve()
_loaded = None
_lm = None
_gpu = None


def hardware():
    global _gpu
    if _gpu is None:
        _gpu = {'device': 'cpu', 'gpu': None, 'vramGiB': 0}
        try:
            import torch
            if torch.cuda.is_available():
                p = torch.cuda.get_device_properties(0)
                _gpu = {'device': 'cuda', 'gpu': p.name, 'vramGiB': round(p.total_memory / 2 ** 30, 1)}
            elif torch.backends.mps.is_available():
                _gpu = {'device': 'mps', 'gpu': 'Apple Metal', 'vramGiB': 0}
        except (ImportError, OSError, RuntimeError, AttributeError):
            pass
    return _gpu


def variant():
    requested = os.getenv('MODEL_VARIANT', 'auto')
    if requested != 'auto':
        return requested
    return 'acestep-v15-xl-base' if hardware()['vramGiB'] >= 19.5 else 'acestep-v15-base'


def health():
    return {'engine': MODE, 'selectedModel': 'offline-score-v1' if MODE == 'fixture' else variant(),
            'loadedModel': 'offline-score-v1' if MODE == 'fixture' else (_loaded[0] if _loaded else None),
            'configured': MODE == 'fixture' or (ROOT / 'acestep').is_dir(),
            'separation': 'fixture' if MODE == 'fixture' else ('demucs' if os.environ.get('DEMUCS_WEIGHTS') else 'ace-extract'),
            **hardware()}


def model():
    global _loaded
    if _loaded:
        return _loaded[1]
    if not (ROOT / 'acestep').is_dir():
        raise RuntimeError('ACE-Step is not installed. Follow RUNBOOK.md or start the Offline Demo.')
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    try:
        from acestep.handler import AceStepHandler
    except ImportError as error:
        raise RuntimeError(f'ACE-Step dependencies are missing: {error}. Use the engine Python environment.') from error
    handler = AceStepHandler()
    name = variant()
    gpu = hardware()
    status, ok = handler.initialize_service(project_root=str(ROOT), config_path=name, device=gpu['device'],
                                           offload_to_cpu=gpu['device'] == 'cuda' and gpu['vramGiB'] < 12)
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
        status, ok = handler.initialize(checkpoint_dir=os.getenv('ACESTEP_CHECKPOINTS_DIR', str(ROOT / 'checkpoints')),
                                        lm_model_path=os.getenv('ACE_LM_MODEL', 'acestep-5Hz-lm-0.6B'),
                                        device=hardware()['device'], backend='pt')
        if not ok:
            raise RuntimeError(f'Could not load the lyrics model: {status}')
        _lm = handler
    return _lm


def local_path(value):
    if not value:
        return None
    path = Path(value).resolve()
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
    subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-y', '-i', str(path), '-ar', str(RATE), '-ac', '2',
                    '-c:a', 'pcm_s16le', str(out)], check=True, capture_output=True, timeout=300)


def fitted(audio, frames):
    if len(audio) >= frames:
        return audio[:frames]
    return np.pad(audio, ((0, frames - len(audio)), (0, 0)))


def sum_audio(paths, frames):
    mix = np.zeros((frames, 2), dtype=np.float32)
    for path in paths:
        mix += fitted(pcm(path), frames).astype(np.float32) / 32768
    return mix


def ace(options, work, target, seed, task='text2music', source=None, track=None):
    report = options.get('_progress', lambda *_: None)
    if not _loaded:
        report(f'Loading {variant()}')
    handler = model()
    report(options.get('_stage', 'Generating audio'), options.get('_base_progress'))
    from acestep.inference import GenerationConfig, GenerationParams, generate_music

    caption = ', '.join(filter(None, [options.get('prompt'), ', '.join(options.get('tags', []))]))[:512]
    instrumental = options.get('instrumental', False) or bool(track and track != 'vocals')
    params = GenerationParams(task_type=task, caption=caption,
                              global_caption=caption, lyrics='[Instrumental]' if instrumental else options.get('lyrics', ''),
                              instrumental=instrumental, bpm=options.get('bpm'), keyscale=options.get('key') or '',
                              timesignature=(options.get('signature') or '').split('/')[0],
                              duration=options['duration'], vocal_language=options.get('language') or 'unknown',
                              seed=seed, thinking=False,
                              inference_steps=8 if 'turbo' in variant() else 50,
                              reference_audio=str(local_path(options.get('reference'))) if options.get('reference') else None,
                              src_audio=str(source) if source else None)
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
        output = generate_music(handler, None, params,
                                GenerationConfig(batch_size=1, use_random_seed=False, seeds=[seed], audio_format='wav'),
                                save_dir=str(work),
                                progress=lambda value, desc=None: report(
                                    (options.get('_stage', 'Generating audio') + ' · ' + (desc or 'Processing')).strip(),
                                    options['_base_progress'] + min(1, max(0, float(value))) * options['_progress_share']
                                    if '_base_progress' in options else None
                                ))
        if not output.success or not output.audios or not output.audios[0].get('path'):
            raise RuntimeError(output.error or output.status_message or 'The model did not return audio.')
        wavify(output.audios[0]['path'], target)
        if not instrumental and task in ('text2music', 'cover'):
            return lyric_cues(handler, output.extra_outputs, params, target)
        return []
    finally:
        if handler.lora_loaded:
            handler.unload_lora()


def lyric_cues(handler, outputs, params, target):
    keys = {'pred_latent': 'pred_latents', 'encoder_hidden_states': 'encoder_hidden_states',
            'encoder_attention_mask': 'encoder_attention_mask', 'context_latents': 'context_latents',
            'lyric_token_ids': 'lyric_token_idss'}
    if any(outputs.get(key) is None for key in keys.values()):
        return []
    try:
        with wave.open(str(target)) as f:
            duration = f.getnframes() / f.getframerate()
        timings = handler.get_lyric_timestamp(**{argument: outputs[key] for argument, key in keys.items()},
                                             total_duration_seconds=duration,
                                             vocal_language=params.vocal_language if params.vocal_language != 'unknown' else 'en',
                                             inference_steps=params.inference_steps, seed=params.seed)
        return [{'text': cue.text, 'start': cue.start, 'end': cue.end,
                 'tokens': [{'text': token.text, 'start': token.start, 'end': token.end} for token in cue.tokens]}
                for cue in timings.get('sentence_timestamps', []) if cue.end > cue.start]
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
    return {'audio': mix, 'stems': paths, 'seed': seed}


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
        result = subprocess.run([sys.executable, '-m', 'demucs.separate', '-n', 'htdemucs', '--repo', weights,
                                 '-d', hardware()['device'] if hardware()['device'] == 'cuda' else 'cpu',
                                 '-o', str(work), str(source)], capture_output=True, text=True, timeout=7200)
        if result.returncode:
            raise RuntimeError(f'Demucs separation failed: {result.stderr.strip()[-900:]}')
        paths = {name: work / f'{name}.wav' for name in STEMS}
        for name, path in paths.items():
            wavify(work / 'htdemucs' / source.stem / f'{name}.wav', path)
        return paths
    paths = {}
    frames = len(pcm(source))
    for name in ('drums', 'bass', 'vocals'):
        options = {**options, '_stage': f'Extracting {name}'}
        target = work / f'{name}.wav'
        ace(options, work, target, seed, 'extract', source, name)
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
        return {'model': model_name, 'takes': [{'audio': source, 'seed': seed, 'stems': separate(options, work, source, seed)}]}
    if op in ('lego', 'replace-stem'):
        paths = {label: local_path(path) for label, path in options.get('stems', {}).items()}
        return {'model': model_name, 'takes': [layer_jobs(options, work, seed, paths)]}

    takes = []
    count = options.get('count', 1)
    for i in range(count):
        stage = f'Generating take {i + 1} of {count}'
        report(stage, i / count)
        options = {**options, '_stage': stage, '_base_progress': i / count, '_progress_share': 1 / count}
        take_seed = (seed + i) % 2147483648
        target = work / f'take-{i}.wav'
        raw = work / f'raw-{i}.wav'
        tracks = {}
        timings = []
        if MODE == 'fixture':
            fixture = render(options, take_seed, duration)
            save_pcm(raw, sum(fixture.values()))
            if op == 'generate':
                for name, samples in fixture.items():
                    track = work / f'{i}-{name}.wav'
                    save_pcm(track, samples)
                    tracks[name] = track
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
            timings = ace(options, work, raw, take_seed, task, conditioned)
        if op in ('repaint', 'extend'):
            align_edit(source, raw, target, options['start'], options['end'])
        else:
            raw.replace(target)
        takes.append({'audio': target, 'stems': tracks, 'seed': take_seed, 'timings': timings})
    return {'model': model_name, 'takes': takes}
