#!/usr/bin/env node
// Manage the Song Studio Google Cloud GPU session lifecycle (adapted from JoshBox)
// so Cloud NAT only bills while the private GPU VM runs and Compute Engine's
// recurring STOP policy enforces a hard spend ceiling.
//
//   node scripts/gpu-session.mjs preflight   verify stopped VM + STOP cap + router/subnet
//   node scripts/gpu-session.mjs up          start VM (checking STOP cap), then attach NAT
//   node scripts/gpu-session.mjs down        stop VM, then remove NAT once TERMINATED
//   node scripts/gpu-session.mjs status      report VM state, NAT state, and idle cost
//   node scripts/gpu-session.mjs snapshot    create a manual boot-disk snapshot
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const config = {
  project: process.env.GCP_INSTANCE_PROJECT || '',
  zone: process.env.GCP_INSTANCE_ZONE || 'northamerica-northeast2-a',
  instance: process.env.GCP_INSTANCE_NAME || 'song-studio-gpu',
  router: process.env.GCP_NAT_ROUTER || '',
  nat: process.env.GCP_NAT_NAME || '',
  subnet: process.env.GCP_NAT_SUBNET || '',
  diskGb: Number(process.env.GCP_DISK_GB || '150'),
};

const DISK_USD_PER_GB_MONTH = Number(process.env.GCP_DISK_USD_PER_GB_MONTH || '0.11');
const NAT_USD_PER_HOUR = 0.044;
const round = value => Math.round(value * 100) / 100;

export function regionForZone(zone) {
  const match = /^([a-z]+-[a-z]+\d+)-[a-z]$/.exec(zone || '');
  if (!match) throw new Error(`Unrecognised zone: ${zone}`);
  return match[1];
}

export function idleCostUsd({ diskGb, natPresent, diskUsdPerGbMonth = DISK_USD_PER_GB_MONTH }) {
  const disk = diskGb * diskUsdPerGbMonth;
  const nat = natPresent ? NAT_USD_PER_HOUR * 24 * 30 : 0;
  return { disk: round(disk), nat: round(nat), total: round(disk + nat) };
}

export function runtimeCapFromDescribe(output, maxMinutes = 90) {
  const [action = '', seconds = '', nanos = '0'] = String(output || '').trim().split(/\s+/);
  const value = Number(seconds);
  const fractional = Number(nanos);
  const configured =
    action === 'STOP' &&
    /^\d+$/.test(seconds) &&
    Number.isSafeInteger(value) &&
    value >= 30 &&
    /^\d+$/.test(nanos) &&
    fractional < 1e9 &&
    value + fractional / 1e9 <= maxMinutes * 60;
  return { configured, action: action || 'none', minutes: configured ? Math.round(value / 60) : null };
}

export function natRemovable(status, others) {
  return status === 'TERMINATED' && Array.isArray(others) && others.length === 0;
}

function spawnGcloud(args) {
  if (process.platform === 'win32') {
    const quote = value => (/[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value);
    const line = ['gcloud.cmd', ...args.map(quote)].join(' ');
    return spawnSync('cmd.exe', ['/d', '/s', '/c', line], { encoding: 'utf8' });
  }
  return spawnSync('gcloud', args, { encoding: 'utf8' });
}

function gcloud(args, { allowFailure = false } = {}) {
  const result = spawnGcloud(args);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`gcloud ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return { ok: result.status === 0, out: (result.stdout || '').trim() };
}

function requireTarget() {
  const missing = ['GCP_INSTANCE_PROJECT', 'GCP_INSTANCE_ZONE', 'GCP_INSTANCE_NAME'].filter(k => !process.env[k]?.trim());
  if (missing.length) throw new Error('Set verified GPU target variables first: ' + missing.join(', '));
}

function instanceStatus() {
  const { ok, out } = gcloud([
    'compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`, '--format=value(status)',
  ], { allowFailure: true });
  return ok ? out : 'MISSING';
}

function natExists() {
  if (!config.router || !config.nat) return false;
  return gcloud([
    'compute', 'routers', 'nats', 'describe', config.nat, `--router=${config.router}`,
    `--region=${regionForZone(config.zone)}`, `--project=${config.project}`,
  ], { allowFailure: true }).ok;
}

