"""Standalone GPU/CPU inference HTTP service with serial execution, durable SQLite job ledger,
optional Bearer authentication, and remote HTTP audio staging/streaming."""
import os

# Force headless Matplotlib backend before importing any ML libraries (prevents Jupyter/Colab inline crash).
os.environ['MPLBACKEND'] = 'Agg'

import hmac
import json
import re
import signal
import sqlite3
import sys
import threading
import time
import traceback
import wave
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import rmtree

from engine import DATA, health, run

WORK = DATA / 'inference'
WORK.mkdir(parents=True, exist_ok=True)
TOKEN = os.environ.get('INFERENCE_TOKEN', '').strip()
HOST = os.environ.get('INFERENCE_HOST', '127.0.0.1').strip() or '127.0.0.1'
MAX_AUDIO_BYTES = 128 * 1024 ** 2

if HOST not in ('127.0.0.1', 'localhost', '::1') and not TOKEN:
    raise SystemExit('Refusing to bind inference service to non-loopback host without INFERENCE_TOKEN.')

db = sqlite3.connect(WORK / 'queue.sqlite', check_same_thread=False)
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, payload TEXT, state TEXT, result TEXT, error TEXT)')
db.execute("UPDATE jobs SET state='failed', error='Inference stopped during this job. Submit a new job to retry.' WHERE state='running'")
columns = {column[1] for column in db.execute('PRAGMA table_info(jobs)')}
for column, kind in [('phase', 'TEXT'), ('progress', 'REAL')]:
    if column not in columns:
        db.execute(f'ALTER TABLE jobs ADD COLUMN {column} {kind}')
db.execute("UPDATE jobs SET state='cancelled' WHERE state='cancelling'")
db.commit()
guard = threading.Lock()
pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='inference')


def row(identifier):
    with guard:
        record = db.execute('SELECT state, result, error, phase, progress FROM jobs WHERE id=?', (identifier,)).fetchone()
    if record:
        state, result, error, phase, progress = record
        return {
            'id': identifier,
            'state': state,
            'result': json.loads(result) if result else None,
            'error': error,
            'phase': phase,
            'progress': progress,
        }
    return None


def serialize_result(result, work):
    if not result or 'takes' not in result:
        return result
    serialized_takes = []
    for take in result['takes']:
        audio_path = Path(take['audio']).resolve()
        stems = {k: Path(v).resolve() for k, v in (take.get('stems') or {}).items()}
        outputs = {}
        if audio_path.is_relative_to(work):
            outputs['audio'] = f'/outputs/{work.name}/{audio_path.name}'
        else:
            # Copy source pass-through (e.g. separate) into work dir so remote backends can fetch it over HTTP too
            copied = work / 'source-mix.wav'
            if not copied.exists() and audio_path.is_file():
                copied.write_bytes(audio_path.read_bytes())
            if copied.is_file():
                outputs['audio'] = f'/outputs/{work.name}/{copied.name}'
        outputs['stems'] = {
            k: f'/outputs/{work.name}/{v.name}'
            for k, v in stems.items()
            if v.is_relative_to(work)
        }
        serialized_takes.append({
            **take,
            'audio': str(audio_path),
            'stems': {k: str(v) for k, v in stems.items()},
            'remote_outputs': outputs,
        })
    return {**result, 'takes': serialized_takes}


def change(identifier, state, result=None, error=None):
    with guard:
        current = db.execute('SELECT state FROM jobs WHERE id=?', (identifier,)).fetchone()[0]
        if current == 'cancelling':
            state, result, error = 'cancelled', None, None
        db.execute(
            'UPDATE jobs SET state=?, result=?, error=? WHERE id=?',
            (state, json.dumps(result, default=str) if result else None, error, identifier),
        )
        db.commit()


def fsync_safe(path):
    try:
        with open(path, 'r+b') as f:
            os.fsync(f.fileno())
    except OSError:
        pass


def execute(identifier, options):
    with guard:
        claimed = db.execute("UPDATE jobs SET state='running' WHERE id=? AND state='queued'", (identifier,)).rowcount
        db.commit()
    if not claimed:
        return

    last_at = 0.0
    last_phase = None
    work = (WORK / identifier).resolve()

    def report(desc, progress=None):
        nonlocal last_at, last_phase
        with guard:
            state = db.execute('SELECT state FROM jobs WHERE id=?', (identifier,)).fetchone()[0]
            if state == 'cancelling':
                raise RuntimeError('Generation cancelled.')
            tick = time.monotonic()
            if tick - last_at >= .4 or desc != last_phase:
                db.execute('UPDATE jobs SET phase=?,progress=? WHERE id=?', (desc, progress, identifier))
                db.commit()
                last_at, last_phase = tick, desc

    try:
        report('Starting inference')
        work.mkdir(exist_ok=True)
        result = run({**options, '_progress': report}, work)
        report('Checking generated audio', .99)
        for take in result.get('takes', []):
            for path in [take['audio'], *take['stems'].values()]:
                with wave.open(str(path), 'rb') as f:
                    if not f.getnframes():
                        raise RuntimeError('Inference produced an empty wave file.')
                fsync_safe(path)
        change(identifier, 'done', serialize_result(result, work))
    except Exception as error:
        if row(identifier)['state'] != 'cancelling':
            traceback.print_exc()
        change(identifier, 'failed', error=str(error)[:1800] or type(error).__name__)
    finally:
        if row(identifier)['state'] == 'cancelled':
            rmtree(work, ignore_errors=True)


