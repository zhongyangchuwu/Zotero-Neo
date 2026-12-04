import type { KeyToken } from '../../core/binding-types';
import { CleanupFailure } from '../../core/cleanup';
import { compositionOwnsKey } from '../../input/composition';
import { keyString } from '../../input/keys';
import { isDeadObject } from '../../platform/cross-compartment';
import type { PdfWindow, ReaderRuntime } from './contracts';
import { readerPresentationViews } from './presentation';
import type {
  NativeReaderRuntime,
  NativeReaderViewRuntime as ReaderViewRuntime,
} from './private-types';

interface ReaderHostKeyBridgeDependencies {
  readonly reader: ReaderRuntime;
  readonly nativeEditableFocused: () => boolean;
  readonly consumesKey: (key: KeyToken, pdfWindow: PdfWindow | undefined) => boolean;
  readonly debug: (message: string) => void;
}

interface HostKeyPatch {
  readonly original: (event: KeyboardEvent) => unknown;
  readonly wrapper: (event: KeyboardEvent) => unknown;
  active: boolean;
}

/**
 * Owns the private native-view key forwarding seam Neo must patch.
 *
 * ReaderSession decides which keys Neo consumes for the exact PDF view. This bridge only
 * installs/restores host callbacks as Zotero creates or replaces primary/secondary displayed views.
 */
export class ReaderHostKeyBridge {
  readonly #dependencies: ReaderHostKeyBridgeDependencies;
  readonly #reader: NativeReaderRuntime;
  readonly #keyPatches = new Map<ReaderViewRuntime, HostKeyPatch>();

  constructor(dependencies: ReaderHostKeyBridgeDependencies) {
    this.#dependencies = dependencies;
    // The opaque handle is the native host object; keep its exact identity.
    this.#reader = dependencies.reader as NativeReaderRuntime;
  }

  sync(): void {
    const views = this.#views();
    this.#releasePatches(views);
    for (const view of views) this.#patchKeyForwarding(view);
  }

  dispose(): void {
    this.#releasePatches([]);
  }

  #releasePatches(views: readonly ReaderViewRuntime[]): void {
    // Retire every removed callback before a live restoration can throw or reenter.
    for (const [view, patch] of this.#keyPatches) if (!views.includes(view)) patch.active = false;

    const failure = new CleanupFailure();
    for (const [view, patch] of this.#keyPatches) {
      if (patch.active) continue;
      this.#keyPatches.delete(view);
      failure.run(() => {
        if (!isDeadObject(view) && view._onKeyDown === patch.wrapper)
          view._onKeyDown = patch.original;
      });
    }
    failure.rethrow();
  }

  #views(): readonly ReaderViewRuntime[] {
    return readerPresentationViews(this.#reader);
  }

  #patchKeyForwarding(view: ReaderViewRuntime): void {
    if (this.#keyPatches.has(view) || !view._onKeyDown) return;
    const original = view._onKeyDown;
    const wrapper = (event: KeyboardEvent): unknown => {
      if (!patch.active) return original.call(view, event);
      if (this.#dependencies.nativeEditableFocused()) return undefined;
      if (compositionOwnsKey(event, false)) return original.call(view, event);
      const key = keyString(event);
      if (key && this.#dependencies.consumesKey(key, view._iframeWindow)) return undefined;
      return original.call(view, event);
    };
    const patch = { original, wrapper, active: true };
    try {
      view._onKeyDown = wrapper;
      this.#keyPatches.set(view, patch);
    } catch (error) {
      this.#dependencies.debug(`reader key forwarding patch failed: ${String(error)}`);
    }
  }
}
