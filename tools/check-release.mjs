#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  command,
  manifestIdentity,
  readPackagedManifest,
  requireManifestIdentity,
  root,
} from './release-metadata.mjs';

export function validateRelease(tag, manifest, packaged) {
  const identity = manifestIdentity(tag, manifest);
  requireManifestIdentity(identity, packaged);
  return identity.addonId;
}

function runCli() {
  try {
    const [tag, archive, ...extra] = process.argv.slice(2);
    if (!tag || !archive || extra.length) {
      throw new Error('usage: node tools/check-release.mjs <tag> <zotero-neo.xpi>');
    }
    const source = JSON.parse(command('git', ['show', 'HEAD:manifest.json']));
    const packaged = readPackagedManifest(resolve(root, archive));
    const addonId = validateRelease(tag, source, packaged);
    console.log(`[release] validated ${tag} for ${addonId}`);
  } catch (error) {
    console.error(`[release] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) runCli();
