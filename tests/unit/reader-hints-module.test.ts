import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModuleHost } from '../../src/core/module-host';
import {
  createReaderHintsModule,
  type ReaderHintsModuleHost,
} from '../../src/modules/reader-hints';
import type { NavigationIntent, NavigationResult } from '../../src/core/navigation';
import type { PdfWindow, ReaderRuntime, ReaderViewRuntime } from '../../src/reader/types';
import type { ReaderLinkPosition } from '../../src/toolkit/reader';
import type { ReaderNativeNavigation } from '../../src/toolkit/reader';

const originalComponents = Reflect.get(globalThis, 'Components');
beforeEach(() => {
  Reflect.set(globalThis, 'Components', {
    utils: {
      isDeadWrapper: () => false,
      cloneInto: <T>(value: T) => structuredClone(value),
      waiveXrays: <T>(value: T) => value,
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalComponents === undefined) Reflect.deleteProperty(globalThis, 'Components');
  else Reflect.set(globalThis, 'Components', originalComponents);
});

function fixture() {
  const roots: HTMLElement[] = [];
  const nodes = (): HTMLElement[] =>
    roots.flatMap((root) => [root, ...Array.from(root.children)] as HTMLElement[]);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  const document = {
    documentElement: { clientWidth: 800, clientHeight: 600 },
    querySelectorAll: () => [],
    body: { appendChild: (node: HTMLElement) => roots.push(node) },
    createElement: () => {
      const children: HTMLElement[] = [];
      const node = {
        dataset: {} as Record<string, string>,
        className: '',
        children,
        appendChild: (child: HTMLElement) => children.push(child),
        hidden: false,
        textContent: '',
        style: { cssText: '', left: '', top: '', width: '', height: '', borderRadius: '' },
        getBoundingClientRect: (): DOMRect => {
          const left = Number.parseFloat(node.style.left) || 0;
          const top = Number.parseFloat(node.style.top) || 0;
          const width = node.textContent.length * 7 + 8;
          return { left, top, right: left + width, bottom: top + 16, width, height: 16 } as DOMRect;
        },
        remove: vi.fn(() => {
          const index = roots.indexOf(node as unknown as HTMLElement);
          if (index >= 0) roots.splice(index, 1);
        }),
      };
      return node;
    },
  };
  const window = {
    document,
    closed: false,
    frameElement: null,
    innerWidth: 800,
    innerHeight: 600,
    focus: vi.fn(),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: vi.fn((id: number) => {
      frames.delete(id);
    }),
  } as unknown as PdfWindow;
  const external = {
    type: 'external-link',
    position: { pageIndex: 0, rects: [[10, 30, 70, 50]] },
    url: 'https://example.com/source',
  };
  const internal = {
    type: 'internal-link',
    position: { pageIndex: 0, rects: [[100, 30, 160, 50]] },
    destinationPosition: { pageIndex: 1, rects: [[200, 200, 240, 240]] },
  };
  const navigate = vi.fn();
  const openLink = vi.fn();
  const view = {
    _iframeWindow: window,
    _pdfPages: { 0: { overlays: [external, internal] } },
    getClientRectForPopup: (position: ReaderLinkPosition) => position.rects[0],
    navigate,
    _onOpenLink: openLink,
  };
  const reader = {
    _iframeWindow: {} as Window,
    _internalReader: { _primaryView: view, _state: { annotations: [] } },
  } as unknown as ReaderRuntime;
  let current = true;
  const pending: { intent: NavigationIntent; reject: (error: unknown) => void }[] = [];
  const copyText = vi.fn();
  const showStatus = vi.fn();
  const debug = vi.fn();
  const diagnostic = vi.fn();
  const registered = new Set<HTMLElement>();
  const themeRoot = vi.fn((root: HTMLElement) => {
    registered.add(root);
    return () => {
      registered.delete(root);
    };
  });
  const ports: ReaderHintsModuleHost = {
    reader,
    viewForWindow: (candidate) =>
      candidate === window ? (view as unknown as ReaderViewRuntime) : null,
    copyText,
    themeRoot,
    showStatus,
    debug,
    diagnostic,
    text: (key) => key,
    executeNavigation: (_window, intent, perform) => {
      const native = {
        bindRequest: () => undefined,
        runNative: <T>(run: () => T): T => run(),
      } as unknown as ReaderNativeNavigation;
      perform(native);
      const { promise, reject } = Promise.withResolvers<NavigationResult>();
      pending.push({ intent, reject });
      return { result: promise, isCurrent: () => true };
    },
  };
  const logger = { debug: vi.fn(), diagnostic: vi.fn() };
  const makeModule = () => {
    const host = new ModuleHost(logger, () => current);
    return {
      host,
      module: host.activate('reader-hints', (scope) => createReaderHintsModule(scope, ports)),
    };
  };
  const key = (value: string) =>
    ({
      key: value,
      target: null,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    }) as unknown as KeyboardEvent;
  const badges = (attribute: string) => nodes().filter((node) => node.dataset[attribute] === '1');
  return {
    window,
    roots,
    themeRoot,
    registered,
    frames,
    view,
    navigate,
    openLink,
    pending,
    copyText,
    showStatus,
    debug,
    diagnostic,
    makeModule,
    key,
    badges,
    retireParent: () => {
      current = false;
    },
  };
}

describe('Reader hints module lifetime', () => {
  it('themes the PDF hint groups and destination cue and releases only the retiring PDF view', () => {
    vi.useFakeTimers();
    const f = fixture();
    const { host, module } = f.makeModule();
    module.followLink(f.window);
    expect(f.themeRoot).toHaveBeenCalledOnce();
    const [linkRoot] = f.roots;
    expect(linkRoot?.className.split(' ')).toEqual(
      expect.arrayContaining(['neo-appearance', 'neo-hints']),
    );
    expect(Array.from(linkRoot!.children)).toHaveLength(3);
    expect(f.badges('zoteroNeoLinkHint')).toHaveLength(2);
    expect(f.badges('zoteroNeoHintPrompt')).toHaveLength(1);

    module.targets.handleKey(f.key('s'), f.window);
    const [cue] = f.badges('zoteroNeoDestinationCue');
    expect(cue).toBeDefined();
    expect(f.registered).toEqual(new Set([cue]));
    module.copyTarget(f.window);
    expect(f.registered.size).toBe(2);
    module.targets.close({} as PdfWindow, 'follow');
    expect(f.registered.size).toBe(2);
    module.targets.close(f.window, 'follow');
    expect(f.registered.has(cue!)).toBe(false);
    expect(f.badges('zoteroNeoCopyHint')).toHaveLength(1);
    module.targets.close(f.window, 'copy');
    expect(f.roots).toEqual([]);
    expect(f.registered.size).toBe(0);
    expect(f.frames.size).toBe(0);
    host.dispose();
  });

  it.each(['copy', 'links'] as const)(
    'isolates %s confirmation across same-window replacement',
    (kind) => {
      for (const stage of ['measure', 'remove', 'frame']) {
        const f = fixture();
        const { host, module } = f.makeModule();
        const hints = module.targets;
        const open = () =>
          kind === 'copy' ? module.copyTarget(f.window) : module.followLink(f.window);
        try {
          open();
          const first = f.roots[0]!;
          if (stage === 'remove') {
            const remove = first.remove;
            first.remove = () => {
              remove();
              open();
            };
          } else {
            vi.spyOn(f.view, 'getClientRectForPopup').mockImplementationOnce((position) => {
              open();
              return position.rects[0];
            });
          }
          if (stage === 'frame') {
            hints.onViewportChange(f.window);
            const [id, run] = [...f.frames][0]!;
            f.frames.delete(id);
            run(0);
          } else hints.handleKey(f.key('a'), f.window);
          expect(f.roots).toHaveLength(1);
          expect(f.roots[0]).not.toBe(first);
          expect(f.registered).toEqual(new Set(f.roots));
          expect(f.openLink).not.toHaveBeenCalled();
          expect(f.copyText).not.toHaveBeenCalled();
          hints.handleKey(f.key('a'), f.window);
          expect(kind === 'links' ? f.openLink : f.copyText).toHaveBeenCalledOnce();
          for (let i = 0; i < 64; i++) hints.close();
          expect(f.roots).toEqual([]);
          expect(f.frames.size).toBe(0);
          expect(f.registered.size).toBe(0);
        } finally {
          host.dispose();
        }
      }
    },
  );

  it('does not tear down a replacement acquired by another hint layer during close', () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    module.copyTarget(f.window);
    module.followLink(f.window);
    const first = f.roots[0]!;
    const remove = first.remove;
    first.remove = () => {
      remove();
      module.followLink(f.window);
    };
    module.targets.close();
    expect(f.badges('zoteroNeoLinkHint')).toHaveLength(2);
    module.targets.handleKey(f.key('a'), f.window);
    expect(f.openLink).toHaveBeenCalledExactlyOnceWith('https://example.com/source');
    expect(f.copyText).not.toHaveBeenCalled();
    host.dispose();
  });

  it('rejects copy confirmation after the parent retires, before host disposal', () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    expect(module.copyTarget(f.window)).toBe(true);
    expect(f.badges('zoteroNeoCopyHint')).toHaveLength(1);
    f.retireParent();
    expect(module.targets.handleKey(f.key('a'), f.window)).toBe(false);
    expect(f.copyText).not.toHaveBeenCalled();
    expect(module.targets.hasHints('copy')).toBe(false);
    host.dispose();
  });

  it.each(['copy', 'links'] as const)(
    'accepts Escape and confirmation from a second Gecko wrapper of the same %s document',
    (kind) => {
      const f = fixture();
      const { host, module } = f.makeModule();
      const wrapper = {};
      Reflect.set(Components.utils, 'waiveXrays', (value: object) =>
        value === wrapper ? f.window.document : value,
      );
      const open = () =>
        kind === 'copy' ? module.copyTarget(f.window) : module.followLink(f.window);
      const press = (key: string) => {
        const event = f.key(key);
        Reflect.set(event, 'target', { ownerDocument: wrapper });
        expect(module.targets.handleKey(event, f.window)).toBe(true);
        expect(event.preventDefault).toHaveBeenCalledOnce();
      };
      open();
      press('Escape');
      expect(f.roots).toEqual([]);
      expect(f.registered.size).toBe(0);
      expect(f.copyText).not.toHaveBeenCalled();
      expect(f.openLink).not.toHaveBeenCalled();
      open();
      press('a');
      expect(kind === 'copy' ? f.copyText : f.openLink).toHaveBeenCalledExactlyOnceWith(
        'https://example.com/source',
      );
      host.dispose();
    },
  );

  it.each(['copy', 'links'] as const)(
    'retires %s across document replacement and ignores the old document’s queued key',
    (kind) => {
      const f = fixture();
      const { host, module } = f.makeModule();
      const hints = module.targets;
      const open = () =>
        kind === 'copy' ? module.copyTarget(f.window) : module.followLink(f.window);
      open();
      const retired = f.window.document;
      Reflect.set(f.window, 'document', { ...retired });
      expect(hints.handleKey(f.key('a'), f.window)).toBe(false);
      expect(f.roots).toEqual([]);

      open();
      const late = f.key('a');
      Reflect.set(late, 'target', { ownerDocument: retired });
      expect(hints.handleKey(late, f.window)).toBe(false);
      expect(late.preventDefault).not.toHaveBeenCalled();
      expect(f.copyText).not.toHaveBeenCalled();
      expect(f.openLink).not.toHaveBeenCalled();
      expect(hints.hasHints(kind === 'copy' ? 'copy' : 'follow')).toBe(true);

      hints.handleKey(f.key('a'), f.window);
      expect(kind === 'copy' ? f.copyText : f.openLink).toHaveBeenCalledExactlyOnceWith(
        'https://example.com/source',
      );
      host.dispose();
    },
  );

  it.each(['copy', 'links'] as const)(
    'releases a late %s mount without publishing its labels or removing a replacement',
    (kind) => {
      const f = fixture();
      const { host, module } = f.makeModule();
      const hints = module.targets;
      const open = () =>
        kind === 'copy' ? module.copyTarget(f.window) : module.followLink(f.window);
      const body = f.window.document.body;
      const append = body.appendChild.bind(body);
      vi.spyOn(body, 'appendChild').mockImplementationOnce((node) => {
        expect(hints.handleKey(f.key('a'), f.window)).toBe(false);
        open();
        return append(node);
      });

      open();
      expect(f.roots).toHaveLength(1);
      expect(f.registered).toEqual(new Set(f.roots));
      expect(f.copyText).not.toHaveBeenCalled();
      expect(f.openLink).not.toHaveBeenCalled();
      hints.handleKey(f.key('a'), f.window);
      expect(kind === 'copy' ? f.copyText : f.openLink).toHaveBeenCalledOnce();
      host.dispose();
    },
  );

  it('releases late follow theming without clearing the replacement group or copy labels', () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    module.copyTarget(f.window);
    const copy = f.badges('zoteroNeoCopyHint');
    const theme = f.themeRoot.getMockImplementation()!;
    f.themeRoot.mockImplementationOnce((root) => {
      module.followLink(f.window);
      return theme(root);
    });

    module.followLink(f.window);
    expect(f.registered).toEqual(new Set(f.roots));
    expect(f.badges('zoteroNeoLinkHint')).toHaveLength(2);
    expect(f.badges('zoteroNeoCopyHint')).toEqual(copy);
    module.targets.handleKey(f.key('a'), f.window);
    expect(f.openLink).toHaveBeenCalledExactlyOnceWith('https://example.com/source');
    expect(f.copyText).not.toHaveBeenCalled();
    module.targets.handleKey(f.key('a'), f.window);
    expect(f.copyText).toHaveBeenCalledExactlyOnceWith('https://example.com/source');
    host.dispose();
  });

  it('retires pending native navigation immediately and ignores its late failure', async () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    module.followLink(f.window);
    expect(f.badges('zoteroNeoLinkHint')).toHaveLength(2);
    module.targets.handleKey(f.key('s'), f.window);
    expect(f.navigate).toHaveBeenCalledOnce();
    const navigation = f.pending[0]!;
    expect(navigation.intent.isCurrent?.()).toBe(true);
    const cue = f.badges('zoteroNeoDestinationCue')[0];
    expect(cue).toBeDefined();
    f.retireParent();
    expect(navigation.intent.isCurrent?.()).toBe(false);
    navigation.reject(new Error('late native failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(f.showStatus).not.toHaveBeenCalled();
    expect(f.debug).not.toHaveBeenCalled();
    expect(f.diagnostic).not.toHaveBeenCalled();
    expect(f.badges('zoteroNeoDestinationCue')).toEqual([cue]);
    host.dispose();
  });

  it('drops a pending link admission and cue frame when the PDF document changes in place', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const { host, module } = f.makeModule();
    module.followLink(f.window);
    module.targets.handleKey(f.key('s'), f.window);
    const [navigation] = f.pending;
    const [id, frame] = [...f.frames][0]!;
    expect(f.navigate).toHaveBeenCalledOnce();
    expect(f.badges('zoteroNeoDestinationCue')).toHaveLength(1);
    expect(navigation?.intent.isCurrent?.()).toBe(true);

    Reflect.set(f.window, 'document', { ...f.window.document });
    expect(navigation?.intent.isCurrent?.()).toBe(false);
    f.frames.delete(id);
    frame(0);
    expect(f.badges('zoteroNeoDestinationCue')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    navigation!.reject(new Error('navigation retired with its PDF document'));
    await Promise.resolve();
    expect(f.showStatus).not.toHaveBeenCalled();
    expect(f.diagnostic).not.toHaveBeenCalled();
    host.dispose();
  });

  it('does not acquire a cue when native navigation retires its parent reentrantly', () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    f.navigate.mockImplementation(() => f.retireParent());
    module.followLink(f.window);
    module.targets.handleKey(f.key('s'), f.window);
    expect(f.navigate).toHaveBeenCalledOnce();
    expect(f.pending[0]!.intent.isCurrent?.()).toBe(false);
    expect(f.badges('zoteroNeoDestinationCue')).toEqual([]);
    expect(f.frames.size).toBe(0);
    host.dispose();
  });

  it('fences retired interactions from a replacement on the same window', async () => {
    const f = fixture();
    const old = f.makeModule();
    old.module.followLink(f.window);
    old.module.targets.handleKey(f.key('s'), f.window);
    const pending = f.pending[0]!;
    old.host.dispose();
    const replacement = f.makeModule();
    replacement.module.copyTarget(f.window);
    const current = f.badges('zoteroNeoCopyHint');
    expect(current).toHaveLength(1);
    expect(old.module.copyTarget(f.window)).toBe(false);
    expect(old.module.followLink(f.window)).toBe(false);
    expect(old.module.targets.handleKey(f.key('a'), f.window)).toBe(false);
    pending.reject(new Error('old navigation failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(f.badges('zoteroNeoCopyHint')).toEqual(current);
    expect(f.showStatus).not.toHaveBeenCalled();
    expect(f.debug).not.toHaveBeenCalled();
    expect(f.diagnostic).not.toHaveBeenCalled();
    replacement.module.targets.handleKey(f.key('a'), f.window);
    expect(f.copyText).toHaveBeenCalledExactlyOnceWith('https://example.com/source');
    replacement.host.dispose();
  });

  it('does not confirm copy or links from a different PDF window', () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    const wrong = {} as PdfWindow;
    module.copyTarget(f.window);
    expect(module.targets.hasHints('copy')).toBe(true);
    expect(module.targets.handleKey(f.key('a'), wrong)).toBe(false);
    expect(f.copyText).not.toHaveBeenCalled();
    module.followLink(f.window);
    expect(module.targets.hasHints('follow')).toBe(true);
    expect(module.targets.handleKey(f.key('s'), wrong)).toBe(false);
    expect(f.navigate).not.toHaveBeenCalled();
    expect(f.openLink).not.toHaveBeenCalled();
    host.dispose();
  });

  it('releases the other owned hints, cue, timer and frames when a group removal fails', () => {
    vi.useFakeTimers();
    const f = fixture();
    const { host, module } = f.makeModule();
    module.followLink(f.window);
    module.targets.handleKey(f.key('s'), f.window);
    expect(f.badges('zoteroNeoDestinationCue')).toHaveLength(1);
    module.followLink(f.window);
    module.copyTarget(f.window);
    module.targets.onViewportChange(f.window);
    module.targets.onViewportChange(f.window);
    expect(vi.getTimerCount()).toBe(1);
    const failedRoot = f.themeRoot.mock.lastCall![0];
    const failure = new Error('hint group removal failed');
    vi.mocked(failedRoot.remove).mockImplementationOnce(() => {
      throw failure;
    });
    let thrown: unknown;
    try {
      host.dispose();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
    expect(module.targets.hasHints('copy')).toBe(false);
    expect(module.targets.hasHints('follow')).toBe(false);
    expect(f.badges('zoteroNeoLinkHint')).toHaveLength(0);
    expect(f.badges('zoteroNeoDestinationCue')).toHaveLength(0);
    expect(f.roots).toEqual([failedRoot]);
    expect(f.registered.size).toBe(0);
    expect(f.frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('diagnoses a failed native navigation even when cue cleanup fails', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const { host, module } = f.makeModule();
    module.followLink(f.window);
    module.targets.handleKey(f.key('s'), f.window);
    const cue = f.badges('zoteroNeoDestinationCue')[0]!;
    const oldFrame = [...f.frames.values()][0]!;
    const original = new Error('native navigation root cause');
    const cleanup = new Error('cue removal failed');
    vi.mocked(cue.remove).mockImplementationOnce(() => {
      throw cleanup;
    });
    f.pending[0]!.reject(original);
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    expect(f.diagnostic).toHaveBeenCalledWith(expect.stringContaining(original.message));
    expect(f.diagnostic).toHaveBeenCalledWith(expect.stringContaining(cleanup.message));
    expect(f.frames.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    module.copyTarget(f.window);
    const replacement = f.badges('zoteroNeoCopyHint');
    oldFrame(0);
    expect(f.badges('zoteroNeoCopyHint')).toEqual(replacement);
    module.targets.handleKey(f.key('a'), f.window);
    expect(f.copyText).toHaveBeenCalledExactlyOnceWith('https://example.com/source');
    host.dispose();
  });

  it('keeps a copy geometry error observable when cancelling its badges also fails', () => {
    const f = fixture();
    const { host, module } = f.makeModule();
    module.copyTarget(f.window);
    const root = f.themeRoot.mock.lastCall![0];
    const original = new Error('native copy geometry root cause');
    const cleanup = new Error('copy hint group removal failed');
    vi.spyOn(f.view, 'getClientRectForPopup').mockImplementation(() => {
      throw original;
    });
    vi.mocked(root.remove).mockImplementationOnce(() => {
      throw cleanup;
    });
    let thrown: unknown;
    try {
      module.targets.handleKey(f.key('a'), f.window);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(cleanup);
    expect(f.debug).toHaveBeenCalledWith(expect.stringContaining(original.message));
    expect(f.copyText).not.toHaveBeenCalled();
    expect(module.targets.hasHints('copy')).toBe(false);
    host.dispose();
  });

  it.each(['copy', 'link'] as const)(
    'keeps a %s acquisition error observable when partial UI release also fails',
    (kind) => {
      const f = fixture();
      const { host, module } = f.makeModule();
      const original = new Error(`${kind} append root cause`);
      const cleanup = new Error('partial hint group removal failed');
      const body = f.window.document.body;
      const append = body.appendChild.bind(body);
      vi.spyOn(body, 'appendChild').mockImplementationOnce((node) => {
        append(node);
        vi.mocked((node as HTMLElement).remove).mockImplementationOnce(() => {
          throw cleanup;
        });
        throw original;
      });
      let thrown: unknown;
      try {
        if (kind === 'copy') module.copyTarget(f.window);
        else module.followLink(f.window);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(cleanup);
      expect(f.debug).toHaveBeenCalledWith(expect.stringContaining(original.message));
      expect(f.copyText).not.toHaveBeenCalled();
      expect(f.navigate).not.toHaveBeenCalled();
      expect(module.targets.hasHints(kind === 'copy' ? 'copy' : 'follow')).toBe(false);
      expect(f.frames.size).toBe(0);
      host.dispose();
    },
  );
});
