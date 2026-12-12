import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extensionErrorText,
  ExtensionSourceWriteError,
  installExtension,
  uninstallExtension,
  updateExtension,
} from '../../src/modules/extensions/operations';
import {
  CURATED_EXTENSIONS,
  resolveCuratedExtension,
  resolveExtensionCandidates,
  type ExtensionSource,
} from '../../src/modules/extensions/sources';
import * as MainToolkit from '../../src/toolkit/main';

const native = vi.hoisted(() => ({
  install: vi.fn<typeof MainToolkit.installMainPlugin>(),
  uninstall: vi.fn<typeof MainToolkit.uninstallMainPlugin>(),
  update:
    vi.fn<
      (
        options: MainToolkit.MainPluginInstallOptions & { id: string; reportMissingSource: true },
      ) => Promise<MainToolkit.MainPluginInstallResult | 'no-source' | 'no-update' | null>
    >(),
}));

vi.mock('../../src/toolkit/main', async (importOriginal) => ({
  ...(await importOriginal<typeof MainToolkit>()),
  installMainPlugin: native.install,
  uninstallMainPlugin: native.uninstall,
  updateMainPlugin: native.update,
}));

const SOURCE_PREF = 'extensions.zotero-neo.extensionSources';
const plugin = { id: 'example-addon@test', version: '2.0.0' };
const latestVersion = '2.3.0';
const hostURL = `https://github.com/owner/sample/releases/download/v${latestVersion}`;
const assetName = 'selected.xpi';
const github: ExtensionSource = { kind: 'github', owner: 'owner', repo: 'sample', assetName };
const publicURL = 'https://example.org/download/plugin.xpi';
const directURL = `${publicURL}?token=local-only`;
const direct: ExtensionSource = { kind: 'xpi', url: directURL };
const digest = `sha256:${'ab'.repeat(32)}`;
const result = { id: plugin.id, version: latestVersion, pendingRestart: true };
const pinned = {
  source: {
    kind: 'xpi' as const,
    url: publicURL,
    hash: digest,
    expectedVersion: latestVersion,
  },
  url: publicURL,
  name: 'plugin.xpi',
  version: latestVersion,
  expectedID: plugin.id,
  expectedVersion: latestVersion,
  hash: digest,
};

function profile() {
  const values = new Map<string, string>();
  const set = vi.fn((key: string, value: string) => {
    values.set(key, value);
  });
  const clear = vi.fn((key: string) => {
    values.delete(key);
  });
  vi.stubGlobal('Services', {
    prefs: {
      getPrefType: (key: string) => (values.has(key) ? 32 : 0),
      getStringPref: (key: string) => values.get(key),
      setStringPref: set,
      clearUserPref: clear,
    },
    vc: {
      compare: (left: string, right: string) => left.localeCompare(right, 'en', { numeric: true }),
    },
  });
  return { values, set, clear };
}

function transport(signal = new AbortController().signal) {
  return { isCurrent: () => true, signal, progress: vi.fn(), registerCancel: vi.fn() };
}

function release(names: readonly string[], version = latestVersion) {
  return Response.json({
    tag_name: `v${version}`,
    assets: names.map((name) => ({
      name,
      state: 'uploaded',
      browser_download_url: `https://github.com/owner/sample/releases/download/v${version}/${name}`,
      digest,
    })),
  });
}

let prefs: ReturnType<typeof profile>;
const fetch = vi.fn<typeof globalThis.fetch>();

function seed(sources: Record<string, ExtensionSource>, version = 1) {
  const raw = JSON.stringify({ version, sources });
  prefs.values.set(SOURCE_PREF, raw);
  return raw;
}

beforeEach(() => {
  prefs = profile();
  native.install.mockReset();
  native.uninstall.mockReset();
  native.update.mockReset();
  fetch.mockReset();
  vi.stubGlobal('fetch', fetch);
});

afterEach(() => vi.unstubAllGlobals());

