import type { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { CleanupScope } from '../../core/cleanup';
import type { PickerItem, PickerScope } from './model';
import type { PickerOpenOptions, PickerPane, PickerProvider } from './types';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { PickerReactModel } from './react-model';

export interface PickerFocus {
  readonly window: Window | null;
  readonly document: Document;
  readonly element: Element | null;
  readonly outerElement: Element | null;
}

/** Mutable runtime state owned by one active Main-window picker instance. */
export class PickerRuntime {
  readonly cleanup = new CleanupScope();
  options: PickerOpenOptions | null = null;
  get open(): boolean {
    return this.options !== null;
  }
  isCurrent: () => boolean = () => false;
  ownsView: (() => boolean) | null = null;
  scope: PickerScope = 'all';
  view: NativeReactView<PickerReactModel> | null = null;
  status = '';
  #projection = 0;
  load: {
    phase: 'loading' | 'ready' | 'failed';
    source?: PickerProvider;
    selectedID?: PickerItem['id'];
  } = {
    phase: 'loading',
  };
  get provider(): PickerProvider | null {
    return this.load.source ?? this.options?.source ?? null;
  }
  get activeItem(): PickerItem | undefined {
    return this.filtered[this.selected];
  }
  get selectedID() {
    return this.load.phase === 'ready' ? this.activeItem?.id : this.load.selectedID;
  }
  overlay: HTMLElement | null = null;
  input: HTMLInputElement | null = null;
  composing = false;
  committedQuery = '';
  queue: Promise<void> | null = null;
  get confirming(): boolean {
    return this.queue !== null;
  }
  get activationBlocked(): boolean {
    return this.confirming || this.composing;
  }
  sourceButton: HTMLButtonElement | null = null;
  results: HTMLElement | null = null;
  preview: HTMLElement | null = null;
  items: PickerItem[] = [];
  filtered: PickerItem[] = [];
  selected = 0;
  get panes() {
    return this.options?.layout?.panes ?? 2;
  }
  /** IDs survive filtering; the snapshots support providers whose queries return only visible rows. */
  marked: Map<PickerItem['id'], PickerItem> | null = null;
  focusPane: PickerPane = 'search';
  localBindings: LocalBindingRuntime | null = null;
  origin: PickerFocus | null = null;

  render(project: (picker: PickerRuntime) => PickerReactModel): void {
    const { view } = this;
    if (!view || !this.isCurrent()) return;
    // Provider presentation can reenter input. Only the newest projection reaches the DOM.
    const revision = ++this.#projection;
    const model = project(this);
    if (revision !== this.#projection || !this.isCurrent()) return;
    view.update(model);
    if (revision === this.#projection && this.isCurrent()) this.scrollSelection();
  }

  scrollSelection(): void {
    this.results?.children[this.selected]?.scrollIntoView({ block: 'nearest' });
  }
}
