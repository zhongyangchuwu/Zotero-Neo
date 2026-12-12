import type { ItemRef } from '../../core/item-ref';

function keyOf(ref: ItemRef): string {
  return `${ref.libraryID}:${ref.itemID}`;
}

function validRef(ref: ItemRef): boolean {
  return (
    Number.isInteger(ref.libraryID) &&
    ref.libraryID > 0 &&
    Number.isInteger(ref.itemID) &&
    ref.itemID > 0
  );
}

/**
 * Session-scoped explicit Library workset.
 *
 * Zotero remains authoritative for Item data. This store owns only stable
 * identities so a workset can survive row reordering and temporary invisibility
 * in the current item tree.
 */
export class SelectionStore {
  readonly #items = new Map<string, ItemRef>();
  readonly #listeners = new Set<() => void>();

  get size(): number {
    return this.#items.size;
  }

  get empty(): boolean {
    return this.#items.size === 0;
  }

  has(ref: ItemRef): boolean {
    return this.#items.has(keyOf(ref));
  }

  values(): readonly ItemRef[] {
    return [...this.#items.values()];
  }

  observe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  add(ref: ItemRef): boolean {
    if (!this.insert(ref)) return false;
    this.emitChange();
    return true;
  }

  private insert(ref: ItemRef): boolean {
    if (!validRef(ref)) return false;
    const key = keyOf(ref);
    if (this.#items.has(key)) return false;
    this.#items.set(key, { libraryID: ref.libraryID, itemID: ref.itemID });
    return true;
  }

  remove(ref: ItemRef): boolean {
    const changed = this.#items.delete(keyOf(ref));
    if (changed) this.emitChange();
    return changed;
  }

  /** A membership lasts from add to remove. A later add of the same ID owns a new object. */
  removeCaptured(refs: readonly ItemRef[]): boolean {
    const before = this.size;
    for (const ref of refs) {
      const key = keyOf(ref);
      if (this.#items.get(key) === ref) this.#items.delete(key);
    }
    if (this.size === before) return false;
    this.emitChange();
    return true;
  }

  clear(): boolean {
    if (!this.#items.size) return false;
    this.#items.clear();
    this.emitChange();
    return true;
  }

  toggle(ref: ItemRef): boolean {
    if (this.has(ref)) {
      this.remove(ref);
      return false;
    }
    this.add(ref);
    return this.has(ref);
  }

  /**
   * Toggle one logical target using the v0.2 all-or-none rule:
   * remove the target only when every valid member is already selected;
   * otherwise add every valid member.
   */
  toggleTarget(refs: readonly ItemRef[]): 'added' | 'removed' | 'unchanged' {
    const remove = !refs.some((ref) => validRef(ref) && !this.has(ref));
    const before = this.size;
    for (const ref of refs) {
      if (remove) this.#items.delete(keyOf(ref));
      else this.insert(ref);
    }
    if (this.size === before) return 'unchanged';
    this.emitChange();
    return remove ? 'removed' : 'added';
  }

  private emitChange(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {}
    }
  }
}
