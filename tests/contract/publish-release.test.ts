import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { zipDirectory } from '../../tools/zip.mjs';

const sourceRoot = resolve(import.meta.dirname, '../..');
const addonId = 'neo@example.test';
const homepage = 'https://github.com/example/neo';
const stable = 'updates.json';
const beta = 'updates-beta.json';
const xpi = 'zotero-neo.xpi';
const betaXpi = 'zotero-neo-beta-channel.xpi';
const sums = 'SHA256SUMS.txt';
const compatibility = { strict_min_version: '11.0', strict_max_version: '11.*' };

interface Entry {
  version: string;
  update_link: string;
  applications: { zotero: typeof compatibility };
}

const entry = (version: string, asset = xpi): Entry => ({
  version,
  update_link: `${homepage}/releases/download/v${version}/${asset}`,
  applications: { zotero: compatibility },
});
const history = entry('1.2.2'); // An older entry can predate checksums.
const feed = (entries: readonly Entry[]) => ({
  addons: { [addonId]: { updates: entries } },
});

interface State {
  tag: string;
  commit: string;
  remote: string;
  release: {
    id: number;
    tag_name: string;
    upload_url: string;
    body: string;
    draft: boolean;
    prerelease: boolean;
  } | null;
  assets: Record<string, string>;
  events: string[];
  raceTips: string[];
  corruptUpload?: string;
  corruptPublic?: string;
  publicUnavailable?: string;
  replaceTagOnPublic?: string;
}

