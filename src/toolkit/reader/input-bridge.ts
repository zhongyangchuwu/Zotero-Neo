import type { KeyToken } from '../../core/binding-types';
import { CleanupFailure } from '../../core/cleanup';
import { compositionOwnsKey } from '../../input/composition';
import { keyString } from '../../input/keys';
import { isDeadObject } from '../../platform/cross-compartment';
import { asElement } from '../../platform/dom';
import type { PdfWindow, ReaderRuntime } from './contracts';
import { readerHasPresentation, readerPresentationView } from './presentation';
import type { NativeReaderViewRuntime as ReaderViewRuntime } from './private-types';

interface ReaderHostKeyBridgeDependencies {
  readonly reader: ReaderRuntime;
  readonly isCurrent?: () => boolean;
  readonly nativeEditableFocused: () => boolean;
  readonly consumesKey: (key: KeyToken, pdfWindow: PdfWindow | undefined) => boolean;
  readonly debug: (message: string) => void;
}

interface HostKeyPatch {
  installed(): boolean;
  restore(): void;
}

/**
 * Owns the private native-view key forwarding seam Neo must patch.
 *
 * ReaderSession decides which keys Neo consumes for the exact PDF view. This bridge only
 * installs/restores host callbacks as Zotero creates or replaces primary/secondary displayed views.
 */
export class ReaderHostKeyBridge {
  readonly #dependencies: ReaderHostKeyBridgeDependencies;
  #patches: Map<ReaderViewRuntime, HostKeyPatch> | null = new Map();
  #syncing = false;

  constructor(dependencies: ReaderHostKeyBridgeDependencies) {
    this.#dependencies = dependencies;
  }

  sync(): void {
    const patches = this.#patches;
    if (!patches || this.#syncing) return;
    this.#syncing = true;
    try {
      const { reader } = this.#dependencies;
      this.#syncViews(
        patches,
        readerPresentationView(reader, true),
        readerPresentationView(reader, false),
      );
    } finally {
      this.#syncing = false;
    }
  }

  dispose(): void {
    const patches = this.#patches;
    if (!patches) return;
    this.#patches = null;
    this.#syncViews(patches);
  }

  #syncViews(
    patches: Map<ReaderViewRuntime, HostKeyPatch>,
    primary?: ReaderViewRuntime,
    secondary?: ReaderViewRuntime,
  ): void {
    let retired: HostKeyPatch[] | undefined;
    let failure: CleanupFailure | undefined;
    for (const [view, patch] of patches) {
      try {
        if ((view === primary || view === secondary) && patch.installed()) continue;
      } catch (error) {
        (failure ??= new CleanupFailure()).record(error);
        continue;
      }
      if (patches.delete(view)) (retired ??= []).push(patch);
    }
    // All outgoing wrappers are inert before any host setter can reenter.
    if (retired) {
      failure ??= new CleanupFailure();
      for (const patch of retired) failure.run(patch.restore);
    }
    failure?.rethrow();
    this.#install(primary);
    if (secondary !== primary) this.#install(secondary);
  }

  #install(view: ReaderViewRuntime | undefined): void {
    const patches = this.#patches;
    if (!patches || !view || patches.has(view) || isDeadObject(view)) return;
    const original = view._onKeyDown;
    if (typeof original !== 'function') return;
    const window = view._iframeWindow;
    if (window && isDeadObject(window)) return;
    const document = window?.document;
    const { reader, isCurrent, nativeEditableFocused, consumesKey, debug } = this.#dependencies;
    const current = () =>
      !isDeadObject(view) &&
      view._iframeWindow === window &&
      (!window || (!isDeadObject(window) && window.document === document)) &&
      (!document || !isDeadObject(document));
    if (!readerHasPresentation(reader, view) || this.#patches !== patches) return;
    const owns = () => this.#patches?.get(view) === patch;
    const wrapper = (event: KeyboardEvent): unknown => {
      if (
        owns() &&
        isCurrent?.() !== false &&
        readerHasPresentation(reader, view) &&
        patch.installed() &&
        owns()
      ) {
        if (asElement(event.target)?.closest?.('#neo-paper-workbench')) {
          if (event.ctrlKey || event.metaKey || event.altKey) return original.call(view, event);
          return undefined;
        }
        if (nativeEditableFocused()) return undefined;
        if (!compositionOwnsKey(event, false)) {
          const key = keyString(event);
          if (key && consumesKey(key, window)) return undefined;
        }
      }
      return original.call(view, event);
    };
    const patch: HostKeyPatch = {
      installed: () => current() && view._onKeyDown === wrapper,
      restore: () => {
        if (!isDeadObject(view) && view._onKeyDown === wrapper) view._onKeyDown = original;
      },
    };
    try {
      view._onKeyDown = wrapper;
      if (readerHasPresentation(reader, view) && patch.installed() && this.#patches === patches)
        patches.set(view, patch);
    } catch (error) {
      debug(`reader key forwarding patch failed: ${String(error)}`);
    } finally {
      // The setter may commit after reentrant disposal or before throwing.
      if (patches.get(view) !== patch) patch.restore();
    }
  }
}
