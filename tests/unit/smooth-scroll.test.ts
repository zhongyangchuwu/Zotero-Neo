import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ReaderSmoothScroller,
  smoothScrollSpec,
  type SmoothScrollSpec,
} from '../../src/modules/reader-navigation/smooth-scroll';
import type { PdfWindow } from '../../src/reader/types';

type FrameTask = (timestamp: number) => void;

beforeEach(() => {
  vi.stubGlobal('Components', { utils: { isDeadWrapper: () => false } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function keyboardEvent(key: string, modifiers: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...modifiers,
  } as KeyboardEvent;
}

function fakePdfWindow() {
  let nextFrame = 1;
  const frames = new Map<number, FrameTask>();
  const requestAnimationFrame = vi.fn((task: FrameTask) => {
    const id = nextFrame++;
    frames.set(id, task);
    return id;
  });
  const cancelAnimationFrame = vi.fn((id: number) => {
    frames.delete(id);
  });
  const pdfWindow = {
    requestAnimationFrame,
    cancelAnimationFrame,
  } as unknown as PdfWindow;
  return {
    pdfWindow,
    requestAnimationFrame,
    cancelAnimationFrame,
    runNext(timestamp: number) {
      const next = frames.entries().next().value as [number, FrameTask] | undefined;
      if (!next) throw new Error('Expected a pending animation frame');
      frames.delete(next[0]);
      next[1](timestamp);
    },
    pendingFrames: () => frames.size,
  };
}

function createHarness(values: Readonly<Record<string, boolean | number | string>> = {}) {
  const preferences = {
    has(key: string): boolean {
      return Object.hasOwn(values, key);
    },
    get<T extends boolean | number | string>(key: string, fallback: T): T {
      return (values[key] ?? fallback) as T;
    },
  };
  const scrollBy = vi.fn();
  const scroller = new ReaderSmoothScroller({ preferences, scrollBy });
  return { scroller, scrollBy, preferences };
}

const down: SmoothScrollSpec = { axis: 'y', direction: 1 };
const right: SmoothScrollSpec = { axis: 'x', direction: 1 };

function trapezoidPreferences(
  extra: Readonly<Record<string, boolean | number | string>> = {},
): Readonly<Record<string, boolean | number | string>> {
  return {
    'scroll.mode': 'trapezoid',
    'smoothScroll.initialSpeed': 900,
    'smoothScroll.maxSpeed': 2400,
    'smoothScroll.acceleration': 1000,
    'smoothScroll.deceleration': 500,
    'smoothScroll.stopOnRelease': false,
    ...extra,
  };
}

describe('ReaderSmoothScroller', () => {
  it.each(['start', 'frame'] as const)(
    'does not schedule a retired split after scrollBy replaces it during %s',
    (phase) => {
      const old = fakePdfWindow();
      const next = fakePdfWindow();
      const { scroller, scrollBy } = createHarness({ 'scroll.mode': 'follow' });
      const finished = vi.fn();
      const replace = () => scroller.start(next.pdfWindow, 'l', right);
      if (phase === 'start') scrollBy.mockImplementationOnce(replace);
      scroller.start(old.pdfWindow, 'j', down, finished);
      if (phase === 'frame') {
        scrollBy.mockImplementationOnce(replace);
        old.runNext(16);
      }
      expect(finished).toHaveBeenCalledOnce();
      expect(old.pendingFrames()).toBe(0);
      expect(next.pendingFrames()).toBe(1);
      scroller.dispose();
      expect(next.pendingFrames()).toBe(0);
    },
  );

  it('admits neither an expired request nor one superseded during completion', () => {
    const window = fakePdfWindow();
    const { scroller, scrollBy } = createHarness();
    scroller.start(window.pdfWindow, 'j', down, () => scroller.start(window.pdfWindow, 'l', right));
    expect(scroller.start(window.pdfWindow, 'k', down, undefined, () => false)).toBe(false);
    expect(scroller.isRepeat(keyboardEvent('j'))).toBe(true);
    expect(scroller.start(window.pdfWindow, 'k', down)).toBe(false);
    expect(scroller.isRepeat(keyboardEvent('l'))).toBe(true);
    expect(scrollBy).toHaveBeenCalledTimes(2);
    expect(window.pendingFrames()).toBe(1);
    scroller.dispose();
  });

  it('samples only the live mode while following and observes an acceleration change on the next frame', () => {
    const window = fakePdfWindow();
    const values = {
      ...trapezoidPreferences(),
      'scroll.mode': 'follow',
      'smoothScroll.followSpeed': 1200,
    };
    const { scroller, scrollBy, preferences } = createHarness(values);
    const read = vi.spyOn(preferences, 'get');
    scroller.start(window.pdfWindow, 'j', down);
    read.mockClear();
    for (let frame = 1; frame <= 240; frame++) window.runNext(frame * 16);
    expect(read.mock.calls.map(([key]) => key)).toEqual(Array(240).fill('scroll.mode'));
    expect(scrollBy).toHaveBeenLastCalledWith(window.pdfWindow, 0, 19.2);
    values['scroll.mode'] = 'trapezoid';
    window.runNext(241 * 16);
    expect(scrollBy).toHaveBeenLastCalledWith(window.pdfWindow, 0, 1216 * 0.016);
    scroller.dispose();
  });

  it('settles and relinquishes a hold whose native frame request fails', () => {
    const window = fakePdfWindow();
    const { scroller } = createHarness();
    const finished = vi.fn();
    window.requestAnimationFrame.mockImplementationOnce(() => {
      throw new Error('view detached');
    });
    expect(() => scroller.start(window.pdfWindow, 'j', down, finished)).toThrow('view detached');
    expect(scroller.isRepeat(keyboardEvent('j'))).toBe(false);
    scroller.dispose();
    expect(finished).toHaveBeenCalledOnce();
  });

  it('owns follow hold repeat and keyup release state', () => {
    const window = fakePdfWindow();
    const { scroller, scrollBy } = createHarness({
      'scroll.mode': 'follow',
      'smoothScroll.followSpeed': 1200,
    });

    expect(scroller.start(window.pdfWindow, 'j', down)).toBe(true);
    expect(scrollBy).toHaveBeenCalledWith(window.pdfWindow, 0, 10);
    expect(window.pendingFrames()).toBe(1);
    expect(scroller.isRepeat(keyboardEvent('j'))).toBe(true);
    expect(scroller.isRepeat(keyboardEvent('j', { ctrlKey: true }))).toBe(false);
    expect(scroller.handleKeyUp(keyboardEvent('k'))).toBe(false);

    expect(scroller.handleKeyUp(keyboardEvent('j'))).toBe(true);
    expect(window.cancelAnimationFrame).toHaveBeenCalledOnce();
    expect(window.pendingFrames()).toBe(0);
    expect(scroller.isRepeat(keyboardEvent('j'))).toBe(false);
  });

  it('settles hold completion only when the owning motion stops', () => {
    const window = fakePdfWindow();
    const { scroller } = createHarness({
      'scroll.mode': 'follow',
      'smoothScroll.followSpeed': 1200,
    });
    const finished = vi.fn();

    expect(scroller.start(window.pdfWindow, 'j', down, finished)).toBe(true);
    expect(finished).not.toHaveBeenCalled();
    window.runNext(16);
    expect(finished).not.toHaveBeenCalled();

    expect(scroller.handleKeyUp(keyboardEvent('j'))).toBe(true);
    expect(finished).toHaveBeenCalledOnce();
    expect(window.pendingFrames()).toBe(0);
  });

  it('uses the canonical legacy mode and speed normalization', () => {
    const window = fakePdfWindow();
    const { scroller, scrollBy } = createHarness({
      smoothScroll: true,
      'smoothScroll.initialSpeed': 2000,
      'smoothScroll.maxSpeed': 1200,
      'smoothScroll.acceleration': 1000,
    });

    expect(scroller.mode).toBe('trapezoid');
    expect(scroller.start(window.pdfWindow, 'j', down)).toBe(true);
    expect(scrollBy).toHaveBeenNthCalledWith(1, window.pdfWindow, 0, 2000 / 120);
    window.runNext(16);
    expect(scrollBy).toHaveBeenNthCalledWith(2, window.pdfWindow, 0, 32);
  });

  it('accelerates while held and decelerates after trapezoid release', () => {
    const window = fakePdfWindow();
    const { scroller, scrollBy } = createHarness(trapezoidPreferences());

    scroller.start(window.pdfWindow, 'l', right);
    expect(scrollBy).toHaveBeenNthCalledWith(1, window.pdfWindow, 7.5, 0);

    window.runNext(16);
    const accelerated = scrollBy.mock.calls[1]?.[1] as number;
    expect(accelerated).toBeGreaterThan(14.4);
    expect(accelerated).toBeLessThan(14.8);

    expect(scroller.handleKeyUp(keyboardEvent('l'))).toBe(true);
    expect(window.cancelAnimationFrame).not.toHaveBeenCalled();
    window.runNext(32);
    const decelerating = scrollBy.mock.calls[2]?.[1] as number;
    expect(decelerating).toBeGreaterThan(0);
    expect(decelerating).toBeLessThan(accelerated);
    expect(window.pendingFrames()).toBe(1);
  });
  it('settles trapezoid completion after its last deceleration frame', () => {
    const window = fakePdfWindow();
    const { scroller } = createHarness(trapezoidPreferences());
    const finished = vi.fn();

    scroller.start(window.pdfWindow, 'l', right, finished);
    scroller.handleKeyUp(keyboardEvent('l'));
    expect(finished).not.toHaveBeenCalled();

    let timestamp = 32;
    while (window.pendingFrames() && timestamp < 5_000) {
      window.runNext(timestamp);
      timestamp += 16;
    }

    expect(window.pendingFrames()).toBe(0);
    expect(finished).toHaveBeenCalledOnce();
  });

  it('stops trapezoid motion immediately when stopOnRelease is enabled', () => {
    const window = fakePdfWindow();
    const { scroller } = createHarness(
      trapezoidPreferences({ 'smoothScroll.stopOnRelease': true }),
    );

    scroller.start(window.pdfWindow, 'j', down);
    expect(window.pendingFrames()).toBe(1);
    scroller.handleKeyUp(keyboardEvent('j'));

    expect(window.cancelAnimationFrame).toHaveBeenCalledOnce();
    expect(window.pendingFrames()).toBe(0);
  });

  it('refuses continuous holds in step mode', () => {
    const window = fakePdfWindow();
    const { scroller, scrollBy } = createHarness({ 'scroll.mode': 'step' });

    expect(scroller.start(window.pdfWindow, 'j', down)).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('moves RAF ownership to a new split view and cancels on the owning view', () => {
    const first = fakePdfWindow();
    const second = fakePdfWindow();
    const { scroller, scrollBy } = createHarness({
      'scroll.mode': 'follow',
      'smoothScroll.followSpeed': 1200,
    });

    scroller.start(first.pdfWindow, 'j', down);
    scroller.start(second.pdfWindow, 'j', down);

    expect(first.cancelAnimationFrame).toHaveBeenCalledOnce();
    expect(first.pendingFrames()).toBe(0);
    expect(second.pendingFrames()).toBe(1);
    expect(scrollBy).toHaveBeenNthCalledWith(2, second.pdfWindow, 0, 10);

    scroller.releaseView(first.pdfWindow);
    expect(second.cancelAnimationFrame).not.toHaveBeenCalled();
    scroller.releaseView(second.pdfWindow);
    expect(second.cancelAnimationFrame).toHaveBeenCalledOnce();
    expect(second.pendingFrames()).toBe(0);
  });

  it('settles a dead view without accessing its cancellation method and permits a successor', () => {
    const first = fakePdfWindow();
    const second = fakePdfWindow();
    const { scroller } = createHarness({ 'scroll.mode': 'follow' });
    const finished = vi.fn(() => expect(scroller.isRepeat(keyboardEvent('j'))).toBe(false));
    const successorFinished = vi.fn();
    scroller.start(first.pdfWindow, 'j', down, finished);
    vi.stubGlobal('Components', {
      utils: { isDeadWrapper: (value: object) => value === first.pdfWindow },
    });
    Object.defineProperty(first.pdfWindow, 'cancelAnimationFrame', {
      get: () => {
        throw new Error('dead wrapper accessed');
      },
    });

    scroller.releaseView(first.pdfWindow);
    scroller.releaseView(first.pdfWindow);
    expect(finished).toHaveBeenCalledOnce();
    expect(scroller.start(second.pdfWindow, 'k', right, successorFinished)).toBe(true);
    scroller.releaseView(first.pdfWindow);
    first.runNext(16);
    expect(second.pendingFrames()).toBe(1);
    expect(scroller.isRepeat(keyboardEvent('k'))).toBe(true);
    second.runNext(16);
    scroller.releaseView(second.pdfWindow);
    expect(successorFinished).toHaveBeenCalledOnce();
  });

  it.each(['getter', 'call'] as const)(
    'settles and detaches a live hold when cancellation %s throws',
    (failurePoint) => {
      const first = fakePdfWindow();
      const second = fakePdfWindow();
      const { scroller } = createHarness({ 'scroll.mode': 'follow' });
      const cleanupError = new Error('cancellation failed');
      const finished = vi.fn(() => {
        expect(scroller.isRepeat(keyboardEvent('j'))).toBe(false);
        throw new Error('completion failed');
      });
      const successorFinished = vi.fn();
      scroller.start(first.pdfWindow, 'j', down, finished);
      if (failurePoint === 'getter') {
        Object.defineProperty(first.pdfWindow, 'cancelAnimationFrame', {
          get: () => {
            throw cleanupError;
          },
        });
      } else {
        first.cancelAnimationFrame.mockImplementation(() => {
          throw cleanupError;
        });
      }

      expect(() => scroller.releaseView(first.pdfWindow)).toThrow(cleanupError);
      expect(finished).toHaveBeenCalledOnce();
      scroller.releaseView(first.pdfWindow);
      expect(scroller.start(second.pdfWindow, 'k', right, successorFinished)).toBe(true);
      scroller.releaseView(first.pdfWindow);
      first.runNext(16);
      expect(second.pendingFrames()).toBe(1);
      expect(scroller.isRepeat(keyboardEvent('k'))).toBe(true);
      second.runNext(16);
      scroller.releaseView(second.pdfWindow);
      expect(successorFinished).toHaveBeenCalledOnce();
      expect(finished).toHaveBeenCalledOnce();
    },
  );

  it('preserves the native frame failure if hold completion also throws', () => {
    const window = fakePdfWindow();
    const { scroller } = createHarness({ 'scroll.mode': 'follow' });
    const failure = new Error('view detached');
    window.requestAnimationFrame.mockImplementationOnce(() => {
      throw failure;
    });

    const finished = vi.fn((error?: unknown) => {
      expect(error).toBe(failure);
      throw new Error('completion failed');
    });
    expect(() => scroller.start(window.pdfWindow, 'j', down, finished)).toThrow(failure);
    expect(finished).toHaveBeenCalledOnce();
    expect(scroller.isRepeat(keyboardEvent('j'))).toBe(false);
  });

  it('maps only continuous Reader scroll actions to geometry specs', () => {
    expect(smoothScrollSpec('scrollDown')).toEqual({
      action: 'scrollDown',
      axis: 'y',
      direction: 1,
    });
    expect(smoothScrollSpec('scrollUp')).toEqual({ action: 'scrollUp', axis: 'y', direction: -1 });
    expect(smoothScrollSpec('scrollLeft')).toEqual({
      action: 'scrollLeft',
      axis: 'x',
      direction: -1,
    });
    expect(smoothScrollSpec('scrollRight')).toEqual({
      action: 'scrollRight',
      axis: 'x',
      direction: 1,
    });
    expect(smoothScrollSpec('navigateBack')).toBeNull();
  });
});
