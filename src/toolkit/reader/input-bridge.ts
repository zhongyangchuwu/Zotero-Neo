import type { KeyToken } from '../../core/binding-types';
import { CleanupFailure } from '../../core/cleanup';
import { compositionOwnsKey } from '../../input/composition';
import { keyString } from '../../input/keys';
import { isDeadObject } from '../../platform/cross-compartment';
import type { PdfWindow, ReaderRuntime } from './contracts';
import { readerHasPresentation, readerPresentationView } from './presentation';
import type { NativeReaderViewRuntime as ReaderViewRuntime } from './private-types';

interface ReaderHostKeyBridgeDependencies {
  readonly reader: ReaderRuntime;
  readonly nativeEditableFocused: () => boolean;
  readonly consumesKey: (key: KeyToken, pdfWindow: PdfWindow | undefined) => boolean;
  readonly debug: (message: string) => void;
}

interface HostKeyPatch {
  readonly original: (event: KeyboardEvent) => unknown;
  readonly wrapper: (event: KeyboardEvent) => unknown;
  readonly view: ReaderViewRuntime;
}

/**
 * Owns the private native-view key forwarding seam Neo must patch.
 *
 * ReaderSession decides which keys Neo consumes for the exact PDF view. This bridge only
 * installs/restores host callbacks as Zotero creates or replaces primary/secondary displayed views.
 */
export class ReaderHostKeyBridge {
  readonly #dependencies: ReaderHostKeyBridgeDependencies;
  readonly #keyPatches = new Map<ReaderViewRuntime, HostKeyPatch>();
  #disposed = false;
  #syncing = false;

  constructor(dependencies: ReaderHostKeyBridgeDependencies) {
    this.#dependencies = dependencies;
  }

  sync(): void {
    if (this.#disposed || this.#syncing) return;
    this.#syncing = true;
    try {
      const primary = readerPresentationView(this.#dependencies.reader, true);
      const secondary = readerPresentationView(this.#dependencies.reader, false);
      this.#releasePatches(primary, secondary);
      this.#patchKeyForwarding(primary);
      if (secondary !== primary) this.#patchKeyForwarding(secondary);
    } finally {
      this.#syncing = false;
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#releasePatches();
  }

  #releasePatches(primary?: ReaderViewRuntime, secondary?: ReaderViewRuntime): void {
    let retired: HostKeyPatch[] | undefined;
    // Unpublish all removed patches before any live restoration can throw or reenter.
    for (const [view, patch] of this.#keyPatches) {
      if (view === primary || view === secondary) continue;
      this.#keyPatches.delete(view);
      (retired ??= []).push(patch);
    }
    if (!retired) return;
    const failure = new CleanupFailure();
    for (const patch of retired) failure.run(() => this.#restore(patch));
    failure.rethrow();
  }

  #restore({ view, wrapper, original }: HostKeyPatch): void {
    if (!isDeadObject(view) && view._onKeyDown === wrapper) view._onKeyDown = original;
  }

  #patchKeyForwarding(view: ReaderViewRuntime | undefined): void {
    if (!view || this.#disposed || isDeadObject(view)) return;
    const original = view._onKeyDown;
    if (original === this.#keyPatches.get(view)?.wrapper) return;
    this.#keyPatches.delete(view);
    const { reader, nativeEditableFocused, consumesKey, debug } = this.#dependencies;
    if (!original || this.#disposed || !readerHasPresentation(reader, view)) return;
    const wrapper = (event: KeyboardEvent): unknown => {
      if (
        this.#keyPatches.get(view) !== patch ||
        !readerHasPresentation(reader, view) ||
        view._onKeyDown !== wrapper
      )
        return original.call(view, event);
      const window = view._iframeWindow;
      if (window && isDeadObject(window)) return original.call(view, event);
      if (nativeEditableFocused()) return undefined;
      if (!compositionOwnsKey(event, false)) {
        const key = keyString(event);
        if (key && consumesKey(key, window)) return undefined;
      }
      return original.call(view, event);
    };
    const patch = { view, original, wrapper };
    try {
      view._onKeyDown = wrapper;
      if (readerHasPresentation(reader, view) && view._onKeyDown === wrapper && !this.#disposed) {
        this.#keyPatches.set(view, patch);
        return;
      }
    } catch (error) {
      debug(`reader key forwarding patch failed: ${String(error)}`);
    }
    // The setter may commit the wrapper after reentrant disposal or before throwing.
    this.#restore(patch);
  }
}
