import type { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { CleanupScope } from '../../core/cleanup';
import type { PickerItem, PickerScope } from './model';
import type { PickerOpenOptions, PickerProvider } from './types';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { PickerReactModel } from './react-model';

/** Mutable runtime state owned by one active Main-window picker instance. */
export class PickerRuntime {
  readonly cleanup = new CleanupScope();
  options: PickerOpenOptions | null = null;
  get open(): boolean {
    return this.options !== null;
  }
  ownsView: (() => boolean) | null = null;
  scope: PickerScope = 'all';
  view: NativeReactView<PickerReactModel> | null = null;
  status = '';
  loadingText = '';
  loadError = '';
  overlay: HTMLElement | null = null;
  input: HTMLInputElement | null = null;
  composing = false;
  committedQuery = '';
  queryRevision = 0;
  queue: Promise<void> | null = null;
  get confirming(): boolean {
    return this.queue !== null;
  }
  sourceButton: HTMLButtonElement | null = null;
  results: HTMLElement | null = null;
  preview: HTMLElement | null = null;
  items: PickerItem[] = [];
  filtered: PickerItem[] = [];
  selected = 0;
  panes: 1 | 2 = 2;
  /** IDs survive filtering; the snapshots support providers whose queries return only visible rows. */
  marked: Map<PickerItem['id'], PickerItem> | null = null;
  /** Selected identity retained until the current source/query produces authoritative results. */
  pendingSelectionID: PickerItem['id'] | undefined;
  focusPane: 'search' | 'list' | 'preview' = 'search';
  provider: PickerProvider | null = null;
  localBindings: LocalBindingRuntime | null = null;
  previousElement: Element | null = null;
  previousWindow: Window | null = null;
}
