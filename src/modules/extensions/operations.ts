import {
  MainPluginError,
  compareMainPluginVersions,
  installMainPlugin,
  updateMainPlugin,
  type MainPluginErrorCode,
} from '../../toolkit/main';
import { uninstallPlugin } from './host';
import {
  ExtensionSourceError,
  captureExtensionSourceChange,
  readExtensionSource,
  resolveGitHubExtension,
  safeExtensionHTTPSURL,
  sameExtensionSource,
  type ExtensionCandidate,
  type ExtensionSource,
  type VersionedExtensionCandidate,
} from './sources';

export type ExtensionTransport = {
  readonly isCurrent: () => boolean;
  readonly signal: AbortSignal;
  readonly progress: (current: number, total: number) => void;
  readonly registerCancel: (cancel: (() => void) | null) => void;
};

interface ExtensionMutation {
  readonly pendingRestart: boolean;
}

export class ExtensionSourceWriteError extends Error {
  constructor(
    readonly pendingRestart: boolean,
    readonly change: 'install' | 'uninstall' = 'install',
  ) {
    super(
      change === 'uninstall' ? 'Extension source removal failed' : 'Extension source save failed',
    );
    this.name = 'ExtensionSourceWriteError';
  }
}

// Only in-flight uninstalls need an ownership record. A newer install of the
// same ID takes over its provenance even if the older native uninstall settles late.
type SourceRemovals = Set<(id: string) => boolean>;
const sourceRemovals = new Map<string, SourceRemovals>();

function pruneSourceRemovals(id: string, removals: SourceRemovals): void {
  if (!removals.size && sourceRemovals.get(id) === removals) sourceRemovals.delete(id);
}

function isCurrent(transport: ExtensionTransport): boolean {
  return !transport.signal.aborted && transport.isCurrent();
}

function nativeOptions(transport: ExtensionTransport) {
  return {
    requireHTTPS: true as const,
    parseHTTPSURL: safeExtensionHTTPSURL,
    isCurrent: () => isCurrent(transport),
    progress: transport.progress,
    registerCancel: transport.registerCancel,
  };
}

type SavedUpgrade = {
  readonly id: string;
  readonly previous: ExtensionSource;
  readonly confirm: () => boolean;
};

async function installCandidate(
  candidate: ExtensionCandidate,
  transport: ExtensionTransport,
  upgrade?: SavedUpgrade,
): Promise<ExtensionMutation | null> {
  if (!isCurrent(transport)) return null;
  const persist = captureExtensionSourceChange(upgrade?.previous);
  const result = await installMainPlugin(candidate.url, {
    ...nativeOptions(transport),
    expectedVersion: candidate.expectedVersion,
    confirm: upgrade?.confirm,
    id: upgrade?.id ?? candidate.expectedID,
    hash: candidate.hash,
    upgrade: upgrade ? true : undefined,
  });
  if (result === null) return null;
  const { id, pendingRestart } = result;
  // A native success can arrive after the UI closes. That does not undo the mutation.
  const removals = sourceRemovals.get(id);
  let older = removals?.size ?? 0;
  try {
    if (!persist(id, candidate.source)) older = 0;
  } catch {
    throw new ExtensionSourceWriteError(pendingRestart);
  } finally {
    if (removals && older) {
      // Preference observers can start an uninstall during the write. Set order
      // lets us retire the prior operations without invalidating the new one.
      for (const remove of removals) {
        removals.delete(remove);
        if (--older === 0) break;
      }
      pruneSourceRemovals(id, removals);
    }
  }
  return { pendingRestart };
}

export function installExtension(
  candidate: ExtensionCandidate,
  transport: ExtensionTransport,
): Promise<ExtensionMutation | null> {
  return installCandidate(candidate, transport);
}

export async function updateExtension(
  plugin: { id: string; version: string },
  transport: ExtensionTransport,
  includePrereleases = false,
): Promise<'current' | 'skipped' | ExtensionMutation | null> {
  if (!isCurrent(transport)) return null;
  const native = await updateMainPlugin({
    ...nativeOptions(transport),
    id: plugin.id,
    reportMissingSource: true,
  });
  if (native === null) return null;
  if (native === 'no-update') return 'current';
  if (native !== 'no-source') return { pendingRestart: native.pendingRestart };
  if (!isCurrent(transport)) return null;
  const source = readExtensionSource(plugin.id);
  if (source?.kind !== 'github') return 'skipped';
  const sourceIsCurrent = () => sameExtensionSource(source, readExtensionSource(plugin.id));
  let candidate: VersionedExtensionCandidate;
  try {
    candidate = await resolveGitHubExtension(source, transport.signal, includePrereleases);
    if (candidate.expectedID && candidate.expectedID !== plugin.id)
      throw new MainPluginError(
        'identity',
        'Stored repository does not match the installed plugin',
      );
  } catch (error) {
    if (!isCurrent(transport) || !sourceIsCurrent()) return null;
    throw error;
  }
  if (!isCurrent(transport) || !sourceIsCurrent()) return null;
  if (compareMainPluginVersions(candidate.version, plugin.version) <= 0) return 'current';
  return installCandidate(candidate, transport, {
    id: plugin.id,
    previous: source,
    confirm: sourceIsCurrent,
  });
}

