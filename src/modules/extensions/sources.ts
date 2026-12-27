import {
  createExtensionAbortController,
  fetchExtensionRelease,
  parseExtensionURL,
  readProfileExtensionSources,
  scheduleExtensionTimeout,
  writeProfileExtensionSources,
} from '../../platform/extension-sources';

export type ExtensionSource =
  | {
      readonly kind: 'github';
      readonly owner: string;
      readonly repo: string;
      readonly assetName?: string;
    }
  | {
      readonly kind: 'xpi';
      readonly url: string;
      readonly hash?: string;
      readonly expectedVersion?: string;
    };

type GitHubSource = Extract<ExtensionSource, { kind: 'github' }>;

export interface ExtensionCandidate {
  readonly source: ExtensionSource;
  readonly url: string;
  readonly name: string;
  readonly version?: string;
  readonly hash?: string;
  readonly expectedID?: string;
  readonly expectedVersion?: string;
}

export type VersionedExtensionCandidate = ExtensionCandidate & { readonly version: string };

interface CuratedExtension {
  readonly label: string;
  readonly description: readonly [english: string, chinese: string];
  readonly source: GitHubSource;
  readonly expectedID: string;
}

export const CURATED_EXTENSIONS: readonly CuratedExtension[] = [
  {
    label: 'Zotero Bases',
    description: [
      'Standalone literature tables with saved views, plain-text properties, and grouping',
      '独立多视图文献表格、纯文本自定义属性与按列分组',
    ],
    source: {
      kind: 'github',
      owner: 'zhongyangchuwu',
      repo: 'zotero-bases',
    },
    expectedID: 'zotero-bases@zhongyangchuwu.github.io',
  },
  {
    label: 'Zotero Refs',
    description: [
      'Offline bibliography and citation navigation in the PDF reader',
      '离线查看 PDF 参考文献，在正文与引文之间跳转',
    ],
    source: { kind: 'github', owner: 'zhongyangchuwu', repo: 'zotero-refs' },
    expectedID: 'zotero-refs@zhongyangchuwu.github.io',
  },
];

export class ExtensionSourceError extends Error {
  constructor(
    readonly code:
      | 'invalid-source'
      | 'release-rate-limit'
      | 'release-missing'
      | 'release-assets'
      | 'release-response'
      | 'release-network'
      | 'release-timeout'
      | 'release-version'
      | 'ambiguous-asset'
      | 'source-read',
  ) {
    super(code);
    this.name = 'ExtensionSourceError';
  }
}

const GITHUB_ORIGIN = 'https://github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const SOURCE_VERSION = 1;
const MAX_SOURCE_STORE_LENGTH = 2 * 1024 * 1024;
const MAX_STORED_SOURCES = 4096;
const SHA256 = /^sha256:[a-f0-9]{64}$/i;

export function safeExtensionHTTPSURL(raw: string): URL | undefined {
  const authority = /^https:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!authority || authority.includes('@') || raw.includes('#') || raw.includes('\\')) return;
  for (let index = 0; index < raw.length; ++index) {
    const character = raw.charCodeAt(index);
    if (character < 32 || character === 127) return;
  }
  try {
    const url = parseExtensionURL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch {
    // Not an absolute HTTPS URL.
  }
  return undefined;
}

