import { cloneInto, cloneIntoWithFunctions, isDeadObject } from '../../platform/cross-compartment';
import { launchMainURL } from '../main/plugins';
import type { saveReaderAnnotation } from './annotations';
import type { ReaderRuntime } from './contracts';
import type { InternalReaderRuntime } from './private-types';

const TUTOR_PDF = 'chrome://zotero-neo-ui/content/tutor.pdf';
const NATIVE_READER = 'resource://zotero/reader/reader.html';
const LOAD_TIMEOUT_MS = 20_000;

export type TutorSave = (draft: Parameters<typeof saveReaderAnnotation>[2]) => string;
export type AttachTutor = (reader: ReaderRuntime, save: TutorSave) => () => void;
export type TutorNotice = 'unavailable-action' | 'blocked-link';
export interface TutorMount {
  readonly ready: Promise<void>;
  dispose(): void;
}

interface NativeTutorReader extends InternalReaderRuntime {
  openContextMenu?(params: object): Promise<void>;
  readonly _annotationManager?: {
    addAnnotation(draft: Parameters<TutorSave>[0]): { readonly id: string } | undefined;
  };
}

interface TutorRuntime extends ReaderRuntime {
  readonly _instanceID: string;
  readonly _window: Window;
  readonly _iframeWindow: Window;
  readonly _internalReader: NativeTutorReader;
  _isTabClosed: boolean;
}

interface TutorChromeWindow extends Window {
  readonly URL: typeof URL;
  readonly XMLHttpRequest?: typeof XMLHttpRequest;
}

interface TutorReaderWindow extends Window {
  readonly wrappedJSObject?: {
    readonly contextMenuParams?: object;
    createReader?(options: object): NativeTutorReader;
  };
}

const liveTutors = new WeakMap<ReaderRuntime, TutorSave>();
let nextTutorID = 0;

/** Attest the exact live reader/save pair; library-backed readers cannot use this path. */
export function isTutorReader(reader: ReaderRuntime, save: TutorSave): boolean {
  const active = liveTutors.get(reader);
  return active !== undefined && active === save;
}

function readPdf(request: XMLHttpRequest): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Could not read the packaged Neo Tutor PDF.'));
    request.open('GET', TUTOR_PDF);
    request.responseType = 'arraybuffer';
    request.onload = () => {
      const buffer = request.response as ArrayBuffer | null;
      if (!buffer?.byteLength || (request.status !== 0 && request.status !== 200)) {
        fail();
        return;
      }
      resolve(new Uint8Array(buffer));
    };
    request.onerror = fail;
    request.ontimeout = fail;
    request.onabort = fail;
    request.send();
  });
}

function nativeReaderStrings(): string[] {
  const strings: string[] = [];
  // Match the native Reader: application locales in fallback-to-primary order.
  for (const locale of [...Services.locale.appLocalesAsBCP47].reverse()) {
    for (const file of ['branding/brand.ftl', 'zotero.ftl', 'reader.ftl']) {
      try {
        strings.push(
          Zotero.File.getContentsFromURL(`resource://app/localization/${locale}/${file}`),
        );
      } catch {
        // Not all fallback locales provide all three resources.
      }
    }
  }
  return strings;
}

/** Native navigation handles PDF destinations; don't let a DOM anchor open another document. */
function keepLinkInTutor(event: MouseEvent): void {
  const node = event.target as Node | null;
  const element = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
  const link = element?.closest('a[href]');
  if (!link) return;
  const href = link.getAttribute('href')?.trim();
  const local =
    href?.startsWith('#') || href?.startsWith(`${link.ownerDocument.URL.split('#')[0]}#`);
  const target = link.getAttribute('target');
  if (
    !local ||
    (target && target !== '_self') ||
    event.type === 'auxclick' ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  ) {
    event.preventDefault();
  }
}

/** Reject host delegation; the native Reader still owns its in-frame actions and state. */
function stayWithinTutor(): false {
  return false;
}