function withFixture(
  options: {
    version?: string;
    betaVersions?: string[];
    conflictingFeed?: boolean;
    noTag?: boolean;
    races?: number;
  },
  run: (fixture: {
    readFeed: (path: string) => string;
    head: () => string;
    publish: (change?: Partial<State>) => { status: number | null; stderr: string; state: State };
    expected: Entry & { update_hash: string };
    expectedBeta: Entry & { update_hash: string };
    expectedAssets: Record<string, string>;
    checkedOut: string;
    competitor: string;
    directory: string;
  }) => void,
) {
  const temporary = mkdtempSync(join(tmpdir(), 'neo-release-contract-'));
  try {
    const remote = join(temporary, 'remote.git');
    const directory = join(temporary, 'checkout');
    const tools = join(directory, 'tools');
    const addon = join(directory, 'addon');
    const stage = join(directory, 'release');
    const bin = join(temporary, 'bin');
    for (const path of [tools, addon, stage, bin]) mkdirSync(path, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: directory, encoding: 'utf8' });
    const server = (...args: string[]) => git('--git-dir', remote, ...args);
    const local = (path: string, value: unknown) =>
      writeFileSync(join(directory, path), JSON.stringify(value));
    for (const path of [
      'publish-release.mjs',
      'promote-release.mjs',
      'release-metadata.mjs',
      'zip.mjs',
    ]) {
      copyFileSync(join(sourceRoot, 'tools', path), join(tools, path));
    }
    const version = options.version ?? '1.2.3';
    const tag = `v${version}`;
    const stableUrl = 'https://raw.githubusercontent.com/example/neo/main/updates.json';
    const betaUrl = stableUrl.replace(stable, beta);
    const prerelease = version.includes('-');
    const manifest = (url: string) => ({
      version,
      homepage_url: homepage,
      browser_specific_settings: { gecko: { id: addonId, update_url: url, ...compatibility } },
      applications: { zotero: { id: addonId, update_url: url, ...compatibility } },
    });
    local('manifest.json', manifest(stableUrl));
    writeFileSync(join(addon, 'bootstrap.js'), 'function startup() {}');
    writeFileSync(
      join(directory, 'CHANGELOG.md'),
      `## [${version}] - 2026-01-01\n\n标记源码说明\n`,
    );
    const expectedAssets: Record<string, string> = {};
    let checksum = '';
    const stageXpi = (asset: string, updateUrl: string) => {
      local('addon/manifest.json', manifest(updateUrl));
      const archive = join(stage, asset);
      zipDirectory(addon, archive);
      const bytes = readFileSync(archive);
      const digest = createHash('sha256').update(bytes).digest('hex');
      expectedAssets[asset] = bytes.toString('base64');
      checksum += `${digest}  ${asset}\n`;
      return { ...entry(version, asset), update_hash: `sha256:${digest}` };
    };
    const expected = stageXpi(xpi, prerelease ? betaUrl : stableUrl);
    const expectedBeta = prerelease ? expected : stageXpi(betaXpi, betaUrl);
    expectedAssets[sums] = Buffer.from(checksum).toString('base64');
    const stableEntries = options.conflictingFeed
      ? [{ ...expected, update_hash: `sha256:${'0'.repeat(64)}` }, history]
      : [history];
    local(stable, feed(stableEntries));
    local(beta, feed([...(options.betaVersions ?? []).map((v) => entry(v)), ...stableEntries]));

    git('init', '-q', '-b', 'main');
    git('init', '-q', '--bare', '-b', 'main', remote);
    git('config', 'user.name', 'Release Test');
    git('config', 'user.email', 'release@example.test');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', remote);
    git('add', 'manifest.json', 'CHANGELOG.md', stable, beta);
    git('commit', '-qm', 'Tagged source');
    const checkedOut = git('rev-parse', 'HEAD').trim();
    git('push', '-q', 'origin', 'main');
    if (!options.noTag) {
      git('tag', '-a', tag, '-m', tag);
      git('push', '-q', 'origin', `refs/tags/${tag}`);
    }

    // Prepare independent commits without advancing remote main. The pre-push
    // hook moves main after Git has already observed its old ref, forcing a real rejection.
    const raceTips: string[] = [];
    git('checkout', '-qb', 'competing');
    local(beta, feed([entry('1.3.0-beta.1'), history]));
    git('add', beta);
    git('commit', '-qm', 'Concurrent beta feed change');
    const competitor = git('rev-parse', 'HEAD').trim();
    for (let i = 0; i < (options.races ?? 0); i++) {
      if (i > 0) git('commit', '--allow-empty', '-qm', `Concurrent main change ${i}`);
      raceTips.push(git('rev-parse', 'HEAD').trim());
    }
    git('push', '-q', 'origin', 'competing');
    git('checkout', '-q', '--detach', checkedOut);

    const statePath = join(temporary, 'state.json');
    let state: State = {
      tag,
      commit: checkedOut,
      remote,
      raceTips,
      release: null,
      assets: {},
      events: [],
    };
    const boundary = readFileSync(join(sourceRoot, 'tests/fixtures/release-cli.mjs'), 'utf8');
    for (const path of [
      join(bin, 'gh'),
      join(bin, 'curl'),
      join(directory, '.git/hooks/pre-push'),
    ]) {
      writeFileSync(path, `#!${process.execPath}\n${boundary}`, { mode: 0o755 });
    }
    const publish = (change?: Partial<State>) => {
      writeFileSync(statePath, JSON.stringify({ ...state, ...change }));
      const result = spawnSync(
        process.execPath,
        [join(tools, 'publish-release.mjs'), tag, checkedOut, stage],
        {
          cwd: directory,
          encoding: 'utf8',
          timeout: 20_000,
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH || ''}`,
            GH_TOKEN: 'not-a-real-token',
            GITHUB_REPOSITORY: 'example/neo',
            RELEASE_FIXTURE_STATE: statePath,
          },
        },
      );
      if (result.error) throw result.error;
      state = JSON.parse(readFileSync(statePath, 'utf8')) as State;
      return { status: result.status, stderr: result.stderr, state };
    };
    run({
      readFeed: (path) => server('show', `refs/heads/main:${path}`),
      head: () => server('rev-parse', 'refs/heads/main').trim(),
      publish,
      expected,
      expectedBeta,
      expectedAssets,
      checkedOut,
      competitor,
      directory,
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const readEntries = (feedJson: string) => JSON.parse(feedJson).addons[addonId].updates;

// Real Git and unzip exercise the Ubuntu workflow; only network services are faked.
describe.skipIf(process.platform === 'win32')('immutable tag release publishing', () => {
  it('keeps a newer beta first when a stable release arrives', () => {
    const nextBeta = entry('1.3.0-beta.1');
    const previousRc = entry('1.2.3-rc.2');
    withFixture(
      { betaVersions: [nextBeta.version, previousRc.version] },
      ({ publish, readFeed, expected, expectedBeta, expectedAssets, directory }) => {
        writeFileSync(join(directory, 'manifest.json'), '{}');
        writeFileSync(join(directory, 'CHANGELOG.md'), 'uncommitted notes');
        const result = publish();
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(result.state.assets).toEqual(expectedAssets);
        expect(result.state.release).toMatchObject({ draft: false, prerelease: false });
        expect(result.state.release?.body).toContain('标记源码说明');
        const events = result.state.events;
        for (const name of [xpi, betaXpi, sums]) {
          expect(events).toContain(`api:${name}`);
          expect(events.indexOf(`api:${name}`)).toBeLessThan(events.indexOf('publish'));
          expect(events).toContain(`public:${name}`);
          expect(events.indexOf(`public:${name}`)).toBeLessThan(events.indexOf('push'));
        }
        expect(readEntries(readFeed(stable))).toEqual([expected, history]);
        expect(readEntries(readFeed(beta))).toEqual([nextBeta, expectedBeta, previousRc, history]);
      },
    );
  });

  it.each(['1.2.3-beta.10', '1.2.3-rc.1'])('publishes %s only to the beta feed', (version) => {
    const older = entry('1.2.3-beta.9');
    withFixture(
      { version, betaVersions: [older.version] },
      ({ publish, readFeed, expected, expectedAssets }) => {
        const stableBytes = readFeed(stable);
        const result = publish();
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(result.state.release).toMatchObject({ draft: false, prerelease: true });
        expect(result.state.assets).toEqual(expectedAssets);
        expect(readFeed(stable)).toBe(stableBytes);
        expect(readEntries(readFeed(beta))).toEqual([expected, older, history]);
      },
    );
  });

  it('refuses conflicting bytes for the same version before any remote mutation', () => {
    withFixture({ conflictingFeed: true }, ({ publish, head, checkedOut }) => {
      const result = publish();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('same version conflicts with updates.json');
      expect(result.state.events).toEqual([]);
      expect(head()).toBe(checkedOut);
    });
  });

  it('refuses to publish the Stable archive as the Beta-channel asset', () => {
    withFixture({}, ({ publish, head, checkedOut, directory }) => {
      copyFileSync(join(directory, 'release', xpi), join(directory, 'release', betaXpi));
      const result = publish();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('update URLs differ from tagged source');
      expect(result.state.events).toEqual([]);
      expect(head()).toBe(checkedOut);
    });
  });

  it('accepts identical reruns without replacing assets or committing again', () => {
    withFixture({}, ({ publish, head, expectedAssets }) => {
      const first = publish();
      expect(first.stderr).toBe('');
      expect(first.status).toBe(0);
      const promoted = head();
      const second = publish({ events: [] });
      expect(second.stderr).toBe('');
      expect(second.status).toBe(0);
      expect(second.state.assets).toEqual(expectedAssets);
      expect(second.state.events).toEqual([
        `api:${xpi}`,
        `api:${betaXpi}`,
        `api:${sums}`,
        `public:${xpi}`,
        `public:${betaXpi}`,
        `public:${sums}`,
      ]);
      expect(head()).toBe(promoted);
    });
  });

  it('does not repair an already public release with a missing asset', () => {
    withFixture({}, ({ publish, head, checkedOut, expectedAssets }) => {
      const result = publish({
        release: {
          id: 42,
          tag_name: 'v1.2.3',
          body: 'Original notes',
          draft: false,
          prerelease: false,
          upload_url:
            'https://uploads.github.com/repos/example/neo/releases/42/assets{?name,label}',
        },
        assets: { [xpi]: expectedAssets[xpi] },
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('assets are incomplete');
      expect(result.state.assets).toEqual({ [xpi]: expectedAssets[xpi] });
      expect(head()).toBe(checkedOut);
    });
  });

  it.each([xpi, betaXpi])('does not publish or promote corrupted uploaded %s bytes', (asset) => {
    withFixture({}, ({ publish, head, checkedOut }) => {
      const result = publish({ corruptUpload: asset });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`asset bytes differ for ${asset}`);
      expect(result.state.release?.draft).toBe(true);
      expect(head()).toBe(checkedOut);
    });
  });

  it.each([xpi, betaXpi, sums])(
    'leaves both feeds untouched when public %s bytes do not match',
    (name) => {
      withFixture({}, ({ publish, head, checkedOut }) => {
        const result = publish({ corruptPublic: name });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(`public release URL or bytes differ for ${name}`);
        expect(head()).toBe(checkedOut);
      });
    },
  );

  it('refuses a missing remote tag without creating or promoting a release', () => {
    withFixture({ noTag: true }, ({ publish, head, checkedOut }) => {
      const result = publish();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('resolves to no commit');
      expect(result.state.events).toEqual([]);
      expect(head()).toBe(checkedOut);
    });
  });

  it('rechecks the peeled tag after public downloads', () => {
    withFixture({}, ({ publish, head, checkedOut, competitor }) => {
      const result = publish({ replaceTagOnPublic: competitor });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`resolves to ${competitor}`);
      expect(head()).toBe(checkedOut);
    });
  });

  it('preserves the concurrent beta feed when a non-fast-forward push is retried', () => {
    withFixture({ races: 1 }, ({ publish, readFeed, expected, expectedBeta }) => {
      const result = publish();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.state.events.filter((event) => event === 'push')).toHaveLength(2);
      expect(readEntries(readFeed(stable))).toEqual([expected, history]);
      expect(readEntries(readFeed(beta))).toEqual([entry('1.3.0-beta.1'), expectedBeta, history]);
    });
  }, 15_000);

  it('stops after three lost push races without discarding a remote change', () => {
    withFixture({ races: 3 }, ({ publish, readFeed }) => {
      const result = publish();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('git push failed');
      expect(result.state.events.filter((event) => event === 'push')).toHaveLength(3);
      expect(readEntries(readFeed(stable))).toEqual([history]);
      expect(readEntries(readFeed(beta))).toEqual([entry('1.3.0-beta.1'), history]);
    });
  }, 15_000);
});
