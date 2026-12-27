import { formatDiagnosticError } from '../../core/logging';
import { parseExtensionURL } from '../../platform/extension-sources';
import { ZoteroLogger } from '../../platform/zotero-logger';

type AddonLike = {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly type?: string;
  readonly isActive?: boolean;
  readonly temporarilyInstalled?: boolean;
  readonly installDate?: Date;
  readonly updateDate?: Date;
  readonly permissions?: number;
  readonly description?: string;
  readonly homepageURL?: string;
  readonly isCompatible?: boolean;
  readonly appDisabled?: boolean;
  readonly embedderDisabled?: boolean;
  readonly blocklistState?: number;
  readonly updateURL?: string | null;
  readonly pendingOperations?: number;
  findUpdates?(listener: UpdateListener, reason: number): void;
  enable?(): Promise<void>;
  disable?(): Promise<void>;
  uninstall?(): Promise<void>;
};

type InstallLike = {
  readonly addon?: AddonLike | null;
  readonly existingAddon?: AddonLike | null;
  readonly state: number;
  readonly sourceURI?: { readonly spec: string };
  readonly progress?: number;
  readonly maxProgress?: number;
  readonly error?: number;
  addListener(listener: InstallListener): void;
  removeListener(listener: InstallListener): void;
  install(): Promise<unknown> | void;
  cancel(): void;
};

type InstallListener = {
  onDownloadProgress?(install: InstallLike): void;
  onDownloadEnded?(install: InstallLike): boolean;
  onDownloadCancelled?(): void;
  onDownloadFailed?(install: InstallLike): void;
  onInstallCancelled?(): void;
  onInstallStarted?(install: InstallLike): boolean;
  onInstallFailed?(install: InstallLike): void;
  onInstallPostponed?(): void;
  onInstallEnded?(install: InstallLike, addon: AddonLike): void;
};

type UpdateListener = {
  onUpdateAvailable(addon: AddonLike, install: Partial<InstallLike> | null | undefined): void;
  onUpdateFinished(addon: AddonLike, error?: number): void;
};

type AddonManagerLike = {
  readonly PERM_CAN_ENABLE: number;
  readonly PERM_CAN_DISABLE: number;
  readonly PERM_CAN_UNINSTALL: number;
  readonly PERM_CAN_UPGRADE?: number;
  readonly UPDATE_WHEN_USER_REQUESTED: number;
  readonly UPDATE_STATUS_NO_ERROR: number;
  readonly UPDATE_STATUS_TIMEOUT: number;
  readonly UPDATE_STATUS_DOWNLOAD_ERROR: number;
  readonly UPDATE_STATUS_PARSE_ERROR: number;
  readonly UPDATE_STATUS_UNKNOWN_FORMAT: number;
  readonly UPDATE_STATUS_SECURITY_ERROR: number;
  readonly STATE_AVAILABLE: number;
  readonly STATE_DOWNLOADED: number;
  readonly ERROR_NETWORK_FAILURE: number;
  readonly ERROR_INCORRECT_HASH: number;
  readonly ERROR_CORRUPT_FILE: number;
  readonly ERROR_SIGNEDSTATE_REQUIRED: number;
  readonly ERROR_UNEXPECTED_ADDON_TYPE: number;
  readonly ERROR_INCORRECT_ID: number;
  readonly ERROR_INVALID_DOMAIN: number;
  readonly ERROR_UNEXPECTED_ADDON_VERSION: number;
  readonly ERROR_BLOCKLISTED: number;
  readonly ERROR_INCOMPATIBLE: number;
  readonly ERROR_UNSUPPORTED_ADDON_TYPE: number;
  readonly ERROR_ADMIN_INSTALL_ONLY: number;
  readonly ERROR_SOFT_BLOCKED: number;
  readonly PENDING_ENABLE: number;
  readonly PENDING_DISABLE: number;
  readonly PENDING_UNINSTALL: number;
  readonly PENDING_INSTALL: number;
  readonly PENDING_UPGRADE: number;
  isInstallEnabled?(mimeType: string): boolean;
  getInstallForURL(url: string, options?: { hash?: string }): Promise<InstallLike | null>;
  getAddonsByTypes(types: readonly string[]): Promise<readonly AddonLike[]>;
  getAddonByID(id: string): Promise<AddonLike | null>;
};

