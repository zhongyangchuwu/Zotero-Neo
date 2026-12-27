import type { PickerItem } from './model';

export type PickerPane = 'search' | 'list' | 'preview';

export interface PickerPreview {
  readonly title: string;
  readonly body: string;
  readonly meta?: string;
  readonly sections?: readonly PickerPreviewSection[];
}

export interface PickerPreviewSection {
  readonly title: string;
  readonly count: number;
  readonly names: readonly string[];
  readonly more?: string;
}

export interface PickerContinuation {
  readonly keepOpen: true;
  readonly source?: PickerProvider;
  /** A new source can switch between a multi-select step and a single-choice step. */
  readonly multiSelect?: boolean;
  readonly query?: string;
  readonly message?: string;
}
export type PickerConfirmationResult = void | PickerContinuation;

export type PickerConfirm = (
  item: PickerItem,
  openInWindow: boolean,
) => Promise<PickerConfirmationResult> | PickerConfirmationResult;
export type PickerConfirmMany = (
  items: readonly PickerItem[],
  openInWindow: boolean,
) => Promise<PickerConfirmationResult> | PickerConfirmationResult;
export type PickerCloseReason = 'cancel' | 'confirm' | 'retire';

/**
 * One invocation of the shared candidate surface.
 *
 * The caller owns the candidate source and semantic confirmation.
 */
export interface PickerOpenOptions {
  readonly confirm?: PickerConfirm;
  readonly layout?: { readonly panes?: 1 | 2; readonly compact?: boolean };
  readonly multiSelect?: boolean;
  readonly confirmMany?: PickerConfirmMany;
  readonly closeBeforeConfirm?: boolean;
  readonly source: PickerProvider;
  /** Reload the same source without replacing the invocation or its current query. */
  readonly observeSource?: (listener: () => void) => () => void;
  readonly onClose?: (reason: PickerCloseReason) => void;
}

export interface PickerTarget {
  readonly summary: string;
  readonly names: string;
  readonly workset: boolean;
}

/** Candidate data/presentation contract for the shared search/list/preview surface. */
export interface PickerProvider {
  readonly title: string;
  readonly target?: PickerTarget;
  readonly placeholder: string;
  readonly confirmLabel?: string;
  readonly initialFocusPane?: PickerPane;
  readonly loadingText?: string;
  readonly help?: { readonly query: string; readonly list: string };
  /** Explicit data-source switch that keeps this invocation's semantic confirmation. */
  readonly alternateSource?: {
    readonly label: string;
    readonly provider: () => PickerProvider;
  };
  load(): Promise<PickerItem[]>;
  /** Bounded native query; superseded results are discarded by the shell. */
  query?(query: string): Promise<PickerItem[]>;
  rowText(item: PickerItem, index: number): string;
  preview(item: PickerItem): PickerPreview;
  /** Optional pure candidate projection/ranking for domain-shaped queries. */
  filterItems?(items: readonly PickerItem[], query: string): PickerItem[];
  /**
   * Optional query refinement for non-terminal candidates such as virtual tag namespaces.
   * Returning a string keeps the chooser open and replaces the query instead of confirming.
   */
  refineQuery?(item: PickerItem): string | null;
  emptyText?(query: string): string;
  countText?(filtered: number, items: number): string;
}
