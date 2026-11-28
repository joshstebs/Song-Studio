"""Original, deterministic audio for the explicitly selected offline demo."""
import math
import wave

import numpy as np

RATE = 48000
STEMS = ('drums', 'bass', 'vocals', 'other')


def save_pcm(path, samples):
    with wave.open(str(path), 'wb') as file:
        file.setnchannels(2)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes(np.clip(samples * 32767, -32768, 32767).astype('<i2').tobytes())


def render(options, seed, duration):
    """Play an original short score, with a synthetic vowel melody."""
    size = round(duration * RATE)
    rng = np.random.default_rng(seed)
    bps = (options.get('bpm') or 110) / 60
    beat = 1 / bps
    notes = np.array([45, 48, 50, 43]) + (seed % 5)
    voice = options.get('persona_id') or ''
    formants = (720, 1260, 2420) if sum(map(ord, voice)) % 2 else (540, 1580, 2550)
    tracks = {name: np.zeros((size, 2), dtype=np.float32) for name in STEMS}

    def place(name, at, sound, pan=0.0):
        first = round(at * RATE)
        amount = min(len(sound), size - first)
        if amount > 0:
            tracks[name][first:first + amount] += sound[:amount, None] * np.array([1 - max(0, pan), 1 + min(0, pan)])

    def time(seconds):
        return np.arange(round(seconds * RATE)) / RATE

    def hz(note):
        return 440 * 2 ** ((note - 69) / 12)

    for step in range(math.ceil(duration / beat)):
        at = step * beat
        root = notes[(step // 4) % len(notes)]
        t = time(0.22)
        if step % 2 == 0:
            kick = np.sin(2 * np.pi * (45 * t + 3 * (1 - np.exp(-t * 46)))) * np.exp(-t * 20)
            place('drums', at, kick * 0.3)
        else:
            snare = (rng.normal(0, 0.5, len(t)) + np.sin(t * 2 * np.pi * 183) * 0.29) * np.exp(-t * 27)
            place('drums', at, snare * 0.15)
        t = time(0.09)
        noise = rng.normal(0, 0.5, len(t))
        place('drums', at + beat / 2, np.diff(noise, prepend=noise[0]) * np.exp(-t * 80) * 0.045, 0.42)
        t = time(beat * 0.95)
        bass = (np.sin(2 * np.pi * hz(root - 12) * t) + 0.32 * np.sin(4 * np.pi * hz(root - 12) * t))
        place('bass', at, bass * np.minimum(t * 110, 1) * np.exp(-t * 4) * 0.17)
        t = time(beat * 1.36)
        for index, interval in enumerate((0, 3, 7, 12)):
            f = hz(root + interval + 12)
            chord = np.sin(2 * np.pi * f * t) + 0.34 * np.sin(4 * np.pi * f * t + 3 * np.sin(2 * np.pi * f * t))
            place('other', at + index * 0.025, chord * np.minimum(t * 35, 1) * np.exp(-t * 4.7) * 0.042, (index - 1.5) * 0.38)
        if not options.get('instrumental') and step % 8 not in (0, 4, 7):
            t = time(beat * (1.75 if step % 4 == 2 else 0.9))
            f = hz(root + 24 + (0, 2, 7, 5, 3, 7)[(step + seed) % 6])
            phase = 2 * np.pi * f * (t + 0.002 * np.sin(2 * np.pi * 5 * t) - 0.004 * (1 - np.exp(-t * 27)))
            sung = np.zeros_like(t)
            for harmonic in range(1, 14):
                shape = sum(np.exp(-((harmonic * f - center) / (150 + idx * 60)) ** 2) * (0.75 ** idx)
                            for idx, center in enumerate(formants))
                sung += np.sin(harmonic * phase) * (0.21 / harmonic + shape * 0.23)
            envelope = np.minimum(t * 17, 1) * np.minimum((t[-1] - t) * 13, 1)
            place('vocals', at + beat * 0.09, sung * envelope * 0.26)
    tail = min(size, round(RATE * 0.08))
    if tail:
        for track in tracks.values():
            track[-tail:] *= np.linspace(1, 0, tail)[:, None]
    return tracks
