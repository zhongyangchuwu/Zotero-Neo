// Manual regeneration only: npm installs into an isolated temporary directory.
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const selected = process.argv[2];
if (process.argv.length > 3 || (selected !== undefined && selected !== 'react'))
  throw new Error('Usage: node tools/vendor-runtimes.mjs [react]');

const dependencies = { react: '19.3.1', 'react-dom': '19.3.1' };
const reactEntry =
  "import * as React from 'react';\nimport * as ReactDOM from 'react-dom';\nimport * as JSXRuntime from 'react/jsx-runtime';\nexport { React, ReactDOM, JSXRuntime };\nexport { createRoot } from 'react-dom/client';\nexport { flushSync } from 'react-dom';\n";
const dest = join(root, 'vendor', 'react');
const temp = mkdtempSync(join(tmpdir(), 'neo-runtime-vendor-'));
try {
  writeFileSync(
    join(temp, 'package.json'),
    JSON.stringify(
      { name: 'neo-runtime-vendor', private: true, version: '1.0.0', dependencies },
      null,
      2,
    ) + '\n',
  );
  const existingLock = join(dest, 'package-lock.json');
  const hasExistingLock = existsSync(existingLock);
  let lockMatchesDependencies = false;
  if (hasExistingLock) {
    const lockedDependencies =
      JSON.parse(readFileSync(existingLock, 'utf8')).packages?.['']?.dependencies ?? {};
    lockMatchesDependencies =
      Object.keys(lockedDependencies).length === Object.keys(dependencies).length &&
      Object.entries(dependencies).every(([name, version]) => lockedDependencies[name] === version);
    copyFileSync(existingLock, join(temp, 'package-lock.json'));
  }
  execFileSync(
    'npm',
    [lockMatchesDependencies ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: temp, stdio: 'inherit' },
  );
  const lock = JSON.parse(readFileSync(join(temp, 'package-lock.json'), 'utf8'));
  mkdirSync(dest, { recursive: true });
  const entry = join(temp, 'react.mjs');
  writeFileSync(entry, reactEntry);
  writeFileSync(join(dest, 'source.mjs'), reactEntry);
  const result = await build({
    absWorkingDir: temp,
    entryPoints: [entry],
    outfile: join(dest, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'firefox115',
    define: { 'process.env.NODE_ENV': '"production"' },
    legalComments: 'none',
    metafile: true,
    logLevel: 'silent',
  });
  const packages = new Set();
  const output = Object.values(result.metafile.outputs)[0];
  for (const [input, contribution] of Object.entries(output.inputs)) {
    if (!contribution.bytesInOutput) continue;
    const match = input.match(/node_modules\/(?:@[^/]+\/)?[^/]+/);
    if (match) packages.add(match[0]);
  }
  const notices = [];
  const closure = {};
  for (const path of [...packages].sort()) {
    const info = lock.packages[path];
    if (!info) throw new Error(`Missing lock record: ${path}`);
    const metadata = JSON.parse(readFileSync(join(temp, path, 'package.json'), 'utf8'));
    if (!['MIT', 'Apache-2.0', 'BSD-3-Clause'].includes(metadata.license))
      throw new Error(`Unexpected license: ${path} ${metadata.license}`);
    let license;
    for (const filename of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE']) {
      try {
        license = readFileSync(join(temp, path, filename), 'utf8');
        break;
      } catch {
        /* try canonical alternatives */
      }
    }
    if (!license) throw new Error(`Missing license text: ${path}`);
    closure[path] = {
      version: info.version,
      resolved: info.resolved,
      integrity: info.integrity,
      license: metadata.license,
      repository: metadata.repository,
    };
    notices.push(`${path}@${info.version} (${metadata.license})\n\n${license.trim()}\n`);
  }
  writeFileSync(
    join(dest, 'NOTICE'),
    notices.join('\n----------------------------------------------------------------\n\n'),
  );
  writeFileSync(join(dest, 'provenance.json'), JSON.stringify(closure, null, 2) + '\n');
  copyFileSync(join(temp, 'package-lock.json'), join(dest, 'package-lock.json'));
  writeFileSync(join(dest, 'index.d.ts'), reactEntry);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