type PreferencePaneLike = {
  readonly id: string;
  readonly pluginID?: string;
  readonly parent?: string;
};

const NEO_ID = 'zotero-neo@zotero-neo';
const NATIVE_UPDATE_URL_PREF = 'extensions.update.url';
const LOGGER = new ZoteroLogger();

export type MainPluginErrorCode =
  | 'network'
  | 'signature'
  | 'blocked'
  | 'incompatible'
  | 'already-installed'
  | 'identity'
  | 'protected'
  | 'permission'
  | 'invalid-package'
  | 'unavailable'
  | 'not-newer'
  | 'insecure-source';

export class MainPluginError extends Error {
  constructor(
    readonly code: MainPluginErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MainPluginError';
  }
}

function operationError(error: unknown): MainPluginError {
  return error instanceof MainPluginError
    ? error
    : new MainPluginError('unavailable', String(error));
}

function addonManager(): AddonManagerLike {
  try {
    const module = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs') as {
      AddonManager?: AddonManagerLike;
    };
    if (module.AddonManager) return module.AddonManager;
  } catch (error) {
    throw operationError(error);
  }
  throw new MainPluginError('unavailable', 'Zotero AddonManager is unavailable');
}

function preferencePaneForPlugin(pluginID: string): PreferencePaneLike | undefined {
  const registry = Zotero.PreferencePanes as unknown as {
    readonly pluginPanes?: readonly PreferencePaneLike[];
  };
  const panes = registry?.pluginPanes;
  if (!panes?.length) return undefined;
  const matches = panes.filter((pane) => pane.pluginID === pluginID);
  if (matches.length === 1) return matches[0];
  const topLevel = matches.filter((pane) => !pane.parent);
  return topLevel.length === 1 ? topLevel[0] : undefined;
}

export interface MainPluginSnapshot {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly betaChannel?: boolean;
  readonly enabled: boolean;
  readonly pendingRestart: boolean;
  readonly canEnable: boolean;
  readonly canDisable: boolean;
  readonly canUninstall: boolean;
  readonly description: string;
  readonly homepageURL?: string;
  readonly preferencePaneID?: string;
}

function restartPending(addon: AddonLike, manager: AddonManagerLike): boolean {
  return !!(
    (addon.pendingOperations ?? 0) &
    (manager.PENDING_ENABLE |
      manager.PENDING_DISABLE |
      manager.PENDING_UNINSTALL |
      manager.PENDING_INSTALL |
      manager.PENDING_UPGRADE)
  );
}

/** Use the same version ordering as native AddonManager, including Gecko prerelease qualifiers. */
export function compareMainPluginVersions(left: string, right: string): number {
  // The Zotero ambient Services declaration does not expose Gecko's nsIVersionComparator.
  const { vc } = Services as unknown as { vc: { compare(a: string, b: string): number } };
  return vc.compare(left, right);
}

/** Look up one extension's running state without enumerating plugins or their preferences. */
export async function mainPluginActive(pluginID: string): Promise<boolean | null> {
  const addon = await addonManager().getAddonByID(pluginID);
  return addon?.type === 'extension' ? addon.isActive !== false : null;
}

/** An update can also fire Zotero's install hook. Never invite on reloads or uncertain provenance. */
export async function isNewNeoInstallation(): Promise<boolean> {
  const addon = await addonManager().getAddonByID(NEO_ID);
  const installed = addon?.installDate?.getTime();
  return (
    addon?.temporarilyInstalled === false &&
    installed !== undefined &&
    installed === addon.updateDate?.getTime()
  );
}

