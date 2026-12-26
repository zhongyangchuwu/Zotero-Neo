import { describe, expect, it } from 'vitest';
import { PaperBatchControl } from '../../src/core/paper-batch-control';

describe('Paper batch controls', () => {
  it('skips the paused PDF without resuming or skipping the next one', async () => {
    const queue = new PaperBatchControl(() => new AbortController());
    const page = Promise.withResolvers<void>();
    const commits: string[] = [];
    const first = queue.runDocument(async ({ checkpoint, beginCommit }) => {
      await page.promise;
      await checkpoint();
      await beginCommit();
      commits.push('first');
    });

    queue.pause();
    page.resolve();
    await Promise.resolve();
    queue.skip();
    queue.skip();
    await expect(first).resolves.toEqual({ type: 'skipped' });

    const second = queue.runDocument(async ({ beginCommit }) => {
      await beginCommit();
      commits.push('second');
    });
    queue.resume();
    queue.pause();
    await Promise.resolve();
    expect(commits).toEqual([]);
    queue.resume();
    await second;
    expect(commits).toEqual(['second']);
  });

  it('cancels while paused before publishing the current PDF and never opens the next', async () => {
    const queue = new PaperBatchControl(() => new AbortController());
    const scanned = Promise.withResolvers<void>();
    const actions: string[] = [];
    const batch = (async () => {
      await queue.runDocument(async ({ beginCommit }) => {
        await scanned.promise;
        await beginCommit();
        actions.push('publish current');
      });
      await queue.runDocument(async () => {
        actions.push('open next');
      });
    })();
    queue.pause();
    scanned.resolve();
    await Promise.resolve();
    queue.cancel();
    await expect(batch).rejects.toBe(queue.signal.reason);
    expect(actions).toEqual([]);
  });

  it('does not count a PDF as skipped once atomic publication has started', async () => {
    const queue = new PaperBatchControl(() => new AbortController());
    const committing = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const current = queue.runDocument(async ({ beginCommit, signal }) => {
      await beginCommit();
      committing.resolve();
      await saved.promise;
      signal.throwIfAborted();
      return 'indexed';
    });
    await committing.promise;
    queue.skip();
    saved.resolve();
    await expect(current).resolves.toEqual({ type: 'done', value: 'indexed' });
  });
});
