import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { ReaderJumpLocation } from '../../src/core/navigation';
import type {
  HistoryDecision,
  NavigationAttempt,
  NavigationOutcome,
  NavigationPort,
  NativeHardNavigationReceipt,
} from '../../src/core/navigation';
import { ReaderJumpHostAdapter } from '../../src/toolkit/reader/jump-host';
import {
  ReaderJumpHistoryBridge,
  type ReaderOwnedCompletion,
} from '../../src/toolkit/reader/history-bridge';
import type {
  InternalReaderRuntime,
  PdfWindow,
  ReaderFindControllerRuntime,
  ReaderPdfHistoryLocationRuntime,
  ReaderPdfHistoryRuntime,
  ReaderRuntime,
  ReaderViewRuntime,
} from '../fixtures/reader-native-types';

type ViewPayload = Parameters<NonNullable<ReaderViewRuntime['navigate']>>[0];
type InternalPayload = Parameters<NonNullable<InternalReaderRuntime['navigate']>>[0];

interface TestHistory extends ReaderPdfHistoryRuntime {
  _currentLocation?: ReaderPdfHistoryLocationRuntime;
}

interface TestPosition {
  readonly pageIndex: number;
  readonly top: number;
  readonly left: number;
}

interface TestLinkService {
  setHash(hash: string): void;
  goToDestination(destination: unknown): Promise<unknown>;
  navigateTo(destination: unknown): Promise<unknown>;
}

interface Harness {
  readonly bridge: ReaderJumpHistoryBridge;
  readonly host: ReaderJumpHostAdapter;
  readonly reader: ReaderRuntime;
  readonly view: ReaderViewRuntime;
  readonly history: TestHistory;
  readonly pdfWindow: PdfWindow;
  readonly linkService: TestLinkService;
  readonly frames: FrameRequestCallback[];
  readonly receipts: NativeHardNavigationReceipt[];
  readonly observeNativeHard: Mock<(receipt: NativeHardNavigationReceipt) => void>;
  readonly nativeSetHash: Mock<(this: TestLinkService, hash: string) => void>;
  readonly nativeGoToDestination: Mock<
    (this: TestLinkService, destination: unknown) => Promise<unknown>
  >;
  readonly nativeSave: Mock<NonNullable<TestHistory['save']>>;
  readonly nativePush: Mock<NonNullable<ReaderViewRuntime['_pushHistoryPoint']>>;
  readonly nativeViewNavigate: Mock<NonNullable<ReaderViewRuntime['navigate']>>;
  readonly nativeInternalNavigate: Mock<NonNullable<InternalReaderRuntime['navigate']>>;
  readonly pendingProducerSaves: Array<() => void>;
  setPosition(position: TestPosition): void;
  setDeferredProducerSaves(deferred: boolean): void;
  resolveProducerSave(index: number): void;
  setHashHandler(handler: (this: TestLinkService, hash: string) => void): void;
  setDestinationHandler(handler: (destination: unknown) => Promise<unknown>): void;
  advanceFrames(count?: number): Promise<void>;
}

const originalZotero = Reflect.get(globalThis, 'Zotero');
const originalComponents = Reflect.get(globalThis, 'Components');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
  vi.useRealTimers();
});

function historyLocation(
  pageIndex: number,
  top: number,
  left: number,
): ReaderPdfHistoryLocationRuntime {
  return { dest: [pageIndex, { name: 'XYZ' }, left, top, null] };
}

function expectedLocation(position: TestPosition): ReaderJumpLocation {
  return {
    kind: 'reader',
    tabID: 'reader-tab',
    libraryID: 4,
    itemID: 12,
    position: { ...position, primary: true },
  };
}

function request(position: TestPosition): ViewPayload {
  return { dest: historyLocation(position.pageIndex, position.top, position.left).dest };
}

function destinationPosition(payload: ViewPayload, current: TestPosition): TestPosition | null {
  if ('dest' in payload && Array.isArray(payload.dest)) {
    const [pageIndex, , left, top] = payload.dest;
    if (typeof pageIndex === 'number' && typeof top === 'number' && typeof left === 'number')
      return { pageIndex, top, left };
  }
  if ('pageIndex' in payload && typeof payload.pageIndex === 'number')
    return { ...current, pageIndex: payload.pageIndex };
  return null;
}

function makeAttempt(
  policy: HistoryDecision,
  isCurrent: () => boolean = () => true,
  epoch = 1,
): NavigationAttempt {
  return {
    epoch,
    policy,
    isCurrent,
  };
}

function hardOutcome(completion: ReaderOwnedCompletion): NavigationOutcome {
  return completion.hardDestination
    ? {
        kind: 'completed',
        evidence: 'native-hard',
        destination: completion.hardDestination,
      }
    : { kind: 'unavailable' };
}

