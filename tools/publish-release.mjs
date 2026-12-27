#!/usr/bin/env node
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { planPromotion, promoteFeeds } from './promote-release.mjs';
import {
  checksumName,
  command,
  manifestIdentity,
  publicDownload,
  readReleaseArtifact,
  releaseChecksums,
  root,
} from './release-metadata.mjs';

function requireTagCommit(tag, expected) {
  const ref = `refs/tags/${tag}`;
  const refs = new Map(
    command('git', ['ls-remote', 'origin', ref, `${ref}^{}`])
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t').reverse()),
  );
  const actual = refs.get(`${ref}^{}`) || refs.get(ref);
  if (actual !== expected) {
    throw new Error(`tag ${tag} resolves to ${actual || 'no commit'}, expected ${expected}`);
  }
}

function publish() {
  const [tag, sourceCommit, input, ...extra] = process.argv.slice(2);
  if (!tag || !/^[0-9a-f]{40}$/.test(sourceCommit || '') || !input || extra.length) {
    throw new Error(
      'usage: node tools/publish-release.mjs <tag> <source commit> <artifact directory>',
    );
  }
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error('GITHUB_REPOSITORY must identify the release repository');
  if (command('git', ['rev-parse', 'HEAD']).trim() !== sourceCommit) {
    throw new Error('checked-out source does not match expected source commit');
  }
  const source = JSON.parse(command('git', ['show', `${sourceCommit}:manifest.json`]));
  const identity = manifestIdentity(tag, source, repository);
  const { prerelease } = identity;
  requireTagCommit(tag, sourceCommit);

  const changelog = command('git', ['show', `${sourceCommit}:CHANGELOG.md`]);
  const section = changelog
    .split(/^## /m)
    .find((part) => part.startsWith(`[${identity.version}] `));
  const notes = section?.slice(section.search(/\n|$/) + 1).trim();
  if (!notes) throw new Error(`missing release notes for ${tag}`);

  const directory = mkdtempSync(join(tmpdir(), 'zotero-neo-release-'));
  try {
    // Snapshot and validate every staged archive before any remote mutation.
    const files = new Map();
    const entries = new Map();
    for (const target of identity.targets) {
      const archive = join(directory, target.asset);
      copyFileSync(resolve(root, input, target.asset), archive);
      const { bytes, entry } = readReleaseArtifact(identity, target, archive);
      files.set(target.asset, bytes);
      entries.set(target.feed, entry);
    }
    const checksum = Buffer.from(releaseChecksums(identity, entries));
    writeFileSync(join(directory, checksumName), checksum);
    files.set(checksumName, checksum);
    const plan = planPromotion(identity, entries, sourceCommit);

    const api = `repos/${repository}`;
    const request = (args) => JSON.parse(command('gh', ['api', ...args]));
    const list = (endpoint) => request(['--paginate', '--slurp', endpoint]).flat();
    const checkRelease = (release) => {
      if (
        release?.tag_name !== tag ||
        !Number.isSafeInteger(release.id) ||
        release.id <= 0 ||
        typeof release.draft !== 'boolean' ||
        release.prerelease !== prerelease ||
        release.upload_url !==
          `https://uploads.github.com/${api}/releases/${release.id}/assets{?name,label}`
      ) {
        throw new Error('release identity or channel is missing or inconsistent');
      }
      return release;
    };
    const assetsFor = (release) => list(`${api}/releases/${release.id}/assets`);
    const assetIds = (assets) =>
      assets
        .map(({ id, name, size, state }) => ({ id, name, size, state }))
        .sort((left, right) => left.name.localeCompare(right.name));
    const download = (id) =>
      command(
        'gh',
        ['api', `${api}/releases/assets/${id}`, '-H', 'Accept: application/octet-stream'],
        { binary: true },
      );
    const refresh = (release, expectedAssets) => {
      requireTagCommit(tag, sourceCommit);
      const current = checkRelease(request([`${api}/releases/${release.id}`]));
      if (
        current.id !== release.id ||
        current.draft !== release.draft ||
        !isDeepStrictEqual(assetIds(assetsFor(current)), assetIds(expectedAssets))
      ) {
        throw new Error('release changed before mutation or during verification');
      }
    };
    const validateAsset = (asset, name) => {
      if (
        !Number.isSafeInteger(asset.id) ||
        asset.id <= 0 ||
        asset.name !== name ||
        asset.state !== 'uploaded' ||
        asset.size !== files.get(name).length
      ) {
        throw new Error(`release asset identity or size differs for ${name}; refusing overwrite`);
      }
    };
    const admittedAssets = (release) => {
      const assets = assetsFor(release);
      const names = new Set();
      const ids = new Set();
      for (const asset of assets) {
        if (!files.has(asset.name) || names.has(asset.name) || ids.has(asset.id)) {
          throw new Error('release contains an unexpected or ambiguous asset; refusing mutation');
        }
        validateAsset(asset, asset.name);
        names.add(asset.name);
        ids.add(asset.id);
      }
      return assets;
    };
    const verifyUploaded = (assets) => {
      for (const asset of assets) {
        if (!download(asset.id).equals(files.get(asset.name))) {
          throw new Error(`release asset bytes differ for ${asset.name}; refusing overwrite`);
        }
      }
    };

    // The authenticated release list includes drafts, unlike lookup by tag.
    const matches = list(`${api}/releases?per_page=100`).filter(
      (release) => release.tag_name === tag,
    );
    if (matches.length > 1) throw new Error('release tag is ambiguous; refusing mutation');
    let release;
    requireTagCommit(tag, sourceCommit);
    if (matches.length) {
      release = checkRelease(request([`${api}/releases/${matches[0].id}`]));
      if (release.id !== matches[0].id)
        throw new Error('release response does not match captured ID');
    } else {
      release = checkRelease(
        request([
          '--method',
          'POST',
          `${api}/releases`,
          '-f',
          `tag_name=${tag}`,
          '-f',
          `target_commitish=${sourceCommit}`,
          '-f',
          `name=Zotero Neo ${tag}`,
          '-f',
          `body=${notes}\n\n### SHA-256\n\n\`\`\`text\n${checksum}\`\`\`\n`,
          '-F',
          `prerelease=${prerelease}`,
          '-F',
          'draft=true',
        ]),
      );
      if (!release.draft) throw new Error('new release is not a draft; refusing upload');
    }

    let assets = admittedAssets(release);
    if (release.draft && assets.length < files.size) {
      // Resume only a draft whose existing bytes are already the expected ones.
      // Never delete or replace an asset, even on a partially uploaded draft.
      verifyUploaded(assets);
      for (const [name, data] of files) {
        if (assets.some((asset) => asset.name === name)) continue;
        const mediaType = name.endsWith('.xpi') ? 'application/zip' : 'text/plain; charset=utf-8';
        refresh(release, assets);
        const asset = request([
          '--method',
          'POST',
          `${release.upload_url.split('{')[0]}?name=${name}`,
          '--input',
          join(directory, name),
          '-H',
          `Content-Type: ${mediaType}`,
          '-H',
          `Content-Length: ${data.length}`,
        ]);
        validateAsset(asset, name);
        assets.push(asset);
      }
    }
    const uploaded = admittedAssets(release);
    if (
      uploaded.length !== files.size ||
      !isDeepStrictEqual(assetIds(uploaded), assetIds(assets))
    ) {
      throw new Error('release assets are incomplete or changed; refusing publication');
    }
    verifyUploaded(uploaded);
    refresh(release, uploaded);
    if (release.draft) {
      const published = checkRelease(
        request(['--method', 'PATCH', `${api}/releases/${release.id}`, '-F', 'draft=false']),
      );
      if (published.id !== release.id || published.draft)
        throw new Error('release did not become public');
      release = published;
    }

    const verifyPublic = () => {
      const publicAssets = admittedAssets(release);
      if (!isDeepStrictEqual(assetIds(publicAssets), assetIds(uploaded))) {
        throw new Error('public release asset identities differ from verified uploads');
      }
      for (const asset of publicAssets) {
        const url = `${identity.homepage}/releases/download/${tag}/${asset.name}`;
        if (
          asset.browser_download_url !== url ||
          !publicDownload(url).equals(files.get(asset.name))
        ) {
          throw new Error(`public release URL or bytes differ for ${asset.name}`);
        }
      }
      refresh(release, uploaded);
    };
    const pushed = promoteFeeds(directory, identity, entries, sourceCommit, plan, verifyPublic);
    console.log(
      `[release] verified ${tag}; official feeds ${pushed ? 'updated' : 'already current'}\n${checksum}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  publish();
} catch (error) {
  console.error(`[release] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