for queued in db.execute("SELECT id,payload FROM jobs WHERE state='queued'").fetchall():
    pool.submit(execute, queued[0], json.loads(queued[1]))


class Handler(BaseHTTPRequestHandler):
    def authorized(self):
        if not TOKEN:
            return True
        header = self.headers.get('Authorization', '')
        if not header.startswith('Bearer '):
            return False
        return hmac.compare_digest(header[7:], TOKEN)

    def respond(self, status, data):
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if not self.authorized():
            self.respond(401, {'error': 'Unauthorized inference request.'})
            return
        if self.path == '/health':
            self.respond(200, health())
            return
        output_match = re.fullmatch(r'/outputs/([a-f0-9-]{36})/([a-zA-Z0-9._-]+\.wav)', self.path)
        if output_match:
            file_path = (WORK / output_match[1] / output_match[2]).resolve()
            if not file_path.is_relative_to(WORK) or not file_path.is_file():
                self.respond(404, {'error': 'Output audio not found.'})
                return
            data = file_path.read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', 'audio/wav')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        match = re.fullmatch(r'/jobs/([a-f0-9-]{36})', self.path)
        result = row(match[1]) if match else None
        self.respond(200 if result else 404, result or {'error': 'Inference job not found.'})

    def do_PUT(self):
        if not self.authorized():
            self.respond(401, {'error': 'Unauthorized inference request.'})
            return
        match = re.fullmatch(r'/inputs/([a-f0-9-]{36})/([a-zA-Z0-9._-]+\.wav)', self.path)
        if not match:
            self.respond(404, {'error': 'Invalid input upload path.'})
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= MAX_AUDIO_BYTES:
                raise ValueError('Invalid input audio size.')
            dest_dir = (WORK / match[1] / 'inputs').resolve()
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = (dest_dir / match[2]).resolve()
            if not dest.is_relative_to(WORK):
                raise ValueError('Invalid input target.')
            dest.write_bytes(self.rfile.read(length))
            fsync_safe(dest)
            self.respond(201, {'path': str(dest.relative_to(DATA))})
        except ValueError as error:
            self.respond(400, {'error': str(error)})

    def do_DELETE(self):
        if not self.authorized():
            self.respond(401, {'error': 'Unauthorized inference request.'})
            return
        out_cleanup = re.fullmatch(r'/outputs/([a-f0-9-]{36})', self.path)
        if out_cleanup:
            target = (WORK / out_cleanup[1]).resolve()
            if target.is_relative_to(WORK):
                rmtree(target, ignore_errors=True)
            self.respond(200, {'deleted': True})
            return
        match = re.fullmatch(r'/jobs/([a-f0-9-]{36})', self.path)
        if not match or not row(match[1]):
            self.respond(404, {'error': 'Inference job not found.'})
            return
        with guard:
            db.execute(
                "UPDATE jobs SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'cancelling' END "
                "WHERE id=? AND state IN ('queued','running')",
                (match[1],),
            )
            db.commit()
        self.respond(200, row(match[1]))

    def do_POST(self):
        if not self.authorized():
            self.respond(401, {'error': 'Unauthorized inference request.'})
            return
        if self.path != '/jobs':
            self.respond(404, {'error': 'Not found.'})
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 131072:
                raise ValueError('Invalid job payload size.')
            options = json.loads(self.rfile.read(length))
            identifier = options.pop('id')
            if not re.fullmatch(r'[a-f0-9-]{36}', identifier):
                raise ValueError('Invalid job id.')
            payload = json.dumps(options, sort_keys=True)
            with guard:
                existing = db.execute('SELECT payload FROM jobs WHERE id=?', (identifier,)).fetchone()
                if not existing:
                    db.execute("INSERT INTO jobs (id,payload,state) VALUES (?,?,'queued')", (identifier, payload))
                    db.commit()
            if existing and existing[0] != payload:
                self.respond(409, {'error': 'Inference job id is already used for a different request.'})
                return
            if not existing:
                pool.submit(execute, identifier, options)
            self.respond(202, row(identifier))
        except (KeyError, ValueError, TypeError) as error:
            self.respond(400, {'error': str(error)})

    def log_message(self, format, *args):
        if os.environ.get('INFERENCE_HTTP_LOG'):
            super().log_message(format, *args)


if __name__ == '__main__':
    server = ThreadingHTTPServer((HOST, int(os.environ.get('INFERENCE_PORT', '7863'))), Handler)

    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f'Inference on http://{HOST}:{server.server_port}', flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        pool.shutdown(wait=True, cancel_futures=True)
        db.close()
        sys.stdout.flush()