function githubExtensionSource(owner: string, repo: string): GitHubSource | undefined {
  if (!owner || /[^a-z\d-]/i.test(owner) || owner.startsWith('-') || owner.endsWith('-')) return;
  if (!repo || /[^a-z\d_.-]/i.test(repo) || repo === '.' || repo === '..') return;
  return { kind: 'github', owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}

function isExtensionAssetName(name: string): boolean {
  return name.toLowerCase().endsWith('.xpi') && !name.includes('/') && !name.includes('\\');
}

function directAssetName(url: URL): string | undefined {
  const name = decodedSegments(url.pathname.slice(url.pathname.lastIndexOf('/') + 1))?.[0];
  return name && isExtensionAssetName(name) ? name : undefined;
}

function isSHA256(value: unknown): value is string {
  return typeof value === 'string' && value.length === 71 && SHA256.test(value);
}

function parseStoredSource(value: unknown): ExtensionSource {
  if (value && typeof value === 'object' && 'kind' in value) {
    if (value.kind === 'github' && 'owner' in value && 'repo' in value) {
      const { owner, repo } = value;
      const assetName = 'assetName' in value ? value.assetName : undefined;
      if (typeof owner === 'string' && typeof repo === 'string') {
        const source = githubExtensionSource(owner, repo);
        if (source && assetName === undefined) return source;
        if (source && typeof assetName === 'string' && isExtensionAssetName(assetName))
          return { ...source, assetName };
      }
    } else if (value.kind === 'xpi' && 'url' in value && typeof value.url === 'string') {
      const url = safeExtensionHTTPSURL(value.url);
      const hash = 'hash' in value ? value.hash : undefined;
      const expectedVersion = 'expectedVersion' in value ? value.expectedVersion : undefined;
      if (
        url &&
        directAssetName(url) &&
        (hash === undefined || isSHA256(hash)) &&
        (expectedVersion === undefined || (typeof expectedVersion === 'string' && expectedVersion))
      ) {
        return { kind: 'xpi', url: url.href, hash, expectedVersion };
      }
    }
  }
  throw new ExtensionSourceError('source-read');
}

function parseSources(raw: string | null): Map<string, ExtensionSource> {
  try {
    if (raw === null) return new Map();
    if (raw.length > MAX_SOURCE_STORE_LENGTH) throw new ExtensionSourceError('source-read');
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === 'object' &&
      'version' in value &&
      value.version === SOURCE_VERSION &&
      'sources' in value &&
      value.sources &&
      typeof value.sources === 'object' &&
      !Array.isArray(value.sources)
    ) {
      const sources = new Map<string, ExtensionSource>();
      const entries = Object.entries(value.sources);
      if (entries.length > MAX_STORED_SOURCES) throw new ExtensionSourceError('source-read');
      for (const [id, source] of entries) sources.set(id, parseStoredSource(source));
      return sources;
    }
  } catch {
    // Preserve an unreadable or future-version preference rather than overwriting it.
  }
  throw new ExtensionSourceError('source-read');
}

function readSourceStore(): string | null {
  try {
    return readProfileExtensionSources();
  } catch {
    throw new ExtensionSourceError('source-read');
  }
}

export function readExtensionSource(id: string): ExtensionSource | undefined {
  return parseSources(readSourceStore()).get(id);
}

function saveSources(sources: Map<string, ExtensionSource>): void {
  writeProfileExtensionSources(
    sources.size
      ? JSON.stringify({ version: SOURCE_VERSION, sources: Object.fromEntries(sources) })
      : null,
  );
}

export function sameExtensionSource(
  left: ExtensionSource | undefined,
  right: ExtensionSource | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.kind === 'github'
    ? right.kind === 'github' &&
        left.owner === right.owner &&
        left.repo === right.repo &&
        left.assetName === right.assetName
    : right.kind === 'xpi' &&
        left.url === right.url &&
        left.hash === right.hash &&
        left.expectedVersion === right.expectedVersion;
}

type SourceMutation = (id: string, source?: ExtensionSource) => boolean;
type SourceGuard = (
  id: string,
  raw: string | null,
  current: ExtensionSource | undefined,
) => boolean;

function mutateSource(
  id: string,
  source: ExtensionSource | undefined,
  canChange?: SourceGuard,
): boolean {
  const raw = readSourceStore();
  const sources = parseSources(raw);
  if (canChange && !canChange(id, raw, sources.get(id))) return false;
  if (source) sources.set(id, parseStoredSource(source));
  else if (!sources.delete(id)) return false;
  saveSources(sources);
  return true;
}

export function writeExtensionSource(id: string, source: ExtensionSource): void {
  mutateSource(id, source);
}

