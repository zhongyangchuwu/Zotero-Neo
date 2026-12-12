import { strict as assert } from 'node:assert';
import { it } from 'vitest';
import type { NavigationLocation, NavigationOutcome } from '../../src/core/navigation';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import { NavigationCoordinator } from '../../src/navigation/coordinator';
import { NavigationHistoryState } from '../../src/navigation/history';

const tab = (tabID: string): NavigationLocation => ({ kind: 'tab', tabID });

it('keeps distinct workspaces, filters, and split PDF views even at identical coordinates', () => {
  const history = new NavigationHistoryState();
  const library = {
    kind: 'library',
    tabID: 'left',
    panel: 'items',
    scopeIDs: ['C1'],
    tags: ['a', 'b'],
    quickSearchText: '',
    advancedSearch: false,
    cursor: { libraryID: 1, itemID: 7 },
  } as const;
  const filtered = { ...library, tags: ['b', 'c'] };
  const group = { ...filtered, cursor: { libraryID: 2, itemID: 7 } };
  assert.equal(history.append(library, { ...library, tags: ['b', 'a'] }), false);
  history.append(library, filtered);
  history.append(filtered, group);
  history.refresh({ ...group, tabID: 'right' });
  assert.deepEqual(history.locations, [library, filtered, group]);

  const position = { primary: true, pageIndex: 1, top: 0, left: 0 };
  const pdf = { kind: 'reader', tabID: 'old', libraryID: 1, itemID: 9, position } as const;
  const split = { ...pdf, position: { ...position, primary: false } };
  const replacement = { ...pdf, libraryID: 2 };
  history.append(group, pdf);
  history.append(pdf, split);
  history.append(split, replacement);
  history.remapReaderTab(pdf, 'reopened');
  assert.deepEqual(history.locations.slice(3), [
    { ...pdf, tabID: 'reopened' },
    { ...split, tabID: 'reopened' },
    replacement,
  ]);
});

// Two stacks are the oracle, not a second implementation of the bounded array/cursor.
// Domain: completed, exact tab landings. No refresh, attachment reopening or host rounding.
it('agrees with two stacks for every five-step path through three tabs, Back and Forward', async () => {
  const alphabet = 'ABC<>';
  for (let trace = 0; trace < alphabet.length ** 5; trace++) {
    const back: string[] = [],
      forward: string[] = [];
    let active = 'A';
    const history = new NavigationHistoryState();
    const port = new NavigationCoordinator(history, {
      capture: () => tab(active),
      isCurrent: () => true,
      onError: (e) => {
        throw e;
      },
      onTraversalCommitted: () => {},
    });
    for (let step = 0; step < 5; step++) {
      const action = alphabet[Math.floor(trace / alphabet.length ** step) % alphabet.length];
      if (action === '<' || action === '>') {
        const reverse = action === '<';
        const target = (reverse ? back : forward).pop();
        const result = port.traverse(reverse ? 'navigateBack' : 'navigateForward', 'main', () => {
          const targetIndex = history.index + (reverse ? -1 : 1);
          return {
            kind: 'immediate',
            outcome: history.locations[targetIndex]
              ? { kind: 'completed', evidence: 'managed-final', targetIndex }
              : { kind: 'unavailable' },
          };
        });
        assert.equal((await result.result).kind, target ? 'completed' : 'unavailable');
        if (target) {
          (reverse ? forward : back).push(active);
          active = target;
        }
      } else {
        const jump = port.execute(
          { kind: 'action', action: 'switchTab', surface: 'main' },
          {
            dispatch: 'inline',
            start: () => ({
              kind: 'immediate',
              outcome: { kind: 'completed', evidence: 'settled-change', destination: tab(action) },
            }),
          },
        );
        assert.equal((await jump.result).recorded, action !== active);
        if (action !== active) {
          back.push(active);
          forward.length = 0;
          active = action;
        }
      }
      const recorded = back.length + forward.length > 0;
      assert.equal(history.index, recorded ? back.length : -1, `trace ${trace}, step ${step}`);
      assert.deepEqual(
        history.locations.map((x) => x.tabID),
        recorded ? [...back, active, ...forward.toReversed()] : [],
      );
    }
  }
});

