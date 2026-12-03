import type {
  CommandPaletteContext,
  MainWindow,
  MainWindowControllerApi,
  ReaderControllerApi,
  ReaderSelectionApi,
} from './core/contracts';
import { NEO_READER_API_CHANGED } from './core/contracts';
import { CleanupFailure } from './core/cleanup';
import { migrateAppearancePreferences } from './core/appearance-preferences';
import type { BuiltinModuleRuntime } from './core/module-runtime';
import { createBuiltinModuleRuntime } from './modules/runtime';
import { migrateInteractionPreferences, migrateReaderPreferences } from './core/preferences';
import { migrateBindingPreferences } from './input/binding-preferences';
import { createMainWindowController } from './main/controller';
import { ReaderController } from './reader/controller';
import { moduleStartupFlags } from './platform/module-startup';
import { registerNativeUIResources } from './platform/native-ui';
import { nativeObjectIdentity } from './platform/cross-compartment';
import { ZoteroLogger } from './platform/zotero-logger';
import { ZoteroPreferenceStore } from './platform/zotero-preference-store';

interface AddonContext {
  readonly id: string;
  readonly version: string;
  readonly rootURI: string;
  readonly mayClaimInitialLibraryFocus: boolean;
}

export interface ZoteroNeoPublicApi {
  readonly reader: ReaderSelectionApi;
  openSettings(owner?: Window | null): boolean;
}

export interface ZoteroNeoController {
  readonly api: ZoteroNeoPublicApi;
  init(context: AddonContext): Promise<void>;
  shutdown(): void;
  addToWindow(window: MainWindow): void;
  removeFromWindow(window: MainWindow): void;
}

type ZoteroWithNeo = typeof Zotero & {
  Neo?: ZoteroNeoPublicApi;
};

class ZoteroNeoAddon implements ZoteroNeoController {
  readonly #logger = new ZoteroLogger();
  readonly #preferences: ZoteroPreferenceStore;
  readonly #modules: BuiltinModuleRuntime;
  readonly #mainWindows = new Map<Window, MainWindow>();
  readonly #reader: ReaderControllerApi;
  readonly #main: MainWindowControllerApi;
  readonly api: ZoteroNeoPublicApi;
  #context: AddonContext | null = null;
  #preferencesRegistered = false;
  #releaseNativeUI: (() => void) | null = null;

  constructor(preferences: ZoteroPreferenceStore) {
    this.#preferences = preferences;
    this.#modules = createBuiltinModuleRuntime(
      this.#preferences,
      this.#logger,
      moduleStartupFlags(this.#preferences),
    );
    this.#reader = new ReaderController({
      modules: this.#modules,
      preferences: this.#preferences,
      logger: this.#logger,
      // Reader registers its callbacks after both controllers have been constructed.
      get main(): MainWindowControllerApi {
        return main;
      },
    });
    const main = createMainWindowController({
      modules: this.#modules,
      preferences: this.#preferences,
      logger: this.#logger,
      reader: this.#reader,
      mayClaimInitialLibraryFocus: () => this.#context?.mayClaimInitialLibraryFocus === true,
    });
    this.#main = main;
    this.api = {
      openSettings: (owner) => this.#main.openSettings(owner),
      reader: {
        getSelection: () => this.#reader.getSelection(),
        registerSelectionAction: (action) => this.#reader.registerSelectionAction(action),
      },
    };
  }

  async init(context: AddonContext): Promise<void> {
    this.#context = context;
    // Bootstrap initializes both early and after Zotero initialization completes.
    this.#releaseNativeUI ??= registerNativeUIResources(context.rootURI);
    migrateInteractionPreferences(this.#preferences);
    migrateAppearancePreferences(this.#preferences);
    migrateBindingPreferences(this.#preferences);
    migrateReaderPreferences(this.#preferences);
    this.#registerPreferences();
    this.#reader.start(context.id);
    const host = Zotero as ZoteroWithNeo;
    if (host.Neo !== this.api) {
      host.Neo = this.api;
      Services.obs.notifyObservers(Services.obs, NEO_READER_API_CHANGED);
    }
    this.#logger.debug(`Initialized v${context.version} on Zotero ${Zotero.version || '?'}`);
    this.#logger.diagnostic(
      `addon initialized version=${context.version} zotero=${Zotero.version || '?'}`,
    );
  }

  shutdown(): void {
    const host = Zotero as ZoteroWithNeo;
    if (host.Neo === this.api) {
      delete host.Neo;
      Services.obs.notifyObservers(Services.obs, NEO_READER_API_CHANGED);
    }
    this.#context = null;
    const failure = new CleanupFailure();
    this.#mainWindows.clear();
    failure.run(() => this.#reader.shutdown());
    failure.run(() => this.#main.shutdown());
    const releaseNativeUI = this.#releaseNativeUI;
    this.#releaseNativeUI = null;
    failure.run(() => releaseNativeUI?.());
    failure.rethrow();
    this.#logger.debug('Shut down');
    this.#logger.diagnostic('addon shut down');
  }

  addToWindow(window: MainWindow): void {
    const identity = nativeObjectIdentity(window);
    const owner = this.#mainWindows.get(identity) ?? window;
    this.#mainWindows.set(identity, owner);
    this.#main.addWindow(owner);
  }

  removeFromWindow(window: MainWindow): void {
    const identity = nativeObjectIdentity(window);
    const owner = this.#mainWindows.get(identity) ?? window;
    this.#mainWindows.delete(identity);
    this.#main.removeWindow(owner);
  }

  #registerPreferences(): void {
    if (this.#preferencesRegistered || !this.#context || !Zotero.PreferencePanes) return;
    Zotero.PreferencePanes.register({
      pluginID: this.#context.id,
      id: 'zotero-neo-prefs',
      src: `${this.#context.rootURI}content/preferences/pane.xhtml`,
      label: 'Zotero Neo',
      image: `${this.#context.rootURI}icons/icon-32x32.png`,
      scripts: [`${this.#context.rootURI}content/preferences/pane.js`],
    });
    this.#preferencesRegistered = true;
  }
}

export async function createAddon(): Promise<ZoteroNeoController> {
  return new ZoteroNeoAddon(new ZoteroPreferenceStore());
}
