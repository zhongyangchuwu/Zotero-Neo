#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkPackage } from './check-package.mjs';
import {
  command,
  manifestIdentity,
  readReleaseArtifact,
  requireManifestIdentity,
  root,
} from './release-metadata.mjs';

export function validateRelease(tag, manifest, packaged) {
  const identity = manifestIdentity(tag, manifest);
  requireManifestIdentity(identity, packaged);
  return identity.addonId;
}

export function checkReleaseArtifacts(identity, source, directory) {
  const entries = new Map();
  for (const target of identity.targets) {
    const archive = resolve(directory, target.asset);
    const { bytes, entry } = readReleaseArtifact(identity, target, archive);
    checkPackage(bytes, source, target);
    entries.set(target.feed, entry);
  }
  console.log(`[release] validated ${identity.tag} for ${identity.addonId}`);
  return entries;
}

function runCli() {
  try {
    const [tag, directory, ...extra] = process.argv.slice(2);
    if (!tag || !directory || extra.length) {
      throw new Error('usage: node tools/check-release.mjs <tag> <artifact directory>');
    }
    const source = JSON.parse(command('git', ['show', 'HEAD:manifest.json']));
    checkReleaseArtifacts(manifestIdentity(tag, source), source, resolve(root, directory));
  } catch (error) {
    console.error(`[release] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) runCli();
