import type {
  CommandPaletteContext,
  MainWindow,
  MainWindowControllerApi,
  ReaderSelectionApi,
} from './core/contracts';
import { NEO_READER_API_CHANGED } from './core/contracts';
import { CleanupFailure } from './core/cleanup';
import { migrateAppearancePreferences } from './core/appearance-preferences';
import { reportDiagnosticError } from './core/logging';
import { isNewNeoInstallation } from './toolkit/main';
import type { BuiltinModuleRuntime } from './core/module-runtime';
import { createBuiltinModuleRuntime } from './modules/runtime';
import {
  migrateInteractionPreferences,
  migrateReaderPreferences,
  neoCommandLanguage,
} from './core/preferences';
import { migrateBindingPreferences } from './input/binding-preferences';
import { createMainWindowController } from './main/controller';
import { Tutor } from './main/tutor';
import { t } from './i18n';
import { zoteroLocale } from './platform/zotero-app';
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
  syncLibrary(window: MainWindow): void;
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
  readonly #reader: ReaderController;
  readonly #tutor: Tutor;
  #offerTutor = false;
  #tutorMenu: string | false = false;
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
    this.#tutor = new Tutor(
      (reader, save) => this.#reader.attachTutor(reader, save),
      () => neoCommandLanguage(this.#preferences, zoteroLocale()),
      this.#logger,
    );
    const main = createMainWindowController({
      modules: this.#modules,
      preferences: this.#preferences,
      logger: this.#logger,
      reader: this.#reader,
      openTutor: (owner) => this.#tutor.open(owner),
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
    if (migrateInteractionPreferences(this.#preferences)) void this.#inviteOnFirstInstall();
    migrateAppearancePreferences(this.#preferences);
    migrateBindingPreferences(this.#preferences);
    migrateReaderPreferences(this.#preferences);
    this.#registerPreferences();
    this.#reader.start(context.id);
    if (!this.#tutorMenu && Zotero.MenuManager) {
      this.#tutorMenu = Zotero.MenuManager.registerMenu({
        menuID: 'neo-tutor',
        pluginID: context.id,
        target: 'main/menubar/help',
        menus: [
          {
            menuType: 'menuitem',
            onShowing: (_, { menuElem }) => {
              menuElem.setAttribute(
                'label',
                t('tutor.menu', neoCommandLanguage(this.#preferences, zoteroLocale())),
              );
            },
            onCommand: (_, { menuElem }) => {
              const owner = menuElem.ownerDocument.defaultView;
              if (owner && this.#context) this.#tutor.open(owner);
            },
          },
        ],
      });
    }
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

  async #inviteOnFirstInstall(): Promise<void> {
    try {
      await Zotero.initializationPromise;
      if (!(await isNewNeoInstallation()) || !this.#context) return;
      this.#offerTutor = true;
      for (const owner of this.#mainWindows.values()) {
        if (!owner.closed) {
          this.#offerTutor = false;
          this.#tutor.invite(owner);
          break;
        }
      }
    } catch (error) {
      reportDiagnosticError(this.#logger, 'Could not offer Neo Tutor', error);
    }
  }

  shutdown(): void {
    const host = Zotero as ZoteroWithNeo;
    if (host.Neo === this.api) {
      delete host.Neo;
      Services.obs.notifyObservers(Services.obs, NEO_READER_API_CHANGED);
    }
    this.#context = null;
    this.#offerTutor = false;
    const failure = new CleanupFailure();
    this.#mainWindows.clear();
    const menu = this.#tutorMenu;
    this.#tutorMenu = false;
    if (menu) failure.run(() => Zotero.MenuManager.unregisterMenu(menu));
    failure.run(() => this.#tutor.close());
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
    if (!this.#context || window.closed) return;
    const identity = nativeObjectIdentity(window);
    const owner = this.#mainWindows.get(identity) ?? window;
    this.#mainWindows.set(identity, owner);
    try {
      this.#main.addWindow(owner);
    } catch (error) {
      if (this.#mainWindows.get(identity) === owner) this.#mainWindows.delete(identity);
      throw error;
    }
    if (this.#offerTutor && this.#mainWindows.get(identity) === owner) {
      this.#offerTutor = false;
      this.#tutor.invite(owner);
    }
  }

  syncLibrary(window: MainWindow): void {
    const owner = this.#mainWindows.get(nativeObjectIdentity(window));
    if (owner && !owner.closed) this.#main.addWindow(owner);
  }

  removeFromWindow(window: MainWindow): void {
    const identity = nativeObjectIdentity(window);
    const owner = this.#mainWindows.get(identity);
    if (!owner) return;
    this.#mainWindows.delete(identity);
    try {
      this.#tutor.close(owner);
    } finally {
      this.#main.removeWindow(owner);
    }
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
