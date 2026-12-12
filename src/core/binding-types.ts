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

export interface BindingNode {
  readonly action?: ActionId;
  readonly children?: Readonly<Record<string, BindingNode | undefined>>;
}

interface WritableBindingNode {
  action?: ActionId;
  children?: Record<string, WritableBindingNode | undefined>;
}

function bindingTree(entries: readonly BindingEntry[], mode: BindingContext): BindingNode {
  const root: WritableBindingNode = {};
  const nodes = [root];
  for (const entry of entries) {
    if (entry.mode !== mode) continue;
    let node = root;
    for (const token of entry.tokens) {
      const children = (node.children ??= Object.create(null));
      let child = children[token];
      if (!child) {
        children[token] = child = {};
        nodes.push(child);
      }
      node = child;
    }
    node.action = entry.action;
  }
  for (const node of nodes) {
    if (node.children) Object.freeze(node.children);
    Object.freeze(node);
  }
  return root;
}

/** Effective bindings admitted by the input codec. Projections reuse the original entries. */
export class BindingSnapshot {
  readonly entries: readonly BindingEntry[];
  #bindings?: BindingLookup;
  #roots?: Partial<Record<BindingContext, BindingNode>>;

  constructor(entries: readonly BindingEntry[]) {
    this.entries = Object.freeze(entries);
  }

  /** Match and guide share only the paths of this effective, mode-owned keymap. */
  node(mode: BindingContext, prefix: readonly KeyToken[]): BindingNode | undefined {
    const roots = (this.#roots ??= {});
    let node = (roots[mode] ??= bindingTree(this.entries, mode));
    for (const token of prefix) {
      const child = node.children?.[token];
      if (!child) return undefined;
      node = child;
    }
    return node;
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
