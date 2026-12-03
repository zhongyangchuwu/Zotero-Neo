import type {
  CommandPaletteContext,
  MainWindow,
  MainWindowControllerApi,
  ReaderControllerApi,
  ReaderSelectionApi,
} from './core/contracts';
import { NEO_READER_API_CHANGED } from './core/contracts';
import { CleanupFailure } from './core/cleanup';
import { ZoteroLogger } from './core/logging';
import { ZoteroPreferenceStore } from './core/preference-store';
import { migrateAppearancePreferences } from './core/appearance-preferences';
import { BuiltinModuleRuntime } from './core/module-runtime';
import {
  migrateBindingPreferences,
  migrateInteractionPreferences,
  migrateReaderPreferences,
} from './core/preferences';
import { createMainWindowController } from './main/controller';
import { createReaderController } from './reader/controller';
import { moduleStartupFlags } from './platform/module-startup';
import { registerNativeUIResources } from './platform/native-ui';
import { workspaceExtensionEngine } from './modules/extensions/workspace';
import { SettingsSnapshotController } from './settings-snapshots/controller';
import { SettingsSnapshotService } from './settings-snapshots/service';
import { createSettingsTemplateCatalog } from './settings-snapshots/catalog';
import { createManagedSettingsSnapshots } from './settings-snapshots/managed';
import { createSettingsFileCodec } from './settings-snapshots/codec';
import { createSettingsSnapshotFiles } from './platform/settings-snapshots-files';
import type {
  ManagedSettingsSnapshotsPort,
  SettingsTemplateCatalogPort,
} from './settings-snapshots/ports';
import { nativeObjectIdentity } from './platform/cross-compartment';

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
  readonly #settingsSnapshots: SettingsSnapshotController;
  readonly #snapshotCatalog: SettingsTemplateCatalogPort;
  readonly #managedSnapshots: ManagedSettingsSnapshotsPort;
  readonly #mainWindows = new Map<Window, { owner: MainWindow; releaseSnapshots: () => void }>();
  readonly #reader: ReaderControllerApi;
  readonly #main: MainWindowControllerApi;
  readonly api: ZoteroNeoPublicApi;
  #context: AddonContext | null = null;
  #preferencesRegistered = false;
  #releaseNativeUI: (() => void) | null = null;

  constructor(preferences: ZoteroPreferenceStore) {
    this.#preferences = preferences;
    const version = (): string => {
      if (!this.#context) throw new Error('Settings snapshots require an initialized addon');
      return this.#context.version;
    };
    this.#snapshotCatalog = createSettingsTemplateCatalog(version);
    const snapshots = new SettingsSnapshotService(
      () => this.#snapshotCatalog.adapters,
      () => ({
        neo: version(),
        zotero: Zotero.version,
      }),
      workspaceExtensionEngine.capture,
    );
    const codec = createSettingsFileCodec();
    this.#managedSnapshots = createManagedSettingsSnapshots(
      snapshots,
      codec,
      this.#snapshotCatalog,
    );
    this.#settingsSnapshots = new SettingsSnapshotController(
      snapshots,
      codec,
      createSettingsSnapshotFiles(),
      (message) => this.#logger.debug(message),
      {
        catalog: this.#snapshotCatalog,
        managed: this.#managedSnapshots,
        extensions: workspaceExtensionEngine,
      },
    );
    this.#modules = new BuiltinModuleRuntime(
      this.#preferences,
      this.#logger,
      moduleStartupFlags(this.#preferences),
    );
    this.#reader = createReaderController({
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
      settingsSnapshots: this.#settingsSnapshots,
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
    for (const { releaseSnapshots } of this.#mainWindows.values()) failure.run(releaseSnapshots);
    this.#mainWindows.clear();
    failure.run(() => this.#managedSnapshots.dispose());
    failure.run(() => this.#snapshotCatalog.dispose());
    failure.run(() => this.#settingsSnapshots.dispose());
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
    const previous = this.#mainWindows.get(identity);
    const owner = previous?.owner ?? window;
    previous?.releaseSnapshots();
    this.#mainWindows.set(identity, {
      owner,
      releaseSnapshots: this.#managedSnapshots.start(owner),
    });
    this.#main.addWindow(owner);
  }

  removeFromWindow(window: MainWindow): void {
    const identity = nativeObjectIdentity(window);
    const entry = this.#mainWindows.get(identity);
    const owner = entry?.owner ?? window;
    this.#mainWindows.delete(identity);
    const failure = new CleanupFailure();
    if (entry) failure.run(entry.releaseSnapshots);
    failure.run(() => this.#settingsSnapshots.closeOwner(owner));
    failure.run(() => this.#main.removeWindow(owner));
    failure.rethrow();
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