function harness(options: { readonly findController?: ReaderFindControllerRuntime } = {}): Harness {
  Reflect.set(globalThis, 'Zotero', {
    Items: {
      get: (id: number) => (id === 12 ? { id, libraryID: 4, isAttachment: () => true } : null),
    },
  });

  const initial = { pageIndex: 0, top: 10, left: 20 };
  const frames: FrameRequestCallback[] = [];
  const pendingProducerSaves: Array<() => void> = [];
  let deferredProducerSaves = false;
  let current: TestPosition = initial;
  let view!: ReaderViewRuntime;
  let setHashImplementation: (this: TestLinkService, hash: string) => void = () => undefined;
  let destinationImplementation: (destination: unknown) => Promise<unknown> = () =>
    Promise.resolve();

  const nativeSave = vi.fn(function (
    this: TestHistory,
    destination: ReaderPdfHistoryLocationRuntime,
    transient?: boolean,
  ) {
    if (!transient) this._currentLocation = destination;
    return 'native-save';
  });
  const history: TestHistory = {
    _currentLocation: historyLocation(initial.pageIndex, initial.top, initial.left),
    save: nativeSave,
  };
  const viewer = {
    _location: { pageNumber: initial.pageIndex + 1, top: initial.top, left: initial.left },
    update: vi.fn(),
  };
  const setPosition = (position: TestPosition): void => {
    current = position;
    Reflect.set(viewer, '_location', {
      pageNumber: position.pageIndex + 1,
      top: position.top,
      left: position.left,
    });
  };
  const nativeSetHash: Mock<(this: TestLinkService, hash: string) => void> = vi.fn(function (
    this: TestLinkService,
    hash: string,
  ) {
    setHashImplementation.call(this, hash);
  });
  const nativeGoToDestination: Mock<
    (this: TestLinkService, destination: unknown) => Promise<unknown>
  > = vi.fn(function (this: TestLinkService, destination: unknown) {
    return destinationImplementation(destination);
  });
  const nativeNavigateTo: Mock<(this: TestLinkService, destination: unknown) => Promise<unknown>> =
    vi.fn(function (this: TestLinkService, destination: unknown) {
      return destinationImplementation(destination);
    });
  const linkService: TestLinkService = {
    setHash: nativeSetHash,
    goToDestination: nativeGoToDestination,
    navigateTo: nativeNavigateTo,
  };
  const pdfWindow = {
    location: { hash: '' },
    queueMicrotask,
    requestAnimationFrame(callback: FrameRequestCallback) {
      frames.push(callback);
      return frames.length;
    },
  } as unknown as PdfWindow;
  Reflect.set(pdfWindow, 'PDFViewerApplication', {
    pdfViewer: viewer,
    pdfLinkService: linkService,
  });

  const nativePush = vi.fn(function (this: ReaderViewRuntime): Promise<void> {
    const destination = historyLocation(current.pageIndex, current.top, current.left);
    if (deferredProducerSaves) {
      const { promise, resolve } = Promise.withResolvers<void>();
      pendingProducerSaves.push(() => {
        history.save?.(destination);
        resolve();
      });
      return promise;
    }
    history.save?.(destination);
    return Promise.resolve();
  });
  const nativeViewNavigate = vi.fn(function (
    this: ReaderViewRuntime,
    payload: ViewPayload,
  ): Promise<void> {
    const destination = destinationPosition(payload, current);
    if (destination) setPosition(destination);
    return this._pushHistoryPoint?.() as Promise<void>;
  });
  view = {
    _history: history,
    _iframeWindow: pdfWindow,
    _pushHistoryPoint: nativePush,
    navigate: nativeViewNavigate,
    ...(options.findController ? { _findController: options.findController } : {}),
  };
  const nativeInternalNavigate = vi.fn(function (
    this: InternalReaderRuntime,
    payload: InternalPayload,
    navigateOptions?: { readonly skipHistory?: boolean },
  ): Promise<void> {
    return Promise.resolve().then(() =>
      Promise.resolve(view.navigate?.(payload as ViewPayload, navigateOptions)).then(
        () => undefined,
      ),
    );
  });
  const internal: InternalReaderRuntime = {
    _primaryView: view,
    _lastView: view,
    _lastViewPrimary: true,
    navigate: nativeInternalNavigate,
  };
  const ownerWindow = {
    Zotero_Tabs: {
      selectedID: 'reader-tab',
      _tabs: [{ id: 'reader-tab', type: 'reader' }],
    },
  };
  const reader = {
    tabID: 'reader-tab',
    itemID: 12,
    _isTabClosed: false,
    _window: ownerWindow,
    _internalReader: internal,
  } as unknown as ReaderRuntime;
  const host = new ReaderJumpHostAdapter();
  const receipts: NativeHardNavigationReceipt[] = [];
  const observeNativeHard = vi.fn((receipt: NativeHardNavigationReceipt) => {
    receipts.push(receipt);
  });
  const port: NavigationPort = {
    execute: vi.fn<NavigationPort['execute']>(),
    observeNativeHard,
  };
  const bridge = new ReaderJumpHistoryBridge({
    reader,
    host,
    navigation: () => port,
    debug: vi.fn(),
  });
  bridge.sync();

  return {
    bridge,
    host,
    reader,
    view,
    history,
    pdfWindow,
    linkService,
    frames,
    receipts,
    observeNativeHard,
    nativeSetHash,
    nativeGoToDestination,
    nativeSave,
    nativePush,
    nativeViewNavigate,
    nativeInternalNavigate,
    pendingProducerSaves,
    setPosition,
    setDeferredProducerSaves(deferred) {
      deferredProducerSaves = deferred;
    },
    resolveProducerSave(index) {
      const save = pendingProducerSaves[index];
      if (!save) throw new Error(`No pending producer save at index ${index}`);
      save();
    },
    setHashHandler(handler) {
      setHashImplementation = handler;
    },
    setDestinationHandler(handler) {
      destinationImplementation = handler;
    },
    async advanceFrames(count = 4) {
      for (let index = 0; index < count; index += 1) {
        await Promise.resolve();
        const callbacks = frames.splice(0);
        for (const callback of callbacks) callback(0);
        await Promise.resolve();
      }
    },
  };
}

function nativeLabelNavigation(
  h: Harness,
  labels: Promise<void>,
): Mock<NonNullable<ReaderViewRuntime['navigate']>> {
  Reflect.set(globalThis, 'Components', {
    utils: { cloneInto: (value: object) => value, waiveXrays: (value: object) => value },
  });
  Reflect.set(h.reader, '_iframeWindow', h.pdfWindow);
  h.view._pageLabelsPromise = labels;
  const native = vi.fn(async function (
    this: ReaderViewRuntime,
    payload: ViewPayload,
  ): Promise<void> {
    await this._pageLabelsPromise;
    const label =
      'pageNumber' in payload
        ? payload.pageNumber
        : 'pageLabel' in payload
          ? payload.pageLabel
          : null;
    if (label === null) throw new Error('Expected a label navigation');
    h.setPosition({ pageIndex: Number(label) - 1, top: 70, left: 80 });
    this._pushHistoryPoint?.();
  });
  h.view.navigate = native;
  h.bridge.sync();
  return native;
}

