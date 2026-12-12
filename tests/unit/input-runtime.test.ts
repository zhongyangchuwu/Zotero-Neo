import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileBindings } from '../../src/input/bindings';
import { keyGuideTimeout } from '../../src/input/key-guide-config';
import { keyString } from '../../src/input/keys';
import { InputRuntime, type InputTimerHost } from '../../src/input/runtime';

const fixture = {
  'main-normal:gg': 'mainNavFirst',
  'main-normal:x': 'nextTab',
  'main-normal:xy': 'previousTab',
  'main-select:gg': 'mainSelectFirst',
} as const;
const bindings = compileBindings(fixture);

const timers: InputTimerHost = {
  setTimeout: (task, delay) => setTimeout(task, delay) as unknown as number,
  clearTimeout: (timer) => clearTimeout(timer),
};

function token(key: string) {
  const result = keyString({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false });
  if (!result) throw new Error(`Expected a token for ${key}`);
  return result;
}

describe('InputRuntime lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps counts across backspace, clears them on cancel, and executes exact-mode continuation', () => {
    const runtime = new InputRuntime(timers);
    expect(runtime.advance('main-normal', bindings, token('3'), true).kind).toBe('count');
    vi.advanceTimersByTime(5000);
    runtime.advance('main-normal', bindings, token('g'), true);
    expect(runtime.keyBuffer).toEqual(['g']);
    expect(runtime.countBuffer).toBe('3');
    expect(runtime.backspace('main-normal')).toBe(true);
    expect(runtime.keyBuffer).toEqual([]);
    expect(runtime.countBuffer).toBe('3');
    runtime.advance('main-normal', bindings, token('g'), true);
    expect(runtime.advance('main-normal', bindings, token('g'), true)).toMatchObject({
      kind: 'execute',
      action: 'mainNavFirst',
      count: 3,
    });
    runtime.advance('main-normal', bindings, token('g'), true);
    expect(runtime.cancel('main-normal')).toBe(true);
    expect(runtime.cancel('main-normal')).toBe(false);
    expect(runtime.keyBuffer).toEqual([]);
    expect(runtime.countBuffer).toBe('');
    runtime.dispose();
  });

  it('invalidates queued timeouts on continuation, reset and disposal', () => {
    const x = token('x');
    const runtime = new InputRuntime(timers);
    const fired = vi.fn();
    const first = runtime.advance('main-normal', bindings, x, true);
    if (first.kind !== 'pending') throw new Error('Expected ambiguous x');
    runtime.schedule(first, keyGuideTimeout(first), fired);
    expect(runtime.advance('main-normal', bindings, token('y'), true)).toMatchObject({
      kind: 'execute',
      action: 'previousTab',
    });
    vi.advanceTimersByTime(800);
    expect(fired).not.toHaveBeenCalled();

    const second = runtime.advance('main-normal', bindings, x, true);
    if (second.kind !== 'pending') throw new Error('Expected ambiguous x');
    runtime.schedule(second, keyGuideTimeout(second), fired);
    runtime.reset();
    vi.advanceTimersByTime(800);
    expect(fired).not.toHaveBeenCalled();
    expect(runtime.keyBuffer).toEqual([]);

    const third = runtime.advance('main-normal', bindings, x, true);
    if (third.kind !== 'pending') throw new Error('Expected ambiguous x');
    runtime.schedule(third, keyGuideTimeout(third), fired);
    vi.advanceTimersByTime(799);
    expect(fired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fired).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'execute', action: 'nextTab' }),
    );
    expect(runtime.keyBuffer).toEqual([]);

    const fourth = runtime.advance('main-normal', bindings, x, true);
    if (fourth.kind !== 'pending') throw new Error('Expected ambiguous x');
    runtime.schedule(fourth, keyGuideTimeout(fourth), fired);
    runtime.dispose();
    vi.advanceTimersByTime(800);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  it('ignores an obsolete decision and callbacks delivered after their timer is canceled', () => {
    const callbacks: (() => void)[] = [];
    const runtime = new InputRuntime({
      setTimeout(task) {
        callbacks.push(task);
        return 1; // A host can reuse handles, and an already queued task may be delivered.
      },
      clearTimeout() {},
    });
    const x = token('x');
    const fired = vi.fn();
    const old = runtime.advance('main-normal', bindings, x, true);
    if (old.kind !== 'pending') throw new Error('Expected ambiguous x');
    runtime.schedule(old, 800, fired);

    runtime.reset();
    runtime.advance('main-normal', bindings, token('3'), true);
    const current = runtime.advance('main-normal', bindings, x, true);
    if (current.kind !== 'pending') throw new Error('Expected ambiguous x again');
    runtime.schedule(current, 800, fired);
    runtime.schedule(old, 800, fired);
    callbacks[0]();
    expect(fired).not.toHaveBeenCalled();
    expect(runtime.keyBuffer).toEqual([x]);
    expect(runtime.countBuffer).toBe('3');

    callbacks[1]();
    callbacks[1]();
    expect(fired).toHaveBeenCalledOnce();
    expect(fired).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'execute', action: 'nextTab', count: 3 }),
    );

    runtime.replace([x], '');
    runtime.scheduleReset(1200, fired);
    runtime.dispose();
    callbacks[2]();
    expect(fired).toHaveBeenCalledOnce();
  });

  it('resets before mode changes and reads replacement bindings on continuation', () => {
    const g = token('g');
    const runtime = new InputRuntime(timers);
    const fired = vi.fn();
    const main = runtime.advance('main-normal', bindings, g, true);
    if (main.kind !== 'pending') throw new Error('Expected goto prefix');
    runtime.schedule(main, keyGuideTimeout(main), fired);
    runtime.reset();
    vi.advanceTimersByTime(5000);
    expect(fired).not.toHaveBeenCalled();

    runtime.advance('main-select', bindings, g, false);
    expect(runtime.advance('main-select', bindings, g, false)).toMatchObject({
      kind: 'execute',
      action: 'mainSelectFirst',
    });
    runtime.advance('main-normal', bindings, g, true);
    const replacement = compileBindings({ ...fixture, 'main-normal:gg': 'nextTab' });
    expect(runtime.advance('main-normal', replacement, g, true)).toMatchObject({
      kind: 'execute',
      action: 'nextTab',
    });
  });

  it('expires a namespace after five seconds rather than the ambiguous-action delay', () => {
    const runtime = new InputRuntime(timers);
    const elapsed = vi.fn();
    const decision = runtime.advance('main-normal', bindings, token('g'), true);
    if (decision.kind !== 'pending') throw new Error('Expected a namespace prefix');
    runtime.schedule(decision, keyGuideTimeout(decision), elapsed);
    vi.advanceTimersByTime(4999);
    expect(runtime.keyBuffer).toEqual(['g']);
    expect(elapsed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(runtime.keyBuffer).toEqual([]);
    expect(elapsed).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pass' }));
  });

  it('expires a host-owned pending sequence and ignores stale replacement timers', () => {
    const m = token('m');
    const runtime = new InputRuntime(timers);
    const expired = vi.fn();
    runtime.replace([m], '');
    runtime.scheduleReset(1200, expired);
    vi.advanceTimersByTime(1000);
    runtime.replace([token('d'), m], '4');
    runtime.scheduleReset(1200, expired);
    vi.advanceTimersByTime(200);
    expect(runtime.keyBuffer).toEqual(['d', 'm']);
    expect(runtime.countBuffer).toBe('4');
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(runtime.keyBuffer).toEqual([]);
    expect(runtime.countBuffer).toBe('');
    expect(expired).toHaveBeenCalledOnce();
    runtime.replace([token('`')], '');
    runtime.scheduleReset(1200, expired);
    vi.advanceTimersByTime(1000);
    runtime.scheduleReset(1200, expired);
    vi.advanceTimersByTime(200);
    expect(runtime.keyBuffer).toEqual(['`']);
    expect(expired).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(runtime.keyBuffer).toEqual([]);
    expect(expired).toHaveBeenCalledTimes(2);

    runtime.replace([m], '');
    runtime.scheduleReset(1200, expired);
    runtime.dispose();
    vi.advanceTimersByTime(1200);
    expect(expired).toHaveBeenCalledTimes(2);
  });
});
