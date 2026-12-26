import type { WorkbenchServices } from '../../packages/reader-ui/model';
import { equationKey } from '../core/equation-cache';
import type { NoteVisual } from '../core/visual-library';
import { copyToClipboard } from './clipboard';
import { createPaperStorage } from './paper-storage';

/** The library receives access to one crop, never the profile path or API key. */
export function equationServices(
  owner: Window,
  entry: NoteVisual,
  lifetime: AbortSignal,
): WorkbenchServices {
  const { item, paper } = entry;
  if (item.kind !== 'equation' || !item.subjectBox || entry.panel)
    throw new Error('Select an equation with a crop.');
  const win = owner as Window & typeof globalThis;
  const storage = createPaperStorage(win, paper.hash);
  const cacheKey = equationKey(paper.hash, item, win.crypto.subtle, win.TextEncoder);
  async function checkKey(key: string) {
    if (key !== (await cacheKey)) throw new Error('Equation crop changed.');
    lifetime.throwIfAborted();
  }
  return {
    json: {
      async read(key) {
        await checkKey(key);
        return storage.read(key);
      },
      async write(key, value) {
        await checkKey(key);
        await storage.write(key, value);
      },
    },
    preferences: {
      read: storage.readPreference,
      write: storage.writePreference,
    },
    async copyText(text) {
      lifetime.throwIfAborted();
      copyToClipboard(text);
    },
    async providerRequest(endpoint, body, attempt) {
      const request = new win.AbortController();
      const signal = win.AbortSignal.any([lifetime, attempt, request.signal]);
      signal.throwIfAborted();
      const encoder = new win.TextEncoder();
      const stream = new win.ReadableStream<Uint8Array>({
        start(controller) {
          void storage
            .request(endpoint, body, signal, (chunk) => {
              controller.enqueue(encoder.encode(chunk));
            })
            .then(
              () => controller.close(),
              () => controller.error(new Error('The equation request failed or was cancelled.')),
            );
        },
        cancel: () => request.abort(),
      });
      return new win.Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
}
