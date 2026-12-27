import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

const dependency = '@zotero-neo/pdf-figures';
const installed = `node_modules/${dependency}`;
const release = 'src/core/paper-engine-release.json';
const archive = 'vendor/pdf-figures/engine-browser.zip';
const detector = `${installed}/src/v4/detector.ts`;
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'neo-engine-'));
  for (const file of [
    'tools/paper-engine.mjs',
    'tools/zip.mjs',
    'src/core/paper-model-assets.json',
    'package.json',
    'package-lock.json',
    `${installed}/package.json`,
    detector,
    release,
    archive,
  ]) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    copyFileSync(file, join(root, file));
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function check() {
  return spawnSync(process.execPath, ['tools/paper-engine.mjs'], { cwd: root, encoding: 'utf8' });
}

it('accepts the frozen tarball and browser archive offline', () => {
  const result = check();
  expect(result.status, result.stderr).toBe(0);
});

const stale = `https://codeload.github.com/zhongyangchuwu/pdf-figures/tar.gz/${'0'.repeat(40)}`;
it.each([
  ['package.json', ['devDependencies', dependency], stale, /package\.json must pin/],
  ['package-lock.json', ['packages', '', 'devDependencies', dependency], stale, /must resolve/],
  ['package-lock.json', ['packages', installed, 'resolved'], stale, /must resolve/],
  ['package-lock.json', ['packages', installed, 'version'], '0.0.0', /version or integrity/],
  [
    'package-lock.json',
    ['packages', installed, 'integrity'],
    `sha512-${'A'.repeat(86)}==`,
    /version or integrity/,
  ],
  [release, ['commit'], '0'.repeat(40), /must pin/],
  [release, ['engineVersion'], '4.0.0', /Unexpected engine ZIP/],
  [release, ['sha256'], '0'.repeat(64), /Unexpected engine ZIP/],
] as const)('rejects drift in %s at %j', (file, path, value, message) => {
  const target = join(root, file);
  const data = JSON.parse(readFileSync(target, 'utf8'));
  let owner = data;
  for (const key of path.slice(0, -1)) owner = owner[key];
  owner[path.at(-1)!] = value;
  try {
    writeFileSync(target, JSON.stringify(data));
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(message);
  } finally {
    copyFileSync(file, target);
  }
});

it('rejects a stale installed detector even when npm metadata agrees', () => {
  const target = join(root, detector);
  try {
    writeFileSync(target, "export const engineVersion = '4.0.0';\n");
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Run npm ci');
  } finally {
    copyFileSync(detector, target);
  }
});

it('rejects repackaging even if every decompressed engine member is intact', () => {
  const target = join(root, archive);
  const bytes = readFileSync(target);
  // Change the DOS time in a local header without touching any compressed payload.
  bytes[10] ^= 1;
  try {
    writeFileSync(target, bytes);
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unexpected engine ZIP');
  } finally {
    copyFileSync(archive, target);
  }
});
