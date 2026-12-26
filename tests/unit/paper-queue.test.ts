import { describe, expect, it } from 'vitest';
import { PaperQueue } from '../../src/core/paper-queue';

describe('Paper indexing queue', () => {
  it('does not load waiting documents, drops a closed tab immediately and continues FIFO after failure', async () => {
    const queue = new PaperQueue();
    const gate = Promise.withResolvers<void>();
    const active = new AbortController();
    const closed = new AbortController();
    const events: string[] = [];
    const scan = (name: string, signal: AbortSignal) =>
      queue.run(
        signal,
        () => events.push(`waiting ${name}`),
        async () => {
          events.push(`load ${name}`);
          if (name === 'first') await gate.promise;
          signal.throwIfAborted();
          events.push(`save ${name}`);
        },
      );
    const first = scan('first', active.signal);
    const second = scan('second', closed.signal);
    const third = scan('third', new AbortController().signal);
    const fourth = scan('fourth', new AbortController().signal);
    closed.abort();
    await expect(second).rejects.toBe(closed.signal.reason);
    expect(events).toEqual(['load first', 'waiting second', 'waiting third', 'waiting fourth']);
    active.abort();
    gate.resolve();
    await expect(first).rejects.toBe(active.signal.reason);
    await Promise.all([third, fourth]);
    expect(events.slice(4)).toEqual(['load third', 'save third', 'load fourth', 'save fourth']);
  });

  it('releases a slot when a tab is closed between admission and its first read', async () => {
    const queue = new PaperQueue();
    const first = new AbortController();
    const next = new AbortController();
    const events: string[] = [];
    const run = (which: string, ctrl: AbortController) =>
      queue.run(
        ctrl.signal,
        () => events.push(`wait ${which}`),
        async () => events.push(`load ${which}`),
      );
    const current = run('first', first);
    const skipped = run('closed', next);
    const last = run('last', first);
    await Promise.resolve();
    next.abort();
    await expect(skipped).rejects.toBe(next.signal.reason);
    await Promise.all([current, last]);
    expect(events).toEqual(['load first', 'wait closed', 'wait last', 'load last']);
  });
});
