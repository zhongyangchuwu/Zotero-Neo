import type { MainWindow, MainWindowControllerApi, ReaderSelectionApi } from './core/contracts';
import { NEO_READER_API_CHANGED } from './core/contracts';
import type { NeoApiNamespace } from './core/neo-api';
import { CleanupFailure } from './core/cleanup';
import { migrateAppearancePreferences } from './core/appearance-preferences';
import { reportDiagnosticError } from './core/logging';
import { isNewNeoInstallation } from './toolkit/main';
import { BuiltinModuleRuntime } from './core/module-runtime';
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
import { mountNeoApi } from './platform/neo-api';
import { ZoteroLogger } from './platform/zotero-logger';
import { ZoteroPreferenceStore } from './platform/zotero-preference-store';
import { PaperBatch } from './platform/paper-batch';
import { withPaperIndexingStopped } from './platform/paper-engine';
import { initializePreferencesPane } from './preferences/pane';
import { VisualLibrary } from './platform/visual-library';

interface AddonContext {
  readonly id: string;
  readonly version: string;
  readonly rootURI: string;
  readonly mayClaimInitialLibraryFocus: boolean;
}

export interface ZoteroNeoPublicApi {
  readonly reader: ReaderSelectionApi;
  openSettings(owner?: Window | null): boolean;
  initializePreferencesPane(doc: Document): void;
  withPaperIndexingStopped(run: () => Promise<void>): Promise<void>;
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
  ZoteroNeo?: NeoApiNamespace;
};

class ZoteroNeoAddon implements ZoteroNeoController {
  readonly #logger = new ZoteroLogger();
  readonly #preferences: ZoteroPreferenceStore;
  readonly #modules: BuiltinModuleRuntime;
  readonly #reader: ReaderController;
  readonly #tutor: Tutor;
  #offerTutor = false;
  #tutorMenu: string | false = false;
  readonly #visuals = new VisualLibrary(() =>
    t('visuals.menu', neoCommandLanguage(this.#preferences, zoteroLocale())),
  );
  readonly #batch = new PaperBatch((key) =>
    t(key, neoCommandLanguage(this.#preferences, zoteroLocale())),
  );
  readonly #main: MainWindowControllerApi;
  readonly api: ZoteroNeoPublicApi;
  #context: AddonContext | null = null;
  #preferencesRegistered = false;
  #releaseNeoApi: (() => void) | null = null;
  #releaseNativeUI: (() => void) | null = null;

  constructor(preferences: ZoteroPreferenceStore) {
    this.#preferences = preferences;
    this.#modules = new BuiltinModuleRuntime(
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
      identity: nativeObjectIdentity,
      mayClaimInitialLibraryFocus: () => this.#context?.mayClaimInitialLibraryFocus === true,
    });
    this.#main = main;
    this.api = {
      openSettings: (owner) => this.#main.openSettings(owner),
      initializePreferencesPane,
      withPaperIndexingStopped: (run) =>
        this.#batch.withAdmissionStopped(() => withPaperIndexingStopped(run)),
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
    this.#visuals.register(context.id);
    this.#batch.register(context.id);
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
    this.#releaseNeoApi ??= mountNeoApi(host, {
      enqueue: (owner, ids, force, assertOpen, showProgress) =>
        this.#batch.enqueue(owner, ids, force, assertOpen, showProgress),
      openComparison: (owner, ids, groupName) =>
        this.#visuals.openComparison(owner, ids, groupName),
    });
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
      this.#invite();
    } catch (error) {
      reportDiagnosticError(this.#logger, 'Could not offer Neo Tutor', error);
    }
  }

  shutdown(): void {
    const host = Zotero as ZoteroWithNeo;
    const failure = new CleanupFailure();
    const releaseNeoApi = this.#releaseNeoApi;
    this.#releaseNeoApi = null;
    this.#context = null;
    this.#offerTutor = false;
    failure.run(() => releaseNeoApi?.());
    failure.run(() => {
      if (host.Neo !== this.api) return;
      delete host.Neo;
      Services.obs.notifyObservers(Services.obs, NEO_READER_API_CHANGED);
    });
    const menu = this.#tutorMenu;
    this.#tutorMenu = false;
    if (menu) failure.run(() => Zotero.MenuManager.unregisterMenu(menu));
    failure.run(() => this.#batch.destroy());
    failure.run(() => this.#visuals.destroy());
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

  #invite(): void {
    if (!this.#offerTutor) return;
    const owner = this.#main.firstWindow();
    if (!owner) return;
    this.#offerTutor = false;
    this.#tutor.invite(owner);
  }

  addToWindow(window: MainWindow): void {
    if (!this.#context) return;
    this.#main.addWindow(window);
    this.#invite();
  }

  syncLibrary(window: MainWindow): void {
    this.#main.syncLibrary(window);
  }

  removeFromWindow(window: MainWindow): void {
    try {
      this.#main.removeWindow(window);
    } finally {
      this.#batch.close(window);
      this.#visuals.close(window);
      this.#tutor.close(window);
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
