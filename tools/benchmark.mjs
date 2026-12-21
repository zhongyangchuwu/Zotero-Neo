import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

// Bundle application code and the shared TypeScript core before starting the measured process.
mkdirSync('build', { recursive: true });
const temp = mkdtempSync('build/bench-');
try {
  const outfile = join(temp, 'workloads.cjs');
  await build({
    entryPoints: ['tests/performance/run.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    // jsdom resolves its worker relative to its installed package.
    external: ['jsdom'],
    outfile,
  });
  const result = spawnSync(process.execPath, ['--expose-gc', outfile, ...process.argv.slice(2)], {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
