import './workbench.css';
import './editor.css';
import './byok.css';
import {
  adaptDetection,
  Overrides,
  type PageInfo,
  type PaperInput,
  type WorkbenchHost,
} from './model.ts';
import { openPdf } from './pdf.ts';
import { ReaderPage } from './reader.ts';
import { startSession } from './session.ts';
import { el, errorText } from './view.ts';

export type {
  Box,
  Change,
  Mention,
  PageInfo,
  PaperInput,
  PaperVisualIndexV1,
  VisualItem,
  WorkbenchHost,
} from './model.ts';
export { adaptDetection } from './model.ts';
export interface WorkbenchOptions {
  workerSrc: string;
  assetRoot?: string;
}
export interface Workbench {
  open(paper: PaperInput): Promise<void>;
  destroy(): void;
}

/** A mount owns its document resources, not the host window or the host's other key bindings. */
export function mountWorkbench(
  root: HTMLElement,
  host: WorkbenchHost,
  options: WorkbenchOptions,
): Workbench {
  root.classList.add('pvi-workbench');
  root.tabIndex = -1;
  let active: AbortController | undefined;
  let destroyed = false;

  async function open(paper: PaperInput) {
    if (destroyed) throw new Error('Workbench is unmounted.');
    active?.abort();
    const session = (active = new AbortController());
    const { signal } = session;
    root.dataset.indexed = 'false';
    const loading = el('div', 'empty-state', 'Opening PDF…');
    loading.setAttribute('role', 'status');
    root.replaceChildren(loading);
    try {
      const [bytes, theme, clickMode] = await Promise.all([
        host.readPdf(paper.id, signal),
        host.preferences.read('theme'),
        host.preferences.read('citation-mode'),
      ]);
      signal.throwIfAborted();
      const hash = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
      const docHash = Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const pdf = await openPdf(bytes, options, signal);
      const pages: PageInfo[] = [];
      for (let i = 0; i < pdf.numPages; i++) {
        signal.throwIfAborted();
        pages.push(await pdf.info(i));
      }
      const { index, missingMentions } = adaptDetection(paper.detection, docHash, pages);
      const overrides = new Overrides(index, host.json);
      await overrides.load();
      signal.throwIfAborted();
      const hostTheme =
        root.closest<HTMLElement>('[data-zotero-neo-theme]')?.dataset.zoteroNeoTheme;
      root.dataset.theme = (theme ?? hostTheme) === 'dark' ? 'dark' : 'light';
      startSession(
        root,
        host,
        paper,
        pdf,
        index,
        overrides,
        missingMentions,
        clickMode === 'jump' ? 'jump' : 'pin',
        signal,
        (actions) => new ReaderPage(pdf, pages, actions),
      );
    } catch (error) {
      if (signal.aborted) return;
      session.abort();
      const message = el('div', 'empty-state', `Could not open paper. ${errorText(error)}`);
      message.setAttribute('role', 'alert');
      root.replaceChildren(message);
      throw error;
    }
  }
  return {
    open,
    destroy() {
      destroyed = true;
      active?.abort();
      root.replaceChildren();
      root.classList.remove('pvi-workbench');
      root.removeAttribute('tabindex');
      delete root.dataset.theme;
      delete root.dataset.indexed;
    },
  };
}
