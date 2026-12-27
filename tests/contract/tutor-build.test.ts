import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const project = resolve('.');
let fixture: string;

function cli(command: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [join(fixture, 'tools/tutor.mjs'), command], {
    cwd: tmpdir(),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'neo-tutor-'));
  mkdirSync(join(fixture, 'tools'), { recursive: true });
  mkdirSync(join(fixture, 'assets/package/content'), { recursive: true });
  cpSync(join(project, 'tools/tutor.mjs'), join(fixture, 'tools/tutor.mjs'));
  cpSync(join(project, 'assets/tutor'), join(fixture, 'assets/tutor'), { recursive: true });
  cpSync(
    join(project, 'assets/package/content/tutor.pdf'),
    join(fixture, 'assets/package/content/tutor.pdf'),
  );
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

describe('tutor fingerprint', () => {
  it('checks a copied project offline and resolves the project from the script', () => {
    const result = cli('check', { PATH: '' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
  });

  it.each([
    [
      'altered source',
      (dir: string) => writeFileSync(join(dir, 'assets/tutor/paper.typ'), 'changed'),
    ],
    [
      'altered image',
      (dir: string) =>
        writeFileSync(join(dir, 'assets/tutor/figures/reading-order.png'), 'changed'),
    ],
    ['missing image', (dir: string) => rmSync(join(dir, 'assets/tutor/figures/difficulty.png'))],
    [
      'extra nested source',
      (dir: string) => writeFileSync(join(dir, 'assets/tutor/figures/extra.png'), 'extra'),
    ],
    [
      'altered PDF',
      (dir: string) => writeFileSync(join(dir, 'assets/package/content/tutor.pdf'), 'changed'),
    ],
    [
      'invalid manifest',
      (dir: string) => writeFileSync(join(dir, 'assets/tutor/manifest.json'), '{}'),
    ],
  ] as const)('rejects %s with an actionable error', (_name, mutate) => {
    mutate(fixture);
    const result = cli('check', { PATH: '' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/tutor: .+/u);
    expect(result.stderr).toMatch(/build|missing/iu);
  });

  it.skipIf(process.platform === 'win32')('preserves both artifacts when compilation warns', () => {
    const bin = join(fixture, 'bin');
    mkdirSync(bin);
    const fake = join(bin, 'typst');
    writeFileSync(
      fake,
      `#!/bin/sh
case "$1" in
  --version) echo 'typst 0.15.1 (9dfd3a08)' ;;
  fonts) printf '%s\\n' 'Source Serif 4' 'Source Sans 3' 'IBM Plex Mono' 'Noto Sans CJK SC' ;;
  compile) echo 'warning: missing glyph' >&2; printf '%%PDF-1.7' ;;
esac
`,
      { mode: 0o755 },
    );
    const pdf = join(fixture, 'assets/package/content/tutor.pdf');
    const manifest = join(fixture, 'assets/tutor/manifest.json');
    const beforePdf = readFileSync(pdf);
    const beforeManifest = readFileSync(manifest);
    const result = cli('build', { PATH: bin });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/warning: missing glyph/u);
    expect(readFileSync(pdf)).toEqual(beforePdf);
    expect(readFileSync(manifest)).toEqual(beforeManifest);
  });
});
