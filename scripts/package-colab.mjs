#!/usr/bin/env node
/**
 * Build matching song-studio-colab-source.zip and song-studio-colab-test.ipynb
 * with synchronized ARCHIVE_SHA256 checksum.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import yazl from 'yazl';

const root = resolve('.');
const outDir = resolve(process.argv[2] || 'dist/colab');
mkdirSync(outDir, { recursive: true });

const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('notebooks/'));

const zipPath = join(outDir, 'song-studio-colab-source.zip');
const zip = new yazl.ZipFile();
for (const rel of tracked.sort()) {
  const full = resolve(root, rel);
  if (statSync(full).isFile()) {
    zip.addFile(full, `song-studio/${rel}`);
  }
}

const chunks = [];
await new Promise((done, fail) => {
  zip.outputStream.on('data', chunk => chunks.push(chunk));
  zip.outputStream.on('error', fail);
  zip.outputStream.on('end', done);
  zip.end();
});
const archiveBytes = Buffer.concat(chunks);
writeFileSync(zipPath, archiveBytes);
const sha256 = createHash('sha256').update(archiveBytes).digest('hex');

const nbPath = resolve(root, 'notebooks/colab-gpu-smoke.ipynb');
const nbText = readFileSync(nbPath, 'utf8').replace(
  /ARCHIVE_SHA256 = "[a-f0-9]{64}"/,
  `ARCHIVE_SHA256 = "${sha256}"`,
);
writeFileSync(nbPath, nbText);
writeFileSync(join(outDir, 'song-studio-colab-test.ipynb'), nbText);

console.log(JSON.stringify({
  zip: zipPath,
  notebook: join(outDir, 'song-studio-colab-test.ipynb'),
  sha256,
  bytes: archiveBytes.length,
}, null, 2));
