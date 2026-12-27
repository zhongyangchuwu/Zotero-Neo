import type { ActionId } from './actions';
import type { ItemRef } from './item-ref';

/** Display provenance and PDF target geometry, never an object from the host. */
export interface JumpTrailDetail {
  readonly source: 'Library' | 'Bases' | 'PDF' | 'Gallery' | 'Refs';
  readonly label?: string;
  readonly rect?: readonly [number, number, number, number];
  /** Zero-based target page if it differs from the captured viewport anchor. */
  readonly pageIndex?: number;
}

/** PDF coordinates and view identity, without content-compartment objects. */
export interface ReaderJumpPosition {
  readonly primary: boolean;
  readonly pageIndex: number;
  readonly top: number;
  readonly left: number;
}

/** A tab ID is a hint; attachment identity survives closing and reopening its tab. */
export interface ReaderJumpLocation {
  readonly kind: 'reader';
  readonly tabID: string;
  readonly libraryID: number;
  readonly itemID: number;
  readonly position?: ReaderJumpPosition;
  readonly trail?: JumpTrailDetail;
}

interface TabNavigationLocation {
  readonly kind: 'tab';
  readonly tabID: string;
  readonly trail?: JumpTrailDetail;
}

export interface LibraryNavigationLocation {
  readonly kind: 'library';
  readonly tabID: string;
  readonly scopeIDs: readonly string[];
  readonly quickSearchText: string;
  readonly tags: readonly string[];
  readonly advancedSearch: boolean;
  readonly cursor?: ItemRef;
  readonly panel: 'collections' | 'items';
  readonly trail?: JumpTrailDetail;
}

export type NavigationLocation =
  | TabNavigationLocation
  | LibraryNavigationLocation
  | ReaderJumpLocation;

export type NavigationSurface = 'main' | 'reader';

export type TraversalAction = 'navigateBack' | 'navigateForward';
export type MainPanelNavigationAction =
  | 'mainNavDown'
  | 'mainNavUp'
  | 'mainNavFirst'
  | 'mainNavLast'
  | 'mainOpenPDF';

type ActionIntent<
  Action extends ActionId,
  Surface extends NavigationSurface = NavigationSurface,
> = Readonly<{ kind: 'action'; action: Action; surface: Surface }>;

type RoutedActionIntent =
  | (ActionIntent<MainPanelNavigationAction, 'main'> & {
      readonly mainPanel: LibraryNavigationLocation['panel'];
    })
  | ActionIntent<'mainActivate' | 'findCollections', 'main'>
  | ActionIntent<'showInLibrary' | 'prevAnnotation' | 'nextAnnotation', 'reader'>
  | (ActionIntent<'firstPage' | 'lastPage', 'reader'> & {
      readonly readerPath: 'explicit-page' | 'fallback-scroll';
    })
  | (ActionIntent<'followLink', 'reader'> & {
      readonly readerPath: 'internal-link' | 'external-link';
    });

type EventIntent =
  | Readonly<{
      kind: 'event';
      event: 'main-local-find.confirm' | 'main-selection-panel.reveal';
      surface: 'main';
    }>
  | Readonly<{
      kind: 'event';
      event: 'reader-mark.jump' | 'reader-caption.jump' | 'reader-visual.jump';
      surface: 'reader';
    }>;

export type NavigationIntent = (
  | RoutedActionIntent
  | ActionIntent<Exclude<ActionId, RoutedActionIntent['action'] | TraversalAction>>
  | EventIntent
  | Readonly<{ kind: 'ecosystem-jump'; source: string }>
) & {
  /** Internal metadata for the destination, only retained on a committed jump. */
  readonly destinationTrail?: JumpTrailDetail;
  /** Invocation/view ownership, independent of the window's history epoch. */
  readonly isCurrent?: () => boolean;
};

export type NavigationEvidence = 'settled-change' | 'native-hard' | 'managed-final';

export type HistoryDecision =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'traverse' }
  | { readonly kind: 'record'; readonly evidence: NavigationEvidence };

/** The history epoch is shared by ordered traversals. Each attempt owns its own guard. */
export interface NavigationAttempt {
  readonly epoch: number;
  readonly policy: HistoryDecision;
  isCurrent(): boolean;
}

type UncompletedNavigation =
  | { readonly kind: 'unchanged' | 'unavailable' | 'cancelled' | 'stale' }
  | { readonly kind: 'failed'; readonly error: unknown };

export type NavigationOutcome =
  | UncompletedNavigation
  | {
      readonly kind: 'completed';
      readonly evidence: NavigationEvidence;
      readonly destination?: NavigationLocation;
    };

type TraversalOutcome =
  | UncompletedNavigation
  | {
      readonly kind: 'completed';
      readonly evidence: 'managed-final';
      readonly targetIndex: number;
    };

/** Inline motion must commit before the next key. Deferred work may come from another realm. */
export type NavigationCompletion<Outcome = NavigationOutcome> = Outcome | Promise<Outcome>;

export type StartNavigationTraversal = (attempt: NavigationAttempt) => NavigationCompletion<
  TraversalOutcome & {
    readonly departure?: NavigationLocation | null;
    readonly readerRemap?: { readonly location: ReaderJumpLocation; readonly tabID: string };
    readonly isDestinationCurrent?: () => boolean;
  }
>;

export interface NavigationOperation {
  readonly dispatch: 'inline' | 'serial-navigation';
  /** Ordinary movement does not supersede jumps unless its recording policy is enabled. */
  readonly admission?: 'replace' | 'motion';
  /** Exact Reader pane or other narrow capture; otherwise use the window adapter. */
  readonly capture?: () => NavigationLocation | null;
  readonly destinationPanel?: 'collections' | 'items';
  start(attempt: NavigationAttempt): NavigationCompletion;
}

export type NavigationResult = (NavigationOutcome | TraversalOutcome) & {
  readonly recorded: boolean;
};

export interface NavigationExecution {
  isCurrent(): boolean;
  readonly result: NavigationCompletion<NavigationResult>;
}

/** The Reader host already observed a native hard point. This port never dispatches it again. */
export interface NativeHardNavigationReceipt {
  readonly source: ReaderJumpLocation;
  readonly destination: ReaderJumpLocation;
  readonly isCurrent: () => boolean;
}

export interface NavigationPort {
  execute(intent: NavigationIntent, operation: NavigationOperation): NavigationExecution;
  observeNativeHard(receipt: NativeHardNavigationReceipt): void;
}
