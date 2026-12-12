import { describe, expect, it } from 'vitest';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import type { ItemRef } from '../../src/core/item-ref';

const a: ItemRef = { libraryID: 1, itemID: 10 };
const b: ItemRef = { libraryID: 1, itemID: 11 };
const c: ItemRef = { libraryID: 2, itemID: 10 };

describe('SelectionStore', () => {
  it('keys the workset by stable library/item identity', () => {
    const store = new SelectionStore();

    expect(store.add(a)).toBe(true);
    expect(store.add({ ...a })).toBe(false);
    expect(store.add(c)).toBe(true);

    expect(store.size).toBe(2);
    expect(store.has(a)).toBe(true);
    expect(store.has(c)).toBe(true);
    expect(store.values()).toEqual([a, c]);
  });

  it('toggles single members without depending on row indexes', () => {
    const store = new SelectionStore();

    expect(store.toggle(a)).toBe(true);
    expect(store.has(a)).toBe(true);
    expect(store.toggle(a)).toBe(false);
    expect(store.has(a)).toBe(false);
  });

  it('applies the Visual target all-or-none toggle rule', () => {
    const store = new SelectionStore();
    store.add(a);
    store.add(c);

    expect(store.toggleTarget([a, b, c])).toBe('added');
    expect(store.values()).toEqual([a, c, b]);

    expect(store.toggleTarget([a, b, c])).toBe('removed');
    expect(store.empty).toBe(true);
  });

  it('deduplicates a target and ignores invalid identities', () => {
    const store = new SelectionStore();

    expect(
      store.toggleTarget([a, { ...a }, { libraryID: 0, itemID: 20 }, { libraryID: 1, itemID: -1 }]),
    ).toBe('added');
    expect(store.values()).toEqual([a]);

    expect(store.clear()).toBe(true);
    expect(store.clear()).toBe(false);
    expect(store.toggleTarget([])).toBe('unchanged');
  });

  it('rejects malformed identities before they can erase a real selection or notify its consumers', () => {
    const store = new SelectionStore();
    const projections: string[] = [];
    store.observe(() => projections.push(`status:${store.size}`));
    store.observe(() => {
      throw new Error('detached view');
    });
    store.observe(() => projections.push(`panel:${store.size}`));
    store.add(a);
    for (const libraryID of [1.5, Number.NaN, Infinity, '1' as unknown as number]) {
      const invalid = { ...a, libraryID };
      expect(store.add(invalid)).toBe(false);
      expect(store.toggleTarget([invalid])).toBe('unchanged');
      expect(store.remove(invalid)).toBe(false);
    }
    expect(store.values()).toEqual([a]);
    expect(projections).toEqual(['status:1', 'panel:1']);
  });

  it('notifies observers once for each logical workset change', () => {
    const store = new SelectionStore();
    let changes = 0;
    const stop = store.observe(() => {
      changes += 1;
    });

    store.add(a);
    store.add(a);
    store.toggleTarget([a, b, c]);
    store.toggleTarget([a, b, c]);
    expect(changes).toBe(3);

    stop();
    store.add(a);
    expect(changes).toBe(3);
  });
});