/** AddonManager is the platform registry; preference pane discovery remains a private seam. */
export async function mainInstalledPlugins(): Promise<MainPluginSnapshot[]> {
  const manager = addonManager();
  const addons = await manager.getAddonsByTypes(['extension']);
  return addons
    .filter((addon) => addon.type === 'extension')
    .map((addon) => ({
      id: addon.id,
      name: addon.name?.trim() || addon.id,
      version: addon.version?.trim() || '',
      betaChannel:
        addon.updateURL?.endsWith('/updates-beta.json') ??
        /-(?:beta|rc)\.\d+$/.test(addon.version ?? ''),
      enabled: addon.isActive !== false,
      pendingRestart: restartPending(addon, manager),
      canEnable: !!((addon.permissions ?? 0) & manager.PERM_CAN_ENABLE),
      canDisable: addon.id !== NEO_ID && !!((addon.permissions ?? 0) & manager.PERM_CAN_DISABLE),
      canUninstall:
        addon.id !== NEO_ID && !!((addon.permissions ?? 0) & manager.PERM_CAN_UNINSTALL),
      description: addon.description?.trim() || '',
      homepageURL: addon.homepageURL,
      preferencePaneID: preferencePaneForPlugin(addon.id)?.id,
    }));
}

async function changeMainPlugin(
  pluginID: string,
  action: 'enable' | 'disable' | 'uninstall',
): Promise<boolean> {
  const pastTense = action === 'uninstall' ? 'uninstalled' : `${action}d`;
  if (pluginID === NEO_ID && action !== 'enable')
    throw new MainPluginError('protected', `Zotero Neo cannot be ${pastTense}`);
  const manager = addonManager();
  try {
    const addon = await manager.getAddonByID(pluginID);
    if (addon?.id !== pluginID || addon.type !== 'extension')
      throw new MainPluginError('unavailable', 'Plugin is no longer installed');
    const permission =
      action === 'uninstall'
        ? manager.PERM_CAN_UNINSTALL
        : action === 'enable'
          ? manager.PERM_CAN_ENABLE
          : manager.PERM_CAN_DISABLE;
    if (!((addon.permissions ?? 0) & permission))
      throw new MainPluginError('permission', `Plugin cannot be ${pastTense} by the user`);
    const mutate = addon[action];
    if (!mutate)
      throw new MainPluginError(
        'unavailable',
        'Zotero AddonManager lifecycle operation is unavailable',
      );
    await mutate.call(addon);
    if (action !== 'uninstall') return false;
    const remaining = await manager.getAddonByID(pluginID);
    return (
      remaining === addon && !!((remaining.pendingOperations ?? 0) & manager.PENDING_UNINSTALL)
    );
  } catch (error) {
    throw operationError(error);
  }
}

export async function setMainPluginEnabled(pluginID: string, enabled: boolean): Promise<void> {
  await changeMainPlugin(pluginID, enabled ? 'enable' : 'disable');
}

export async function uninstallMainPlugin(pluginID: string): Promise<{ pendingRestart: boolean }> {
  return { pendingRestart: await changeMainPlugin(pluginID, 'uninstall') };
}

type InstallConfirmation = (details: { name: string; version: string; source: string }) => boolean;

export type MainPluginInstallOptions = {
  readonly id?: string;
  readonly upgrade?: true;
  readonly requireHTTPS?: true;
  readonly hash?: string;
  readonly parseHTTPSURL?: (source: string) => URL | undefined;
  readonly expectedVersion?: string;
  readonly isCurrent?: () => boolean;
  readonly confirm?: InstallConfirmation;
  readonly progress: (current: number, total: number) => void;
  readonly registerCancel: (cancel: (() => void) | null) => void;
} & ({ readonly confirm: InstallConfirmation } | { readonly isCurrent: () => boolean });

export interface MainPluginInstallResult {
  readonly id: string;
  readonly version: string;
  readonly pendingRestart: boolean;
}

