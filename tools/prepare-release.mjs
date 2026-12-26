#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  fullXpiName,
  manifestIdentity,
  mergePromotion,
  outputJson,
  releaseEntry,
  requirePackagedIdentity,
  requireStableTag,
  root,
  sha256,
  xpiName,
} from './release-metadata.mjs';
import { listZipMembers } from './zip.mjs';

const help = `Usage: node tools/prepare-release.mjs <vX.Y.Z> <light XPI> [--full <offline XPI>] [--output <file>]
Validate the source manifest and packages. Only the light XPI enters the update feed.
Reads updates.json as the historical baseline; does not carry unpublished candidates.
Default output is JSON on stdout; --output explicitly writes a local file.
Never changes updates.json or writes to GitHub. Requires unzip.\n`;

function prepare() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write(help);
    return;
  }
  const withFull = args[2] === '--full';
  const full = withFull ? args.splice(2, 2)[1] : undefined;
  if (
    (withFull && (!full || full.startsWith('-'))) ||
    ![2, 4].includes(args.length) ||
    args[0]?.startsWith('-') ||
    args[1]?.startsWith('-') ||
    (args.length === 4 && (args[2] !== '--output' || !args[3] || args[3].startsWith('-')))
  )
    throw new Error(help.trim());
  const [tag, input, , output] = args;
  requireStableTag(tag);
  const sourcePath = join(root, 'manifest.json');
  const officialPath = join(root, 'updates.json');
  const sourceBytes = readFileSync(sourcePath);
  const manifest = JSON.parse(sourceBytes.toString('utf8'));
  const identity = manifestIdentity(tag, manifest);
  const officialBytes = readFileSync(officialPath);
  const candidate = JSON.parse(officialBytes.toString('utf8'));
  const directory = mkdtempSync(join(tmpdir(), 'neo-prepare-release-'));
  try {
    const archive = join(directory, xpiName);
    const bytes = readFileSync(resolve(root, input));
    writeFileSync(archive, bytes);
    requirePackagedIdentity(tag, manifest, archive);
    if (listZipMembers(bytes).includes('content/engine/model.onnx'))
      throw new Error('the canonical XPI must not bundle the model');
    const entry = releaseEntry(identity, sha256(bytes));
    mergePromotion(candidate, identity, entry);
    const inputs = ['manifest.json', 'updates.json', input];
    if (full) {
      const offline = readFileSync(resolve(root, full));
      const path = join(directory, fullXpiName);
      writeFileSync(path, offline);
      requirePackagedIdentity(tag, manifest, path);
      if (!listZipMembers(offline).includes('content/engine/model.onnx'))
        throw new Error('the offline XPI must bundle the model');
      // Release-only pin. Never add a second entry for the same version to Zotero's feed.
      candidate.full_hash = `sha256:${sha256(offline)}`;
      inputs.push(full);
    }
    if (
      !readFileSync(sourcePath).equals(sourceBytes) ||
      !readFileSync(officialPath).equals(officialBytes)
    )
      throw new Error('source or official feed changed during preparation');
    outputJson(candidate, output, inputs);
    console.error(`[release] prepared ${tag}; official feed unchanged`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  prepare();
} catch (error) {
  console.error(`[release] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