describe('extension provenance', () => {
  it('records a direct XPI by its native add-on ID only after a successful install', async () => {
    const ctx = transport();
    const [candidate] = await resolveExtensionCandidates(directURL, ctx.signal);
    native.install.mockImplementationOnce(async (source, options) => {
      expect(prefs.values.has(SOURCE_PREF)).toBe(false);
      expect(options.id).toBeUndefined();
      expect(options.requireHTTPS).toBe(true);
      expect(options.isCurrent?.()).toBe(true);
      expect(options.parseHTTPSURL?.(source)?.href).toBe(directURL);
      return result;
    });

    await expect(installExtension(candidate, ctx)).resolves.toEqual({ pendingRestart: true });
    expect(prefs.set).toHaveBeenCalledExactlyOnceWith(
      SOURCE_PREF,
      JSON.stringify({ version: 1, sources: { [plugin.id]: direct } }),
    );
  });

  it('passes and retains explicitly supplied package identity, version and hash', async () => {
    const candidate = pinned;
    native.install.mockImplementationOnce(async (_source, options) => {
      expect(options.id).toBe(candidate.expectedID);
      expect(options.hash).toBe(candidate.hash);
      expect(options.expectedVersion).toBe(candidate.expectedVersion);
      return { ...result, pendingRestart: false };
    });

    await expect(installExtension(candidate, transport())).resolves.toEqual({
      pendingRestart: false,
    });
    expect(prefs.set).toHaveBeenCalledExactlyOnceWith(
      SOURCE_PREF,
      JSON.stringify({ version: 1, sources: { [candidate.expectedID]: candidate.source } }),
    );
  });

  it('does not record a package rejected after the originating transport retires', async () => {
    const controller = new AbortController();
    native.install.mockImplementationOnce(async (_source, options) => {
      controller.abort();
      expect(options.isCurrent?.()).toBe(false);
      return null;
    });

    await expect(installExtension(pinned, transport(controller.signal))).resolves.toBeNull();
    expect(prefs.set).not.toHaveBeenCalled();
  });

  it('preserves previous provenance when native package validation rejects the install', async () => {
    const previous = seed({ [plugin.id]: github });
    const error = new MainToolkit.MainPluginError('identity', 'Native package identity changed');
    native.install.mockRejectedValueOnce(error);

    await expect(installExtension(pinned, transport())).rejects.toBe(error);
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
    expect(prefs.set).not.toHaveBeenCalled();
  });

  it('records a native install already admitted before the originating panel was retired', async () => {
    const controller = new AbortController();
    const ctx = transport(controller.signal);
    const [candidate] = await resolveExtensionCandidates(directURL, ctx.signal);
    native.install.mockImplementationOnce(async (_source, options) => {
      expect(options.isCurrent?.()).toBe(true);
      controller.abort();
      return result;
    });

    await expect(installExtension(candidate, ctx)).resolves.toEqual({ pendingRestart: true });
    expect(prefs.values.get(SOURCE_PREF)).toBe(
      JSON.stringify({ version: 1, sources: { [plugin.id]: direct } }),
    );
  });

  it('does not replace another source saved for the installed ID while a native success was pending', async () => {
    const pending = Promise.withResolvers<typeof result>();
    native.install.mockReturnValueOnce(pending.promise);
    const ctx = transport();
    const [candidate] = await resolveExtensionCandidates(directURL, ctx.signal);
    const installing = installExtension(candidate, ctx);

    const replacement = seed({ [plugin.id]: github });
    pending.resolve(result);

    await expect(installing).resolves.toEqual({ pendingRestart: true });
    expect(prefs.values.get(SOURCE_PREF)).toBe(replacement);
    expect(prefs.set).not.toHaveBeenCalled();
  });

  it('installs the selected Zotero Bases release through the native identity, hash and version checks', async () => {
    const bases = CURATED_EXTENSIONS.find(({ label }) => label === 'Zotero Bases')!;
    const id = 'zotero-bases@zhongyangchuwu.github.io';
    const source = {
      kind: 'github',
      owner: 'zhongyangchuwu',
      repo: 'zotero-bases',
      assetName: 'zotero-bases.xpi',
    };
    const version = '0.2.0';
    const url =
      'https://github.com/zhongyangchuwu/Zotero-Bases/releases/download/v0.2.0/zotero-bases.xpi';
    fetch.mockResolvedValueOnce(
      Response.json({
        tag_name: `v${version}`,
        assets: [
          {
            name: 'another.xpi',
            state: 'uploaded',
            browser_download_url: url.replace(source.assetName, 'another.xpi'),
          },
          { name: source.assetName, state: 'uploaded', browser_download_url: url, digest },
        ],
      }),
    );
    const ctx = transport();
    const candidate = await resolveCuratedExtension(bases, ctx.signal);
    native.install.mockImplementationOnce(async (packageURL, options) => {
      expect(packageURL).toBe(url);
      expect(options.id).toBe(id);
      expect(options.hash).toBe(digest);
      expect(options.expectedVersion).toBe(version);
      return { id, version, pendingRestart: false };
    });
    await expect(installExtension(candidate, ctx)).resolves.toEqual({ pendingRestart: false });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/repos/zhongyangchuwu/zotero-bases/releases/latest',
      expect.objectContaining({ credentials: 'omit' }),
    );
    expect(prefs.set).toHaveBeenCalledExactlyOnceWith(
      SOURCE_PREF,
      JSON.stringify({ version: 1, sources: { [id]: source } }),
    );
    native.update.mockResolvedValueOnce('no-update');
    await expect(updateExtension({ id, version }, ctx)).resolves.toBe('current');
    expect(fetch).toHaveBeenCalledOnce(); // Native feed, not GitHub fallback.
  });

  it('distinguishes a post-install storage failure from an install failure and keeps the restart flag', async () => {
    const ctx = transport();
    const [candidate] = await resolveExtensionCandidates(directURL, ctx.signal);
    native.install.mockResolvedValueOnce(result);
    prefs.set.mockImplementationOnce(() => {
      throw new Error('native preference write failed');
    });

    await expect(installExtension(candidate, ctx)).rejects.toMatchObject({
      name: 'ExtensionSourceWriteError',
      pendingRestart: true,
    });
    expect(extensionErrorText(new ExtensionSourceWriteError(true), true)).toContain(
      '无法保存安装来源',
    );
    expect(prefs.values.has(SOURCE_PREF)).toBe(false);
  });

  it('forgets only the uninstalled extension and clears the preference when empty', async () => {
    seed({ [plugin.id]: github, 'direct@test': direct });

    native.uninstall.mockResolvedValue({ pendingRestart: false });
    await uninstallExtension(plugin.id);
    expect(prefs.values.get(SOURCE_PREF)).toBe(
      JSON.stringify({ version: 1, sources: { 'direct@test': direct } }),
    );
    await uninstallExtension('direct@test');
    expect(prefs.values.has(SOURCE_PREF)).toBe(false);
    expect(prefs.clear).toHaveBeenCalledExactlyOnceWith(SOURCE_PREF);
  });

  it('reports source removal failure without losing the completed uninstall restart receipt', async () => {
    const previous = seed({ [plugin.id]: github });
    native.uninstall.mockResolvedValueOnce({ pendingRestart: true });
    prefs.clear.mockImplementationOnce(() => {
      throw new Error('Preference removal failed');
    });

    await expect(uninstallExtension(plugin.id)).rejects.toMatchObject({
      name: 'ExtensionSourceWriteError',
      change: 'uninstall',
      pendingRestart: true,
    });
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
  });

  it('keeps newly recorded provenance when an earlier uninstall of that ID settles late', async () => {
    seed({ [plugin.id]: github });
    const pending = Promise.withResolvers<{ pendingRestart: boolean }>();
    native.uninstall.mockReturnValueOnce(pending.promise);
    const removing = uninstallExtension(plugin.id);

    const ctx = transport();
    const [candidate] = await resolveExtensionCandidates(directURL, ctx.signal);
    native.install.mockResolvedValueOnce(result);
    await installExtension(candidate, ctx);
    pending.resolve({ pendingRestart: false });
    await removing;

    expect(prefs.values.get(SOURCE_PREF)).toBe(
      JSON.stringify({ version: 1, sources: { [plugin.id]: direct } }),
    );
    expect(prefs.clear).not.toHaveBeenCalled();
  });

  it('keeps a same-source reinstall through overlapping older uninstalls and clears it for a fresh one', async () => {
    const previous = seed({ [plugin.id]: pinned.source });
    const first = Promise.withResolvers<{ pendingRestart: boolean }>();
    const second = Promise.withResolvers<{ pendingRestart: boolean }>();
    native.uninstall
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce({ pendingRestart: false });
    const removingFirst = uninstallExtension(plugin.id);
    const removingSecond = uninstallExtension(plugin.id);
    native.install.mockResolvedValueOnce(result);

    await expect(installExtension(pinned, transport())).resolves.toEqual({ pendingRestart: true });
    second.resolve({ pendingRestart: false });
    await removingSecond;
    first.resolve({ pendingRestart: true });
    await expect(removingFirst).resolves.toEqual({ pendingRestart: true });
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
    expect(prefs.clear).not.toHaveBeenCalled();

    await expect(uninstallExtension(plugin.id)).resolves.toEqual({ pendingRestart: false });
    expect(prefs.values.has(SOURCE_PREF)).toBe(false);
    expect(prefs.clear).toHaveBeenCalledExactlyOnceWith(SOURCE_PREF);
  });

  it('lets a reentrant uninstall clear freshly written provenance without reviving the old uninstall', async () => {
    seed({ [plugin.id]: pinned.source });
    const pending = Promise.withResolvers<{ pendingRestart: boolean }>();
    native.uninstall.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
      pendingRestart: false,
    });
    const older = uninstallExtension(plugin.id);
    let replacement: Promise<{ pendingRestart: boolean }> | undefined;
    prefs.set.mockImplementationOnce((key, value) => {
      prefs.values.set(key, value);
      replacement = uninstallExtension(plugin.id);
    });
    native.install.mockResolvedValueOnce(result);

    await expect(installExtension(pinned, transport())).resolves.toEqual({ pendingRestart: true });
    await expect(replacement).resolves.toEqual({ pendingRestart: false });
    expect(prefs.values.has(SOURCE_PREF)).toBe(false);
    expect(prefs.clear).toHaveBeenCalledExactlyOnceWith(SOURCE_PREF);

    pending.resolve({ pendingRestart: true });
    await expect(older).resolves.toEqual({ pendingRestart: true });
    expect(prefs.clear).toHaveBeenCalledOnce();
  });

  it('leaves replacement provenance for the same ID intact when a pending uninstall completes', async () => {
    seed({ [plugin.id]: github });
    const pending = Promise.withResolvers<{ pendingRestart: boolean }>();
    native.uninstall.mockReturnValueOnce(pending.promise);
    const removing = uninstallExtension(plugin.id);

    const replacement = seed({ [plugin.id]: direct });
    pending.resolve({ pendingRestart: false });
    await removing;

    expect(prefs.values.get(SOURCE_PREF)).toBe(replacement);
    expect(prefs.clear).not.toHaveBeenCalled();
  });

  it('does not clear a saved source when native uninstall rejects', async () => {
    const previous = seed({ [plugin.id]: github });
    const failure = new Error('Host rejected uninstall');
    native.uninstall.mockRejectedValueOnce(failure);
    await expect(uninstallExtension(plugin.id)).rejects.toBe(failure);
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
    expect(prefs.clear).not.toHaveBeenCalled();
  });

  it('does not silently overwrite an unknown profile schema after native success', async () => {
    const previous = seed({ [plugin.id]: github }, 2);
    const ctx = transport();
    const [candidate] = await resolveExtensionCandidates(directURL, ctx.signal);
    native.install.mockResolvedValueOnce(result);

    await expect(installExtension(candidate, ctx)).rejects.toBeInstanceOf(
      ExtensionSourceWriteError,
    );
    expect(prefs.set).not.toHaveBeenCalled();
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
  });

  it('does not claim a newly empty slot when its captured store was unreadable', async () => {
    seed({ [plugin.id]: github }, 2);
    const receipt = Promise.withResolvers<typeof result>();
    native.install.mockReturnValueOnce(receipt.promise);
    const installing = installExtension(pinned, transport());
    prefs.values.delete(SOURCE_PREF);
    receipt.resolve(result);

    await expect(installing).rejects.toMatchObject({
      name: 'ExtensionSourceWriteError',
      pendingRestart: true,
    });
    expect(prefs.values.has(SOURCE_PREF)).toBe(false);
    expect(prefs.set).not.toHaveBeenCalled();
  });
});