function httpsURL(source: string, options: MainPluginInstallOptions): URL | undefined {
  try {
    const url = options.parseHTTPSURL ? options.parseHTTPSURL(source) : parseExtensionURL(source);
    if (url?.protocol === 'https:') return url;
  } catch {
    // Not an absolute HTTPS URL.
  }
}

function assertPluginInstallEnabled(manager: AddonManagerLike): void {
  if (manager.isInstallEnabled?.('application/x-xpinstall') === false)
    throw new MainPluginError('permission', 'Zotero does not allow plugin installation');
}

function assertPluginCanUpgrade(manager: AddonManagerLike, addon: AddonLike): void {
  const permission = manager.PERM_CAN_UPGRADE;
  if (permission && !((addon.permissions ?? 0) & permission))
    throw new MainPluginError('permission', 'Zotero does not allow this plugin to be updated');
}

function assertPluginNotBlocked(addon?: AddonLike): void {
  // nsIBlocklistService.STATE_SOFTBLOCKED / STATE_BLOCKED are 1 / 2.
  if (
    addon?.embedderDisabled === true ||
    addon?.blocklistState === 1 ||
    addon?.blocklistState === 2
  )
    throw new MainPluginError('blocked', 'Zotero or Gecko blocked the plugin');
}

function installFailure(manager: AddonManagerLike, error?: number): MainPluginError {
  let code: MainPluginErrorCode = 'unavailable';
  switch (error ?? 0) {
    case manager.ERROR_NETWORK_FAILURE:
      code = 'network';
      break;
    case manager.ERROR_SIGNEDSTATE_REQUIRED:
      code = 'signature';
      break;
    case manager.ERROR_BLOCKLISTED:
    case manager.ERROR_SOFT_BLOCKED:
      code = 'blocked';
      break;
    case manager.ERROR_INCOMPATIBLE:
      code = 'incompatible';
      break;
    case manager.ERROR_INCORRECT_ID:
    case manager.ERROR_UNEXPECTED_ADDON_VERSION:
      code = 'identity';
      break;
    case manager.ERROR_ADMIN_INSTALL_ONLY:
    case manager.ERROR_INVALID_DOMAIN:
      code = 'permission';
      break;
    case manager.ERROR_CORRUPT_FILE:
    case manager.ERROR_INCORRECT_HASH:
    case manager.ERROR_UNEXPECTED_ADDON_TYPE:
    case manager.ERROR_UNSUPPORTED_ADDON_TYPE:
      code = 'invalid-package';
      break;
  }
  return new MainPluginError(code, `Native plugin installation failed (${error ?? 'unknown'})`);
}

const PACKAGE_VALIDATION_MESSAGE = 'Downloaded plugin identity or compatibility validation failed';

function assertPluginCompatible(addon: AddonLike): void {
  if (addon.isCompatible !== true || addon.appDisabled === true)
    throw new MainPluginError('incompatible', PACKAGE_VALIDATION_MESSAGE);
}

type InstallPhase =
  | 'acquired'
  | 'pending'
  | 'cancelled'
  | 'cancel-failed'
  | 'retired'
  | { id: string; version: string; source: string };

type InstallOrigin =
  | { readonly kind: 'install'; readonly checkedURL?: string }
  | { readonly kind: 'url-upgrade'; readonly checkedURL?: string; readonly target: AddonLike }
  | { readonly kind: 'native-update'; readonly target: AddonLike };

