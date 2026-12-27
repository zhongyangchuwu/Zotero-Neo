import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import manifest from '../manifest.json' with { type: 'json' };
import { checkReleaseArtifacts } from './check-release.mjs';
import { planFeedChanges } from './promote-release.mjs';
import {
  betaFeed,
  checksumName,
  command,
  manifestIdentity,
  releaseChecksums,
  root,
  stableFeed,
} from './release-metadata.mjs';

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  throw new Error('Usage: node tools/dry-run-release.mjs <new output directory>');
}
const directory = resolve(output);
mkdirSync(directory);

// Each candidate starts from the same unchanged, checked-in feed histories.
const baseline = new Map(
  [stableFeed, betaFeed].map((path) => [path, readFileSync(resolve(root, path), 'utf8')]),
);
for (const version of ['1.1.0-beta.3', '1.1.0']) {
  const stage = resolve(directory, version);
  const source = { ...manifest, version };
  const identity = manifestIdentity(`v${version}`, source);
  command(process.execPath, ['tools/build.mjs', '--release', version, stage]);
  const entries = checkReleaseArtifacts(identity, source, stage);
  const changes = planFeedChanges(identity, entries, (path) => baseline.get(path));
  for (const [path, original] of baseline) {
    writeFileSync(resolve(stage, path), changes.get(path) ?? original);
  }
  writeFileSync(resolve(stage, checksumName), releaseChecksums(identity, entries));
  console.log(`[dry-run] ${version}: ${stage}`);
}