export async function uninstallExtension(id: string): Promise<ExtensionMutation> {
  const clearSource = captureExtensionSourceChange();
  const removals: SourceRemovals = sourceRemovals.get(id) ?? new Set();
  removals.add(clearSource);
  sourceRemovals.set(id, removals);
  try {
    const result = await uninstallPlugin(id);
    if (removals.has(clearSource)) {
      try {
        clearSource(id);
      } catch {
        throw new ExtensionSourceWriteError(result.pendingRestart, 'uninstall');
      }
    }
    return result;
  } finally {
    removals.delete(clearSource);
    pruneSourceRemovals(id, removals);
  }
}

type LocalizedText = readonly [english: string, chinese: string];

const ERROR_TEXT: Record<MainPluginErrorCode | ExtensionSourceError['code'], LocalizedText> = {
  'invalid-source': [
    'Enter a GitHub owner/repo, a GitHub release link, or a direct HTTPS XPI link without credentials or a fragment.',
    '请输入 GitHub 的「所有者/仓库」、发布链接，或不含账号密码和片段的 HTTPS XPI 直链。',
  ],
  'release-rate-limit': [
    'GitHub rate limit reached. Try again later.',
    'GitHub 请求次数已达上限，请稍后重试。',
  ],
  'release-missing': [
    'GitHub has no public release for this repository.',
    '此 GitHub 仓库没有公开发布的版本。',
  ],
  'release-assets': [
    'The GitHub release has no matching XPI package.',
    '此 GitHub 版本没有匹配的 XPI 安装包。',
  ],
  'release-response': [
    'GitHub returned invalid release or XPI details.',
    'GitHub 返回的发布信息或 XPI 安装包信息无效。',
  ],
  'release-network': [
    'Could not fetch the latest release from GitHub.',
    '无法从 GitHub 获取最新版本。',
  ],
  'release-timeout': ['The GitHub release request timed out.', '获取 GitHub 版本的请求超时。'],
  'release-version': [
    'The latest release tag does not specify a comparable version.',
    '最新发布的标签未提供可比较的版本号。',
  ],
  'ambiguous-asset': [
    'The release has multiple XPI packages and none can be matched uniquely to the installed source.',
    '此版本包含多个 XPI 安装包，无法唯一匹配已记录的安装来源。',
  ],
  'source-read': [
    'Could not read the install sources in this Zotero profile.',
    '无法读取此 Zotero 配置中的扩展安装来源。',
  ],
  network: ['Could not download the extension or check for updates.', '无法下载扩展或检查更新。'],
  signature: ['Zotero rejected the extension signature.', 'Zotero 未接受此扩展的签名。'],
  blocked: ['Zotero blocked this extension.', 'Zotero 已阻止此扩展。'],
  incompatible: [
    'This extension is not compatible with this version of Zotero.',
    '此扩展与当前 Zotero 版本不兼容。',
  ],
  'already-installed': ['This extension is already installed.', '此扩展已安装。'],
  identity: [
    'The downloaded extension or version does not match the selected package.',
    '下载的扩展标识或版本与所选安装包不符。',
  ],
  protected: [
    'This extension is protected and cannot be changed here.',
    '此扩展受保护，无法在此更改。',
  ],
  permission: [
    'Zotero does not allow this action for the extension.',
    'Zotero 不允许对该扩展执行此操作。',
  ],
  'invalid-package': [
    'The extension package is invalid, damaged, or did not pass its checksum.',
    '扩展安装包无效、已损坏或未通过校验。',
  ],
  unavailable: [
    'Zotero could not complete the extension operation.',
    'Zotero 无法完成此扩展操作。',
  ],
  'not-newer': [
    'The downloaded extension is not newer than the installed version.',
    '下载的扩展版本并不比已安装的版本更新。',
  ],
  'insecure-source': [
    'The package source is not a safe HTTPS URL or differs from the selected link.',
    '安装包的来源不是安全的 HTTPS 链接，或与所选链接不符。',
  ],
};

export function extensionErrorText(error: unknown, chinese: boolean): string {
  let text = ERROR_TEXT.unavailable;
  if (error instanceof ExtensionSourceWriteError) {
    text =
      error.change === 'uninstall'
        ? [
            'The extension was removed, but its saved install source could not be cleared.',
            '扩展已卸载，但无法清除已记录的安装来源。',
          ]
        : [
            'The extension changed, but its install source could not be saved.',
            '扩展已更改，但无法保存安装来源。',
          ];
  } else if (error instanceof MainPluginError || error instanceof ExtensionSourceError) {
    text = ERROR_TEXT[error.code];
  }
  return text[chinese ? 1 : 0];
}
