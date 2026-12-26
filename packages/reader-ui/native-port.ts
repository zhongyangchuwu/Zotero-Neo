import type {
  PaperDispatch,
  PaperDetectionMode,
  PaperOperation,
  PaperProgress,
  PaperView,
} from '../../src/core/paper-port.ts';
import type { WorkbenchServices } from './model.ts';

export class PaperDetectionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(reason: Error): void;
  chunk?(data: string): void;
  fail?(code: string): Error;
  cancel?(): void;
}

/** Convert host callbacks into promises or a streaming response inside the PDF window's realm. */
export function documentPort(dispatch: PaperDispatch, lifetime: AbortSignal) {
  let next = 0;
  const pending = new Map<number, Pending>();
  const receive: PaperView['receive'] = (id, status, data) => {
    const task = pending.get(id);
    if (!task) return;
    try {
      if (status === 'chunk') {
        task.chunk?.(data);
        return;
      }
      pending.delete(id);
      if (status === 'ok') task.resolve(JSON.parse(data));
      else
        task.reject(
          task.fail?.(data) ??
            new Error(
              'Zotero could not complete the operation. Check the profile, credentials and connection.',
            ),
        );
    } catch (error) {
      if (pending.delete(id)) task.cancel?.();
      task.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  lifetime.addEventListener(
    'abort',
    () => {
      for (const [id, task] of pending) {
        pending.delete(id);
        task.cancel?.();
        task.reject(new DOMException('Reader closed', 'AbortError'));
      }
    },
    { once: true },
  );
  async function call(operation: PaperOperation, key: string, value?: unknown) {
    lifetime.throwIfAborted();
    const id = ++next;
    const data = value === undefined ? '' : JSON.stringify(value);
    const task = Promise.withResolvers<unknown>();
    pending.set(id, task);
    try {
      dispatch(id, operation, key, data);
    } catch (error) {
      pending.delete(id);
      throw error;
    }
    return task.promise;
  }
  const host: WorkbenchServices = {
    async output(request) {
      await call('output', '', request);
    },
    async copyText(text) {
      await call('copy', text);
    },
    json: {
      read: (key) => call('read', key),
      write: async (key, value) => {
        await call('write', key, value);
      },
    },
    preferences: {
      read: (key) => call('preference', key),
      write: async (key, value) => {
        await call('configure', key, value);
      },
    },
    exportFixture: async (filename, value) => (await call('export', filename, value)) === true,
    async providerRequest(endpoint, body, signal) {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      const id = ++next;
      const encoder = new TextEncoder();
      const cancel = () => {
        if (pending.delete(id)) dispatch(id, 'cancel', '', '');
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        const task = pending.get(id);
        cancel();
        task?.reject(new DOMException('Request cancelled', 'AbortError'));
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          pending.set(id, {
            chunk: (text) => controller.enqueue(encoder.encode(text)),
            cancel: () => dispatch(id, 'cancel', '', ''),
            resolve: () => {
              signal.removeEventListener('abort', abort);
              controller.close();
            },
            reject: (error) => {
              signal.removeEventListener('abort', abort);
              controller.error(error);
            },
          });
          signal.addEventListener('abort', abort, { once: true });
          dispatch(id, 'stream', endpoint, body);
        },
        cancel,
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
  async function detect(
    engine: PaperDetectionMode,
    signal: AbortSignal,
    onProgress: (progress: PaperProgress) => void,
  ) {
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    const id = ++next;
    const task = Promise.withResolvers<unknown>();
    const cancel = () => dispatch(id, 'cancel', '', '');
    const abort = () => {
      if (!pending.delete(id)) return;
      cancel();
      task.reject(signal.reason);
    };
    pending.set(id, {
      ...task,
      cancel,
      chunk(data) {
        const progress: PaperProgress = JSON.parse(data);
        if (
          !progress ||
          (progress.phase !== 'queued' &&
            progress.phase !== 'loading' &&
            progress.phase !== 'indexing') ||
          !Number.isInteger(progress.page) ||
          !Number.isInteger(progress.totalPages) ||
          progress.totalPages < 1 ||
          progress.page < 0 ||
          progress.page > progress.totalPages ||
          (progress.phase === 'indexing' && progress.page < 1) ||
          !Array.isArray(progress.partialItems)
        )
          throw new Error('Zotero returned invalid indexing progress.');
        onProgress(progress);
      },
      fail(code) {
        if (code === 'cancelled') return new DOMException('Indexing cancelled', 'AbortError');
        const message =
          code === 'missing'
            ? 'The layout model is not installed.'
            : code === 'invalid'
              ? 'The layout model could not be validated.'
              : engine === 'precise'
                ? 'Precise indexing failed for this PDF. Retry or use Quick.'
                : 'Quick indexing could not finish for this PDF.';
        return new PaperDetectionError(code, message);
      },
    });
    signal.addEventListener('abort', abort, { once: true });
    try {
      dispatch(id, 'detect', engine, '');
      return await task.promise;
    } finally {
      pending.delete(id);
      signal.removeEventListener('abort', abort);
    }
  }
  return {
    host,
    receive,
    detect,
    modelInstalled: async () => (await call('model-status', '')) === true,
    openModelPreferences: async () => {
      await call('model-preferences', '');
    },
  };
}