async function runPluginInstall(
  manager: AddonManagerLike,
  install: InstallLike,
  options: MainPluginInstallOptions,
  origin: InstallOrigin,
): Promise<MainPluginInstallResult | null> {
  const nativeUpdate = origin.kind === 'native-update';
  const checkedURL = nativeUpdate ? undefined : origin.checkedURL;
  const { promise, resolve, reject } = Promise.withResolvers<MainPluginInstallResult | null>();
  let state: InstallPhase = 'acquired';
  // Only these phases own a cancellation callback. Transition before notifying the panel.
  const leavePending = (next: 'retired' | Extract<InstallPhase, object>): void => {
    const previous = state;
    state = next;
    if (previous === 'pending' || previous === 'cancelled' || previous === 'cancel-failed')
      options.registerCancel(null);
  };
  const cancelNative = (): boolean => {
    try {
      install.cancel();
      return true;
    } catch {
      // A failed native cancel can still reach the synchronous veto gate.
      return false;
    }
  };
  const finish = (
    result: MainPluginInstallResult | MainPluginError | null,
    cancelDownload = false,
  ): false => {
    if (state === 'retired') return false;
    const shouldCancel = cancelDownload && state !== 'cancelled';
    try {
      leavePending('retired');
    } catch (error) {
      LOGGER.debug(
        `Could not clear the plugin cancellation callback: ${formatDiagnosticError(error)}`,
      );
    }
    if (result instanceof MainPluginError) reject(result);
    else resolve(result);
    if (shouldCancel) cancelNative();
    return false;
  };
  const fail = (native: InstallLike): void => {
    if (state !== 'retired') finish(installFailure(manager, native.error));
  };
  const failedToStart = (error: unknown): void => {
    if (state === 'retired') return;
    finish(
      install.error ? installFailure(manager, install.error) : operationError(error),
      !nativeUpdate &&
        (install.state === manager.STATE_AVAILABLE || install.state === manager.STATE_DOWNLOADED),
    );
  };
  const approve = (native: InstallLike, cancelOnVeto: boolean): boolean => {
    const checkpoint = state;
    if (checkpoint === 'retired') return false;
    const admitted = typeof checkpoint === 'object' ? checkpoint : undefined;
    try {
      if (
        checkpoint === 'cancelled' ||
        checkpoint === 'cancel-failed' ||
        (!admitted && options.isCurrent?.() === false)
      )
        return finish(null, cancelOnVeto);
      const addon = native.addon;
      const source = native.sourceURI?.spec;
      if (native.error) throw installFailure(manager, native.error);
      if (
        typeof addon?.id !== 'string' ||
        !addon.id.trim() ||
        typeof addon.version !== 'string' ||
        !addon.version.trim() ||
        addon.type !== 'extension' ||
        !source
      )
        throw new MainPluginError('invalid-package', PACKAGE_VALIDATION_MESSAGE);
      const { id, version } = addon;
      if (!nativeUpdate && id === NEO_ID)
        throw new MainPluginError(
          'protected',
          'Zotero Neo cannot be installed or upgraded from a URL',
        );
      if (
        (options.id !== undefined && id !== options.id) ||
        (options.expectedVersion !== undefined && version !== options.expectedVersion) ||
        (admitted &&
          (id !== admitted.id || version !== admitted.version || source !== admitted.source))
      )
        throw new MainPluginError('identity', PACKAGE_VALIDATION_MESSAGE);
      assertPluginNotBlocked(addon);
      assertPluginCompatible(addon);
      if (!admitted && (checkedURL !== undefined || options.requireHTTPS)) {
        const url = httpsURL(source, options);
        if (!url || (options.parseHTTPSURL && checkedURL !== undefined && url.href !== checkedURL))
          throw new MainPluginError(
            'insecure-source',
            'Package source differs from the approved HTTPS URL',
          );
      }

      const existing = native.existingAddon;
      if (origin.kind === 'install' && existing)
        throw new MainPluginError('already-installed', 'Plugin is already installed');
      if (origin.kind === 'url-upgrade') {
        if (
          !existing ||
          existing !== origin.target ||
          existing.id !== id ||
          existing.type !== 'extension' ||
          !existing.version
        )
          throw new MainPluginError('identity', 'URL upgrade has no matching installed extension');
        assertPluginCanUpgrade(manager, existing);
        if (compareMainPluginVersions(version, existing.version) <= 0)
          throw new MainPluginError('not-newer', 'Downloaded plugin version is not newer');
      } else if (nativeUpdate && existing && existing !== origin.target) {
        throw new MainPluginError('identity', PACKAGE_VALIDATION_MESSAGE);
      }
      if (!admitted) {
        if (
          state !== checkpoint ||
          (options.confirm && !options.confirm({ name: addon.name || id, version, source })) ||
          options.isCurrent?.() === false ||
          state !== checkpoint
        )
          return finish(null, cancelOnVeto);
        leavePending({ id, version, source });
      }
      return state !== 'retired';
    } catch (error) {
      return finish(operationError(error), cancelOnVeto);
    }
  };
  const listener: InstallListener = {
    onDownloadProgress: (native) => {
      if ((state === 'acquired' || state === 'pending') && options.isCurrent?.() !== false)
        options.progress(native.progress ?? 0, native.maxProgress ?? 0);
    },
    onDownloadEnded: (native) => approve(native, true),
    // ESR140 aborts and cleans up on false; cancel() is invalid in STATE_INSTALLING.
    onInstallStarted: (native) => approve(native, false),
    onDownloadCancelled: () => finish(null),
    onInstallCancelled: () => finish(null),
    onDownloadFailed: fail,
    onInstallFailed: fail,
    onInstallPostponed: () => {
      const admitted = state;
      if (typeof admitted !== 'object') {
        finish(new MainPluginError('identity', PACKAGE_VALIDATION_MESSAGE));
      } else if (approve(install, false)) {
        finish({ id: admitted.id, version: admitted.version, pendingRestart: true });
      }
    },
    onInstallEnded: (native, addon) => {
      const admitted = state;
      if (admitted === 'retired') return;
      try {
        if (native.error) throw installFailure(manager, native.error);
        // Zotero's onInstalled listener can set a block without a native install error.
        assertPluginNotBlocked(addon);
        if (
          typeof admitted !== 'object' ||
          addon?.id !== admitted.id ||
          addon.version !== admitted.version ||
          addon.type !== 'extension'
        )
          throw new MainPluginError('identity', PACKAGE_VALIDATION_MESSAGE);
        assertPluginCompatible(addon);
        finish({
          id: admitted.id,
          version: admitted.version,
          pendingRestart: restartPending(addon, manager),
        });
      } catch (error) {
        finish(operationError(error));
      }
    },
  };
  const start = (): void => {
    const current =
      state === 'acquired' || state === 'pending'
        ? options.isCurrent?.() !== false
        : typeof state === 'object';
    if (state === 'retired') return;
    if (!current || state === 'cancelled' || state === 'cancel-failed') {
      // No install() call was admitted, so there may never be a terminal event.
      finish(null, !nativeUpdate && (state === 'acquired' || state === 'pending'));
      return;
    }
    if (install.state === manager.STATE_DOWNLOADED) {
      if (!approve(install, true)) return;
    } else if (install.state !== manager.STATE_AVAILABLE) {
      failedToStart(
        new MainPluginError('unavailable', 'Native plugin installation is already in progress'),
      );
      return;
    }
    const started = install.install();
    if (started) void started.catch(failedToStart);
  };
  if (options.isCurrent?.() === false) {
    // getInstallForURL created this handle for us; findUpdates may share one.
    if (!nativeUpdate) cancelNative();
    return null;
  }
  try {
    try {
      install.addListener(listener);
      if (state === 'acquired') {
        state = 'pending';
        options.registerCancel(() => {
          if (state !== 'pending') return;
          state = 'cancelled';
          if (!cancelNative() && state === 'cancelled') state = 'cancel-failed';
        });
      }
      start();
    } catch (error) {
      failedToStart(error);
    }
    return await promise;
  } finally {
    // A listener that could not be removed still sees the retired phase.
    try {
      install.removeListener(listener);
    } catch (error) {
      LOGGER.debug(`Could not remove the plugin install listener: ${formatDiagnosticError(error)}`);
    }
  }
}

