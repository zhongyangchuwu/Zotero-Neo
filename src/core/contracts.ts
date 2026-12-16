import type { ActionId, WindowCommand } from './actions';
import type { BindingSnapshot, BindingContext } from './binding-types';
import type { ItemTargetSet } from './item-target';
import type { Logger } from './logging';
import type { PreferenceStore } from './preference-store';
import type { PreferencePresenceReader } from './preferences';
import type { BuiltinModuleRuntime } from './module-runtime';
import type { NavigationPort, ReaderJumpLocation } from './navigation';

/** Business owners use standard DOM windows; native Zotero fields stay in Toolkit. */
export type MainWindow = Window;

type CommandPaletteMode = 'normal' | 'main';

export interface CommandPaletteContext {
  readonly mode: CommandPaletteMode;
  readonly bindingMode: BindingContext;
  readonly actions: readonly ActionId[];
  readonly bindings: BindingSnapshot;
  readonly language: 'en' | 'zh-CN';
  readonly execute: (action: ActionId, count: number) => void;
  /** Exact initiating targets and lifetime for optional Actions & Tags commands. */
  readonly actionsTagsTarget?: {
    readonly itemIDs: readonly number[];
    readonly isCurrent: () => boolean;
  };
}

/** Stable, DOM-free snapshot passed to Selection Actions and other Zotero plugins. */
export interface ReaderSelectionContext {
  readonly text: string;
  readonly itemID: number | null;
  readonly pageLabel: string | null;
  readonly position: string | null;
}

export type ReaderSelectionActionOutcome =
  | { readonly title?: string; readonly body: string }
  | { readonly status: string }
  | { readonly retired: true };

export interface ReaderSelectionActionDefinition {
  readonly id: string;
  readonly label: string;
  readonly isAvailable?: (context: ReaderSelectionContext) => boolean;
  readonly run: (
    context: ReaderSelectionContext,
  ) => void | ReaderSelectionActionOutcome | Promise<void | ReaderSelectionActionOutcome>;
}

/** Observer topic fired after Zotero.Neo.reader becomes available or is removed. */
export const NEO_READER_API_CHANGED = 'zotero-neo-reader-api-changed';

export interface ReaderSelectionApi {
  getSelection(): ReaderSelectionContext | null;
  registerSelectionAction(action: ReaderSelectionActionDefinition): () => void;
}

export interface ReaderCaptionChoice {
  readonly kind: 'figure' | 'table';
  readonly label: string;
  readonly title: string;
  readonly page: number;
}

/** One catalog invocation, anchored to the Reader pane that supplied its rows. */
export interface ReaderCaptionPickerRequest {
  readonly isCurrent: () => boolean;
  readonly load: () => Promise<readonly ReaderCaptionChoice[] | null>;
  readonly confirm: (index: number) => Promise<void>;
}

/** Window-only commands and typed requests with explicit Reader-owned targets. */
export interface ReaderMainOperations {
  windowCommand(owner: MainWindow | null, command: WindowCommand, count: number): void;
  openNotesPicker(owner: MainWindow | null, itemID: number | undefined): void;
  openReaderCaptionPicker(
    owner: MainWindow,
    request: ReaderCaptionPickerRequest,
    onClose: (restoreFocus: boolean) => void,
  ): (() => void) | null;
  openZoteroBasesFromReader(
    ownerWindow: MainWindow | null,
    showStatus: (message: string) => void,
  ): void;
  navigationForReader(ownerWindow: MainWindow | null): NavigationPort | null;
  showReaderItemInLibrary(ownerWindow: MainWindow | null, targets: ItemTargetSet<'reader'>): void;
  openReaderTagPicker(
    ownerWindow: MainWindow | null,
    targets: ItemTargetSet<'reader'>,
    present: boolean,
  ): void;
  openReaderCollectionPicker(
    ownerWindow: MainWindow | null,
    present: boolean,
    resolveTargets: () => ItemTargetSet<'reader'>,
  ): void;
  openCommandPalette(window: MainWindow, context: CommandPaletteContext): void;
}

export interface ReaderControllerApi extends ReaderSelectionApi {
  start(pluginId: string): void;
  shutdown(): void;
  rescan(window: MainWindow): void;
  deactivateInactive(window: MainWindow, activeTabID: string | null): void;
  forwardKey(event: KeyboardEvent, window: MainWindow): void;
  captureJumpLocation(tabID: string, itemID?: number): ReaderJumpLocation | null;
  restoreJumpLocation(
    window: MainWindow,
    location: ReaderJumpLocation,
    isCurrent: () => boolean,
  ): Promise<string | null>;
}

export interface MainWindowControllerApi extends ReaderMainOperations {
  openSettings(owner?: Window | null): boolean;
  addWindow(window: MainWindow): void;
  firstWindow(): MainWindow | undefined;
  syncLibrary(window: MainWindow): void;
  removeWindow(window: MainWindow): void;
  shutdown(): void;
}

export interface ReaderControllerDependencies {
  readonly modules: BuiltinModuleRuntime;
  readonly preferences: PreferenceStore & PreferencePresenceReader;
  readonly logger: Logger;
  readonly main: ReaderMainOperations;
}

export interface MainWindowControllerDependencies {
  readonly modules: BuiltinModuleRuntime;
  readonly preferences: PreferenceStore & PreferencePresenceReader;
  readonly logger: Logger;
  readonly reader: Pick<
    ReaderControllerApi,
    'rescan' | 'deactivateInactive' | 'forwardKey' | 'captureJumpLocation' | 'restoreJumpLocation'
  >;
  readonly identity: <T extends object>(value: T) => T;
  readonly mayClaimInitialLibraryFocus: () => boolean;
  readonly openTutor: (owner: MainWindow) => void;
}
