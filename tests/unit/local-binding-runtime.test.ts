import { describe, expect, it } from 'vitest';
import { LocalBindingRuntime } from '../../src/input/local-binding-runtime';
import { compileBindings } from '../../src/input/bindings';
import { keyString } from '../../src/input/keys';
import type { ActionId } from '../../src/core/actions';
import type { BindingContext, BindingMap } from '../../src/core/binding-types';

function harness(initialBindings: BindingMap) {
  let bindings = compileBindings(initialBindings);
  let selection = 2;
  let confirmedWith: KeyboardEvent | null = null;
  let timerId = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const target = {} as EventTarget;
  const runtime = new LocalBindingRuntime({
    bindings: () => bindings,
    execute: (action: ActionId, event) => {
      if (action === 'uiNext') selection += 1;
      else if (action === 'uiPrevious') selection -= 1;
      else if (action === 'uiConfirm') confirmedWith = event;
      else return false;
      return true;
    },
    schedule: (callback, delay) => {
      timers.set(++timerId, { callback, delay });
      return timerId;
    },
    clearTimer: (timer) => {
      if (timer !== undefined) timers.delete(timer);
    },
  });
  const event = (key: string, extra: Partial<KeyboardEvent> = {}): KeyboardEvent =>
    ({
      key,
      target,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      ...extra,
    }) as KeyboardEvent;
  const handle = (event: KeyboardEvent, context: BindingContext = 'picker-list') =>
    runtime.handle(event, context, keyString(event));
  const expire = () => {
    const tasks = [...timers.values()];
    timers.clear();
    for (const task of tasks) task.callback();
  };
  return {
    deactivate: () => runtime.deactivate(),
    event,
    timers,
    handle,
    expire,
    changeBindings: (next: BindingMap) => {
      bindings = compileBindings(next);
    },
    selection: () => selection,
    confirmedWith: () => confirmedWith,
  };
}

describe('configured local binding lifecycle', () => {
  it('uses the common engine for exact-prefix waits and longer configured sequences', () => {
    const host = harness({ 'picker-list:x': 'uiNext', 'picker-list:xy': 'uiPrevious' });
    expect(host.handle(host.event('x'))).toBe(true);
    expect([...host.timers.values()][0].delay).toBe(800);
    expect(host.selection()).toBe(2);
    host.changeBindings({ 'picker-list:x': 'uiNext', 'picker-list:xy': 'uiPrevious' });
    host.expire();
    expect(host.selection()).toBe(3);
    host.handle(host.event('x'));
    host.changeBindings({ 'picker-list:xy': 'uiPrevious', 'picker-list:x': 'uiNext' });
    expect(host.handle(host.event('y'))).toBe(true);
    expect(host.selection()).toBe(2);
    host.expire();
    expect(host.selection()).toBe(2);
  });

  it('expires a prefix-only wait without executing and passes unmatched keys', () => {
    const host = harness({ 'picker-list:xy': 'uiPrevious' });
    expect(host.handle(host.event('x'))).toBe(true);
    expect([...host.timers.values()][0].delay).toBe(1200);
    host.expire();
    expect(host.handle(host.event('y'))).toBe(false);
    expect(host.selection()).toBe(2);
    expect(host.handle(host.event('z'))).toBe(false);
  });

  it('does not borrow bindings from another context or consume unsupported actions', () => {
    const host = harness({ 'picker-list:x': 'uiNext', 'picker-input:<F1>': 'scrollDown' });
    expect(host.handle(host.event('x'), 'plugins-list')).toBe(false);
    expect(host.handle(host.event('F1'), 'picker-input')).toBe(false);
    expect(host.selection()).toBe(2);
  });

  it('does not wait on a longer sequence that requires native text input', () => {
    const host = harness({
      'picker-input:<F1>': 'uiNext',
      'picker-input:<F1>j': 'uiPrevious',
    });
    expect(host.handle(host.event('F1'), 'picker-input')).toBe(true);
    expect(host.selection()).toBe(3);
    host.expire();
    expect(host.selection()).toBe(3);
  });

  it('cancels stale sequences on deactivation, context, focus target, Dead key, and binding reload', () => {
    for (const boundary of ['deactivate', 'context', 'target', 'Dead', 'bindings'] as const) {
      const host = harness({
        'picker-list:x': 'uiNext',
        'picker-list:xy': 'uiPrevious',
        'plugins-list:xy': 'uiPrevious',
      });
      host.handle(host.event('x'));
      if (boundary === 'deactivate') host.deactivate();
      if (boundary === 'context') expect(host.handle(host.event('y'), 'plugins-list')).toBe(false);
      if (boundary === 'target')
        expect(host.handle(host.event('y', { target: {} as EventTarget }))).toBe(false);
      if (boundary === 'Dead') expect(host.handle(host.event('Dead'))).toBe(false);
      if (boundary === 'bindings') host.changeBindings({});
      host.expire();
      expect(host.selection()).toBe(2);
      expect(host.handle(host.event('y'))).toBe(false);
    }
  });

  it.each(['document', 'focus', 'close'])(
    'drops a delayed confirmation on silent %s change',
    (boundary) => {
      const host = harness({ 'picker-list:x': 'uiConfirm', 'picker-list:xy': 'uiNext' });
      const view = { closed: false, document: { activeElement: {} } };
      const confirm = () => host.event('x', { view: view as unknown as Window });
      host.handle(confirm());
      if (boundary === 'focus') view.document.activeElement = {};
      if (boundary === 'document') view.document = { ...view.document };
      if (boundary === 'close') view.closed = true;
      host.expire();
      expect(host.confirmedWith()).toBeNull();
      const next = host.event('x', { view: { ...view, closed: false } as unknown as Window });
      host.handle(next);
      host.expire();
      expect(host.confirmedWith()).toBe(next);
    },
  );

  it('cannot confirm after reading the same bindings synchronously retires the surface', () => {
    const bindings = compileBindings({ 'picker-list:x': 'uiConfirm', 'picker-list:xy': 'uiNext' });
    let expire: (() => void) | undefined;
    let confirmations = 0;
    const runtime = new LocalBindingRuntime({
      bindings: () => {
        if (expire) runtime.deactivate();
        return bindings;
      },
      execute: () => {
        confirmations++;
        return true;
      },
      schedule: (task) => {
        expire = task;
        return 1;
      },
      clearTimer: () => {},
    });
    const event = { key: 'x' } as KeyboardEvent;
    expect(runtime.handle(event, 'picker-list', keyString(event))).toBe(true);
    if (!expire) throw new Error('Expected a pending confirmation');
    expire();
    expect(confirmations).toBe(0);
  });

  it('delivers the original shifted confirmation event after an exact-prefix timeout', () => {
    const host = harness({
      'picker-list:<S-Enter>': 'uiConfirm',
      'picker-list:<S-Enter>x': 'uiNext',
    });
    const confirmation = host.event('Enter', { shiftKey: true });
    host.handle(confirmation);
    expect(host.confirmedWith()).toBeNull();
    host.expire();
    expect(host.confirmedWith()).toBe(confirmation);
  });
});
