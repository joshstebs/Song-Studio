import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

if (existsSync('.env')) process.loadEnvFile();
const dev = process.argv.includes('--dev');
const apiOnly = process.argv.includes('--api-only');
const demo = process.argv.includes('--fixture');
const env = { ...process.env, ENGINE: demo ? 'fixture' : process.env.ENGINE || 'ace-step' };
if (dev || apiOnly) env.PORT ||= '4174';
if (apiOnly) env.SONG_STUDIO_API_ONLY = '1';
if (demo) {
  env.SONG_STUDIO_DATA ||= 'data/demo';
  env.ELEVENLABS_API_KEY = '';
  env.INFERENCE_URL = 'http://127.0.0.1:7863';
}
env.MPLBACKEND = 'Agg';
const external = env.INFERENCE_URL && env.INFERENCE_URL !== 'http://127.0.0.1:7863';
const children = [];
let stopping = false;

function start(command, args, options = {}, critical = true) {
  const child = spawn(command, args, { stdio: 'inherit', env, ...options });
  children.push(child);
  child.on('error', error => {
    console.error(error.message);
    if (critical) stop(1);
  });
  child.on('exit', code => {
    if (!stopping && critical) stop(code || 1);
    if (!stopping && !critical && code !== 0) console.error('Inference exited. The studio library is still available.');
  });
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  const deadline = setTimeout(() => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    process.exit(code);
  }, 5000);
  Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null || !child.pid
    ? Promise.resolve() : new Promise(done => child.once('exit', done))))
    .then(() => { clearTimeout(deadline); process.exit(code); });
}

if (!dev && !apiOnly && !existsSync('dist/index.html')) {
  console.error('Run npm run build before starting the studio.');
  process.exit(1);
}
if (!external) {
  const enginePython = resolve('.engine/ACE-Step-1.5/.venv/bin/python');
  const demoPython = resolve('.venv/bin/python');
  const winDemoPython = resolve('.venv/Scripts/python.exe');
  const python = demo && existsSync(demoPython) ? demoPython
    : demo && existsSync(winDemoPython) ? winDemoPython
    : env.PYTHON_BIN || (!demo && existsSync(enginePython) ? enginePython : existsSync(demoPython) ? demoPython : existsSync(winDemoPython) ? winDemoPython : process.platform === 'win32' ? 'python' : 'python3');
  start(python, ['inference/service.py'], {}, false);
}
start(process.execPath, ['server/server.mjs']);
if (dev) start(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '4173']);
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