function verifyRuntimeCap() {
  const maxMinutes = Number(process.env.GCP_MAX_RUNTIME_MINUTES || '90') || 90;
  const { ok, out } = gcloud([
    'compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`,
    '--format=value(scheduling.instanceTerminationAction,scheduling.maxRunDuration.seconds,scheduling.maxRunDuration.nanos)',
  ], { allowFailure: true });
  const cap = ok ? runtimeCapFromDescribe(out, maxMinutes) : { configured: false, action: 'unreadable', minutes: null };
  if (!cap.configured) {
    throw new Error(
      `Refusing to start: no recurring Compute Engine STOP limit within ${maxMinutes} minutes (saw ${cap.action}). Set it first:\n` +
      `  gcloud compute instances set-scheduling ${config.instance} --zone=${config.zone} --project=${config.project} --max-run-duration=${maxMinutes * 60}s --instance-termination-action=STOP`,
    );
  }
  return { cap, maxMinutes };
}

function statusCmd() {
  requireTarget();
  const state = instanceStatus();
  const nat = natExists();
  const cost = idleCostUsd({ diskGb: config.diskGb, natPresent: nat });
  console.log(`instance ${config.instance}: ${state}`);
  console.log(`NAT: ${nat ? 'present (billing)' : 'absent'}`);
  console.log(`estimated idle cost: $${cost.total} USD/mo (disk $${cost.disk} + NAT $${cost.nat})`);
}

function preflightCmd() {
  requireTarget();
  const state = instanceStatus();
  if (state !== 'TERMINATED') throw new Error(`Expected TERMINATED instance for preflight; saw ${state}.`);
  const { cap } = verifyRuntimeCap();
  console.log(`Preflight passed for ${config.project}/${config.zone}/${config.instance}: STOP cap ${cap.minutes} min.`);
}

function upCmd() {
  requireTarget();
  const state = instanceStatus();
  if (state === 'MISSING') throw new Error(`Instance ${config.instance} does not exist.`);
  const { cap } = verifyRuntimeCap();
  console.log(`Verified Compute Engine STOP cap: ${cap.minutes} min`);
  if (state === 'TERMINATED') {
    gcloud(['compute', 'instances', 'start', config.instance, `--zone=${config.zone}`, `--project=${config.project}`, '--quiet']);
  }
  if (config.router && config.nat && config.subnet && !natExists()) {
    gcloud([
      'compute', 'routers', 'nats', 'create', config.nat, `--router=${config.router}`,
      `--region=${regionForZone(config.zone)}`, '--auto-allocate-nat-external-ips',
      `--nat-custom-subnet-ip-ranges=${config.subnet}`, `--project=${config.project}`, '--quiet',
    ]);
  }
  statusCmd();
}

function downCmd() {
  requireTarget();
  const state = instanceStatus();
  if (state === 'RUNNING' || state === 'STAGING') {
    gcloud(['compute', 'instances', 'stop', config.instance, `--zone=${config.zone}`, `--project=${config.project}`, '--quiet']);
  }
  if (config.router && config.nat && natExists()) {
    const region = regionForZone(config.zone);
    const others = gcloud([
      'compute', 'instances', 'list', `--project=${config.project}`,
      '--filter', `zone:${region} AND status!=TERMINATED`, '--format=value(name)',
    ], { allowFailure: true });
    const activeOthers = others.ok ? others.out.split(/\s+/).filter(Boolean).filter(n => n !== config.instance) : null;
    if (natRemovable(instanceStatus(), activeOthers)) {
      gcloud([
        'compute', 'routers', 'nats', 'delete', config.nat, `--router=${config.router}`,
        `--region=${region}`, `--project=${config.project}`, '--quiet',
      ]);
    }
  }
  statusCmd();
}

function snapshotCmd() {
  requireTarget();
  const snapName = `${config.instance}-manual-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
  const disk = gcloud([
    'compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`, '--format=value(disks[0].source.basename())',
  ]).out;
  gcloud([
    'compute', 'snapshots', 'create', snapName, `--source-disk=${disk}`,
    `--source-disk-zone=${config.zone}`, `--storage-location=${regionForZone(config.zone)}`,
    `--project=${config.project}`, '--quiet',
  ]);
  console.log(`Created snapshot ${snapName}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  try {
    if (command === 'preflight') preflightCmd();
    else if (command === 'up') upCmd();
    else if (command === 'down') downCmd();
    else if (command === 'status') statusCmd();
    else if (command === 'snapshot') snapshotCmd();
    else {
      console.error('Usage: node scripts/gpu-session.mjs preflight|up|down|status|snapshot');
      process.exitCode = 64;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
