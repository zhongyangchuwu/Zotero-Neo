import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModuleHost } from '../../src/core/module-host';
import { BuiltinModuleRuntime } from '../../src/core/module-runtime';
import { OPTIONAL_MODULE_DEFAULTS } from '../../src/core/module-catalog';
import { DEFAULT_BINDING_SNAPSHOT } from '../../src/input/bindings';
import {
  createReaderNavigationModule,
  type ReaderNavigationModulePorts,
} from '../../src/modules/reader-navigation';
import { ReaderNavigationHost, type ReaderNativeNavigation } from '../../src/toolkit';
import {
  COLORS,
  type AnnotationRuntime,
  type PdfWindow,
  type ReaderRuntime,
} from '../../src/reader/types';
import type { DocumentRegion } from '../../src/document-analysis/contracts';
import type { NavigationOutcome, NavigationResult } from '../../src/core/navigation';
import type { ReaderCaptionPickerRequest } from '../../src/core/contracts';

beforeEach(() => {
  vi.stubGlobal('Components', {
    utils: { isDeadWrapper: () => false, cloneInto: (value: unknown) => value },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function minimalPorts(): ReaderNavigationModulePorts {
  return {
    reader: {},
    layout: { figures: async () => [], isCurrent: () => true },
    marks: { capturePresentation: () => () => true },
    sidebar: {},
    smooth: {},
    actions: {},
    debug: () => undefined,
  } as unknown as ReaderNavigationModulePorts;
}

describe('Reader navigation module lifetime', () => {
  it('does not navigate when the module retires during the explicit caption scan', async () => {
    const pending = Promise.withResolvers<readonly DocumentRegion[]>();
    const started = Promise.withResolvers<void>();
    const navigate = vi.fn();
    const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => true);
    const ports = minimalPorts();
    const module = host.activate('reader-navigation', (scope) =>
      createReaderNavigationModule(scope, {
        ...ports,
        sidebar: { ...ports.sidebar, language: () => 'en' },
        showStatus: vi.fn(),
        layout: {
          figures: () => {
            started.resolve();
            return pending.promise;
          },
          isCurrent: () => true,
        },
        navigationHost: {
          canNavigate: () => true,
          prepareOutline: async (_window: PdfWindow, current: () => boolean) => ({
            navigate,
            outline: [],
            isCurrent: current,
          }),
        } as unknown as ReaderNavigationHost,
        actions: {
          ...ports.actions,
          invocationCurrent: () => () => true,
        },
      }),
    );
    expect(module.executeAction('nextFigure', {} as PdfWindow, 1)).toBe(true);
    await started.promise;
    host.dispose();
    pending.resolve([
      {
        id: 'stale-caption',
        kind: 'caption',
        flow: 'auxiliary',
        pageIndex: 0,
        rect: [10, 10, 100, 30],
        text: 'Figure 1: Stale',
        format: 'text',
        anchorPrecision: 'region',
      },
    ]);
    await pending.promise;
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('reuses caption scans and only jumps the pane that supplied the selected row', async () => {
    const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => true);
    const window = { document: {} } as PdfWindow;
    const navigate = vi.fn(async () => true);
    const figures = vi.fn(
      async (): Promise<readonly DocumentRegion[]> => [
        {
          id: 'caption',
          kind: 'caption',
          flow: 'auxiliary',
          pageIndex: 4,
          rect: [10, 10, 100, 30],
          text: 'Table 1: Reading order',
          format: 'text',
          anchorPrecision: 'region',
        },
      ],
    );
    let active = window;
    const views: ReaderCaptionPickerRequest[] = [];
    const ports = minimalPorts();
    const module = host.activate('reader-navigation', (scope) =>
      createReaderNavigationModule(scope, {
        ...ports,
        layout: { ...ports.layout, figures },
        captureCaptionView: (source) => () => active === source,
        beginCaptionJump: (source) => () => active === source,
        openCaptionPicker: (_source, request) => views.push(request),
        actions: {
          ...ports.actions,
          executeNavigation: (_window, intent, perform) => ({
            isCurrent: intent.isCurrent!,
            result: Promise.resolve(
              perform({ isCurrent: intent.isCurrent } as ReaderNativeNavigation),
            ).then(() => ({ kind: 'completed', evidence: 'settled-change', recorded: true })),
          }),
        },
        sidebar: {
          ...ports.sidebar,
          language: () => 'en',
          bindings: () => DEFAULT_BINDING_SNAPSHOT,
        },
        navigationHost: {
          preparePositionNavigation: (source: PdfWindow, isCurrent: () => boolean) => ({
            view: source,
            navigate,
            isCurrent,
          }),
        } as unknown as ReaderNavigationHost,
        showStatus: vi.fn(),
      }),
    );
    module.executeAction('findReaderCaptions', window, 0);
    const first = views[0]!;
    expect(await first.load()).toEqual([
      { kind: 'table', label: '1', title: 'Table 1: Reading order', page: 5 },
    ]);
    expect(navigate).not.toHaveBeenCalled();
    module.executeAction('findReaderCaptions', window, 0);
    const second = views[1]!;
    await second.load();
    expect(figures).toHaveBeenCalledTimes(1);
    await second.confirm(0);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      { position: { pageIndex: 4, rects: [[10, 10, 100, 30]] } },
      undefined,
    );
    active = {} as PdfWindow;
    expect(await first.load()).toBeNull();
    await first.confirm(0);
    expect(navigate).toHaveBeenCalledTimes(1);
    host.dispose();
  });

  it('releases the sidebar contributions when native navigation host acquisition fails', () => {
    const logger = { debug: vi.fn(), diagnostic: vi.fn() };
    const host = new ModuleHost(logger, () => true);
    const ports = minimalPorts();
    const failure = new Error('native navigation host unavailable');
    expect(() =>
      host.activate('reader-navigation', (scope) =>
        createReaderNavigationModule(scope, {
          ...ports,
          get navigationHost(): never {
            throw failure;
          },
        }),
      ),
    ).toThrow(failure);
    expect(host.status('reader-navigation')).toBe('failed');

    host.activate('reader-navigation', (scope) => createReaderNavigationModule(scope, ports));
    expect(host.status('reader-navigation')).toBe('enabled');
    host.dispose();
  });

  it('does not advertise sidebar keys before the whole navigation module is ready', () => {
    const runtime = new BuiltinModuleRuntime(
      { get: <T extends boolean | number | string>(_key: string, fallback: T): T => fallback },
      { debug: vi.fn(), diagnostic: vi.fn() },
      OPTIONAL_MODULE_DEFAULTS,
    );
    const attach = () =>
      runtime.createScope({
        kind: 'reader',
        identity: {},
        isCurrent: () => true,
        mainOwner: () => null,
        mainOpener: () => null,
      });
    const failed = attach();
    const live = attach();
    const outline = (reader: typeof live) =>
      reader
        .filterBindings(DEFAULT_BINDING_SNAPSHOT)
        .entries.filter(({ mode }) => mode === 'reader-outline')
        .map(({ action }) => action);
    failed.activate('reader-navigation', (scope) =>
      createReaderNavigationModule(scope, {
        ...minimalPorts(),
        get navigationHost(): never {
          throw new Error('native navigation host unavailable');
        },
      }),
    );
    live.activate('reader-navigation', (scope) =>
      createReaderNavigationModule(scope, minimalPorts()),
    );
    expect(failed.available('reader-outline', 'uiCancel')).toBe(false);
    expect(outline(failed)).toEqual([]);
    expect(live.available('reader-outline', 'uiCancel')).toBe(true);
    expect(outline(live)).toContain('uiCancel');
    live.dispose();
    expect(outline(live)).toEqual([]);
    failed.dispose();
  });

  const fixtureForAnnotations = () => {
    let active = true;
    const window = {} as PdfWindow;
    const state = {
      selectedAnnotationIDs: ['current'],
      annotations: [
        { id: 'current' },
        { id: 'deleted' },
        { id: 'bad-sort-index' },
        { id: 'different-color' },
        { id: 'ink' },
        { id: 'target' },
      ],
    };
    const setSelectedAnnotations = vi.fn((keys: string[]) => {
      state.selectedAnnotationIDs = keys;
    });
    const reader = {
      _iframeWindow: window,
      _internalReader: { _state: state, setSelectedAnnotations },
    } as unknown as ReaderRuntime;
    const showStatus = vi.fn();
    const rememberAnnotation = vi.fn();
    const annotations: AnnotationRuntime[] = [];
    const executeNavigation = vi.fn<ReaderNavigationModulePorts['actions']['executeNavigation']>(
      (_window, _intent, perform) => ({
        result: {
          ...(perform({} as ReaderNativeNavigation) as NavigationOutcome),
          recorded: false,
        },
        isCurrent: () => active,
      }),
    );
    const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => true);
    const ports = minimalPorts();
    const module = host.activate('reader-navigation', (scope) =>
      createReaderNavigationModule(scope, {
        ...ports,
        sidebar: { ...ports.sidebar, language: () => 'en' },
        actions: {
          ...ports.actions,
          executeNavigation,
          reader,
          itemForReader: () => ({
            key: 'attachment',
            getAnnotations: () => annotations,
            saveTx: async () => undefined,
          }),
          selectedAnnotationKey: () => state.selectedAnnotationIDs[0] ?? null,
          filterColor: () => COLORS.red,
          rememberAnnotation,
          invocationCurrent: () => () => active,
          showStatus,
          debug: vi.fn(),
        },
      }),
    );
    const add = (key: string, sortIndex: string, extra?: Partial<AnnotationRuntime>) =>
      annotations.push({
        key,
        annotationSortIndex: sortIndex,
        annotationType: 'highlight',
        annotationColor: COLORS.red,
        ...extra,
      });
    return {
      host,
      module,
      window,
      add,
      executeNavigation,
      setSelectedAnnotations,
      rememberAnnotation,
      showStatus,
      retire: () => {
        active = false;
      },
    };
  };

  it('skips invalid candidates before one native selection in each direction', () => {
    const f = fixtureForAnnotations();
    f.add('target', '08');
    f.add('unloaded', '02');
    f.add('deleted', '03', { deleted: true });
    f.add('', '04');
    f.add('bad-sort-index', '05', { annotationSortIndex: Number.NaN as unknown as string });
    f.add('different-color', '06', { annotationColor: COLORS.blue });
    f.add('ink', '07', { annotationType: 'ink' });
    f.add('current', '01');

    expect(f.module.executeAction('nextAnnotation', f.window, 1)).toBe(true);
    expect(f.executeNavigation).toHaveBeenCalledOnce();
    expect(f.setSelectedAnnotations).toHaveBeenCalledExactlyOnceWith(['target']);
    expect(f.rememberAnnotation).toHaveBeenCalledExactlyOnceWith('target');
    expect(f.showStatus).toHaveBeenLastCalledWith('→ Annotation 2/2 · Skipped 4 unavailable', 1500);

    f.module.executeAction('nextAnnotation', f.window, 1);
    expect(f.setSelectedAnnotations).toHaveBeenLastCalledWith(['current']);
    f.module.executeAction('prevAnnotation', f.window, 1);
    expect(f.setSelectedAnnotations).toHaveBeenLastCalledWith(['target']);
    expect(f.executeNavigation).toHaveBeenCalledTimes(3);
    f.host.dispose();
  });

  it('does not dispatch or remember a target when all eligible annotations are unavailable', () => {
    const f = fixtureForAnnotations();
    f.add('unloaded', '01');
    f.add('deleted', '02', { deleted: true });

    f.module.executeAction('nextAnnotation', f.window, 1);

    expect(f.executeNavigation).not.toHaveBeenCalled();
    expect(f.rememberAnnotation).not.toHaveBeenCalled();
    expect(f.showStatus).toHaveBeenCalledExactlyOnceWith(
      'No annotations to jump to · Skipped 2 unavailable',
      2000,
    );
    f.host.dispose();
  });

  it('does not retry or remember a target when native selection does not settle', () => {
    const f = fixtureForAnnotations();
    f.add('current', '01');
    f.add('target', '02');
    f.setSelectedAnnotations.mockImplementationOnce(() => {});

    f.module.executeAction('nextAnnotation', f.window, 1);

    expect(f.setSelectedAnnotations).toHaveBeenCalledExactlyOnceWith(['target']);
    expect(f.rememberAnnotation).not.toHaveBeenCalled();
    expect(f.showStatus).toHaveBeenCalledExactlyOnceWith('Could not jump to the annotation', 2000);
    f.host.dispose();
  });

  it('does not remember or announce a selection after the invocation retires', async () => {
    const f = fixtureForAnnotations();
    f.add('target', '01');
    const settled = Promise.withResolvers<NavigationResult>();
    f.executeNavigation.mockReturnValueOnce({
      result: settled.promise,
      isCurrent: () => false,
    });
    f.module.executeAction('nextAnnotation', f.window, 1);
    f.retire();
    settled.resolve({ kind: 'completed', evidence: 'settled-change', recorded: false });
    await settled.promise;

    expect(f.rememberAnnotation).not.toHaveBeenCalled();
    expect(f.showStatus).not.toHaveBeenCalled();
    f.host.dispose();
  });

  it('stops a pending smooth hold when its owner retires and settles it as stale', async () => {
    let current = true;
    const frames = new Map<number, FrameRequestCallback>();
    const window = {
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.set(1, callback);
        return 1;
      },
      cancelAnimationFrame: () => {
        frames.delete(1);
      },
    } as unknown as PdfWindow;
    const reader = {} as ReaderRuntime;
    const preferences = {
      has: (key: string) => key === 'scroll.mode',
      get: <T extends boolean | number | string>(key: string, fallback: T): T =>
        key === 'scroll.mode' ? ('follow' as T) : fallback,
    };
    const scroll = vi.fn();
    let settled: Promise<unknown> | undefined;
    const navigationHost = new ReaderNavigationHost({
      reader,
      activePdfWindow: () => window,
      setActivePdfWindow: () => undefined,
      syncViews: () => undefined,
      scrollBoundary: () => undefined,
      unavailable: () => undefined,
      debug: () => undefined,
    });
    const ports = {
      reader,
      navigationHost,
      smooth: { preferences, scrollBy: scroll },
      marks: { preferences, capturePresentation: () => () => current },
      sidebar: {},
      actions: {
        executeNavigation: (
          _window: PdfWindow,
          _intent: unknown,
          perform: (native: ReaderNativeNavigation) => unknown,
        ) => {
          settled = perform({
            policy: { kind: 'record' },
          } as ReaderNativeNavigation) as Promise<unknown>;
          return null;
        },
      },
      showStatus: () => undefined,
      debug: () => undefined,
    } as unknown as ReaderNavigationModulePorts;
    const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => current);
    const module = host.activate('reader-navigation', (scope) =>
      createReaderNavigationModule(scope, ports),
    );
    module.startSmooth(window, 'j', { action: 'scrollDown', axis: 'y', direction: 1 }, () => true);
    expect(scroll).toHaveBeenCalledOnce();
    expect(frames.has(1)).toBe(true);
    current = false;
    frames.get(1)?.(16);
    expect(scroll).toHaveBeenCalledOnce();
    await expect(settled).resolves.toBe(false);
    expect(module.executeAction('scrollDown', window, 1)).toBe(false);
    host.dispose();
  });
});