describe('extension update precedence', () => {
  it('uses a native success without replacing the stored publisher or asset', async () => {
    const previous = seed({ [plugin.id]: github });
    native.update.mockImplementationOnce(async (options) => {
      expect(options).toEqual(
        expect.objectContaining({ id: plugin.id, reportMissingSource: true, requireHTTPS: true }),
      );
      expect(options.isCurrent?.()).toBe(true);
      return result;
    });

    await expect(updateExtension(plugin, transport())).resolves.toEqual({ pendingRestart: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(native.install).not.toHaveBeenCalled();
    expect(prefs.set).not.toHaveBeenCalled();
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
  });

  it('never falls back for no native update, cancellation, or a native error', async () => {
    seed({ [plugin.id]: github });
    const failure = new MainToolkit.MainPluginError('network', 'Provider diagnostic');
    native.update
      .mockResolvedValueOnce('no-update')
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(failure);

    await expect(updateExtension(plugin, transport())).resolves.toBe('current');
    await expect(updateExtension(plugin, transport())).resolves.toBeNull();
    await expect(updateExtension(plugin, transport())).rejects.toBe(failure);
    expect(extensionErrorText(failure, true)).toContain('无法下载扩展或检查更新');
    expect(fetch).not.toHaveBeenCalled();
    expect(native.install).not.toHaveBeenCalled();
  });

  it('skips when native has no address and provenance is direct or absent, not inferred from a homepage', async () => {
    seed({ [plugin.id]: direct });
    native.update.mockResolvedValue('no-source');
    await expect(updateExtension(plugin, transport())).resolves.toBe('skipped');
    native.uninstall.mockResolvedValueOnce({ pendingRestart: false });
    await uninstallExtension(plugin.id);
    const withHomepage = { ...plugin, homepageURL: 'https://github.com/owner/sample' };
    await expect(updateExtension(withHomepage, transport())).resolves.toBe('skipped');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the positively matched stored asset after native reports no update address', async () => {
    seed({ [plugin.id]: github });
    native.update.mockResolvedValueOnce('no-source');
    fetch.mockResolvedValueOnce(release(['other.xpi', assetName]));
    native.install.mockResolvedValueOnce(result);

    await expect(updateExtension(plugin, transport())).resolves.toEqual({ pendingRestart: true });
    expect(native.install).toHaveBeenCalledExactlyOnceWith(
      `${hostURL}/${assetName}`,
      expect.objectContaining({ id: plugin.id, upgrade: true, hash: digest }),
    );
    expect(prefs.set).toHaveBeenCalledExactlyOnceWith(
      SOURCE_PREF,
      JSON.stringify({ version: 1, sources: { [plugin.id]: github } }),
    );
  });

  it('records a single renamed asset only when the native upgrade succeeds', async () => {
    const previous = seed({ [plugin.id]: github });
    native.update.mockResolvedValue('no-source');
    fetch
      .mockResolvedValueOnce(release(['renamed.xpi']))
      .mockResolvedValueOnce(release(['renamed.xpi']));
    native.install.mockResolvedValueOnce(null).mockResolvedValueOnce(result);

    await expect(updateExtension(plugin, transport())).resolves.toBeNull();
    expect(prefs.values.get(SOURCE_PREF)).toBe(previous);
    await expect(updateExtension(plugin, transport())).resolves.toEqual({ pendingRestart: true });
    expect(prefs.values.get(SOURCE_PREF)).toBe(
      JSON.stringify({
        version: 1,
        sources: { [plugin.id]: { ...github, assetName: 'renamed.xpi' } },
      }),
    );
  });

  it('does not substitute an ambiguous asset or install a release that is not newer', async () => {
    seed({ [plugin.id]: github });
    native.update.mockResolvedValue('no-source');
    fetch
      .mockResolvedValueOnce(release(['other.xpi', 'alternative.xpi']))
      .mockResolvedValueOnce(release([assetName], plugin.version))
      .mockResolvedValueOnce(release([assetName], '1.9.0'));

    await expect(updateExtension(plugin, transport())).rejects.toMatchObject({
      code: 'ambiguous-asset',
    });
    await expect(updateExtension(plugin, transport())).resolves.toBe('current');
    await expect(updateExtension(plugin, transport())).resolves.toBe('current');
    expect(native.install).not.toHaveBeenCalled();
    expect(prefs.set).not.toHaveBeenCalled();
  });

  it('does not start a native upgrade when cancellation wins during metadata resolution', async () => {
    seed({ [plugin.id]: github });
    native.update.mockResolvedValueOnce('no-source');
    const controller = new AbortController();
    fetch.mockImplementationOnce(async () => {
      controller.abort();
      return release([assetName]);
    });

    await expect(updateExtension(plugin, transport(controller.signal))).resolves.toBeNull();
    expect(native.install).not.toHaveBeenCalled();
    expect(prefs.set).not.toHaveBeenCalled();
  });

  it('does not start an upgrade from a saved publisher replaced during release lookup', async () => {
    seed({ [plugin.id]: github });
    native.update.mockResolvedValueOnce('no-source');
    const started = Promise.withResolvers<void>();
    const metadata = Promise.withResolvers<Response>();
    fetch.mockImplementationOnce(() => {
      started.resolve();
      return metadata.promise;
    });
    const updating = updateExtension(plugin, transport());
    await started.promise;
    const replacement = seed({ [plugin.id]: { ...github, owner: 'replacement' } });
    metadata.resolve(release([assetName]));

    await expect(updating).resolves.toBeNull();
    expect(native.install).not.toHaveBeenCalled();
    expect(prefs.values.get(SOURCE_PREF)).toBe(replacement);
  });

  it('vetoes a downloaded fallback when its provenance is replaced before native approval', async () => {
    seed({ [plugin.id]: github });
    native.update.mockResolvedValueOnce('no-source');
    fetch.mockResolvedValueOnce(release([assetName]));
    native.install.mockImplementationOnce(async (_source, options) => {
      seed({ [plugin.id]: direct });
      return options.confirm?.({ name: 'Example', source: directURL, version: latestVersion })
        ? result
        : null;
    });

    await expect(updateExtension(plugin, transport())).resolves.toBeNull();
    expect(prefs.set).not.toHaveBeenCalled();
    expect(prefs.values.get(SOURCE_PREF)).toBe(
      JSON.stringify({ version: 1, sources: { [plugin.id]: direct } }),
    );
  });

  it('reports an admitted fallback upgrade without replacing provenance saved during native commit', async () => {
    seed({ [plugin.id]: github });
    native.update.mockResolvedValueOnce('no-source');
    fetch.mockResolvedValueOnce(release(['renamed.xpi']));
    native.install.mockImplementationOnce(async (source, options) => {
      expect(options.confirm?.({ name: 'Example', source, version: latestVersion })).toBe(true);
      seed({ [plugin.id]: direct });
      return result;
    });

    await expect(updateExtension(plugin, transport())).resolves.toEqual({ pendingRestart: true });
    expect(prefs.set).not.toHaveBeenCalled();
    expect(prefs.values.get(SOURCE_PREF)).toBe(
      JSON.stringify({ version: 1, sources: { [plugin.id]: direct } }),
    );
  });
});