export async function installMainPlugin(
  url: string,
  options: MainPluginInstallOptions,
): Promise<MainPluginInstallResult | null> {
  if (options.id === NEO_ID)
    throw new MainPluginError('protected', 'Zotero Neo cannot be installed or upgraded from a URL');
  if (options.upgrade && !options.id)
    throw new MainPluginError('identity', 'URL upgrades require the installed plugin ID');
  if (options.isCurrent?.() === false) return null;
  const requiresHTTPS = options.requireHTTPS || options.upgrade || !options.id;
  const secureURL = requiresHTTPS ? httpsURL(url, options)?.href : undefined;
  if (requiresHTTPS && !secureURL)
    throw new MainPluginError('insecure-source', 'Plugin installation source must use HTTPS');
  const manager = addonManager();
  try {
    assertPluginInstallEnabled(manager);
    const existing = options.id ? await manager.getAddonByID(options.id) : null;
    if (options.upgrade) {
      if (existing?.type !== 'extension')
        throw new MainPluginError('unavailable', 'Plugin is no longer installed');
      assertPluginCanUpgrade(manager, existing);
    } else if (existing) {
      throw new MainPluginError('already-installed', 'Plugin is already installed');
    }
    const origin: InstallOrigin = existing
      ? { kind: 'url-upgrade', checkedURL: secureURL, target: existing }
      : { kind: 'install', checkedURL: secureURL };
    if (options.isCurrent?.() === false) return null;
    const install = await manager.getInstallForURL(
      options.parseHTTPSURL && secureURL ? secureURL : url,
      { hash: options.hash },
    );
    if (!install)
      throw new MainPluginError('unavailable', 'AddonManager could not create the install');
    return await runPluginInstall(manager, install, options, origin);
  } catch (error) {
    throw operationError(error);
  }
}