// Install IDs may be unknown until the native manifest is read. Snapshot the
// preference cheaply, then compare only the affected ID if anyone changed it.
export function captureExtensionSourceChange(previous?: ExtensionSource): SourceMutation {
  if (previous) {
    const stillCurrent: SourceGuard = (_id, _raw, current) =>
      sameExtensionSource(previous, current);
    return (id, source) => mutateSource(id, source, stillCurrent);
  }
  try {
    const expected = readSourceStore();
    return (id, source) =>
      mutateSource(id, source, (key, raw, current) => {
        if (raw === expected) return true;
        const prior = parseSources(expected).get(key);
        // A fresh install can claim a slot vacated by an intervening uninstall.
        return (!!source && !current) || sameExtensionSource(prior, current);
      });
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

function decodedSegments(path: string): string[] | undefined {
  try {
    const segments = path.split('/').map((segment) => decodeURIComponent(segment));
    if (segments.every((segment) => segment && segment !== '.' && segment !== '..'))
      return segments;
  } catch {
    // An invalid escape cannot name a repository, tag or asset.
  }
  return undefined;
}

function githubPageSource(segments: string[]): GitHubSource | undefined {
  const [owner, repo, area, page] = segments;
  const length = segments.length;
  if (
    owner &&
    repo &&
    (length === 2 ||
      (area === 'releases' &&
        (length === 3 || (page === 'latest' && length === 4) || (page === 'tag' && length >= 5))))
  )
    return githubExtensionSource(owner, repo);
}

function parseExtensionInput(input: string): GitHubSource | ExtensionCandidate {
  const raw = input.trim();
  const shorthand = /^([^/]+)\/([^/]+)\/?$/.exec(raw);
  if (shorthand) {
    const source = githubExtensionSource(shorthand[1], shorthand[2]);
    if (source) return source;
  }
  const url = safeExtensionHTTPSURL(raw);
  if (url) {
    if (url.origin === GITHUB_ORIGIN) {
      const segments = decodedSegments(url.pathname.slice(1).replace(/\/$/, ''));
      if (!segments) throw new ExtensionSourceError('invalid-source');
      const source = githubPageSource(segments);
      if (source) return source;
      const [, , area, page, action] = segments;
      if (
        area === 'blob' ||
        (area === 'releases' &&
          !(
            (page === 'download' && segments.length >= 6) ||
            (page === 'latest' && action === 'download' && segments.length === 6)
          ))
      ) {
        throw new ExtensionSourceError('invalid-source');
      }
    }
    const name = directAssetName(url);
    if (name) return { source: { kind: 'xpi', url: url.href }, url: url.href, name };
  }
  throw new ExtensionSourceError('invalid-source');
}

function parseRelease(payload: unknown, source: GitHubSource, fromList: boolean) {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('tag_name' in payload) ||
    typeof payload.tag_name !== 'string' ||
    !('assets' in payload) ||
    !Array.isArray(payload.assets)
  ) {
    throw new ExtensionSourceError('release-response');
  }
  if (
    ('draft' in payload && payload.draft === true) ||
    (!fromList && 'prerelease' in payload && payload.prerelease === true)
  ) {
    throw new ExtensionSourceError('release-missing');
  }
  const tag = payload.tag_name;
  const unprefixed = tag.replace(/^v(?=\d)/i, '');
  const version = /^\d[0-9a-z.+_-]*$/i.test(unprefixed) ? unprefixed : undefined;
  const candidates: ExtensionCandidate[] = [];
  let invalidAsset = false;
  for (const asset of payload.assets as unknown[]) {
    if (
      !asset ||
      typeof asset !== 'object' ||
      !('name' in asset) ||
      typeof asset.name !== 'string' ||
      !asset.name.toLowerCase().endsWith('.xpi') ||
      !('state' in asset) ||
      asset.state !== 'uploaded'
    ) {
      continue;
    }
    const name = asset.name;
    const url =
      'browser_download_url' in asset && typeof asset.browser_download_url === 'string'
        ? safeExtensionHTTPSURL(asset.browser_download_url)
        : undefined;
    const segments = url && decodedSegments(url.pathname.slice(1));
    const hash = 'digest' in asset ? asset.digest : undefined;
    if (
      !isExtensionAssetName(name) ||
      !url ||
      url.origin !== GITHUB_ORIGIN ||
      url.href.includes('?') ||
      !segments ||
      segments.length < 6 ||
      segments[0].toLowerCase() !== source.owner ||
      segments[1].toLowerCase() !== source.repo ||
      segments[2] !== 'releases' ||
      segments[3] !== 'download' ||
      segments.slice(4, -1).join('/') !== tag ||
      segments.at(-1) !== name ||
      (hash != null && !isSHA256(hash))
    ) {
      invalidAsset = true;
      continue;
    }
    candidates.push({
      source: { kind: 'github', owner: source.owner, repo: source.repo, assetName: name },
      url: url.href,
      name,
      version,
      hash: typeof hash === 'string' ? hash.toLowerCase() : undefined,
    });
  }
  if (!candidates.length) {
    throw new ExtensionSourceError(invalidAsset ? 'release-response' : 'release-assets');
  }
  return { candidates, prerelease: 'prerelease' in payload && payload.prerelease === true };
}

function selectPublishedRelease(payload: unknown, includePrereleases: boolean): unknown {
  if (!Array.isArray(payload)) throw new ExtensionSourceError('release-response');
  let selected: unknown;
  let latest = -Infinity;
  let stable = false;
  for (const release of payload as unknown[]) {
    if (
      !release ||
      typeof release !== 'object' ||
      !('draft' in release) ||
      release.draft !== false ||
      !('prerelease' in release) ||
      typeof release.prerelease !== 'boolean' ||
      !('published_at' in release) ||
      typeof release.published_at !== 'string'
    )
      continue;
    const published = Date.parse(release.published_at);
    if (!Number.isFinite(published)) continue;
    // A cached /latest 404 can coexist with a newly published stable release.
    if (!includePrereleases && !release.prerelease && !stable) {
      stable = true;
      latest = -Infinity;
    }
    if ((stable && release.prerelease) || published <= latest) continue;
    selected = release;
    latest = published;
  }
  if (!selected) throw new ExtensionSourceError('release-missing');
  return selected;
}

async function requestRelease(endpoint: string, signal: AbortSignal): Promise<Response> {
  const response = await fetchExtensionRelease(endpoint, {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/vnd.github+json' },
    signal,
  });
  signal.throwIfAborted();
  if (
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' ||
        response.headers.has('retry-after')))
  ) {
    throw new ExtensionSourceError('release-rate-limit');
  }
  return response;
}