describe('ReaderJumpHistoryBridge', () => {
  it.each([
    'visible',
    'not scrolled',
    'interrupted scroll',
    'superseded',
    'replaced',
    'retired',
    'refused',
    'rejected',
  ])('protects only a committed visible page from pre-frame sidebar reflow: %s', async (change) => {
    const h = harness();
    const app = h.pdfWindow.PDFViewerApplication!;
    const committed = { pageNumber: 1, top: 0, left: 0 };
    let visible = 1;
    const viewer = {
      _location: committed,
      currentPageNumber: 1,
      _getVisiblePages: () => ({ views: [{ id: visible }] }),
      update: () => {
        committed.pageNumber = visible;
      },
    };
    Reflect.set(app, 'pdfViewer', viewer);
    const turn = Promise.withResolvers<void>();
    h.nativeViewNavigate.mockImplementationOnce(() => turn.promise);
    const result = h.view.navigate!({ pageIndex: 1 });
    expect(result).toBe(turn.promise);
    viewer.currentPageNumber = change === 'superseded' ? 3 : 2;
    if (change !== 'not scrolled') visible = viewer.currentPageNumber;
    if (change === 'interrupted scroll') visible = 3;
    if (change === 'replaced') Reflect.set(app, 'pdfViewer', { ...viewer });
    if (change === 'retired') h.bridge.dispose();
    if (change === 'rejected') {
      turn.reject(new Error('refused'));
      await expect(turn.promise).rejects.toThrow('refused');
    } else {
      if (change === 'refused') Reflect.apply(turn.resolve, undefined, [false]);
      else turn.resolve();
      await turn.promise;
    }
    // Page-width reflow restores the last published location, not currentPageNumber.
    expect(committed.pageNumber).toBe(change === 'visible' ? 2 : 1);
    expect(h.nativeViewNavigate).toHaveBeenCalledOnce();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });
  it.each(['native', 'owned'] as const)(
    'keeps the exact %s invocation across the page-label await',
    async (owner) => {
      const h = harness();
      const { promise: labels, resolve } = Promise.withResolvers<void>();
      const native = nativeLabelNavigation(h, labels);
      let returned: unknown;
      const owned =
        owner === 'owned'
          ? h.bridge.runOwned(
              h.view,
              makeAttempt({ kind: 'record', evidence: 'native-hard' }),
              (navigation) =>
                navigation.runNative(() => (returned = h.view.navigate?.({ pageLabel: '5' }))),
              (_value, completion) => hardOutcome(completion),
            )
          : null;
      if (!owned) returned = h.view.navigate?.({ pageNumber: '5' });
      expect(returned).toBe(native.mock.results[0]?.value);
      expect(h.view._pageLabelsPromise).toBe(labels);
      resolve();
      await returned;
      const target = expectedLocation({ pageIndex: 4, top: 70, left: 80 });
      if (owned) {
        expect(await owned).toEqual({
          kind: 'completed',
          evidence: 'native-hard',
          destination: target,
        });
        expect(h.observeNativeHard).not.toHaveBeenCalled();
      } else {
        await Promise.resolve();
        expect(h.receipts).toMatchObject([
          { source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }), destination: target },
        ]);
        expect(h.receipts[0]?.isCurrent()).toBe(true);
      }
      h.bridge.dispose();
    },
  );

  it('keeps a native label confirmation separate from an owned label wait through reversed saves', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    const { promise: labels, resolve } = Promise.withResolvers<void>();
    nativeLabelNavigation(h, labels);
    let current = true;
    const owned = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }, () => current),
      (navigation) => navigation.runNative(() => h.view.navigate?.({ pageLabel: '5' })),
      (_value, completion) => hardOutcome(completion),
    );
    const native = h.view.navigate?.({ pageNumber: '9' });
    resolve();
    await native;
    h.resolveProducerSave(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.receipts).toMatchObject([
      {
        source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }),
        destination: expectedLocation({ pageIndex: 8, top: 70, left: 80 }),
      },
    ]);
    current = false;
    h.resolveProducerSave(0);
    expect(await owned).toEqual({ kind: 'stale' });
    expect(h.receipts).toHaveLength(1);
    expect(h.view._pageLabelsPromise).toBe(labels);
    h.bridge.dispose();
  });

  it('attributes an unowned hard save to the exact view-entry source and preserves the native promise', async () => {
    const h = harness();
    const destination = { pageIndex: 4, top: 50, left: 60 };
    const nativeResult = h.view.navigate?.(request(destination));

    expect(nativeResult).toBe(h.nativePush.mock.results[0]?.value);
    expect(h.nativeViewNavigate).toHaveBeenCalledTimes(1);
    expect(h.nativeViewNavigate.mock.contexts[0]).toBe(h.view);
    expect(h.nativeSave).toHaveBeenCalledTimes(1);
    expect(h.nativeSave.mock.contexts[0]).toBe(h.history);

    await nativeResult;
    await Promise.resolve();
    await Promise.resolve();

    expect(h.receipts).toHaveLength(1);
    expect(h.receipts[0]).toMatchObject({
      source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }),
      destination: expectedLocation(destination),
    });
    expect(h.receipts[0]?.isCurrent()).toBe(true);
  });

  it('keeps raw saves baseline-only and uses the observed baseline for a later native producer', async () => {
    const h = harness();
    const baseline = historyLocation(2, 30, 40);
    expect(h.history.save?.(baseline)).toBe('native-save');

    expect(h.observeNativeHard).not.toHaveBeenCalled();

    const destination = { pageIndex: 5, top: 70, left: 80 };
    h.setPosition(destination);
    const nativeResult = h.view._pushHistoryPoint?.();
    expect(nativeResult).toBe(h.nativePush.mock.results[0]?.value);
    await nativeResult;
    await Promise.resolve();
    await Promise.resolve();

    expect(h.receipts).toHaveLength(1);
    expect(h.receipts[0]).toMatchObject({
      source: expectedLocation({ pageIndex: 2, top: 30, left: 40 }),
      destination: expectedLocation(destination),
    });
  });

  it('associates a cloned native request with its owning hard-point ticket', async () => {
    const h = harness();
    const target = { pageIndex: 3, top: 45, left: 55 };
    const payload = request(target);
    let requestPromise: unknown;
    let completion: ReaderOwnedCompletion | undefined;
    const outcome = await h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) => {
        expect(navigation.policy.kind).toBe('record');
        requestPromise = navigation.navigate(payload);
        return requestPromise;
      },
      (_value, owned) => {
        completion = owned;
        expect(owned.navigation.isCurrent()).toBe(true);
        return hardOutcome(owned);
      },
    );

    expect(requestPromise).toBe(h.nativeInternalNavigate.mock.results[0]?.value);
    expect(h.nativeInternalNavigate).toHaveBeenCalledTimes(1);
    expect(h.nativeInternalNavigate.mock.contexts[0]).toBe(h.reader._internalReader);
    expect(h.nativeViewNavigate.mock.calls[0]?.[0]).toBe(payload);
    expect(outcome).toEqual({
      kind: 'completed',
      evidence: 'native-hard',
      destination: expectedLocation(target),
    });
    expect(completion).toMatchObject({
      source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }),
      hardDestination: expectedLocation(target),
      producerCount: 1,
      hardPointCount: 1,
    });
    expect(completion?.navigation.isCurrent()).toBe(false);
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it.each(['throw', 'reject', 'throwing then getter', 'rejected thenable'] as const)(
    'does not acknowledge a native hard save followed by %s',
    async (fault) => {
      const h = harness();
      const failure = new Error('native producer did not finish');
      const failedTarget = { pageIndex: 4, top: 40, left: 50 };
      let nativeResult: unknown;
      h.nativePush.mockImplementationOnce(() => {
        h.history.save?.(
          historyLocation(failedTarget.pageIndex, failedTarget.top, failedTarget.left),
        );
        if (fault === 'throw') throw failure;
        if (fault === 'reject') nativeResult = Promise.reject(failure);
        else if (fault === 'throwing then getter')
          nativeResult = {
            get then() {
              throw failure;
            },
          };
        else
          nativeResult = {
            then(resolve: () => void, reject: (error: unknown) => void) {
              reject(failure);
              resolve();
            },
          };
        return nativeResult;
      });

      if (fault === 'throw') expect(() => h.view._pushHistoryPoint?.()).toThrow(failure);
      else {
        const returned = h.view._pushHistoryPoint?.();
        expect(returned).toBe(nativeResult);
        await expect(Promise.resolve(returned)).rejects.toBe(failure);
      }
      expect(h.receipts).toEqual([]);

      const destination = { pageIndex: 7, top: 70, left: 80 };
      h.setPosition(destination);
      await h.view._pushHistoryPoint?.();
      expect(h.receipts).toMatchObject([
        { source: expectedLocation(failedTarget), destination: expectedLocation(destination) },
      ]);
      h.bridge.dispose();
    },
  );

  it('fails an owned producer that rejects after a hard save even without an error payload', async () => {
    const h = harness();
    h.nativePush.mockImplementationOnce(() => {
      h.history.save?.(historyLocation(4, 40, 50));
      return Promise.reject(undefined);
    });
    const finish = vi.fn((_value: unknown, owned: ReaderOwnedCompletion) => hardOutcome(owned));
    const outcome = await h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) => {
        navigation.runNative(() => h.view._pushHistoryPoint?.());
      },
      finish,
    );
    expect(outcome).toEqual({ kind: 'failed', error: undefined });
    expect(finish).not.toHaveBeenCalled();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('rejects multiple hard saves at one producer boundary without poisoning the next receipt', async () => {
    const h = harness();
    const first = { pageIndex: 4, top: 44, left: 54 };
    h.setDeferredProducerSaves(true);
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) => navigation.runNative(() => h.view.navigate?.(request(first))),
      (_value, completion) => hardOutcome(completion),
    );
    h.history.save?.(historyLocation(2, 22, 32));
    h.resolveProducerSave(0);
    expect(await running).toEqual({ kind: 'unavailable' });
    expect(h.receipts).toEqual([]);

    h.setDeferredProducerSaves(false);
    const destination = { pageIndex: 9, top: 99, left: 109 };
    h.setPosition(destination);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toMatchObject([
      { source: expectedLocation(first), destination: expectedLocation(destination) },
    ]);
    h.bridge.dispose();
  });

  it('does not carry a pending native receipt into another owner window', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    const running = h.view.navigate?.(request({ pageIndex: 7, top: 77, left: 87 }));
    Reflect.set(h.reader, '_window', {
      Zotero_Tabs: { selectedID: 'reader-tab', _tabs: [{ id: 'reader-tab', type: 'reader' }] },
    });
    h.resolveProducerSave(0);
    await running;
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('does not promote a save once a second pane shares its native history', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    const running = h.view.navigate?.(request({ pageIndex: 7, top: 77, left: 87 }));
    const secondary = { _history: h.history, _iframeWindow: h.pdfWindow };
    Reflect.set(h.reader._internalReader!, '_secondaryView', secondary);
    h.resolveProducerSave(0);
    await running;
    expect(h.nativeSave).toHaveBeenCalledOnce();
    expect(h.receipts).toEqual([]);

    Reflect.set(h.reader._internalReader!, '_secondaryView', undefined);
    h.bridge.sync();
    h.setDeferredProducerSaves(false);
    const ownBaseline = { pageIndex: 8, top: 88, left: 98 };
    h.setPosition(ownBaseline);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toEqual([]);

    const destination = { pageIndex: 9, top: 99, left: 109 };
    h.setPosition(destination);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toMatchObject([
      { source: expectedLocation(ownBaseline), destination: expectedLocation(destination) },
    ]);
    h.bridge.dispose();
  });

  it('does not import another pane’s last position when remounting a once-shared history', async () => {
    const h = harness();
    const internal = h.reader._internalReader!;
    Reflect.set(internal, '_secondaryView', { _history: h.history, _iframeWindow: {} });
    h.bridge.sync();
    h.history.save?.(historyLocation(7, 77, 87));
    Reflect.set(internal, '_secondaryView', undefined);
    h.bridge.sync();

    const first = { pageIndex: 1, top: 20, left: 30 };
    const next = { pageIndex: 2, top: 40, left: 50 };
    h.setPosition(first);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toEqual([]);
    h.setPosition(next);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toMatchObject([
      { source: expectedLocation(first), destination: expectedLocation(next) },
    ]);
    h.bridge.dispose();
  });

  it.each([false, true])(
    'cannot assign one terminal save to two producers sharing a native promise (retained: %s)',
    async (retained) => {
      const h = harness();
      const completion = Promise.withResolvers<void>();
      h.view._pushHistoryPoint = () => completion.promise;
      h.bridge.sync();
      const previous = h.view._pushHistoryPoint!;
      if (retained) {
        h.bridge.releaseWindow(h.pdfWindow);
        h.bridge.sync();
      }

      expect(h.view._pushHistoryPoint?.()).toBe(completion.promise);
      expect(previous.call(h.view)).toBe(completion.promise);
      h.history.save?.(historyLocation(7, 77, 87));
      completion.resolve();
      await completion.promise;

      expect(h.nativeSave).toHaveBeenCalledOnce();
      expect(h.receipts).toEqual([]);
      h.bridge.dispose();
    },
  );

  it('does not assign a delayed request to a newer command that reused its identity', async () => {
    const h = harness();
    const payload = request({ pageIndex: 7, top: 77, left: 87 });
    const begin = (id: number, dispatch: boolean) =>
      h.bridge.runOwned(
        h.view,
        makeAttempt({ kind: 'record', evidence: 'native-hard' }, () => true, id),
        (navigation) => {
          navigation.bindRequest(payload);
          return dispatch ? h.view.navigate?.(payload) : undefined;
        },
        (_value, completion) => hardOutcome(completion),
      );
    expect(await Promise.all([begin(1, false), begin(2, true)])).toEqual([
      { kind: 'unavailable' },
      { kind: 'unavailable' },
    ]);
    expect(h.nativeSave).toHaveBeenCalledOnce();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('expires a lost producer and refuses its late save without invoking finish', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.setDeferredProducerSaves(true);
    const finish = vi.fn((_value: unknown, completion: ReaderOwnedCompletion) =>
      hardOutcome(completion),
    );
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) =>
        navigation.runNative(() => h.view.navigate?.(request({ pageIndex: 7, top: 77, left: 87 }))),
      finish,
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await running).toEqual({ kind: 'unavailable' });
    expect(finish).not.toHaveBeenCalled();

    h.resolveProducerSave(0);
    await Promise.resolve();
    expect(h.nativeSave).toHaveBeenCalledOnce();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('keeps a background producer baseline-only even when the tab activates before its save', async () => {
    const h = harness();
    const tabs = { selectedID: 'library-tab', _tabs: [{ id: 'reader-tab', type: 'reader' }] };
    Reflect.set(h.reader, '_window', { Zotero_Tabs: tabs });
    h.bridge.sync();
    h.setDeferredProducerSaves(true);
    const previous = { pageIndex: 6, top: 66, left: 76 };
    const running = h.view.navigate?.(request(previous));
    tabs.selectedID = 'reader-tab';
    h.resolveProducerSave(0);
    await running;
    expect(h.receipts).toEqual([]);

    h.setDeferredProducerSaves(false);
    const destination = { pageIndex: 9, top: 99, left: 109 };
    h.setPosition(destination);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toMatchObject([
      { source: expectedLocation(previous), destination: expectedLocation(destination) },
    ]);
    h.bridge.dispose();
  });

  it('does not commit a native receipt after destination capture retires its patch', async () => {
    const h = harness();
    const capture = h.host.captureHardLocation.bind(h.host);
    vi.spyOn(h.host, 'captureHardLocation').mockImplementation((...args) => {
      const destination = capture(...args);
      h.bridge.releaseWindow(h.pdfWindow);
      h.bridge.sync();
      return destination;
    });
    await h.view.navigate?.(request({ pageIndex: 7, top: 77, left: 87 }));
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('finishes the surviving producer when overlapping hard saves resolve in reverse order', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    const targetA = { pageIndex: 2, top: 22, left: 32 };
    const targetB = { pageIndex: 7, top: 77, left: 87 };
    let currentA = true;
    const runA = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }, () => currentA, 10),
      (navigation) => navigation.runNative(() => h.view.navigate?.(request(targetA))),
      (_value, completion) => hardOutcome(completion),
    );
    currentA = false;
    const runB = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }, () => true, 11),
      (navigation) => navigation.runNative(() => h.view.navigate?.(request(targetB))),
      (_value, completion) => hardOutcome(completion),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(h.pendingProducerSaves).toHaveLength(2);

    h.resolveProducerSave(1);
    const outcomeB = await runB;
    h.resolveProducerSave(0);
    const outcomeA = await runA;

    expect(outcomeA).toEqual({ kind: 'stale' });
    expect(outcomeB).toEqual({
      kind: 'completed',
      evidence: 'native-hard',
      destination: expectedLocation(targetB),
    });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('isolates overlapping producer completions across patch retirement in every save order', async () => {
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ] as const;
    const initial = expectedLocation({ pageIndex: 0, top: 10, left: 20 });
    const retired = { pageIndex: 3, top: 33, left: 43 };
    const owned = { pageIndex: 6, top: 66, left: 76 };
    const fresh = { pageIndex: 9, top: 99, left: 109 };

    for (const order of orders) {
      for (const retirePending of [true, false]) {
        const h = harness();
        h.setDeferredProducerSaves(true);
        const retiredResult = h.view.navigate?.(request(retired));
        if (!retirePending) {
          h.resolveProducerSave(0);
          await retiredResult;
          expect(h.receipts[0]?.isCurrent()).toBe(true);
        }
        h.bridge.releaseWindow(h.pdfWindow);
        h.bridge.sync();

        const ownedResult = h.bridge.runOwned(
          h.view,
          makeAttempt({ kind: 'record', evidence: 'native-hard' }),
          (navigation) => navigation.runNative(() => h.view.navigate?.(request(owned))),
          (_value, completion) => hardOutcome(completion),
        );
        const freshResult = h.view.navigate?.(request(fresh));
        for (const index of order) {
          if (index !== 0 || retirePending) {
            h.resolveProducerSave(index);
            await Promise.resolve();
          }
        }
        await retiredResult;
        await freshResult;
        expect(await ownedResult).toEqual({
          kind: 'completed',
          evidence: 'native-hard',
          destination: expectedLocation(owned),
        });
        expect(
          h.receipts.map(({ source, destination, isCurrent }) => ({
            source,
            destination,
            current: isCurrent(),
          })),
        ).toEqual([
          ...(retirePending
            ? []
            : [{ source: initial, destination: expectedLocation(retired), current: false }]),
          { source: expectedLocation(owned), destination: expectedLocation(fresh), current: true },
        ]);
        h.bridge.dispose();
      }
    }
  });

  it.each([false, true])(
    'keeps a retired producer’s terminal save separate from a successor (own save: %s)',
    async (hasOwnSave) => {
      const h = harness();
      h.setDeferredProducerSaves(true);
      h.setPosition({ pageIndex: 3, top: 33, left: 43 });
      const retired = h.view._pushHistoryPoint?.();
      h.bridge.releaseWindow(h.pdfWindow);
      h.bridge.sync();

      const target = { pageIndex: 8, top: 88, left: 98 };
      const successor = Promise.withResolvers<void>();
      h.nativePush.mockImplementationOnce(() => successor.promise);
      const running = h.bridge.runOwned(
        h.view,
        makeAttempt({ kind: 'record', evidence: 'native-hard' }),
        () => h.view._pushHistoryPoint?.(),
        (_value, completion) => hardOutcome(completion),
      );

      // Both reactions run in the same microtask checkpoint. The old save passes
      // through the new wrapper, but belongs to the old promise's terminal reaction.
      h.resolveProducerSave(0);
      if (hasOwnSave) h.history.save?.(historyLocation(target.pageIndex, target.top, target.left));
      successor.resolve();
      await retired;
      expect(await running).toEqual(
        hasOwnSave
          ? { kind: 'completed', evidence: 'native-hard', destination: expectedLocation(target) }
          : { kind: 'unavailable' },
      );
      expect(h.receipts).toEqual([]);
      h.bridge.dispose();
    },
  );

  it('does not lend a retired view’s late save to its replacement sharing the same history', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    h.setPosition({ pageIndex: 3, top: 33, left: 43 });
    const retired = h.view._pushHistoryPoint?.();

    const completion = Promise.withResolvers<void>();
    const replacement: ReaderViewRuntime = {
      _iframeWindow: h.pdfWindow,
      _history: h.history,
      _pushHistoryPoint: h.nativePush,
    };
    h.nativePush.mockImplementationOnce(() => completion.promise);
    Reflect.set(h.reader._internalReader!, '_primaryView', replacement);
    h.bridge.sync();
    const running = h.bridge.runOwned(
      replacement,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      () => replacement._pushHistoryPoint?.(),
      (_value, owned) => hardOutcome(owned),
    );

    h.resolveProducerSave(0);
    completion.resolve();
    await retired;
    expect(await running).toEqual({ kind: 'unavailable' });

    h.setDeferredProducerSaves(false);
    h.setPosition({ pageIndex: 7, top: 77, left: 87 });
    await replacement._pushHistoryPoint?.();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it.each(['before dispatch', 'replayed', 'inside a dispatch'] as const)(
    'does not attribute a save %s to a producer that omitted its save',
    async (fault) => {
      const h = harness();
      h.nativePush.mockImplementationOnce(() => Promise.resolve());
      await h.view._pushHistoryPoint?.();
      const played = historyLocation(5, 55, 65);
      h.history.save?.(played);
      if (fault === 'replayed') await Promise.resolve();
      const completion = Promise.withResolvers<void>();
      h.nativePush.mockImplementationOnce(() => completion.promise);
      const running = h.bridge.runOwned(
        h.view,
        makeAttempt({ kind: 'record', evidence: 'native-hard' }),
        () => {
          const result = h.view._pushHistoryPoint?.();
          if (fault === 'inside a dispatch') h.history.save?.(historyLocation(7, 77, 87));
          return result;
        },
        (_value, owned) => hardOutcome(owned),
      );
      if (fault === 'replayed') h.history.save?.(played);
      completion.resolve();
      expect(await running).toEqual({ kind: 'unavailable' });
      expect(h.receipts).toEqual([]);

      // Equal coordinates in a fresh native payload still provide causal evidence.
      const destination = { pageIndex: 5, top: 55, left: 65 };
      const next = await h.bridge.runOwned(
        h.view,
        makeAttempt({ kind: 'record', evidence: 'native-hard' }),
        () => {
          h.setPosition(destination);
          return h.view._pushHistoryPoint?.();
        },
        (_value, owned) => hardOutcome(owned),
      );
      expect(next).toEqual({
        kind: 'completed',
        evidence: 'native-hard',
        destination: expectedLocation(destination),
      });
      h.bridge.dispose();
    },
  );

  it('delegates retained native callbacks without letting them observe a replacement patch', async () => {
    const h = harness();
    const retiredSave = h.history.save!;
    const retiredPush = h.view._pushHistoryPoint!;
    const retiredNavigate = h.view.navigate!;
    h.bridge.releaseWindow(h.pdfWindow);
    h.bridge.sync();

    const failure = new Error('retired Reader callback rejected');
    h.nativeViewNavigate.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => retiredNavigate.call(h.view, { pageIndex: 2 })).toThrow(failure);

    const result = retiredNavigate.call(h.view, { pageIndex: 3 });
    expect(result).toBe(h.nativeViewNavigate.mock.results[1]?.value);
    await result;
    h.setPosition({ pageIndex: 4, top: 44, left: 54 });
    await retiredPush.call(h.view);
    expect(retiredSave.call(h.history, historyLocation(5, 55, 65))).toBe('native-save');
    expect(h.nativeSave).toHaveBeenCalledTimes(3);
    expect(h.receipts).toEqual([]);

    const destination = { pageIndex: 6, top: 66, left: 76 };
    h.setPosition(destination);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toMatchObject([
      {
        source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }),
        destination: expectedLocation(destination),
      },
    ]);
    h.bridge.dispose();
  });

  it('does not let a retired page-label continuation change the replacement baseline', async () => {
    const h = harness();
    const labels = Promise.withResolvers<void>();
    nativeLabelNavigation(h, labels.promise);
    const old = h.view.navigate?.({ pageLabel: '5' });
    h.bridge.releaseWindow(h.pdfWindow);
    h.bridge.sync();
    labels.resolve(undefined);
    await old;
    expect(h.nativeSave).toHaveBeenCalledOnce();
    expect(h.receipts).toEqual([]);

    const destination = { pageIndex: 6, top: 66, left: 76 };
    h.setPosition(destination);
    await h.view._pushHistoryPoint?.();
    expect(h.receipts).toMatchObject([
      {
        source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }),
        destination: expectedLocation(destination),
      },
    ]);
    h.bridge.dispose();
  });

  it('does not record an unreadable Reader source or hard destination', async () => {
    const h = harness();
    const viewer = h.pdfWindow.PDFViewerApplication?.pdfViewer;
    if (!viewer) throw new Error('Expected native PDF viewer');
    Object.defineProperty(viewer, '_location', {
      get() {
        throw new TypeError('cannot access viewer position');
      },
    });
    // The existing history snapshot is readable but does not prove the inaccessible live source.
    await h.view.navigate?.(request({ pageIndex: 4, top: 40, left: 50 }));
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();

    const unreadable = harness();
    unreadable.view._pushHistoryPoint = () => {
      unreadable.history.save?.({
        get dest(): never {
          throw new TypeError('cannot access hard destination');
        },
      });
    };
    unreadable.bridge.sync();
    expect(
      await unreadable.bridge.runOwned(
        unreadable.view,
        makeAttempt({ kind: 'record', evidence: 'native-hard' }),
        (navigation) => navigation.runNative(() => unreadable.view._pushHistoryPoint?.()),
        (_value, completion) => hardOutcome(completion),
      ),
    ).toEqual({ kind: 'unavailable' });
    expect(unreadable.receipts).toEqual([]);
    unreadable.bridge.dispose();
  });

  it('does not let an independent raw save satisfy a pending owned producer', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    const target = { pageIndex: 6, top: 66, left: 76 };
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) => navigation.runNative(() => h.view.navigate?.(request(target))),
      (_value, completion) => hardOutcome(completion),
    );
    h.history.save?.(historyLocation(20, 200, 300));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    h.resolveProducerSave(0);
    expect(await running).toEqual({
      kind: 'completed',
      evidence: 'native-hard',
      destination: expectedLocation(target),
    });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    h.bridge.dispose();
  });

  it('recognizes an owned terminal save through a different native history wrapper', async () => {
    const h = harness();
    const rawHistory = Object.create(h.history) as TestHistory;
    Reflect.set(globalThis, 'Components', {
      utils: { waiveXrays: (value: object) => (value === rawHistory ? h.history : value) },
    });
    const target = { pageIndex: 8, top: 88, left: 98 };
    const { promise, resolve } = Promise.withResolvers<void>();
    h.view._pushHistoryPoint = () => {
      queueMicrotask(() => {
        h.history.save?.call(
          rawHistory,
          historyLocation(target.pageIndex, target.top, target.left),
        );
        resolve();
      });
      return promise;
    };
    h.bridge.sync();
    const outcome = await h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) => {
        h.setPosition(target);
        return navigation.runNative(() => h.view._pushHistoryPoint?.());
      },
      (_value, completion) => hardOutcome(completion),
    );
    expect(outcome).toEqual({
      kind: 'completed',
      evidence: 'native-hard',
      destination: expectedLocation(target),
    });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    h.bridge.dispose();
  });

  it('never reclassifies a stale owned hard save as native work', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    let current = true;
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }, () => current),
      (navigation) => navigation.navigate(request({ pageIndex: 5, top: 55, left: 65 })),
      (_value, completion) => hardOutcome(completion),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(h.pendingProducerSaves).toHaveLength(1);

    current = false;
    h.resolveProducerSave(0);

    expect(await running).toEqual({ kind: 'stale' });
    expect(h.nativeSave).toHaveBeenCalledOnce();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('does not assign an independent native producer to one pending owned navigate', async () => {
    const h = harness();
    const { promise: ownedNavigatePending, resolve: resolveOwnedNavigate } =
      Promise.withResolvers<void>();
    const delayedNavigate = vi.fn(function (this: ReaderViewRuntime): Promise<void> {
      return ownedNavigatePending;
    });
    h.view.navigate = delayedNavigate as NonNullable<ReaderViewRuntime['navigate']>;
    h.bridge.sync();
    const owned = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'native-hard' }),
      (navigation) =>
        navigation.runNative(() => h.view.navigate?.(request({ pageIndex: 4, top: 44, left: 54 }))),
      (_value, completion) => hardOutcome(completion),
    );

    expect(delayedNavigate).toHaveBeenCalledTimes(1);
    await h.view._pushHistoryPoint?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.observeNativeHard).not.toHaveBeenCalled();

    resolveOwnedNavigate();
    expect(await owned).toEqual({ kind: 'unavailable' });
    expect(h.nativeSave).toHaveBeenCalledOnce();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('allows managed-final completion when multiple child producers overlap', async () => {
    const h = harness();
    h.setDeferredProducerSaves(true);
    const first = { pageIndex: 1, top: 15, left: 25 };
    const last = { pageIndex: 6, top: 66, left: 76 };
    let completion: ReaderOwnedCompletion | undefined;
    const finish = vi.fn((_value: unknown, owned: ReaderOwnedCompletion): NavigationOutcome => {
      completion = owned;
      expect(owned.navigation.isCurrent()).toBe(true);
      const finalLocation = h.host.captureReader(h.reader, 'reader-tab', h.view);
      return finalLocation?.position
        ? { kind: 'completed', evidence: 'managed-final', destination: finalLocation }
        : { kind: 'unavailable' };
    });
    let firstChild: unknown;
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'managed-final' }),
      (navigation) => {
        firstChild = navigation.navigate(request(first));
        return Promise.all([firstChild, navigation.navigate(request(last))]);
      },
      finish,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(h.pendingProducerSaves).toHaveLength(2);

    h.resolveProducerSave(0);
    await firstChild;
    await Promise.resolve();
    await Promise.resolve();
    h.resolveProducerSave(1);
    const outcome = await running;

    expect(finish).toHaveBeenCalledTimes(1);
    expect(completion).toMatchObject({
      producerCount: 2,
      hardDestination: null,
    });
    expect(completion?.navigation.isCurrent()).toBe(false);
    expect(outcome).toEqual({
      kind: 'completed',
      evidence: 'managed-final',
      destination: expectedLocation(last),
    });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('keeps policy-ignored no-port motion scoped without capturing or observing it as native', async () => {
    const h = harness();
    const capture = vi.spyOn(h.host, 'captureReader');
    const target = { pageIndex: 8, top: 80, left: 90 };
    let nativePromise: unknown;
    const outcome = h.bridge.runIgnoredMotion(
      h.view,
      () => true,
      (navigation) => {
        expect(navigation.policy).toEqual({ kind: 'ignore' });
        nativePromise = navigation.navigate(request(target));
      },
    );

    expect(outcome).toEqual({ kind: 'unchanged' });
    expect(nativePromise).toBe(h.nativeInternalNavigate.mock.results[0]?.value);
    await nativePromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(h.nativeInternalNavigate).toHaveBeenCalledTimes(1);
    expect(h.nativeViewNavigate).toHaveBeenCalledTimes(1);
    expect(h.nativeSave).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('proves ignored no-op and detached movement from exact view geometry', async () => {
    const h = harness();
    const captureReader = vi.spyOn(h.host, 'captureReader');
    const otherWindow = {} as PdfWindow;
    Reflect.set(otherWindow, 'PDFViewerApplication', {
      pdfViewer: {
        _location: { pageNumber: 4, top: 40, left: 50 },
        update: vi.fn(),
      },
    });
    const secondary: ReaderViewRuntime = {
      _iframeWindow: otherWindow,
      _history: { _currentLocation: historyLocation(3, 40, 50) },
    };
    const internal = h.reader._internalReader;
    if (!internal) throw new Error('Expected internal Reader');
    Reflect.set(internal, '_secondaryView', secondary);
    Reflect.set(internal, '_lastView', secondary);
    let sameHasMoved = (): boolean | null => null;
    const unchanged = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'ignore' }),
      (navigation) => {
        sameHasMoved = () => navigation.hasMoved();
        return navigation.waitForView();
      },
      (settled) => {
        if (!settled) return { kind: 'unavailable' };
        return sameHasMoved() === false ? { kind: 'unchanged' } : { kind: 'unavailable' };
      },
    );
    await h.advanceFrames(2);
    expect(await unchanged).toEqual({ kind: 'unchanged' });

    const target = { pageIndex: 9, top: 90, left: 100 };
    const moved = h.bridge.runOwned(
      h.view,
      () => true,
      (navigation) => {
        h.setPosition(target);
        return navigation
          .waitForView()
          .then((settled) => ({ settled, hasMoved: navigation.hasMoved() }));
      },
      (value) => {
        if (!value.settled) return { kind: 'unavailable' };
        return value.hasMoved === true
          ? { kind: 'completed', evidence: 'settled-change' }
          : value.hasMoved === false
            ? { kind: 'unchanged' }
            : { kind: 'unavailable' };
      },
    );
    await h.advanceFrames(2);

    expect(await moved).toEqual({ kind: 'completed', evidence: 'settled-change' });
    expect(captureReader).not.toHaveBeenCalled();
    expect(h.nativeSave).not.toHaveBeenCalled();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    h.bridge.dispose();
  });

  it('waits for the actual nested destination promise and view frame', async () => {
    const h = harness();
    const { promise: destinationPending, resolve: resolveDestination } =
      Promise.withResolvers<void>();
    let nestedPromise: Promise<unknown> | undefined;
    const destination = { pageIndex: 4, top: 792, left: -13 };
    h.setDestinationHandler(() => {
      h.view._scrolling = true;
      return destinationPending.then(() => {
        h.setPosition(destination);
        h.view._scrolling = false;
        return 'destination-settled';
      });
    });
    h.setHashHandler(function (hash) {
      nestedPromise = this.goToDestination(hash);
    });
    const capture = vi.spyOn(h.host, 'captureReader');
    let hashResult: unknown = 'not-called';
    const running = h.bridge.runOwned(
      h.view,
      () => true,
      (navigation) => {
        hashResult = navigation.runNative(() => h.linkService.setHash('destination-hash'));
        return hashResult;
      },
      (value, completion) => {
        expect(value).toBeUndefined();
        expect(completion.source).toBeNull();
        expect(completion.hardDestination).toBeNull();
        return { kind: 'completed', evidence: 'settled-change' };
      },
    );

    expect(hashResult).toBeUndefined();
    expect(nestedPromise).toBe(h.nativeGoToDestination.mock.results[0]?.value);
    expect(h.nativeSetHash).toHaveBeenCalledTimes(1);
    expect(h.nativeSetHash.mock.contexts[0]).toBe(h.linkService);
    expect(h.nativeGoToDestination).toHaveBeenCalledTimes(1);
    expect(h.observeNativeHard).not.toHaveBeenCalled();

    resolveDestination();
    await h.advanceFrames();
    expect(await running).toEqual({ kind: 'completed', evidence: 'settled-change' });
    expect(capture).not.toHaveBeenCalled();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('keeps the _updateMatch request frame through a reentrant native find', async () => {
    const stateA = {};
    const stateB = {};
    let currentA = true;
    let h!: Harness;
    const { promise: oldNavigate, resolve: resolveOldNavigate } = Promise.withResolvers<void>();
    let nestedRun: Promise<NavigationOutcome> | null = null;
    const controller: ReaderFindControllerRuntime = {
      find(state) {
        this._state = state;
        this._updateMatch?.();
      },
      _updateMatch() {
        return this._onNavigate?.(0, 0);
      },
      _onNavigate() {
        if (this._state === stateA) {
          currentA = false;
          nestedRun = h.bridge.runOwned(
            h.view,
            makeAttempt({ kind: 'record', evidence: 'settled-change' }, () => true, 22),
            (navigation) => {
              controller.find?.(stateB);
              return navigation.waitForSearch();
            },
            (outcome) => outcome,
          );
          return oldNavigate;
        }
        h.setPosition({ pageIndex: 9, top: 99, left: 109 });
        return Promise.resolve();
      },
    };
    h = harness({ findController: controller });
    const runA = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'settled-change' }, () => currentA, 21),
      (navigation) => {
        controller.find?.(stateA);
        return navigation.waitForSearch();
      },
      (outcome) => outcome,
    );
    expect(nestedRun).not.toBeNull();

    resolveOldNavigate();
    await h.advanceFrames();
    const [outcomeA, outcomeB] = await Promise.all([runA, nestedRun!]);

    expect(outcomeA).toEqual({ kind: 'stale' });
    expect(outcomeB).toEqual({
      kind: 'completed',
      evidence: 'settled-change',
      destination: expectedLocation({ pageIndex: 9, top: 99, left: 109 }),
    });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('keeps an in-flight Find navigation through a nested update of the same request', async () => {
    const state = {};
    const pending = Promise.withResolvers<void>();
    const destination = { pageIndex: 8, top: 88, left: 98 };
    let h!: Harness;
    let updating = false;
    const controller: ReaderFindControllerRuntime = {
      find(requestState) {
        this._state = requestState;
        this._updateMatch?.();
      },
      _updateMatch() {
        if (updating) return;
        updating = true;
        this._onNavigate?.(0, 0);
        this._updateMatch?.();
        updating = false;
      },
      _onNavigate() {
        return pending.promise.then(() => h.setPosition(destination));
      },
    };
    h = harness({ findController: controller });
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'settled-change' }),
      (navigation) => {
        controller.find?.(state);
        return navigation.waitForSearch();
      },
      (outcome) => outcome,
    );
    pending.resolve(undefined);
    await h.advanceFrames();
    expect(await running).toEqual({
      kind: 'completed',
      evidence: 'settled-change',
      destination: expectedLocation(destination),
    });
    h.bridge.dispose();
  });

  it('settles a native search with no active match as unchanged', async () => {
    const state = {};
    const onNavigate = vi.fn();
    const controller: ReaderFindControllerRuntime = {
      find(requestState) {
        this._state = requestState;
        this._updateMatch?.();
      },
      _updateMatch() {
        return undefined;
      },
      _onNavigate: onNavigate,
    };
    const h = harness({ findController: controller });
    const outcome = await h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'settled-change' }),
      (navigation) => {
        controller.find?.(state);
        return navigation.waitForSearch();
      },
      (searchOutcome) => searchOutcome,
    );

    expect(outcome).toEqual({ kind: 'unchanged' });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('retires an older Find waiter even when a newer command reuses its native state', async () => {
    const state = {};
    const destination = { pageIndex: 8, top: 88, left: 98 };
    const controller: ReaderFindControllerRuntime = {
      find(requestState) {
        this._state = requestState;
      },
      _updateMatch() {
        return this._onNavigate?.(destination.pageIndex, 0);
      },
      _onNavigate() {
        h.setPosition(destination);
      },
    };
    const h = harness({ findController: controller });
    const firstFinish = vi.fn((outcome: NavigationOutcome) => outcome);
    const begin = (id: number, finish: typeof firstFinish) =>
      h.bridge.runOwned(
        h.view,
        makeAttempt({ kind: 'record', evidence: 'settled-change' }, () => true, id),
        (navigation) => {
          controller.find?.(state);
          return navigation.waitForSearch();
        },
        finish,
      );
    const first = begin(1, firstFinish);
    const secondFinish = vi.fn((outcome: NavigationOutcome) => outcome);
    const second = begin(2, secondFinish);
    controller._updateMatch?.();
    controller._updateMatch?.();
    await h.advanceFrames();

    expect(await first).toEqual({ kind: 'stale' });
    expect(firstFinish).not.toHaveBeenCalled();
    expect(await second).toEqual({
      kind: 'completed',
      evidence: 'settled-change',
      destination: expectedLocation(destination),
    });
    expect(secondFinish).toHaveBeenCalledOnce();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('releases a Find waiter when both native completion and animation frames are missing', async () => {
    vi.useFakeTimers();
    const destination = { pageIndex: 8, top: 88, left: 98 };
    const controller: ReaderFindControllerRuntime = {
      find(state) {
        this._state = state;
      },
      _updateMatch() {
        return this._onNavigate?.(destination.pageIndex, 0);
      },
      _onNavigate() {
        h.setPosition(destination);
        return h.view._pushHistoryPoint?.();
      },
    };
    const h = harness({ findController: controller });
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'settled-change' }),
      (navigation) => {
        controller.find?.({});
        return navigation.waitForSearch();
      },
      (outcome) => outcome,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await running).toEqual({ kind: 'unavailable' });

    await controller._updateMatch?.();
    expect(h.receipts).toEqual([]);
    h.bridge.dispose();
  });

  it('settles a pending search waiter when its view attempt becomes stale', async () => {
    const state = {};
    let current = true;
    const controller: ReaderFindControllerRuntime = {
      find(requestState) {
        this._state = requestState;
      },
      _updateMatch() {
        return undefined;
      },
      _onNavigate: vi.fn(),
    };
    const h = harness({ findController: controller });
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'settled-change' }, () => current),
      (navigation) => {
        controller.find?.(state);
        return navigation.waitForSearch();
      },
      (outcome) => outcome,
    );
    await Promise.resolve();
    current = false;
    await h.advanceFrames(2);

    expect(await running).toEqual({ kind: 'stale' });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    h.bridge.dispose();
  });

  it('allows finish to wait for the exact view after owned children drain', async () => {
    const h = harness();
    h.view._scrolling = true;
    let waitForView!: () => Promise<boolean>;
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'record', evidence: 'settled-change' }),
      (navigation) => {
        waitForView = () => navigation.waitForView();
        return 'motion-started';
      },
      async (value) => {
        expect(value).toBe('motion-started');
        return (await waitForView())
          ? { kind: 'completed', evidence: 'settled-change' }
          : { kind: 'unavailable' };
      },
    );
    await Promise.resolve();
    h.view._scrolling = false;
    await h.advanceFrames(2);

    expect(await running).toEqual({ kind: 'completed', evidence: 'settled-change' });
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('settles a frame waiter as stale when its exact view attempt is cancelled', async () => {
    const h = harness();
    let current = true;
    const finish = vi.fn(
      () => ({ kind: 'completed', evidence: 'settled-change' }) as NavigationOutcome,
    );
    const running = h.bridge.runOwned(
      h.view,
      makeAttempt({ kind: 'ignore' }, () => current),
      (navigation) => navigation.waitForView(),
      finish,
    );
    await Promise.resolve();
    current = false;
    await h.advanceFrames(2);

    expect(await running).toEqual({ kind: 'stale' });
    expect(finish).not.toHaveBeenCalled();
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    h.bridge.dispose();
  });

  it('settles waiters and restores only bridge-owned patches on disposal', async () => {
    const h = harness();
    h.view._scrolling = true;
    const finish = vi.fn(
      () => ({ kind: 'completed', evidence: 'settled-change' }) as NavigationOutcome,
    );
    const running = h.bridge.runOwned(
      h.view,
      () => true,
      (navigation) => navigation.waitForView(),
      finish,
    );
    await Promise.resolve();

    h.bridge.dispose();

    expect(await running).toEqual({ kind: 'stale' });
    expect(finish).not.toHaveBeenCalled();
    expect(h.history.save).toBe(h.nativeSave);
    expect(h.view._pushHistoryPoint).toBe(h.nativePush);
    expect(h.view.navigate).toBe(h.nativeViewNavigate);
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it('does not admit motion in a sibling pane during same-window teardown re-entry', async () => {
    const h = harness();
    const sibling = { _iframeWindow: h.pdfWindow, _pushHistoryPoint: vi.fn() };
    Reflect.set(h.reader._internalReader!, '_secondaryView', sibling);
    h.bridge.sync();
    const running = h.bridge.runOwned(
      h.view,
      () => true,
      (navigation) => navigation.waitForView(),
      () => ({ kind: 'completed', evidence: 'settled-change' }),
    );
    const reentered: NavigationOutcome[] = [];
    Reflect.set(h.pdfWindow, 'cancelAnimationFrame', () => {
      h.bridge.releaseWindow(h.pdfWindow);
      h.bridge.sync();
      reentered.push(
        h.bridge.runIgnoredMotion(
          sibling,
          () => true,
          () => sibling._pushHistoryPoint(),
        ),
      );
    });

    h.bridge.releaseWindow(h.pdfWindow);

    expect(await running).toEqual({ kind: 'stale' });
    expect(reentered).toEqual([{ kind: 'stale' }]);
    expect(sibling._pushHistoryPoint).not.toHaveBeenCalled();
    expect(h.history.save).toBe(h.nativeSave);
    h.bridge.sync();

    const destination = { pageIndex: 6, top: 66, left: 76 };
    await h.view.navigate?.(request(destination));
    expect(h.receipts).toMatchObject([{ destination: expectedLocation(destination) }]);
    h.bridge.dispose();
  });

  it('settles exact-view waiters after the native view wrapper has been destroyed', async () => {
    const h = harness();
    h.view._scrolling = true;
    const running = h.bridge.runOwned(
      h.view,
      () => true,
      (navigation) => navigation.waitForView(),
      () => ({ kind: 'completed', evidence: 'settled-change' }),
    );
    await Promise.resolve();
    Object.defineProperty(h.view, '_iframeWindow', {
      configurable: true,
      get: () => {
        throw new TypeError("can't access dead object");
      },
    });
    h.bridge.releaseWindow({} as Window);
    expect(h.history.save).not.toBe(h.nativeSave);

    h.bridge.releaseWindow(h.pdfWindow);

    expect(await running).toEqual({ kind: 'stale' });
    expect(h.history.save).toBe(h.nativeSave);
    expect(h.view._pushHistoryPoint).toBe(h.nativePush);
    expect(h.view.navigate).toBe(h.nativeViewNavigate);
    expect(h.observeNativeHard).not.toHaveBeenCalled();
  });

  it.each(['data', 'accessor'] as const)('restores an inherited native %s save exactly', (kind) => {
    const h = harness();
    const nativeSave = h.nativeSave;
    let current: TestHistory['save'] = nativeSave;
    const prototype =
      kind === 'data'
        ? { save: nativeSave }
        : {
            get save() {
              return current;
            },
            set save(callback) {
              current = callback;
            },
          };
    Object.setPrototypeOf(h.history, prototype);
    expect(Reflect.deleteProperty(h.history, 'save')).toBe(true);

    h.bridge.sync();
    expect(h.history.save).not.toBe(nativeSave);
    expect(Object.hasOwn(h.history, 'save')).toBe(kind === 'data');
    h.bridge.dispose();

    expect(Object.hasOwn(h.history, 'save')).toBe(false);
    expect(h.history.save).toBe(nativeSave);
  });

  it('preserves native synchronous errors and rejected promise identity', async () => {
    const h = harness();
    const failure = new Error('native Reader navigation failed');
    const nativeNavigate = vi.fn(function (this: ReaderViewRuntime): never {
      throw failure;
    });
    h.view.navigate = nativeNavigate as NonNullable<ReaderViewRuntime['navigate']>;
    h.bridge.sync();

    let caught: unknown;
    try {
      h.view.navigate?.(request({ pageIndex: 4, top: 50, left: 60 }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(nativeNavigate).toHaveBeenCalledTimes(1);
    expect(nativeNavigate.mock.contexts[0]).toBe(h.view);
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    const rejection = new Error('native Reader promise failed');
    const rejectedPromise = Promise.reject<void>(rejection);
    const nativeRejectedNavigate = vi.fn(function (this: ReaderViewRuntime): Promise<void> {
      return rejectedPromise;
    });
    h.view.navigate = nativeRejectedNavigate as NonNullable<ReaderViewRuntime['navigate']>;
    h.bridge.sync();
    const returned = h.view.navigate?.(request({ pageIndex: 7, top: 70, left: 80 }));

    expect(returned).toBe(rejectedPromise);
    await expect(returned).rejects.toBe(rejection);
    expect(nativeRejectedNavigate).toHaveBeenCalledTimes(1);
    expect(nativeRejectedNavigate.mock.contexts[0]).toBe(h.view);
    expect(h.observeNativeHard).not.toHaveBeenCalled();
    await Promise.resolve();
    const destination = { pageIndex: 9, top: 90, left: 100 };
    h.setPosition(destination);
    await h.view._pushHistoryPoint?.();
    await Promise.resolve();
    expect(h.receipts).toMatchObject([
      {
        source: expectedLocation({ pageIndex: 0, top: 10, left: 20 }),
        destination: expectedLocation(destination),
      },
    ]);
    expect(h.receipts[0]?.isCurrent()).toBe(true);
    h.bridge.dispose();
  });
});