type MainPluginUpdateOptions = MainPluginInstallOptions & {
  readonly id: string;
  readonly reportMissingSource?: true;
};
type MainPluginUpdateResult = MainPluginInstallResult | null | 'no-update';

function updateFailure(manager: AddonManagerLike, status: number): MainPluginError {
  let code: MainPluginErrorCode = 'unavailable';
  if (status === manager.UPDATE_STATUS_TIMEOUT || status === manager.UPDATE_STATUS_DOWNLOAD_ERROR)
    code = 'network';
  else if (status === manager.UPDATE_STATUS_SECURITY_ERROR) code = 'signature';
  else if (
    status === manager.UPDATE_STATUS_PARSE_ERROR ||
    status === manager.UPDATE_STATUS_UNKNOWN_FORMAT
  )
    code = 'invalid-package';
  return new MainPluginError(code, `Update check failed (${status})`);
}

function isNativeUpdateOffer(
  install: Partial<InstallLike> | null | undefined,
): install is InstallLike {
  try {
    return (
      typeof install?.state === 'number' &&
      typeof install.install === 'function' &&
      typeof install.addListener === 'function' &&
      typeof install.removeListener === 'function' &&
      typeof install.cancel === 'function'
    );
  } catch {
    return false;
  }
}

function isExpectedUpdateOwner(addon: AddonLike, id: string): boolean {
  try {
    return addon?.id === id;
  } catch {
    return false;
  }
}

