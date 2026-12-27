import type { JumpTrailDetail, ReaderJumpLocation } from '../core/navigation';
import { isDeadObject } from '../platform/cross-compartment';
import { quickPaper } from '../platform/paper-quick';
import { attachWorkbench, type PaperWorkbenchHandle } from '../platform/workbench-bridge';
import {
  loadedPaper,
  readerPointerAvailable,
  type LoadedPaper,
} from '../toolkit/reader/document-source';

interface Lease {
  readonly source: LoadedPaper;
  scanning?: boolean;
  ready?: Promise<PaperWorkbenchHandle | undefined>;
  release?: () => void;
}

/** A PDF's bytes can be large. Retain only its digest across tab switches, never its data. */
const digests = new WeakMap<object, Promise<string>>();
function documentHash(source: LoadedPaper, owner: Window) {
  let result = digests.get(source.identity);
  if (!result) {
    result = source.read().then(async (data) => {
      const digest = await owner.crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>);
      return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
    });
    digests.set(source.identity, result);
    void result.catch(() => digests.delete(source.identity));
  }
  return result;
}

/** Keep a queued or running scan alive across tab switches, never across a view's close. */
export class PaperWorkbench {
  readonly #views = new Map<Window, Lease | null>();

  constructor(
    readonly owner: Window,
    readonly attachmentID: number,
    readonly title: () => string,
    readonly theme: (root: HTMLElement) => () => void,
    readonly report: (message: string) => void,
    readonly registerOverlayOwner: (
      window: Window,
      owns: (pageIndex: number, x: number, y: number) => boolean,
    ) => () => void,
    readonly jump: (
      window: Window,
      detail: JumpTrailDetail,
      show: () => void,
      current: () => boolean,
    ) => void,
  ) {}

  track(window: Window): void {
    if (
      window.document.documentURI?.split(/[?#]/u)[0] ===
      'resource://zotero/reader/pdf/web/viewer.html'
    )
      this.#views.set(window, null);
  }

  sync(active: boolean): void {
    for (const [window, previous] of this.#views) {
      if (
        isDeadObject(window) ||
        (!active && !(previous?.scanning && previous.source.isCurrent()))
      ) {
        if (previous) this.#retire(window, previous);
        continue;
      }
      if (previous?.source.isCurrent()) continue;
      if (previous) this.#retire(window, previous);
      const source = loadedPaper(window);
      if (!source) continue; // The frame may precede PDFViewerApplication.open().
      const lease: Lease = { source };
      this.#views.set(window, lease);
      const current = () =>
        this.#views.get(window) === lease && !isDeadObject(window) && source.isCurrent();
      lease.ready = documentHash(source, this.owner)
        .then((hash) => {
          if (!current()) return;
          const workbench = attachWorkbench({
            target: window,
            owner: this.owner,
            attachmentID: this.attachmentID,
            hash,
            title: this.title(),
            current,
            theme: this.theme,
            allowPointer: () => readerPointerAvailable(window),
            leaseLinks: (owns) => this.registerOverlayOwner(window, owns),
            jump: (detail, show) => this.jump(window, detail, show, current),
            pageCount: source.pageCount,
            read: source.read,
            scanning: (running) => {
              lease.scanning = running;
            },
            quick: (signal, progress) => quickPaper({ hash, source, signal, current, progress }),
          });
          if (current()) {
            lease.release = workbench.release;
            return workbench;
          }
          workbench.release();
        })
        .catch(() => {
          if (current()) this.report('Unable to open the figure workbench');
          return undefined;
        });
    }
  }

  async pin(
    window: Window,
    location: ReaderJumpLocation,
    current: () => boolean,
  ): Promise<boolean> {
    if (!current()) return false;
    let lease = this.#views.get(window);
    if (!lease?.source.isCurrent()) {
      this.sync(true);
      lease = this.#views.get(window);
    }
    if (!lease) return false;
    const workbench = await lease.ready;
    if (!workbench || !current() || this.#views.get(window) !== lease) return false;
    return workbench.pin(location, current);
  }

  release(window: Window): void {
    const lease = this.#views.get(window);
    this.#views.delete(window);
    lease?.release?.();
  }

  #retire(window: Window, lease: Lease): void {
    this.#views.set(window, null);
    lease.release?.();
  }
}
