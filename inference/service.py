"""Loopback inference service with serial execution and a durable job ledger."""
import json
import os
import re
import signal
import sqlite3
import sys
import threading
import time
import traceback
import wave
from shutil import rmtree
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from engine import DATA, health, run

WORK = DATA / 'inference'
WORK.mkdir(parents=True, exist_ok=True)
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
        return {'id': identifier, 'state': state, 'result': json.loads(result) if result else None, 'error': error, 'phase': phase, 'progress': progress}
    return None


def change(identifier, state, result=None, error=None):
    with guard:
        current = db.execute('SELECT state FROM jobs WHERE id=?', (identifier,)).fetchone()[0]
        if current == 'cancelling':
            state, result, error = 'cancelled', None, None
        db.execute('UPDATE jobs SET state=?, result=?, error=? WHERE id=?',
                   (state, json.dumps(result, default=str) if result else None, error, identifier))
        db.commit()


def execute(identifier, options):
    with guard:
        claimed = db.execute("UPDATE jobs SET state='running' WHERE id=? AND state='queued'", (identifier,)).rowcount
        db.commit()
    if not claimed:
        return

    last_at = 0.0
    last_phase = None
    work = WORK / identifier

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
                with open(path, 'rb') as f:
                    os.fsync(f.fileno())
        change(identifier, 'done', result)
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
    def respond(self, status, data):
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/health':
            self.respond(200, health())
            return
        match = re.fullmatch(r'/jobs/([a-f0-9-]{36})', self.path)
        result = row(match[1]) if match else None
        self.respond(200 if result else 404, result or {'error': 'Inference job not found.'})

    def do_DELETE(self):
        match = re.fullmatch(r'/jobs/([a-f0-9-]{36})', self.path)
        if not match or not row(match[1]):
            self.respond(404, {'error': 'Inference job not found.'})
            return
        with guard:
            db.execute("UPDATE jobs SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'cancelling' END "
                       "WHERE id=? AND state IN ('queued','running')", (match[1],))
            db.commit()
        self.respond(200, row(match[1]))

    def do_POST(self):
        if self.path != '/jobs':
            self.respond(404, {'error': 'Not found.'})
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 65536:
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
    server = ThreadingHTTPServer(('127.0.0.1', int(os.environ.get('INFERENCE_PORT', '7863'))), Handler)
    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f'Inference on http://127.0.0.1:{server.server_port}', flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        pool.shutdown(wait=True, cancel_futures=True)
        db.close()
        sys.stdout.flush()