it('only admits a live latest navigation across every settlement order and cancellation point', async () => {
  for (const order of ['012', '021', '102', '120', '201', '210']) {
    for (const stop of [0, 1, 2, 3]) {
      for (const cancel of ['dispose', 'owner', 'reject']) {
        const history = new NavigationHistoryState();
        let current = true;
        const errors: unknown[] = [];
        const port = new NavigationCoordinator(history, {
          isCurrent: () => true,
          capture: () => tab('start'),
          onError: (error) => errors.push(error),
          onTraversalCommitted: () => {},
        });
        const tasks = Array.from({ length: 3 }, () => {
          const d = Promise.withResolvers<NavigationOutcome>();
          const { result } = port.execute(
            { kind: 'action', action: 'switchTab', surface: 'main', isCurrent: () => current },
            {
              dispatch: 'inline',
              start: () => ({ kind: 'deferred', settled: d.promise }),
            },
          );
          return { ...d, result };
        });
        for (const [index, id] of [...order].entries()) {
          if (index === stop && cancel === 'dispose') port.dispose();
          if (index === stop && cancel === 'owner') current = false;
          const task = tasks[Number(id)];
          if (index >= stop && cancel === 'reject') task.reject(id);
          else
            task.resolve({ kind: 'completed', evidence: 'settled-change', destination: tab(id) });
          const receipt = await task.result;
          assert.equal(receipt.recorded, id === '2' && index < stop);
          if (id !== '2') assert.equal(receipt.kind, 'stale');
        }
        const latestCompleted = order.indexOf('2') < stop;
        assert.deepEqual(history.locations, latestCompleted ? [tab('start'), tab('2')] : []);
        assert.deepEqual(errors, !latestCompleted && cancel === 'reject' ? ['2'] : []);
      }
    }
  }
});

it('toggles whole worksets atomically over all source/target subsets with library-local IDs', () => {
  const items = [1, 2].flatMap((libraryID) => [1, 2].map((itemID) => ({ libraryID, itemID })));
  const subset = (mask: number) => items.filter((_, i) => mask & (1 << i));
  for (let initial = 0; initial < 16; initial++) {
    for (let target = 0; target < 16; target++) {
      const store = new SelectionStore();
      for (const item of subset(initial)) store.add(item);
      const snapshot = () =>
        items.reduce((mask, item, i) => mask | (Number(store.has(item)) << i), 0);
      const seen: number[] = [];
      const detach = store.observe(() => seen.push(snapshot()));
      const members = subset(target);
      store.toggleTarget([...members, { libraryID: 0, itemID: 1 }, ...members.toReversed()]);
      const result = (initial & target) === target ? initial & ~target : initial | target;
      assert.equal(snapshot(), result);
      assert.equal(store.size, subset(result).length);
      detach();
      store.clear();
      assert.deepEqual(seen, target ? [result] : []);
    }
  }
});

it('settles every pair of captured and re-added subsets without transient projections', () => {
  const refs = [1, 2, 3, 4].map((itemID) => ({ libraryID: 1, itemID }));
  for (let captured = 0; captured < 16; captured++) {
    for (let changed = 0; changed < 16; changed++) {
      const store = new SelectionStore();
      const subset = (mask: number) => refs.filter((_, i) => mask & (1 << i));
      store.toggleTarget(subset(captured));
      const snapshot = store.values();
      for (const ref of subset(changed)) {
        store.remove(ref);
        store.add(ref);
      }
      const seen: number[][] = [];
      store.observe(() => seen.push(store.values().map((x) => x.itemID)));
      const shouldRemove = !!(captured & ~changed);
      assert.equal(store.removeCaptured(snapshot), shouldRemove);
      assert.equal(store.removeCaptured(snapshot), false);
      assert.deepEqual(store.values(), subset(changed));
      assert.deepEqual(seen, shouldRemove ? [subset(changed).map((x) => x.itemID)] : []);
    }
  }
});
