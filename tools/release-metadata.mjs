import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { openZip } from './zip.mjs';

export const root = resolve(import.meta.dirname, '..');
export const xpiName = 'zotero-neo.xpi';
export const checksumName = 'SHA256SUMS.txt';
export const stableFeed = 'updates.json';
export const betaFeed = 'updates-beta.json';
const betaChannelXpiName = 'zotero-neo-beta-channel.xpi';
const versionPattern =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(beta|rc)\.(0|[1-9][0-9]*))?$/;

function parseVersion(version) {
  const match = typeof version === 'string' && version.match(versionPattern);
  if (!match || match[0] !== version) throw new Error('expected X.Y.Z, X.Y.Z-beta.N or X.Y.Z-rc.N');
  const [, major, minor, patch, stage, sequence] = match;
  const numbers = [major, minor, patch, sequence ?? '0'].map(Number);
  if (numbers.some((value) => value > 0x7fffffff))
    throw new Error('version component out of range: expected X.Y.Z, X.Y.Z-beta.N or X.Y.Z-rc.N');
  return [
    numbers[0],
    numbers[1],
    numbers[2],
    stage === 'beta' ? 0 : stage === 'rc' ? 1 : 2,
    numbers[3],
  ];
}

function homepageRepository(homepage) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(homepage || '');
  if (!match) throw new Error('manifest repository identity is missing or inconsistent');
  return match[1];
}

function releaseTargets(repository, prerelease) {
  const target = (feed, asset) => ({
    feed,
    asset,
    updateUrl: `https://raw.githubusercontent.com/${repository}/main/${feed}`,
  });
  const beta = target(betaFeed, prerelease ? xpiName : betaChannelXpiName);
  return prerelease ? [beta] : [target(stableFeed, xpiName), beta];
}

export function buildManifest(source, target) {
  const { updateUrl: url } = target ?? manifestIdentity(`v${source.version}`, source).targets[0];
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
  const prerelease = parseVersion(version)[3] !== 2;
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
    !hasCompatibility(zotero) ||
    gecko.strict_min_version !== zotero.strict_min_version ||
    gecko.strict_max_version !== zotero.strict_max_version
  ) {
    throw new Error('manifest extension IDs or Zotero compatibility are missing or inconsistent');
  }
  return {
    tag,
    version,
    prerelease,
    repository,
    addonId: gecko.id,
    homepage: source.homepage_url,
    targets: releaseTargets(repository, prerelease),
    compatibility: {
      strict_min_version: zotero.strict_min_version,
      strict_max_version: zotero.strict_max_version,
    },
  };
}

export function requireManifestIdentity(identity, packaged, target = identity.targets[0]) {
  if (
    !isDeepStrictEqual(identity, manifestIdentity(identity.tag, packaged, identity.repository)) ||
    packaged.browser_specific_settings.gecko.update_url !== target.updateUrl ||
    packaged.applications.zotero.update_url !== target.updateUrl
  ) {
    throw new Error(
      'packaged manifest identity, compatibility or update URLs differ from tagged source',
    );
  }
}

export function readReleaseArtifact(identity, target, archive) {
  command('unzip', ['-t', archive]);
  const bytes = readFileSync(archive);
  const packaged = JSON.parse(openZip(bytes).read('manifest.json').toString('utf8'));
  requireManifestIdentity(identity, packaged, target);
  return { bytes, entry: releaseEntry(identity, target, sha256(bytes)) };
}

function releaseLink(homepage, version, asset = xpiName) {
  return `${homepage}/releases/download/v${version}/${asset}`;
}

function releaseEntry(identity, target, digest) {
  return {
    version: identity.version,
    update_link: releaseLink(identity.homepage, identity.version, target.asset),
    update_hash: `sha256:${digest}`,
    applications: { zotero: identity.compatibility },
  };
}

export function releaseChecksums(identity, entries) {
  return identity.targets
    .map(
      ({ asset, feed }) => `${entries.get(feed).update_hash.slice('sha256:'.length)}  ${asset}\n`,
    )
    .join('');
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
    const stable = version[3] === 2;
    // Older Stable versions used the same asset in both feeds.
    const validLink =
      existing.update_link === releaseLink(identity.homepage, existing.version) ||
      (path === betaFeed &&
        stable &&
        existing.update_link ===
          releaseLink(identity.homepage, existing.version, betaChannelXpiName));
    if (
      (path === stableFeed && !stable) ||
      (previousVersion && compareVersions(previousVersion, version) <= 0) ||
      !validLink ||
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
