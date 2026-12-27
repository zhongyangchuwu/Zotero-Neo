import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import type { ReaderJumpLocation } from '../../src/core/navigation';
import { NavigationCoordinator } from '../../src/navigation/coordinator';
import { NavigationHistoryState } from '../../src/navigation/history';
import { resolveHistoryPolicy } from '../../src/navigation/history-policy';
import type {
  NavigationIntent,
  NavigationLocation,
  NavigationOutcome,
  NavigationSurface,
  StartNavigationTraversal,
} from '../../src/core/navigation';

function tab(tabID: string): NavigationLocation {
  return { kind: 'tab', tabID };
}

function reader(tabID: string, pageIndex: number): ReaderJumpLocation {
  return {
    kind: 'reader',
    tabID,
    libraryID: 1,
    itemID: 10,
    position: { primary: true, pageIndex, top: 0, left: 0 },
  };
}

function actionIntent(
  action:
    | 'previousTab'
    | 'nextTab'
    | 'scrollDown'
    | 'findAllItems'
    | 'findCollectionItems'
    | 'findNotes',
  surface: NavigationSurface = 'main',
): NavigationIntent {
  return { kind: 'action', action, surface };
}

function createCoordinator(initial: NavigationLocation = tab('A')) {
  let current = initial;
  let sessionCurrent = true;
  const captures: NavigationLocation[] = [];
  const history = new NavigationHistoryState();
  const coordinator = new NavigationCoordinator(history, {
    capture: () => {
      captures.push(current);
      return current;
    },
    isCurrent: () => sessionCurrent,
    onError: () => {},
    onTraversalCommitted: () => {},
  });
  return {
    history,
    coordinator,
    captures,
    setCurrent: (location: NavigationLocation) => {
      current = location;
    },
    setSessionCurrent: (value: boolean) => {
      sessionCurrent = value;
    },
  };
}

describe('navigation history policy', () => {
  it('resolves context, path, and evidence centrally with ignore as the default', () => {
    expect(
      resolveHistoryPolicy({
        kind: 'action',
        action: 'mainNavFirst',
        surface: 'main',
        mainPanel: 'items',
      }),
    ).toEqual({ kind: 'record', evidence: 'settled-change' });
    expect(
      resolveHistoryPolicy({
        kind: 'action',
        action: 'mainNavFirst',
        surface: 'main',
        mainPanel: 'collections',
      }),
    ).toEqual({ kind: 'ignore' });
    expect(
      resolveHistoryPolicy({
        kind: 'action',
        action: 'findNext',
        surface: 'main',
      }),
    ).toEqual({ kind: 'record', evidence: 'settled-change' });
    expect(
      resolveHistoryPolicy({
        kind: 'action',
        action: 'firstPage',
        surface: 'reader',
        readerPath: 'explicit-page',
      }),
    ).toEqual({ kind: 'record', evidence: 'native-hard' });
    expect(
      resolveHistoryPolicy({
        kind: 'action',
        action: 'lastPage',
        surface: 'reader',
        readerPath: 'fallback-scroll',
      }),
    ).toEqual({ kind: 'ignore' });
    expect(
      resolveHistoryPolicy({
        kind: 'action',
        action: 'followLink',
        surface: 'reader',
        readerPath: 'external-link',
      }),
    ).toEqual({ kind: 'ignore' });
    expect(
      resolveHistoryPolicy({
        kind: 'event',
        event: 'reader-mark.jump',
        surface: 'reader',
      }),
    ).toEqual({ kind: 'record', evidence: 'managed-final' });
    expect(resolveHistoryPolicy(actionIntent('scrollDown'))).toEqual({ kind: 'ignore' });
  });
});

