import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  archivePath,
  browserRelease,
  checkInstalledSource,
  releasePath,
  sourceArchive,
  sourcePin,
  upstream,
} from './paper-engine.mjs';
import { command, root } from './release-metadata.mjs';

const [source, expected] = process.argv.slice(2);
if (!source || !expected || process.argv.length !== 4)
  throw new Error('Usage: npm run engine:replace -- path/to/engine-browser.zip expected-sha256');
const bytes = readFileSync(source);
const { files, read, pin } = browserRelease(bytes);
if (expected !== pin.sha256) throw new Error('Source ZIP SHA-256 mismatch');
for (const name of Object.keys(files)) read(name);

const ref = `refs/tags/v${pin.engineVersion}`;
const refs = new Map(
  command('git', [
    'ls-remote',
    '--exit-code',
    `https://github.com/${upstream}.git`,
    ref,
    `${ref}^{}`,
  ])
    .trim()
    .split('\n')
    .map((line) => line.split('\t').reverse()),
);
const commit = refs.get(`${ref}^{}`) ?? refs.get(ref);
const url = sourceArchive(commit);
const originals = [
  resolve(root, 'package.json'),
  resolve(root, 'package-lock.json'),
  releasePath,
].map((path) => [path, readFileSync(path)]);
const id = randomUUID();
const archive = `${archivePath}.${id}`;
const metadata = `${releasePath}.${id}`;
try {
  const args = ['install', '--save-dev', '--ignore-scripts', '--no-audit', '--no-fund', url];
  if (process.env.npm_execpath) args.unshift(process.env.npm_execpath);
  execFileSync(process.env.npm_execpath ? process.execPath : 'npm', args, {
    cwd: root,
    stdio: 'inherit',
  });
  const release = { ...pin, ...sourcePin(commit) };
  checkInstalledSource(release);
  writeFileSync(archive, bytes, { flag: 'wx' });
  writeFileSync(metadata, JSON.stringify(release, null, 2) + '\n', { flag: 'wx' });
  renameSync(metadata, releasePath);
  renameSync(archive, archivePath);
} catch (error) {
  for (const [path, contents] of originals) writeFileSync(path, contents);
  throw error;
} finally {
  rmSync(archive, { force: true });
  rmSync(metadata, { force: true });
}
console.log(
  `Installed pdf-figures v${pin.engineVersion} · ${commit} · ${Object.keys(files).length} files · ${pin.sha256}`,
);
