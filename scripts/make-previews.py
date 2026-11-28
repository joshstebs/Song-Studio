"""Render the original bundled examples and encode them as small preview files."""
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from inference.fixture import render, save_pcm

with TemporaryDirectory() as tmp:
    source = Path(tmp) / 'preview.wav'
    for title, seed, bpm, seconds in [('night-drive', 17, 112, 30), ('afterimage', 42, 128, 28), ('soft-focus', 55, 93, 26)]:
        save_pcm(source, sum(render({'bpm': bpm}, seed, seconds).values()))
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(source), '-q:a', '6',
                        f'public/art/{title}.mp3'], check=True)
