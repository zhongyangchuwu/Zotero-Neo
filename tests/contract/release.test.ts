import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import { validateRelease } from '../../tools/check-release.mjs';

const addonId = 'neo@example.test';
const repository = 'example/neo';
const stableUrl = `https://raw.githubusercontent.com/${repository}/main/updates.json`;
const betaUrl = `https://raw.githubusercontent.com/${repository}/main/updates-beta.json`;

interface Manifest {
  version: string;
  homepage_url: string;
  browser_specific_settings: {
    gecko: {
      id: string;
      update_url: string;
      strict_min_version: string;
      strict_max_version: string;
    };
  };
  applications: {
    zotero: {
      id: string;
      update_url: string;
      strict_min_version: string;
      strict_max_version: string;
    };
  };
}

function manifest(version: string): Manifest {
  return {
    version,
    homepage_url: `https://github.com/${repository}`,
    browser_specific_settings: {
      gecko: {
        id: addonId,
        update_url: stableUrl,
        strict_min_version: '11.0',
        strict_max_version: '11.*',
      },
    },
    applications: {
      zotero: {
        id: addonId,
        update_url: stableUrl,
        strict_min_version: '11.0',
        strict_max_version: '11.*',
      },
    },
  };
}

const { buildManifest }: { buildManifest: (source: Manifest) => Manifest } = createRequire(
  import.meta.url,
)('../../tools/release-metadata.mjs');

describe('release manifest contract', () => {
  it.each([
    ['1.2.3', stableUrl],
    ['1.2.3-beta.1', betaUrl],
    ['1.2.3-rc.1', betaUrl],
  ])('puts both update URLs for %s in its channel', (version, url) => {
    const source = manifest(version);
    const packaged = buildManifest(source);
    expect(packaged.browser_specific_settings.gecko.update_url).toBe(url);
    expect(packaged.applications.zotero.update_url).toBe(url);
    expect(source.browser_specific_settings.gecko.update_url).toBe(stableUrl);
    expect(source.applications.zotero.update_url).toBe(stableUrl);
    expect(validateRelease(`v${version}`, source, packaged)).toBe(addonId);
  });

  it.each([
    '01.2.3',
    '1.2.3-alpha.1',
    '1.2.3-beta',
    '1.2.3-rc',
    '1.2.3-beta.01',
    '1.2.3+metadata',
    '2147483648.2.3',
    '1.2.3-rc.2147483648',
    '1.2.3\n',
  ])('rejects unrecognized release version %s', (version) => {
    const source = manifest(version);
    expect(() => buildManifest(source)).toThrow('expected X.Y.Z');
    expect(() => validateRelease(`v${version}`, source, source)).toThrow('expected X.Y.Z');
  });

  it('rejects a tag that does not match the source version', () => {
    const source = manifest('1.2.3');
    expect(() => validateRelease('v1.2.4', source, buildManifest(source))).toThrow(
      'does not match',
    );
  });

  it('rejects a package with a different addon identity or compatibility', () => {
    const source = manifest('1.2.3');
    const foreign = buildManifest(source);
    foreign.browser_specific_settings.gecko.id = 'other@example.test';
    foreign.applications.zotero.id = 'other@example.test';
    expect(() => validateRelease('v1.2.3', source, foreign)).toThrow('differ from tagged source');
    const incompatible = buildManifest(source);
    incompatible.applications.zotero.strict_max_version = '12.*';
    expect(() => validateRelease('v1.2.3', source, incompatible)).toThrow('compatibility');
  });

  it.each(['gecko', 'zotero'] as const)('rejects a beta package with a stable %s URL', (app) => {
    const source = manifest('1.2.3-beta.1');
    const packaged = buildManifest(source);
    const settings =
      app === 'gecko' ? packaged.browser_specific_settings.gecko : packaged.applications.zotero;
    settings.update_url = stableUrl;
    expect(() => validateRelease('v1.2.3-beta.1', source, packaged)).toThrow(
      'differ from tagged source',
    );
  });
});
