import type { InstalledPlugin } from './host';

type ExtensionsInlineModel =
  | {
      readonly kind: 'source';
      readonly resolving: boolean;
      readonly includePrereleases: boolean;
      readonly curated: readonly { readonly label: string; readonly description?: string }[];
    }
  | {
      readonly kind: 'choose';
      readonly candidates: readonly { name: string; version?: string }[];
      readonly selected: number;
    }
  | {
      readonly kind: 'install';
      readonly name: string;
      readonly url: string;
      readonly version?: string;
    }
  | { readonly kind: 'uninstall'; readonly name: string; readonly version: string };

/** Plain data passed to the packaged React compartment. */
export interface ExtensionsReactModel {
  readonly chinese: boolean;
  readonly plugins: readonly InstalledPlugin[];
  readonly selected: number;
  readonly query: string;
  readonly count: string;
  readonly listMessage: string;
  readonly listStatus: 'normal' | 'muted' | 'error';
  readonly loading: boolean;
  readonly canStop: boolean;
  readonly canInstall: boolean;
  readonly canUpdate: boolean;
  readonly canUpdateAll: boolean;
  readonly canUninstall: boolean;
  readonly needsRestart: boolean;
  readonly inline: ExtensionsInlineModel | null;
  readonly notice: string;
  readonly report: readonly string[];
  readonly shortcuts: string;
  readonly footer: string;
}

export const EXTENSION_BUTTONS = {
  pluginsInstall: ['canInstall', 'Install extension', '安装扩展'],
  pluginsUpdateAll: ['canUpdateAll', 'Update all', '全部更新'],
  pluginsUpdate: ['canUpdate', 'Update', '更新'],
  pluginsUninstall: ['canUninstall', 'Uninstall', '卸载'],
} as const;

export type ExtensionsReactCommand =
  | { readonly type: 'stop' }
  | {
      readonly type: 'action';
      readonly action: keyof typeof EXTENSION_BUTTONS;
    }
  | { readonly type: 'inline-submit' }
  | { readonly type: 'prereleases'; readonly checked: boolean }
  | { readonly type: 'inline-dismiss' }
  | { readonly type: 'choose'; readonly index: number }
  | { readonly type: 'curated'; readonly index: number }
  | { readonly type: 'select'; readonly index: number }
  | {
      readonly type: 'link';
      readonly kind: 'homepage' | 'repository' | 'readme' | 'git-log' | 'settings';
    };

// One resource inventory for the detail links, shortcuts and link dispatch.
export const EXTENSION_LINKS = [
  ['homepage', 'Homepage', 'homepageURL', 'pluginsHomepage'],
  ['repository', 'Repository', 'repositoryURL', undefined],
  ['readme', 'README', 'readmeURL', 'pluginsReadme'],
  ['git-log', 'Git log', 'gitLogURL', 'pluginsGitLog'],
] as const satisfies readonly (readonly [
  Extract<ExtensionsReactCommand, { type: 'link' }>['kind'],
  string,
  keyof InstalledPlugin,
  string | undefined,
])[];
