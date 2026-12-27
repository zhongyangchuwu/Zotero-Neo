import type { JumpTrailDetail, ReaderJumpLocation } from '../core/navigation';
import type {
  PaperDispatch,
  PaperJumpPin,
  PaperPinRaster,
  PaperProgress,
  PaperView,
  PaperVisualJump,
  PaperWindow,
} from '../core/paper-port';
import { isBox, type Box } from '../../packages/reader-ui/model';
import { CleanupScope } from '../core/cleanup';
import { createAbortController } from './abort-controller';
import { copyToClipboard } from './clipboard';
import { cloneInto, isDeadObject, nativeObjectIdentity } from './cross-compartment';
import { indexPaper } from './paper-engine';
import { paperModelInstalled, PaperModelError } from './paper-model';
import { createPaperStorage } from './paper-storage';
import { indexChanged, rememberPaper } from './visual-catalog';
import { outputFromReader } from './visual-output';
import { VisualRenderer } from './visual-renderer';

const CONTENT = 'chrome://zotero-neo-ui/content/paper-workbench';

export interface PaperWorkbenchHandle {
  release(): void;
  pin(location: ReaderJumpLocation, active: () => boolean): Promise<boolean>;
}

/** Load a static UI into the native PDF realm. The privileged dispatch closure is never a window global. */
export function attachWorkbench(options: {
  owner: Window;
  attachmentID: number;
  target: Window;
  title: string;
  hash: string;
  current(): boolean;
  theme(root: HTMLElement): () => void;
  allowPointer(): boolean;
  leaseLinks(owns: PaperView['hasReference']): () => void;
  jump(detail: JumpTrailDetail, show: () => void): void;
  pageCount: number;
  read(): Promise<Uint8Array>;
  scanning(running: boolean): void;
  quick(signal: AbortSignal, progress: (update: PaperProgress) => void): Promise<unknown>;
}): PaperWorkbenchHandle {
  const { owner, attachmentID, target, hash, title } = options;
  const frame = nativeObjectIdentity(target) as PaperWindow;
  const document = frame.document;
  const scope = new CleanupScope();
  const storage = createPaperStorage(owner, hash);
  const indexKey = `index.${hash}.json`;
  const bind = () => {
    // A missing/offline attachment must not make a valid Reader index unusable.
    void rememberPaper(owner, hash, attachmentID).catch(() => {
      Zotero.debug('Neo: PDF library association unavailable');
    });
  };
  const requests = new Map<number, AbortController>();
  let view: PaperView;
  const current = () =>
    !scope.disposed && !isDeadObject(frame) && !isDeadObject(document) && options.current();
  let detached: { renderer: VisualRenderer; lifetime: AbortController } | undefined;
  function pinRaster(
    source: NonNullable<typeof detached>,
    itemID: number,
    sourceHash: string,
    pageIndex: number,
    box: Box,
  ): PaperPinRaster {
    const { renderer, lifetime } = source;
    let active: AbortController | undefined;
    return (edge, receive) => {
      active?.abort();
      active = undefined;
      if (!receive) return;
      if (!Number.isFinite(edge) || edge <= 0 || lifetime.signal.aborted || !current()) {
        receive(null);
        return;
      }
      const attempt = (active = createAbortController());
      const deliver = (png: ArrayBuffer | null) => {
        if (active !== attempt) return;
        active = undefined;
        if (!lifetime.signal.aborted && current() && !isDeadObject(receive)) receive(png);
      };
      void renderer
        .render(itemID, sourceHash, pageIndex, box, edge, attempt.signal)
        .then((blob) => {
          attempt.signal.throwIfAborted();
          return blob.arrayBuffer();
        })
        .then((bytes) => {
          attempt.signal.throwIfAborted();
          deliver(current() ? cloneInto(bytes, frame) : null);
        })
        .catch(() => deliver(null));
    };
  }

  async function pin(location: ReaderJumpLocation, active: () => boolean): Promise<boolean> {
    if (!current() || !active()) return false;
    const { itemID, libraryID, trail, position } = location;
    const index = trail?.pageIndex ?? position?.pageIndex;
    if (
      !Number.isSafeInteger(itemID) ||
      itemID <= 0 ||
      !Number.isSafeInteger(libraryID) ||
      libraryID <= 0 ||
      index === undefined ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      (trail?.rect !== undefined && !isBox(trail.rect))
    )
      return false;
    const item = await Zotero.Items.getAsync(itemID);
    if (
      !item ||
      item.id !== itemID ||
      item.libraryID !== libraryID ||
      item.deleted ||
      item.parentItem?.deleted ||
      !item.isPDFAttachment() ||
      !current() ||
      !active()
    )
      return false;
    const sameDocument = itemID === attachmentID;
    const rect = trail?.rect;
    const meta: PaperJumpPin = {
      id: `${libraryID}:${itemID}:${index}:${rect?.join(',') ?? 'page'}`,
      title: sameDocument ? title : item.getDisplayTitle(),
      label: trail?.label,
      pageIndex: index,
      rect,
    };
    const utils = Components.utils as unknown as {
      exportFunction<T extends (() => boolean) | PaperPinRaster>(fn: T, target: Window): T;
    };
    const isActive = () => current() && active();
    try {
      if (sameDocument) {
        if (index >= options.pageCount) return false;
        return await view.pinLocation(
          cloneInto(meta, frame),
          utils.exportFunction(isActive, frame),
        );
      }
      if (!detached) {
        const renderer = new VisualRenderer(owner);
        const lifetime = createAbortController();
        detached = { renderer, lifetime };
        const retirePins = () => {
          if (lifetime.signal.aborted) return;
          lifetime.abort();
          renderer.destroy();
        };
        scope.add(retirePins);
        scope.addEventListener(frame, 'pagehide', retirePins, { once: true });
      }
      const source = await detached.renderer.locatePage(
        itemID,
        libraryID,
        index,
        detached.lifetime.signal,
      );
      if (!isActive() || detached.lifetime.signal.aborted) return false;
      const box: Box = rect ? [...rect] : source.page.box;
      const raster = pinRaster(detached, itemID, source.hash, index, box);
      return await view.pinLocation(
        cloneInto({ ...meta, id: `${meta.id}:${source.hash}`, detachedPage: source.page }, frame),
        utils.exportFunction(isActive, frame),
        utils.exportFunction(raster, frame),
      );
    } catch {
      // A moved/deleted PDF, invalid native page, or retired view cannot admit a pin.
      return false;
    }
  }
  const dispatch: PaperDispatch = (id, operation, key, data) => {
    if (
      !Number.isSafeInteger(id) ||
      !current() ||
      typeof key !== 'string' ||
      typeof data !== 'string'
    )
      return;
    if (operation === 'cancel') {
      requests.get(id)?.abort();
      return;
    }
    let failure = '';
    const perform = async () => {
      switch (operation) {
        case 'read': {
          const value = await storage.read(key);
          if (key === indexKey && value && current()) bind();
          return value;
        }
        case 'write':
          await storage.write(key, JSON.parse(data));
          if (key === indexKey) bind();
          if (key === indexKey || key === `overrides.${hash}.json`) indexChanged();
          return;
        case 'preference':
          return storage.readPreference(key);
        case 'configure':
          return storage.writePreference(key, JSON.parse(data));
        case 'export':
          return storage.exportFixture(key, JSON.parse(data));
        case 'copy':
          if (!key || key.length > 250_004) throw new Error('Invalid clipboard content');
          return copyToClipboard(key);
        case 'model-status':
          return paperModelInstalled();
        case 'model-preferences':
          // Opening a chrome dialog re-enters Gecko; leave the Reader's exported
          // function and input dispatch before calling the native window opener.
          await new Promise<void>((resolve) => Services.tm.dispatchToMainThread(resolve));
          if (current()) Zotero.Utilities.Internal.openPreferences('zotero-neo-prefs');
          return;
        case 'output':
        case 'detect':
        case 'stream': {
          if (requests.size) throw new Error('A request is already in progress');
          const controller = createAbortController();
          const { signal } = controller;
          requests.set(id, controller);
          const chunk = (part: string) => {
            if (current() && !signal.aborted) view.receive(id, 'chunk', part);
          };
          try {
            if (operation === 'output')
              return await outputFromReader(owner, attachmentID, hash, data, signal);
            if (operation === 'stream') return await storage.request(key, data, signal, chunk);
            if (key !== 'quick' && key !== 'precise') throw new Error('Unknown paper detector');
            options.scanning(true);
            const progress = (update: PaperProgress) => chunk(JSON.stringify(update));
            const index =
              key === 'quick'
                ? await options.quick(signal, progress)
                : await indexPaper({
                    owner,
                    hash,
                    read: options.read,
                    pageCount: options.pageCount,
                    signal,
                    progress,
                  });
            if (!current()) controller.abort();
            signal.throwIfAborted();
            await storage.write(indexKey, index, signal);
            bind();
            indexChanged();
            return index;
          } catch (error) {
            if (operation === 'detect')
              failure =
                signal.aborted ||
                (typeof error === 'object' &&
                  error !== null &&
                  'name' in error &&
                  error.name === 'AbortError')
                  ? 'cancelled'
                  : error instanceof PaperModelError
                    ? error.code
                    : 'failed';
            throw error;
          } finally {
            if (operation === 'detect') options.scanning(false);
            requests.delete(id);
          }
        }
        default:
          throw new Error('Unsupported Reader operation');
      }
    };
    void perform()
      .then((result) => {
        if (current()) view.receive(id, 'ok', JSON.stringify(result ?? null));
      })
      .catch(() => {
        // Gecko/network exceptions (including their causes) never cross into the view or logs.
        if (current()) view.receive(id, 'error', failure);
      });
  };
  const jump: PaperVisualJump = (pageIndex, label, box, show) => {
    if (
      !current() ||
      !Number.isSafeInteger(pageIndex) ||
      pageIndex < 0 ||
      pageIndex >= options.pageCount ||
      (label !== undefined && typeof label !== 'string') ||
      typeof show !== 'function'
    )
      return;
    // Never retain an array from the PDF realm or pass the privileged navigation object to it.
    const rect: Box | undefined = box && [box[0], box[1], box[2], box[3]];
    if (rect && !isBox(rect)) return;
    options.jump({ source: 'PDF', pageIndex, label, rect }, () => {
      if (current()) show();
    });
  };
  try {
    const utils = Components.utils as unknown as {
      exportFunction<T extends PaperDispatch | PaperVisualJump | (() => boolean)>(
        fn: T,
        target: Window,
      ): T;
    };
    try {
      Services.scriptloader.loadSubScript(`${CONTENT}.js`, frame);
      if (!frame.NeoPaperWorkbench || !current()) throw new Error('Reader UI unavailable');
      view = frame.NeoPaperWorkbench(
        hash,
        title,
        utils.exportFunction(dispatch, frame),
        utils.exportFunction(() => current() && options.allowPointer(), frame),
        utils.exportFunction(jump, frame),
      );
    } finally {
      if (!isDeadObject(frame)) delete frame.NeoPaperWorkbench;
    }
    scope.add(() => {
      if (!isDeadObject(frame) && !isDeadObject(view)) view.destroy();
    });
    const cancelAll = () => {
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
    scope.add(cancelAll);
    scope.addEventListener(frame, 'pagehide', cancelAll, { once: true });
    const root = document.getElementById('neo-paper-workbench');
    if (!root || !current()) throw new Error('Reader surface retired');
    scope.add(options.theme(root));
    scope.add(options.leaseLinks((page, x, y) => current() && view.hasReference(page, x, y)));
    return { release: () => scope.dispose(), pin };
  } catch (error) {
    scope.dispose();
    throw error;
  }
}
