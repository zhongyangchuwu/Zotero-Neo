import { parseExtensionURL } from '../../platform/extension-sources';
import { zoteroLocale } from '../../platform/zotero-app';
import {
  mainInstalledPlugins,
  setMainPluginEnabled,
  uninstallMainPlugin,
  openMainPluginPreferences,
  launchMainURL,
  type MainPluginSnapshot,
} from '../../toolkit/main';

export const ZOTERO_NEO_PLUGIN_ID = 'zotero-neo@zotero-neo';

export interface InstalledPlugin extends Omit<MainPluginSnapshot, 'pendingRestart'> {
  readonly pendingRestart?: boolean;
  readonly repositoryURL?: string;
  readonly readmeURL?: string;
  readonly gitLogURL?: string;
}

function httpURL(value?: string): URL | undefined {
  const input = value?.trim();
  if (!input) return;
  try {
    const url = parseExtensionURL(input);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {
    // Malformed homepages do not produce information links.
  }
}

function repositoryURL(url: URL | undefined): string | undefined {
  if (url?.hostname !== 'github.com') return;
  const [owner, rawRepo] = url.pathname.split('/').filter(Boolean);
  if (!owner || !rawRepo) return;
  const repo = rawRepo.endsWith('.git') ? rawRepo.slice(0, -4) : rawRepo;
  if (repo) return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export function githubRepositoryURL(homepageURL?: string): string | undefined {
  return repositoryURL(httpURL(homepageURL));
}

export async function installedPlugins(): Promise<InstalledPlugin[]> {
  const plugins = await mainInstalledPlugins();
  const entries: InstalledPlugin[] = plugins.map((plugin) => {
    const homepage = httpURL(plugin.homepageURL);
    const repository = repositoryURL(homepage);
    return {
      ...plugin,
      homepageURL: homepage?.href,
      repositoryURL: repository,
      readmeURL: repository && `${repository}#readme`,
      gitLogURL: repository && `${repository}/commits`,
    };
  });
  const locale = zoteroLocale() || undefined;
  return entries.sort((left, right) => left.name.localeCompare(right.name, locale));
}

export async function setPluginEnabled(pluginID: string, enabled: boolean): Promise<void> {
  if (!enabled && pluginID === ZOTERO_NEO_PLUGIN_ID) {
    throw new Error('Zotero Neo cannot disable itself from inside Plugin Manager');
  }

  await setMainPluginEnabled(pluginID, enabled);
}

export function uninstallPlugin(pluginID: string): Promise<{ pendingRestart: boolean }> {
  if (pluginID === ZOTERO_NEO_PLUGIN_ID) {
    throw new Error('Zotero Neo cannot uninstall itself from inside Plugin Manager');
  }
  return uninstallMainPlugin(pluginID);
}

export function openPluginPreferences(pluginID: string): boolean {
  return openMainPluginPreferences(pluginID);
}

export function openPluginInfoURL(url: string | undefined): boolean {
  const safe = httpURL(url);
  return !!safe && launchMainURL(safe.href);
}