export function updateMainPlugin(
  options: MainPluginUpdateOptions & { readonly reportMissingSource: true },
): Promise<MainPluginUpdateResult | 'no-source'>;
export function updateMainPlugin(
  options: MainPluginUpdateOptions & { readonly reportMissingSource?: undefined },
): Promise<MainPluginUpdateResult>;
export async function updateMainPlugin(
  options: MainPluginUpdateOptions,
): Promise<MainPluginUpdateResult | 'no-source'> {
  if (options.isCurrent?.() === false) return null;
  const manager = addonManager();
  try {
    const addon = await manager.getAddonByID(options.id);
    if (options.isCurrent?.() === false) return null;
    if (!addon || addon.type !== 'extension' || !addon.findUpdates)
      throw new MainPluginError('unavailable', 'Plugin cannot be checked for updates');
    assertPluginCanUpgrade(manager, addon);

    const declaredURL = addon.updateURL?.trim();
    // ESR uses this pref for a user-requested check when the manifest has no
    // update URL. Zotero leaves it empty by default; a configured URL is real.
    const nativeURL =
      declaredURL ||
      ((options.requireHTTPS || options.reportMissingSource) && typeof Services !== 'undefined'
        ? Services.prefs?.getCharPref?.(NATIVE_UPDATE_URL_PREF, '').trim()
        : '');
    if (options.requireHTTPS && nativeURL && !httpsURL(nativeURL, options))
      throw new MainPluginError('insecure-source', 'Plugin update manifest must use HTTPS');

    const missingSource = options.reportMissingSource && !nativeURL;
    const { promise, resolve, reject } = Promise.withResolvers<InstallLike | null>();
    // null means no candidate was offered; undefined means the check has finished.
    let update: InstallLike | null | undefined = null;
    const rejectUpdate = (error: unknown, allowMissingSource = false): void => {
      if (update === undefined) return;
      update = undefined;
      if (allowMissingSource && missingSource) resolve(null);
      else reject(error);
    };
    try {
      addon.findUpdates(
        {
          onUpdateAvailable: (offeredBy, available) => {
            if (update === undefined) return;
            if (!isExpectedUpdateOwner(offeredBy, options.id)) {
              rejectUpdate(
                new MainPluginError('identity', 'Update offer belongs to another plugin'),
              );
            } else if (!isNativeUpdateOffer(available)) {
              rejectUpdate(
                new MainPluginError('invalid-package', 'Native update offer is invalid'),
              );
            } else if (update === null) {
              update = available;
            }
          },
          onUpdateFinished: (reportedBy, error) => {
            if (update === undefined) return;
            if (!isExpectedUpdateOwner(reportedBy, options.id)) {
              rejectUpdate(
                new MainPluginError('identity', 'Update check finished for another plugin'),
              );
            } else if (error !== undefined && !Number.isInteger(error)) {
              rejectUpdate(
                new MainPluginError('invalid-package', 'Native update status is invalid'),
              );
            } else if (error !== undefined && error !== manager.UPDATE_STATUS_NO_ERROR) {
              rejectUpdate(updateFailure(manager, error), true);
            } else {
              const candidate = update;
              update = undefined;
              resolve(candidate);
            }
          },
        },
        manager.UPDATE_WHEN_USER_REQUESTED,
      );
    } catch (error) {
      rejectUpdate(error, true);
    }
    const install = await promise;
    if (!install) return missingSource ? 'no-source' : 'no-update';
    if (options.isCurrent?.() === false) return null;
    if ((await manager.getAddonByID(options.id)) !== addon)
      throw new MainPluginError('identity', 'The extension changed during the update check');
    if (options.isCurrent?.() === false) return null;
    assertPluginCanUpgrade(manager, addon);
    assertPluginInstallEnabled(manager);
    if (options.requireHTTPS && !httpsURL(install.sourceURI?.spec ?? '', options))
      throw new MainPluginError('insecure-source', 'Plugin update source must use HTTPS');
    return await runPluginInstall(manager, install, options, {
      kind: 'native-update',
      target: addon,
    });
  } catch (error) {
    throw operationError(error);
  }
}

export function openMainPluginPreferences(pluginID: string): boolean {
  const pane = preferencePaneForPlugin(pluginID);
  if (!pane) return false;
  const internal = Zotero.Utilities?.Internal as unknown as {
    openPreferences?: (paneID?: string) => unknown;
  };
  if (!internal?.openPreferences) return false;
  internal.openPreferences(pane.id);
  return true;
}

export function launchMainURL(url: string): boolean {
  const zotero = Zotero as unknown as { launchURL?: (url: string) => unknown };
  if (!zotero.launchURL) return false;
  zotero.launchURL(url);
  return true;
}
