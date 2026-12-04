import type { ActionId } from './actions';

export const BINDING_CONTEXTS = [
  'reader-normal',
  'reader-select',
  'main-normal',
  'main-select',
  'reader-outline',
  'reader-marks',
  'reader-annotations',
  'reader-thumbnails',
  'picker-input',
  'picker-list',
  'plugins-input',
  'plugins-list',
] as const;

export type BindingContext = (typeof BINDING_CONTEXTS)[number];
export type BindingKey = `${BindingContext}:${string}`;
/** Rows supplied to the codec or the legacy expression editor. */
export type BindingMap = Readonly<Record<BindingKey, ActionId>>;
type BindingLookup = Readonly<Partial<BindingMap>>;

declare const keyToken: unique symbol;
/** One nonempty runtime key, not a string in saved notation. */
export type KeyToken = string & { readonly [keyToken]: true };

export interface BindingSequence {
  readonly key: BindingKey;
  readonly mode: BindingContext;
  readonly sequence: string;
  readonly tokens: readonly KeyToken[];
}

export interface BindingEntry extends BindingSequence {
  readonly action: ActionId;
}

/** Effective bindings admitted by the input codec. Projections reuse the original entries. */
export class BindingSnapshot {
  readonly entries: readonly BindingEntry[];
  #bindings?: BindingLookup;

  constructor(entries: readonly BindingEntry[]) {
    this.entries = Object.freeze(entries);
  }

  /** Sparse lookup for consumers that read or edit a binding by its saved key. */
  get bindings(): BindingLookup {
    if (!this.#bindings) {
      const bindings: Partial<Record<BindingKey, ActionId>> = {};
      for (const { key, action } of this.entries) bindings[key] = action;
      this.#bindings = Object.freeze(bindings);
    }
    return this.#bindings;
  }
}