async function latestGitHubRelease(
  source: GitHubSource,
  signal: AbortSignal,
  includePrereleases: boolean,
) {
  signal.throwIfAborted();
  const controller = createExtensionAbortController();
  const abort = (): void => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const clearTimeout = scheduleExtensionTimeout(
    () => controller.abort(new ExtensionSourceError('release-timeout')),
    GITHUB_TIMEOUT_MS,
  );
  try {
    const endpoint = `https://api.github.com/repos/${source.owner}/${source.repo}/releases`;
    const stable = includePrereleases
      ? undefined
      : await requestRelease(`${endpoint}/latest`, controller.signal);
    const fromList = !stable || stable.status === 404;
    const response = fromList
      ? await requestRelease(`${endpoint}?per_page=100`, controller.signal)
      : stable;
    if (response.status === 404) throw new ExtensionSourceError('release-missing');
    if (!response.ok) throw new ExtensionSourceError('release-network');
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new ExtensionSourceError('release-response');
    }
    controller.signal.throwIfAborted();
    if (fromList) payload = selectPublishedRelease(payload, includePrereleases);
    return parseRelease(payload, source, fromList);
  } catch (error) {
    controller.signal.throwIfAborted();
    if (error instanceof ExtensionSourceError) throw error;
    throw new ExtensionSourceError('release-network');
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout();
  }
}

function curatedSource(source: GitHubSource): CuratedExtension | undefined {
  return CURATED_EXTENSIONS.find(
    (entry) => entry.source.owner === source.owner && entry.source.repo === source.repo,
  );
}

export async function resolveExtensionCandidates(
  input: string,
  signal: AbortSignal,
  includePrereleases = false,
): Promise<readonly ExtensionCandidate[]> {
  signal.throwIfAborted();
  const parsed = parseExtensionInput(input);
  if (!('kind' in parsed)) return [parsed];
  const entry = curatedSource(parsed);
  if (entry) return [await resolveCuratedExtension(entry, signal, includePrereleases)];
  return (await latestGitHubRelease(parsed, signal, includePrereleases)).candidates;
}

function requireComparableVersion(
  candidate: ExtensionCandidate,
): asserts candidate is VersionedExtensionCandidate {
  if (!candidate.version) throw new ExtensionSourceError('release-version');
}

/** An update from a non-curated repository may follow a sole renamed asset. */
export async function resolveGitHubExtension(
  source: GitHubSource,
  signal: AbortSignal,
  includePrereleases = false,
): Promise<VersionedExtensionCandidate> {
  const entry = curatedSource(source);
  if (entry) return resolveCuratedExtension(entry, signal, includePrereleases);
  const { candidates } = await latestGitHubRelease(source, signal, includePrereleases);
  let candidate: ExtensionCandidate | undefined;
  if (candidates.length === 1) {
    candidate = candidates[0];
  } else {
    for (const asset of candidates) {
      if (asset.name !== source.assetName) continue;
      if (candidate) throw new ExtensionSourceError('ambiguous-asset');
      candidate = asset;
    }
  }
  if (!candidate) throw new ExtensionSourceError('ambiguous-asset');
  requireComparableVersion(candidate);
  return candidate;
}

export async function resolveCuratedExtension(
  entry: CuratedExtension,
  signal: AbortSignal,
  includePrereleases = false,
): Promise<VersionedExtensionCandidate> {
  const { candidates, prerelease } = await latestGitHubRelease(
    entry.source,
    signal,
    includePrereleases,
  );
  const { version } = candidates[0];
  if (!version) throw new ExtensionSourceError('release-version');
  const name = `${entry.source.repo}-${version}`;
  const names = [`${name}.xpi`];
  if (!prerelease) {
    if (includePrereleases) names.unshift(`${name}-beta-channel.xpi`);
    // Older stable releases of Bases only published this alias.
    names.push(`${entry.source.repo}.xpi`);
  }
  for (const expected of names) {
    let match: ExtensionCandidate | undefined;
    for (const candidate of candidates) {
      if (candidate.name !== expected) continue;
      if (match) throw new ExtensionSourceError('ambiguous-asset');
      match = candidate;
    }
    if (match) return { ...match, version, expectedID: entry.expectedID, expectedVersion: version };
  }
  throw new ExtensionSourceError('release-assets');
}
