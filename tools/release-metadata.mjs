import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { openZip } from './zip.mjs';

export const root = resolve(import.meta.dirname, '..');
export const xpiName = 'zotero-neo.xpi';
export const stableFeed = 'updates.json';
export const betaFeed = 'updates-beta.json';
const versionPattern =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(beta|rc)\.(0|[1-9][0-9]*))?$/;

function parseVersion(version) {
  const match = typeof version === 'string' && version.match(versionPattern);
  if (!match) throw new Error('expected X.Y.Z, X.Y.Z-beta.N or X.Y.Z-rc.N');
  const [, major, minor, patch, stage, sequence] = match;
  return [
    BigInt(major),
    BigInt(minor),
    BigInt(patch),
    stage === 'beta' ? 0n : stage === 'rc' ? 1n : 2n,
    BigInt(sequence ?? '0'),
  ];
}

function homepageRepository(homepage) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(homepage || '');
  if (!match) throw new Error('manifest repository identity is missing or inconsistent');
  return match[1];
}

function channel(version) {
  return parseVersion(version)[3] === 2n ? stableFeed : betaFeed;
}

function feedUrl(repository, feed) {
  return `https://raw.githubusercontent.com/${repository}/main/${feed}`;
}

export function buildManifest(source) {
  const url = feedUrl(homepageRepository(source.homepage_url), channel(source.version));
  return {
    ...source,
    browser_specific_settings: {
      ...source.browser_specific_settings,
      gecko: { ...source.browser_specific_settings.gecko, update_url: url },
    },
    applications: {
      ...source.applications,
      zotero: { ...source.applications.zotero, update_url: url },
    },
  };
}

export function command(program, args, { binary = false, input, env } = {}) {
  const result = spawnSync(program, args, {
    cwd: root,
    encoding: binary ? null : 'utf8',
    input,
    env,
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${program} ${args[0]} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hasCompatibility(app) {
  return (
    typeof app?.strict_min_version === 'string' &&
    app.strict_min_version.length > 0 &&
    typeof app.strict_max_version === 'string' &&
    app.strict_max_version.length > 0
  );
}

export function manifestIdentity(tag, source, expectedRepository) {
  const version = source.version;
  const feed = channel(version);
  if (tag !== `v${version}`)
    throw new Error(`tag ${tag} does not match manifest version ${version}`);
  const repository = homepageRepository(source.homepage_url);
  if (expectedRepository && repository !== expectedRepository) {
    throw new Error('manifest repository identity is missing or inconsistent');
  }
  const gecko = source.browser_specific_settings?.gecko;
  const zotero = source.applications?.zotero;
  if (
    typeof gecko?.id !== 'string' ||
    !gecko.id ||
    gecko.id !== zotero?.id ||
    !hasCompatibility(zotero)
  ) {
    throw new Error('manifest extension IDs or Zotero compatibility are missing or inconsistent');
  }
  return {
    tag,
    version,
    feed,
    repository,
    addonId: gecko.id,
    homepage: source.homepage_url,
    updateUrl: feedUrl(repository, feed),
    compatibility: {
      strict_min_version: zotero.strict_min_version,
      strict_max_version: zotero.strict_max_version,
    },
  };
}

export function requireManifestIdentity(identity, packaged) {
  if (
    !isDeepStrictEqual(identity, manifestIdentity(identity.tag, packaged, identity.repository)) ||
    packaged.browser_specific_settings.gecko.update_url !== identity.updateUrl ||
    packaged.applications.zotero.update_url !== identity.updateUrl
  ) {
    throw new Error(
      'packaged manifest identity, compatibility or update URLs differ from tagged source',
    );
  }
}

export function readPackagedManifest(archive) {
  command('unzip', ['-t', archive]);
  return JSON.parse(openZip(archive).read('manifest.json').toString('utf8'));
}

function releaseLink(homepage, version) {
  return `${homepage}/releases/download/v${version}/${xpiName}`;
}

export function releaseEntry(identity, digest) {
  return {
    version: identity.version,
    update_link: releaseLink(identity.homepage, identity.version),
    update_hash: `sha256:${digest}`,
    applications: { zotero: identity.compatibility },
  };
}

function compareVersions(left, right) {
  const different = left.findIndex((value, index) => value !== right[index]);
  return different < 0 ? 0 : left[different] < right[different] ? -1 : 1;
}

export function mergeRelease(feed, path, identity, entry) {
  const entries = feed?.addons?.[identity.addonId]?.updates;
  if (!Array.isArray(entries) || Object.keys(feed.addons).length !== 1) {
    throw new Error(`${path} extension identity is unknown or inconsistent`);
  }
  const next = parseVersion(entry.version);
  let previousVersion;
  let insertAt = entries.length;
  let found = false;
  for (const [index, existing] of entries.entries()) {
    const version = parseVersion(existing?.version);
    if (
      (path === stableFeed && version[3] !== 2n) ||
      (previousVersion && compareVersions(previousVersion, version) <= 0) ||
      existing.update_link !== releaseLink(identity.homepage, existing.version) ||
      !hasCompatibility(existing.applications?.zotero) ||
      (existing.update_hash !== undefined && !/^sha256:[0-9a-f]{64}$/.test(existing.update_hash))
    ) {
      throw new Error(`${path} history has conflicting versions, identity, compatibility or hash`);
    }
    const order = compareVersions(next, version);
    if (order === 0) {
      if (!isDeepStrictEqual(existing, entry))
        throw new Error(`same version conflicts with ${path}`);
      found = true;
    } else if (order > 0 && insertAt === entries.length) {
      insertAt = index;
    }
    previousVersion = version;
  }
  if (found) return false;
  // A late publication can fill a gap without moving the channel head backwards.
  entries.splice(insertAt, 0, entry);
  return true;
}

export function publicDownload(url) {
  // An authenticated API response does not prove Zotero can download the asset.
  return command(
    'curl',
    [
      '--disable',
      '--fail',
      '--location',
      '--silent',
      '--show-error',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--max-time',
      '60',
      url,
    ],
    { binary: true },
  );
}
