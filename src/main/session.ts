import { CleanupScope } from '../core/cleanup';
import { InputRuntime } from '../input/runtime';
import type { MainWindow } from '../core/contracts';
import { mainStartupFocus, type PreferencePresenceReader } from '../core/preferences';
import type { PreferenceStore } from '../core/preference-store';
import type { BuiltinModuleRuntime, BuiltinModuleScope } from '../core/module-runtime';
import type { TagModule } from '../modules/tags';
import type { ExtensionsModule } from '../modules/extensions';
import type { CollectionsModule } from '../modules/collections';
import type { WorksetsModule } from '../modules/worksets';
import type { LibraryModule } from '../modules/library';
import type { NotesModule } from '../modules/notes';
import type { WorkspaceModule } from '../modules/workspace';
import { PrefixGuideRuntime } from '../ui/key-guide-runtime';
import { ThemeManager } from '../ui/theme';
import type { NativeReactView } from '../platform/native-ui-contracts';
import type { MainNoticeReactModel } from './notice-react-model';
import { PickerRuntime } from './picker/runtime';
import { InteractionAppearanceManager } from './interaction-appearance';
import { NavigationHistoryState } from '../navigation/history';
import type { NavigationCoordinator } from '../navigation/coordinator';
import { MainFocusOwnership } from './focus-ownership';
import { SettingsCenter } from './settings-center';
import type { MainItemDecorationRegistration } from './item-state-decoration';

export type MainPanel = 'collections' | 'items';

/** One lifetime for the whole window. Library-specific observers are replaceable. */
export class MainWindowSession {
  readonly cleanup = new CleanupScope();
  readonly window: MainWindow;
  readonly theme: ThemeManager;
  readonly interactionAppearance: InteractionAppearanceManager;
  readonly settings: SettingsCenter;
  modules?: {
    readonly scope: BuiltinModuleScope<'main'>;
    readonly tags: TagModule | null;
    readonly extensions: ExtensionsModule | null;
    readonly collections: CollectionsModule | null;
    readonly worksets: WorksetsModule | null;
    readonly library: LibraryModule | null;
    readonly notes: NotesModule | null;
    readonly workspace: WorkspaceModule | null;
  };
  syncLibrary?: () => void;
  readonly status: HTMLElement;
  statusView: NativeReactView<MainNoticeReactModel> | null = null;
  statusTimer: number | undefined;
  readonly focusOwnership: MainFocusOwnership;
  activePanel: MainPanel = 'items';
  readonly input: InputRuntime;
  readonly prefixGuide: PrefixGuideRuntime;
  readonly jumpHistory = new NavigationHistoryState();
  navigationCoordinator: NavigationCoordinator | null = null;
  picker = new PickerRuntime();
  itemDecoration: MainItemDecorationRegistration | null = null;
  constructor(
    window: MainWindow,
    preferences: PreferenceStore & PreferencePresenceReader,
    modules: BuiltinModuleRuntime,
    mayClaimInitialLibraryFocus = false,
  ) {
    this.window = window;
    try {
      this.theme = new ThemeManager(window, preferences);
      this.cleanup.add(() => this.theme.dispose());
      this.interactionAppearance = new InteractionAppearanceManager(preferences, this.theme);
      this.cleanup.add(() => this.interactionAppearance.dispose());
      this.settings = new SettingsCenter(
        window,
        this.theme,
        this.interactionAppearance,
        preferences,
        modules,
      );
      this.cleanup.add(() => this.settings.close());
      this.input = new InputRuntime(window);
      this.prefixGuide = new PrefixGuideRuntime(window);
      this.focusOwnership = new MainFocusOwnership(
        window,
        this,
        mayClaimInitialLibraryFocus && mainStartupFocus(preferences) === 'items',
      );
      this.cleanup.add(() => this.focusOwnership.dispose());
      const doc = window.document;
      this.status = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
      this.status.className = 'neo-appearance neo-toast';
      this.status.setAttribute('aria-live', 'polite');
      this.cleanup.add(() => {
        try {
          this.statusView?.dispose();
        } finally {
          this.statusView = null;
          this.status.remove();
        }
      });
      (doc.body ?? doc.documentElement).append(this.status);
      this.cleanup.add(this.theme.add(this.status));
      this.cleanup.add(() => this.input.dispose());
      this.cleanup.add(() => this.prefixGuide.dispose());
      this.cleanup.add(() => {
        const timer = this.statusTimer;
        this.statusTimer = undefined;
        this.window.clearTimeout(timer);
      });
    } catch (error) {
      this.cleanup.dispose();
      throw error;
    }
  }
  dispose(): void {
    this.navigationCoordinator?.dispose();
    this.navigationCoordinator = null;
    this.jumpHistory.dispose();
    this.cleanup.dispose();
  }
}