/** Mount a fresh Zotero PDF component without creating or resolving a library attachment. */
export function startTutorReader(
  stage: Element,
  attach: AttachTutor,
  notify?: (kind: TutorNotice) => void,
): TutorMount {
  let frame: XULBrowserElement | undefined;
  let runtime: TutorRuntime | undefined;
  let detach: (() => void) | undefined;
  let disposed = false;
  let rejectStartup: ((reason: Error) => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStartup = reject;
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    rejectStartup?.(new Error('Neo Tutor was closed before its Reader was ready.'));
    if (runtime) {
      liveTutors.delete(runtime);
      runtime._isTabClosed = true;
    }
    try {
      detach?.();
    } catch (error) {
      Zotero.debug(`[ZoteroNeo] Failed to detach Tutor: ${String(error)}`);
    } finally {
      detach = undefined;
      runtime = undefined;
      if (frame && !isDeadObject(frame)) frame.remove();
      frame = undefined;
    }
  };

  async function initialize(): Promise<void> {
    const document = stage.ownerDocument;
    const owner = document.defaultView as TutorChromeWindow | null;
    if (!owner?.XMLHttpRequest || !document.createXULElement || !stage.isConnected) {
      throw new Error('Neo Tutor requires a connected Zotero chrome window.');
    }
    const browser = document.createXULElement('browser');
    frame = browser;
    browser.setAttribute('type', 'content');
    browser.setAttribute('flex', '1');
    browser.setAttribute('primary', 'true');
    browser.setAttribute('disableglobalhistory', 'true');

    let publishWindow: (target: TutorReaderWindow) => void;
    const readerLoaded = new Promise<TutorReaderWindow>((resolve) => {
      publishWindow = resolve;
    });
    const onLoaded = (event: Event) => {
      const loaded = event.target as Document | null;
      if (loaded?.location?.href !== NATIVE_READER) return;
      const target = browser.contentWindow as TutorReaderWindow | null;
      if (target) publishWindow(target);
    };
    const failLoad = () =>
      rejectStartup?.(new Error('Could not load the Zotero Reader component.'));
    const onReaderError = (event: ErrorEvent) => {
      rejectStartup?.(
        new Error('The Zotero Reader failed to initialize Neo Tutor.', {
          cause: event.error ?? event.message,
        }),
      );
    };
    const onReaderRejection = (event: PromiseRejectionEvent) => {
      rejectStartup?.(
        new Error('The Zotero Reader failed to initialize Neo Tutor.', { cause: event.reason }),
      );
    };
    let readerWindow: TutorReaderWindow | undefined;
    const request = new owner.XMLHttpRequest();
    const timeout = owner.setTimeout(() => {
      rejectStartup?.(new Error('Timed out opening the packaged PDF in the Zotero Reader.'));
    }, LOAD_TIMEOUT_MS);
    browser.addEventListener('DOMContentLoaded', onLoaded, true);
    browser.addEventListener('error', failLoad);
    browser.addEventListener('click', keepLinkInTutor, true);
    browser.addEventListener('auxclick', keepLinkInTutor, true);
    // Do not open the outer chrome window's context menu over the practice frame.
    browser.addEventListener('contextmenu', (event) => event.preventDefault());
    try {
      browser.setAttribute('src', NATIVE_READER);
      stage.appendChild(browser);
      const [buf, target] = await Promise.race([
        Promise.all([readPdf(request), readerLoaded]),
        stopped,
      ]);
      readerWindow = target;
      target.addEventListener('error', onReaderError);
      target.addEventListener('unhandledrejection', onReaderRejection);
      target.addEventListener('click', keepLinkInTutor, true);
      target.addEventListener('auxclick', keepLinkInTutor, true);
      const entry = target.wrappedJSObject;
      if (typeof entry?.createReader !== 'function') {
        throw new Error('This Zotero version does not expose the native Reader entry point.');
      }
      const unavailable = () => {
        if (!disposed) notify?.('unavailable-action');
      };
      const internal: NativeTutorReader = entry.createReader(
        cloneIntoWithFunctions(
          {
            type: 'pdf',
            data: { buf },
            ftl: nativeReaderStrings(),
            annotations: [],
            authorName: '',
            readOnly: false,
            rtl: Zotero.dir === 'rtl',
            fontSize: Zotero.Prefs.get('fontSize'),
            showAnnotations: true,
            sidebarView: 'annotations',
            sidebarWidth: 240,
            sidebarOpen: false,
            popupPositions: {},
            showContextPaneToggle: false,
            textSelectionAnnotationMode: 'highlight',
            // The native AnnotationManager owns the live annotations and undo stack. Acknowledge its
            // save completion handshake without installing any library or file persistence.
            onSaveAnnotations(_items: unknown, done: () => void) {
              if (!disposed) done();
            },
            onDeleteAnnotations: stayWithinTutor,
            // Required host notifications. All view, sidebar and theme state stays in this Reader.
            onChangeViewState: stayWithinTutor,
            onToggleSidebar: stayWithinTutor,
            onChangeSidebarWidth: stayWithinTutor,
            onChangeSidebarView: stayWithinTutor,
            onTextSelectionAnnotationModeChange: stayWithinTutor,
            onSaveCustomThemes: stayWithinTutor,
            onOpenLink(raw: string) {
              // This callback is invoked by native pointer/keyboard link activation, not on load.
              if (disposed) return;
              let url: URL | undefined;
              try {
                url = new owner.URL(raw);
              } catch {
                // Invalid URLs cannot be handed to the external browser.
              }
              if (
                url &&
                url.protocol === 'https:' &&
                !url.username &&
                !url.password &&
                (url.origin === 'https://doi.org' ||
                  url.href === 'https://creativecommons.org/licenses/by/4.0/') &&
                launchMainURL(url.href)
              ) {
                return;
              }
              notify?.('blocked-link');
            },
            onOpenContextMenu() {
              // The native entry point keeps its built menu (including callbacks) in its own realm.
              const menu = !disposed && entry.contextMenuParams;
              if (menu) void internal.openContextMenu?.(menu);
            },
            onOpenTagsPopup: unavailable,
            onCopyImage: unavailable,
            onSaveImageAs: unavailable,
            onAddToNote: unavailable,
            onRotatePages: unavailable,
            onDeletePages: unavailable,
            onSetDataTransferAnnotations(data: DataTransfer) {
              // Reader already populated text/plain; do not expose a library annotation payload.
              if (!disposed) data.clearData('zotero/annotation');
            },
            onConfirm(title: string, text: string) {
              return !disposed && owner.confirm(`${title}\n${text}`);
            },
          },
          target,
        ),
      );
      const view = internal?._primaryView;
      const manager = internal?._annotationManager;
      if (
        typeof internal?.openContextMenu !== 'function' ||
        typeof view?.initializedPromise?.then !== 'function' ||
        typeof view.focus !== 'function' ||
        typeof view.navigate !== 'function' ||
        typeof manager?.addAnnotation !== 'function'
      ) {
        throw new Error(
          'This Zotero version does not expose the required PDF view and annotation manager.',
        );
      }
      await Promise.race([view.initializedPromise, stopped]);
      const pdfWindow = view._iframeWindow;
      if (!pdfWindow?.document.getElementById('viewerContainer') || !stage.isConnected) {
        throw new Error('The native Neo Tutor PDF view is unavailable.');
      }
      if (disposed) return;
      pdfWindow.addEventListener('click', keepLinkInTutor, true);
      pdfWindow.addEventListener('auxclick', keepLinkInTutor, true);

      const reader: TutorRuntime = {
        _instanceID: `neo-tutor-${++nextTutorID}`,
        _window: owner,
        _iframeWindow: target,
        _internalReader: internal,
        _isTabClosed: false,
        focus() {
          if (disposed) return;
          browser.focus();
          view.focus?.();
        },
      };
      const save: TutorSave = (draft) => {
        if (disposed) throw new Error('Cannot save annotations to a closed Neo Tutor Reader.');
        const position =
          typeof draft.position === 'string'
            ? (JSON.parse(draft.position) as unknown)
            : draft.position;
        const annotation = manager.addAnnotation(cloneInto({ ...draft, position }, target));
        if (!annotation?.id)
          throw new Error('The native Reader did not create a practice annotation.');
        return annotation.id;
      };
      runtime = reader;
      liveTutors.set(reader, save);
      const cleanup = attach(reader, save);
      if (disposed) {
        cleanup();
        return;
      }
      detach = cleanup;
      reader.focus?.();
    } finally {
      if (!isDeadObject(owner)) owner.clearTimeout(timeout);
      if (!isDeadObject(browser)) {
        browser.removeEventListener('DOMContentLoaded', onLoaded, true);
        browser.removeEventListener('error', failLoad);
      }
      if (readerWindow && !isDeadObject(readerWindow)) {
        readerWindow.removeEventListener('error', onReaderError);
        readerWindow.removeEventListener('unhandledrejection', onReaderRejection);
      }
      if (!isDeadObject(request) && request.readyState !== 4) request.abort();
    }
  }

  const ready = Promise.race([initialize(), stopped])
    .catch((error: unknown) => {
      dispose();
      throw error;
    })
    .finally(() => {
      rejectStartup = undefined;
    });
  return { ready, dispose };
}
