import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURATED_EXTENSIONS,
  resolveCuratedExtension,
  resolveExtensionCandidates,
} from '../../src/modules/extensions/sources';

const endpoint = 'https://api.github.com/repos/owner/sample/releases/latest';
const download = 'https://github.com/Owner/Sample/releases/download/v2.3.0';
const digest = `sha256:${'AB'.repeat(32)}`;

function asset(name: string, url = `${download}/${encodeURIComponent(name)}`) {
  return { name, state: 'uploaded', browser_download_url: url, digest: null };
}

function release(assets: readonly unknown[]) {
  return Response.json({ tag_name: 'v2.3.0', draft: false, prerelease: false, assets });
}

function resolve(input: string, signal = new AbortController().signal) {
  return resolveExtensionCandidates(input, signal);
}

const waitForAbort: typeof fetch = (_url, init) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  const signal = init?.signal;
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  return promise;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('extension source resolution', () => {
  it.each([
    ' Owner/Sample ',
    'https://github.com/Owner/Sample/',
    'https://github.com/owner/sample/releases',
    'https://github.com/owner/sample/releases/latest',
    'https://github.com/owner/sample/releases/tag/old-channel%2Ftest.xpi',
  ])('uses only the repository identity from %s', async (input) => {
    const fetch = vi.fn(async () => release([asset('extension.xpi')]));
    vi.stubGlobal('fetch', fetch);

    await expect(resolve(input)).resolves.toEqual([
      {
        source: { kind: 'github', owner: 'owner', repo: 'sample', assetName: 'extension.xpi' },
        url: `${download}/extension.xpi`,
        name: 'extension.xpi',
        version: '2.3.0',
      },
    ]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      endpoint,
      expect.objectContaining({
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/vnd.github+json' },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([
    ['https://example.org/download/Reader%20Tools.XPI?token=local-only', 'Reader Tools.XPI'],
    [`${download}/extension.xpi`, 'extension.xpi'],
    ['https://github.com/owner/sample/releases/latest/download/extension.xpi', 'extension.xpi'],
  ])('treats %s as a direct package without a GitHub lookup', async (url, name) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await expect(resolve(url)).resolves.toEqual([{ source: { kind: 'xpi', url }, url, name }]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    'http://example.org/extension.xpi',
    'javascript:example.org/extension.xpi',
    'https://user:password@example.org/extension.xpi',
    'https://@example.org/extension.xpi',
    'https://example.org/extension.xpi#',
    'https://example.org/extension.xpi#download',
    'https://example.org/download?file=extension.xpi',
    'https://example.org/path%2Fextension.xpi',
    'https://github.com/owner/sample/releases/expanded_assets/extension.xpi',
    'https://github.com/owner/sample/blob/main/extension.xpi',
    'https://github.com/owner/sample%2Freleases',
    'https://github.com/owner%0A/sample',
    'owner/sample?path=/releases/latest',
  ])('rejects unsafe URLs and GitHub pages that are not release sources: %s', async (input) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await expect(resolve(input)).rejects.toMatchObject({ code: 'invalid-source' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns each usable XPI with its distinct filename and optional advertised checksum', async () => {
    vi.stubGlobal('fetch', async () =>
      release([
        { ...asset('stable.xpi'), digest },
        asset('Other Build.xpi'),
        asset('release-notes.txt'),
        { ...asset('unfinished.xpi'), state: 'open' },
        { ...asset('bad-digest.xpi'), digest: 'sha256:broken' },
        asset('wrong-tag.xpi', `${download.replace('v2.3.0', 'v3.0')}/wrong-tag.xpi`),
        asset('wrong-repo.xpi', `${download.replace('/Sample/', '/Other/')}/wrong-repo.xpi`),
      ]),
    );

    await expect(resolve('owner/sample')).resolves.toEqual([
      {
        source: { kind: 'github', owner: 'owner', repo: 'sample', assetName: 'stable.xpi' },
        url: `${download}/stable.xpi`,
        name: 'stable.xpi',
        version: '2.3.0',
        hash: digest.toLowerCase(),
      },
      {
        source: { kind: 'github', owner: 'owner', repo: 'sample', assetName: 'Other Build.xpi' },
        url: `${download}/Other%20Build.xpi`,
        name: 'Other Build.xpi',
        version: '2.3.0',
      },
    ]);
  });

  it.each<{ status: number; headers: HeadersInit; code: string }>([
    { status: 403, headers: { 'x-ratelimit-remaining': '0' }, code: 'release-rate-limit' },
    { status: 403, headers: { 'retry-after': '5' }, code: 'release-rate-limit' },
    { status: 429, headers: {}, code: 'release-rate-limit' },
    { status: 404, headers: {}, code: 'release-missing' },
    { status: 403, headers: {}, code: 'release-network' },
  ])('reports $code for HTTP $status with $headers', async ({ status, headers, code }) => {
    vi.stubGlobal('fetch', async () => new Response(null, { status, headers }));
    await expect(resolve('owner/sample')).rejects.toMatchObject({ code });
  });

  it('distinguishes missing XPI assets from invalid asset metadata', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(release([asset('notes.txt')]))
      .mockResolvedValueOnce(release([asset('foreign.xpi', 'https://example.org/foreign.xpi')]));
    vi.stubGlobal('fetch', fetch);

    await expect(resolve('owner/sample')).rejects.toMatchObject({ code: 'release-assets' });
    await expect(resolve('owner/sample')).rejects.toMatchObject({ code: 'release-response' });
  });

  it('propagates the caller’s abort reason during a request', async () => {
    vi.stubGlobal('fetch', waitForAbort);
    const controller = new AbortController();
    const resolved = resolve('owner/sample', controller.signal);
    const reason = new Error('caller cancelled');
    controller.abort(reason);
    await expect(resolved).rejects.toBe(reason);
  });

  it.each([false, true])(
    'keeps cancellation authoritative when the retired response body settles (throws: %s)',
    async (bodyThrows) => {
      const reference = new AbortController();
      const reason = new Error('Initiating panel retired');
      const bodyReading = Promise.withResolvers<void>();
      const response = release([asset('plugin.xpi')]);
      const payload = await response.clone().json();
      const body = Promise.withResolvers<typeof payload>();
      vi.spyOn(response, 'json').mockImplementation(() => {
        bodyReading.resolve();
        return body.promise;
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

      const resolving = resolve('owner/sample', reference.signal);
      await bodyReading.promise;
      reference.abort(reason);
      if (bodyThrows) body.reject(new Error('Host body read failed'));
      else body.resolve(payload);

      await expect(resolving).rejects.toBe(reason);
    },
  );

  it('bounds the request time even without caller cancellation', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', waitForAbort);

    const rejected = expect(resolve('owner/sample')).rejects.toMatchObject({
      code: 'release-timeout',
    });
    await vi.advanceTimersByTimeAsync(15_001);
    await rejected;
  });

  describe('curated GitHub releases', () => {
    const repo = 'zhongyangchuwu/Zotero-Refs';
    const releases = `https://api.github.com/repos/${repo.toLowerCase()}/releases`;
    const refs = CURATED_EXTENSIONS.find(({ label }) => label === 'Zotero Refs')!;
    const signal = new AbortController().signal;
    const published = (version: string, day: number, names = [`zotero-refs-${version}.xpi`]) => ({
      tag_name: `v${version}`,
      published_at: `2026-12-${day}T00:00:00Z`,
      draft: false,
      prerelease: version.includes('-'),
      assets: names.map((name) => ({
        ...asset(name, `https://github.com/${repo}/releases/download/v${version}/${name}`),
        digest,
      })),
    });
    const beta = published('0.1.0-beta.1', 21);
    const stable = published('0.1.0', 22);
    const newer = published('0.2.0-beta.1', 23);
    const draft = { ...published('0.3.0-beta.1', 24), draft: true };

    it('finds Refs on its first pre-release after /latest returns 404 and ignores drafts', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(Response.json([draft, beta]));
      vi.stubGlobal('fetch', fetch);
      await expect(resolveCuratedExtension(refs, signal)).resolves.toMatchObject({
        name: 'zotero-refs-0.1.0-beta.1.xpi',
        expectedID: 'zotero-refs@zhongyangchuwu.github.io',
        expectedVersion: '0.1.0-beta.1',
        hash: digest.toLowerCase(),
        url: beta.assets[0].browser_download_url,
      });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${releases}/latest`,
        `${releases}?per_page=100`,
      ]);
    });

    it('prefers Stable even after a stale 404, but opts in to the latest published Beta', async () => {
      const list = [draft, beta, newer, stable];
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json(stable))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(Response.json(list))
        .mockResolvedValueOnce(Response.json(list));
      vi.stubGlobal('fetch', fetch);
      await expect(resolveCuratedExtension(refs, signal)).resolves.toMatchObject({
        name: 'zotero-refs-0.1.0.xpi',
      });
      await expect(resolve(repo)).resolves.toMatchObject([{ expectedVersion: '0.1.0' }]);
      await expect(resolveExtensionCandidates(repo, signal, true)).resolves.toMatchObject([
        { expectedVersion: '0.2.0-beta.1', expectedID: refs.expectedID },
      ]);
    });

    it('keeps a Beta client on the Beta feed when the newest release is stable', async () => {
      const channels = published('0.1.0', 22, [
        'zotero-refs.xpi',
        'zotero-refs-0.1.0.xpi',
        'zotero-refs-0.1.0-beta-channel.xpi',
      ]);
      vi.stubGlobal('fetch', async () => Response.json([beta, channels]));
      await expect(resolveCuratedExtension(refs, signal, true)).resolves.toMatchObject({
        name: 'zotero-refs-0.1.0-beta-channel.xpi',
        expectedVersion: '0.1.0',
      });
    });

    it.each([
      ['zotero-refs.xpi'],
      ['zotero-refs-0.1.0-beta.2.xpi'],
      ['zotero-bases-0.1.0-beta.1.xpi'],
    ])('does not substitute %s for the exact tagged Refs Beta package', async (name) => {
      vi.stubGlobal('fetch', async () => Response.json([published('0.1.0-beta.1', 21, [name])]));
      await expect(resolveCuratedExtension(refs, signal, true)).rejects.toMatchObject({
        code: 'release-assets',
      });
    });

    it('rejects a list with no published release and never retries a rate limit as a 404', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json([draft, { ...beta, published_at: null }]))
        .mockResolvedValueOnce(new Response(null, { status: 429 }));
      vi.stubGlobal('fetch', fetch);
      await expect(resolveCuratedExtension(refs, signal, true)).rejects.toMatchObject({
        code: 'release-missing',
      });
      await expect(resolve(repo)).rejects.toMatchObject({ code: 'release-rate-limit' });
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('pins the versioned Bases Beta instead of a stable alias or unrelated asset', async () => {
      const name = 'zotero-bases-0.7.0-beta.1.xpi';
      const root = 'https://github.com/zhongyangchuwu/Zotero-Bases/releases/download/v0.7.0-beta.1';
      vi.stubGlobal('fetch', async () =>
        Response.json([
          {
            ...beta,
            tag_name: 'v0.7.0-beta.1',
            assets: ['zotero-bases.xpi', name].map((file) => asset(file, `${root}/${file}`)),
          },
        ]),
      );
      const bases = CURATED_EXTENSIONS.find(({ label }) => label === 'Zotero Bases')!;
      await expect(resolveCuratedExtension(bases, signal, true)).resolves.toMatchObject({
        name,
        url: `${root}/${name}`,
        expectedID: 'zotero-bases@zhongyangchuwu.github.io',
        expectedVersion: '0.7.0-beta.1',
      });
    });
  });
});