describe('NavigationCoordinator', () => {
  it('drops a stale owner probe even when the nested jump finishes before the probe returns', () => {
    const h = createCoordinator();
    let armed = false;
    const old = h.coordinator.execute(
      {
        ...actionIntent('previousTab'),
        isCurrent: () => {
          if (armed) {
            armed = false;
            h.coordinator.execute(actionIntent('nextTab'), {
              dispatch: 'inline',
              start: () => ({
                kind: 'completed',
                evidence: 'settled-change',
                destination: tab('new'),
              }),
            });
          }
          return true;
        },
      },
      {
        dispatch: 'inline',
        start: () => {
          armed = true;
          return { kind: 'completed', evidence: 'settled-change', destination: tab('retired') };
        },
      },
    );
    expect(old.result).toEqual({ kind: 'stale', recorded: false });
    expect(h.history.locations).toEqual([tab('A'), tab('new')]);
  });

  it('does not append a native receipt if its owner probe admits a newer receipt', () => {
    const h = createCoordinator();
    const source = reader('pdf', 1);
    const newer = reader('pdf', 3);
    h.coordinator.observeNativeHard({
      source,
      destination: reader('pdf', 2),
      isCurrent() {
        h.coordinator.observeNativeHard({ source, destination: newer, isCurrent: () => true });
        return true;
      },
    });
    expect(h.history.locations).toEqual([source, newer]);
  });

  it('releases a waiting Back when a dropped Reader completion is superseded', async () => {
    const h = createCoordinator();
    const lost = Promise.withResolvers<NavigationOutcome>();
    const old = h.coordinator.execute(actionIntent('nextTab'), {
      dispatch: 'inline',
      start: () => lost.promise,
    });
    const blocked = h.coordinator.traverse('navigateBack', () => ({ kind: 'unavailable' }));
    await Promise.resolve();
    h.coordinator.execute(actionIntent('previousTab'), {
      dispatch: 'inline',
      start: () => ({ kind: 'completed', evidence: 'settled-change', destination: tab('B') }),
    });
    const back = h.coordinator.traverse('navigateBack', () => ({
      kind: 'completed',
      evidence: 'managed-final',
      targetIndex: 0,
    }));
    const turn = new Promise<string>((resolve) => setTimeout(() => resolve('still blocked'), 0));
    expect(await Promise.race([back.result, turn])).toMatchObject({ kind: 'completed' });
    expect(await blocked.result).toMatchObject({ kind: 'stale' });
    lost.resolve({ kind: 'completed', evidence: 'settled-change', destination: tab('retired') });
    expect(await old.result).toMatchObject({ kind: 'stale' });
    expect(h.history.locations).toEqual([tab('A'), tab('B')]);
    expect(h.history.index).toBe(0);
  });

  it('treats scope order as immaterial without equating a missing scope with a duplicate', () => {
    const h = createCoordinator();
    const source: NavigationLocation = {
      kind: 'library',
      tabID: 'library',
      scopeIDs: ['C1', 'C2'],
      tags: [],
      quickSearchText: '',
      advancedSearch: false,
      panel: 'items',
    };
    expect(h.history.append(source, { ...source, scopeIDs: ['C2', 'C1'] })).toBe(false);
    const malformed = { ...source, scopeIDs: ['C1', 'C1'] };
    expect(h.history.append(malformed, source)).toBe(true);
    expect(h.history.append(source, malformed)).toBe(true);
    expect(h.history.locations).toEqual([malformed, source, malformed]);
  });

  it('records collection confirmation and native tree Enter, but ignores tree motion, expansion and mutation', () => {
    const source: NavigationLocation = {
      kind: 'library',
      tabID: 'zotero-pane',
      scopeIDs: ['C1'],
      quickSearchText: '',
      tags: [],
      advancedSearch: false,
      panel: 'collections',
    };
    const destination: NavigationLocation = { ...source, scopeIDs: ['C2'], panel: 'items' };
    const cases = [
      ['findCollections', true],
      ['mainActivate', true],
      ['mainNavDown', false],
      ['mainNavUp', false],
      ['mainNavFirst', false],
      ['mainNavLast', false],
      ['mainTreeToggle', false],
      ['mainTreeExpand', false],
      ['mainTreeCollapse', false],
      ['mainTreeExpandAll', false],
      ['mainTreeCollapseAll', false],
      ['addItemsToCurrentCollection', false],
      ['moveToCollection', false],
      ['moveCollection', false],
      ['createCollection', false],
      ['renameCollection', false],
      ['deleteCollection', false],
    ] as const;
    for (const [action, recorded] of cases) {
      const h = createCoordinator(source);
      const execution = h.coordinator.execute(
        { kind: 'action', action, surface: 'main', mainPanel: 'collections' },
        {
          dispatch: 'inline',
          start: () => {
            h.setCurrent(destination);
            return { kind: 'completed', evidence: 'settled-change' };
          },
        },
      );
      expect(execution.result, action).toMatchObject({ kind: 'completed', recorded });
      expect(h.history.locations, action).toEqual(recorded ? [source, destination] : []);
    }
  });

  it('records chooser confirmations, including Notes from Main and Reader, in shared history', () => {
    const confirmations = [
      ['findAllItems', 'reader'],
      ['findCollectionItems', 'reader'],
      ['findNotes', 'main'],
      ['findNotes', 'reader'],
    ] as const;
    for (const [action, surface] of confirmations) {
      const source = tab(`${surface}-source`);
      const destination = tab('library');
      const h = createCoordinator(source);
      const execution = h.coordinator.execute(actionIntent(action, surface), {
        dispatch: 'inline',
        start: () => {
          h.setCurrent(destination);
          return { kind: 'completed', evidence: 'settled-change' };
        },
      });
      expect('then' in execution.result).toBe(false);
      expect(execution.result).toMatchObject({ kind: 'completed', recorded: true });
      expect(h.history.locations).toEqual([source, destination]);
    }
  });

  it('attaches visual target metadata only to a settled Reader stop without rebasing its viewport', () => {
    const source = reader('reader-A', 0);
    const destination = reader('reader-A', 2);
    const box = [1, 2, 3, 4] as const;
    const h = createCoordinator(source);
    const intent = {
      kind: 'event',
      event: 'reader-visual.jump',
      surface: 'reader',
      destinationTrail: { source: 'PDF', label: 'Equation (4)', rect: box, pageIndex: 3 },
    } as const;
    const failed = h.coordinator.execute(intent, {
      dispatch: 'inline',
      start: () => ({ kind: 'completed', evidence: 'native-hard', destination }),
    });
    expect(failed.result).toMatchObject({ recorded: false });
    expect(h.history.locations).toEqual([]);

    const completed = h.coordinator.execute(intent, {
      dispatch: 'inline',
      start: () => ({ kind: 'completed', evidence: 'settled-change', destination }),
    });
    expect(completed.result).toMatchObject({ recorded: true, destination });
    expect(h.history.locations).toEqual([
      source,
      { ...destination, trail: intent.destinationTrail },
    ]);
  });

  it('refines a loading stop and refreshes only the matching pane without showing a stale target crop', () => {
    const history = new NavigationHistoryState();
    const pdf = reader('reader-A', 2);
    const trail = {
      source: 'Gallery',
      label: 'Equation (4)',
      rect: [1, 2, 3, 4],
      pageIndex: 3,
    } as const;
    const { position, ...identity } = pdf;
    history.append(tab('gallery'), { ...identity, trail });
    history.append(pdf, tab('note'));
    expect(history.locations).toEqual([tab('gallery'), { ...pdf, trail }, tab('note')]);
    history.move(1);
    expect(history.trail(pdf, pdf.tabID).locations[1]).toEqual({ ...pdf, trail });
    history.refresh({ ...pdf, position: { ...position!, primary: false, pageIndex: 5 } });
    expect(history.locations[1]).toEqual({ ...pdf, trail });
    const samePage: ReaderJumpLocation = { ...pdf, position: { ...position!, top: 25 } };
    history.refresh(samePage);
    expect(history.locations[1]).toEqual({ ...samePage, trail });

    const departed = reader('reader-A', 5);
    const preview = history.trail(departed, departed.tabID);
    expect(preview.locations[1]).toEqual({ ...departed, trail: { source: 'Gallery' } });
    expect(history.locations[1]).toEqual({ ...samePage, trail });
    history.refresh(departed);
    expect(history.locations[1]).toEqual(preview.locations[1]);
  });

  it('commits inline A-to-B-to-C destinations before returning', () => {
    const h = createCoordinator(tab('A'));
    const first = h.coordinator.execute(actionIntent('previousTab'), {
      dispatch: 'inline',
      start: () => {
        h.setCurrent(tab('B'));
        return { kind: 'completed', evidence: 'settled-change' };
      },
    });
    const second = h.coordinator.execute(actionIntent('nextTab'), {
      dispatch: 'inline',
      start: () => {
        h.setCurrent(tab('C'));
        return { kind: 'completed', evidence: 'settled-change' };
      },
    });

    expect('then' in first.result).toBe(false);
    expect('then' in second.result).toBe(false);
    expect(first.result).toMatchObject({ kind: 'completed', recorded: true });
    expect(second.result).toMatchObject({ kind: 'completed', recorded: true });
    expect(h.history.locations).toEqual([tab('A'), tab('B'), tab('C')]);
  });

  it('waits for a foreign-realm completion before traversing its recorded destination', async () => {
    const h = createCoordinator(tab('A'));
    const {
      promise: settled,
      resolve: complete,
    }: {
      promise: Promise<NavigationOutcome>;
      resolve: (outcome: NavigationOutcome) => void;
    } = runInNewContext('Promise.withResolvers()');
    const jump = h.coordinator.execute(actionIntent('nextTab'), {
      dispatch: 'inline',
      start: () => {
        h.setCurrent(tab('B'));
        return settled;
      },
    });
    let traversalStarted = false;
    const back = h.coordinator.traverse('navigateBack', (attempt) => {
      expect(attempt.policy).toEqual({ kind: 'traverse' });
      traversalStarted = true;
      h.setCurrent(tab('A'));
      return { kind: 'completed', evidence: 'managed-final', targetIndex: 0 };
    });
    expect('then' in jump.result).toBe(true);
    await Promise.resolve();
    expect(traversalStarted).toBe(false);
    complete({ kind: 'completed', evidence: 'settled-change' });
    expect(await jump.result).toMatchObject({ kind: 'completed', recorded: true });
    expect(await back.result).toMatchObject({ kind: 'completed', recorded: false });
    expect(h.history.locations).toEqual([tab('A'), tab('B')]);
    expect(h.history.index).toBe(0);
  });

  it('runs ignored motion without snapshot capture, history admission, or a deferred result', () => {
    const h = createCoordinator();
    let policy = 'unset';
    const execution = h.coordinator.execute(actionIntent('scrollDown'), {
      dispatch: 'inline',
      admission: 'motion',
      start: (attempt) => {
        policy = attempt.policy.kind;
        return { kind: 'completed', evidence: 'settled-change' };
      },
    });

    expect(policy).toBe('ignore');
    expect('then' in execution.result).toBe(false);
    expect(execution.result).toMatchObject({ kind: 'completed', recorded: false });
    expect(h.captures).toEqual([]);
    expect(h.history.revision).toBe(0);
    expect(h.history.locations).toEqual([]);
  });

  it('lets a newer no-op explicit action retire already-running work', async () => {
    const h = createCoordinator();
    const { promise: firstCompletion, resolve: finishFirst } =
      Promise.withResolvers<NavigationOutcome>();
    const { promise: started, resolve: announceStart } = Promise.withResolvers<void>();
    const first = h.coordinator.execute(actionIntent('previousTab'), {
      dispatch: 'serial-navigation',
      start: () => {
        announceStart();
        return firstCompletion;
      },
    });
    await started;
    const noOp = h.coordinator.execute(actionIntent('nextTab'), {
      dispatch: 'inline',
      start: () => ({ kind: 'unavailable' }),
    });
    finishFirst({ kind: 'completed', evidence: 'settled-change', destination: tab('B') });

    expect(await first.result).toMatchObject({ kind: 'stale', recorded: false });
    expect(noOp.result).toMatchObject({ kind: 'unavailable', recorded: false });
    expect(noOp.isCurrent()).toBe(true);
    expect(h.history.locations).toEqual([]);
  });

  it('drains stale serial work before capturing the latest request source', async () => {
    const h = createCoordinator(tab('A'));
    const { promise: firstCompletion, resolve: finishFirst } =
      Promise.withResolvers<NavigationOutcome>();
    const { promise: started, resolve: announceStart } = Promise.withResolvers<void>();
    const stale = h.coordinator.execute(actionIntent('previousTab'), {
      dispatch: 'serial-navigation',
      start: () => {
        announceStart();
        return firstCompletion;
      },
    });
    await started;
    const latest = h.coordinator.execute(actionIntent('nextTab'), {
      dispatch: 'serial-navigation',
      start: () => {
        h.setCurrent(tab('C'));
        return { kind: 'completed', evidence: 'settled-change', destination: tab('C') };
      },
    });
    h.setCurrent(tab('B'));
    finishFirst({ kind: 'completed', evidence: 'settled-change', destination: tab('B') });

    expect(await stale.result).toMatchObject({ kind: 'stale', recorded: false });
    expect(await latest.result).toMatchObject({ kind: 'completed', recorded: true });
    expect(h.captures).toEqual([tab('A'), tab('B')]);
    expect(h.history.locations).toEqual([tab('B'), tab('C')]);
  });

  it.each([
    {
      intent: {
        kind: 'action',
        action: 'firstPage',
        surface: 'reader',
        readerPath: 'explicit-page',
      },
      evidence: 'native-hard',
    },
    {
      intent: { kind: 'event', event: 'reader-caption.jump', surface: 'reader' },
      evidence: 'settled-change',
    },
  ] as const)('fences Back behind an inline Reader completion', async ({ intent, evidence }) => {
    const h = createCoordinator(tab('B'));
    h.history.append(tab('A'), tab('B'));
    const { promise: readerCompletion, resolve: finishReader } =
      Promise.withResolvers<NavigationOutcome>();
    let readerEpoch = -1;
    const readerJump = h.coordinator.execute(intent, {
      dispatch: 'inline',
      capture: () => tab('B'),
      start: (attempt) => {
        readerEpoch = attempt.epoch;
        return readerCompletion;
      },
    });
    const traversalIndexes: number[] = [];
    const traversalEpochs: number[] = [];
    const back: StartNavigationTraversal = () => ({
      kind: 'completed',
      evidence: 'managed-final',
      targetIndex: h.history.index - 1,
    });
    const firstBack = h.coordinator.traverse('navigateBack', (attempt) => {
      traversalIndexes.push(h.history.index);
      traversalEpochs.push(attempt.epoch);
      return back(attempt);
    });
    const secondBack = h.coordinator.traverse('navigateBack', (attempt) => {
      traversalIndexes.push(h.history.index);
      traversalEpochs.push(attempt.epoch);
      return back(attempt);
    });
    h.setCurrent(tab('C'));
    finishReader({ kind: 'completed', evidence, destination: tab('C') });

    expect(await readerJump.result).toMatchObject({ kind: 'completed', recorded: true });
    expect(await firstBack.result).toMatchObject({ kind: 'completed', recorded: false });
    expect(await secondBack.result).toMatchObject({ kind: 'completed', recorded: false });
    expect(traversalIndexes).toEqual([2, 1]);
    expect(traversalEpochs).toEqual([readerEpoch, readerEpoch]);
    expect(h.history.locations).toEqual([tab('A'), tab('B'), tab('C')]);
    expect(h.history.index).toBe(0);
  });

  it('requires the policy evidence and admits only current changed native receipts', () => {
    const source = reader('reader-A', 0);
    const destination = reader('reader-A', 3);
    const h = createCoordinator(source);
    const search = h.coordinator.execute(
      { kind: 'action', action: 'findNext', surface: 'reader' },
      {
        dispatch: 'inline',
        capture: () => source,
        start: () => ({ kind: 'completed', evidence: 'settled-change', destination }),
      },
    );
    expect(search.result).toMatchObject({ kind: 'completed', recorded: false });
    expect(search.isCurrent()).toBe(true);
    expect(h.history.locations).toEqual([]);

    const revision = h.history.revision;
    h.coordinator.observeNativeHard({ source, destination, isCurrent: () => false });
    expect(h.history.revision).toBe(revision);
    h.coordinator.observeNativeHard({ source: destination, destination, isCurrent: () => true });
    expect(h.history.revision).toBe(revision);

    h.coordinator.observeNativeHard({ source, destination, isCurrent: () => true });
    expect(h.history.revision).toBe(revision + 1);
    expect(h.history.locations).toEqual([source, destination]);
  });

  it('rejects a late completion after its owning session becomes stale', async () => {
    const h = createCoordinator(tab('A'));
    const { promise: settled, resolve: finish } = Promise.withResolvers<NavigationOutcome>();
    const execution = h.coordinator.execute(actionIntent('previousTab'), {
      dispatch: 'inline',
      start: () => settled,
    });
    h.setSessionCurrent(false);
    finish({ kind: 'completed', evidence: 'settled-change', destination: tab('B') });

    expect(await execution.result).toMatchObject({ kind: 'stale', recorded: false });
    expect(h.history.locations).toEqual([]);
  });

  it('continues the serial lane after a deferred host rejection', async () => {
    const h = createCoordinator(tab('A'));
    const failed = h.coordinator.execute(actionIntent('previousTab'), {
      dispatch: 'serial-navigation',
      start: () => Promise.reject(new Error('host failed')),
    });
    expect(await failed.result).toMatchObject({ kind: 'failed', recorded: false });

    const next = h.coordinator.execute(actionIntent('nextTab'), {
      dispatch: 'serial-navigation',
      start: () => {
        h.setCurrent(tab('B'));
        return { kind: 'completed', evidence: 'settled-change' };
      },
    });
    expect(await next.result).toMatchObject({ kind: 'completed', recorded: true });
    expect(h.history.locations).toEqual([tab('A'), tab('B')]);
  });
});
