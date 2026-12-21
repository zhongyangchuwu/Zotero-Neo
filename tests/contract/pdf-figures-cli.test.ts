import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PdfFigure } from '@zotero-neo/pdf-figures/source/index.js';

let output: string;
const tutor = resolve('assets/package/content/tutor.pdf');

beforeAll(() => {
  const packageRoot = resolve('node_modules/@zotero-neo/pdf-figures');
  const build = join(packageRoot, 'build');
  mkdirSync(build, { recursive: true });
  output = mkdtempSync(join(build, 'cli-'));
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc',
    '-p',
    join(packageRoot, 'tsconfig.json'),
    '--outDir',
    output,
  ]);
}, 15_000);

afterAll(() => {
  if (output) rmSync(output, { force: true, recursive: true });
});

function cli(...args: string[]) {
  return spawnSync(process.execPath, [join(output, 'cli.js'), ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  });
}

it('extracts figures and a table from a real seven-page PDF without Zotero', () => {
  const result = cli('--', tutor);
  expect(result.status, result.stderr).toBe(0);
  const figures = JSON.parse(result.stdout) as PdfFigure[];
  expect(figures).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'figure', label: '1', pageIndex: 2 }),
      expect.objectContaining({ kind: 'figure', label: '2', pageIndex: 3 }),
      expect.objectContaining({ kind: 'table', label: '1', pageIndex: 4 }),
    ]),
  );
  const figure = figures.find(({ kind, label }) => kind === 'figure' && label === '1')!;
  expect(figure.caption.text).toContain('In what order do people read a paper?');
  const [left, bottom, right, top] = figure.body!.rect;
  expect(right - left).toBeGreaterThan(100);
  expect(top - bottom).toBeGreaterThan(50);
  expect(bottom).toBeGreaterThan(figure.caption.rect[1]);
});

it('reports a missing or invalid PDF without emitting a JSON result', () => {
  for (const path of [join(output, 'missing.pdf'), resolve('LICENSE')]) {
    const result = cli(path);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/pdf-figures: .+/u);
  }
});

it('can cancel the Node API without returning partial figures', () => {
  const nodeApi = pathToFileURL(join(output, 'node.js')).href;
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { extractPdfFigures } from ${JSON.stringify(nodeApi)};
       const abort = new AbortController();
       const scan = extractPdfFigures(process.argv[1], { signal: abort.signal });
       setImmediate(() => abort.abort());
       try {
         await scan;
         process.exitCode = 1;
       } catch (error) {
         if (error.name !== 'AbortError') throw error;
       }`,
      tutor,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(result.status, result.stderr).toBe(0);
});
