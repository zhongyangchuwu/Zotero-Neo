import release from '../../src/core/paper-engine-release.json';
import type { PaperProgress, PaperWindow } from '../../src/core/paper-port.ts';
import { borrowPdf } from './borrow-pdf.ts';
import { DetectionPreview } from './detection-preview.ts';
import { scanMentions } from './mentions.ts';
import { adaptDetection, Overrides, type PageInfo, type PaperVisualIndexV1 } from './model.ts';
import { NativePage, type NativeApplication } from './native-page.ts';
import { documentPort } from './native-port.ts';
import { startSession, type IndexResult, type WorkbenchSession } from './session.ts';
import { button, el, errorText } from './view.ts';
import workbenchStyle from './workbench.css?inline';
import editorStyle from './editor.css?inline';
import byokStyle from './byok.css?inline';
import nativeStyle from './native.css?inline';

type Detector = 'wasm' | 'local';

function counts(items: PaperVisualIndexV1['items']) {
  const result = { figure: 0, table: 0, equation: 0 };
  for (const item of items) result[item.kind]++;
  return result;
}

const frame = window as typeof window & PaperWindow & { PDFViewerApplication: NativeApplication };
frame.NeoPaperWorkbench = (hash, title, dispatch, allowPointer) => {
  let surface: NativePage | undefined;
  let session: WorkbenchSession | undefined;
  let mode: 'pin' | 'jump' = 'pin';
  let active: { controller: AbortController; preview: DetectionPreview } | undefined;
  const app = frame.PDFViewerApplication;
  const controller = new AbortController();
  const { signal } = controller;
  const pdf = borrowPdf(app.pdfDocument, signal);
  const { host, receive, detect } = documentPort(dispatch, signal);
  const pages = new Array<PageInfo>(pdf.numPages);
  const root = el('section', 'pvi-workbench pvi-native');
  root.id = 'neo-paper-workbench';
  root.tabIndex = -1;
  root.setAttribute('aria-label', 'Figure workbench');
  root.dataset.indexed = 'false';
  root.dataset.hash = hash;
  let lostFocus = false;
  root.addEventListener(
    'focusout',
    (event) => {
      lostFocus = !event.relatedTarget;
    },
    { signal },
  );
  const key = `index.${hash}.json`;
  const launcher = button(
    'Opening figures…',
    () => void runDetection('wasm'),
    'Index figures',
    'paper-launcher',
  );
  launcher.disabled = true;
  root.append(launcher);
  const controls = el('div', 'native-detection');
  controls.hidden = true;
  const progress = el('span', 'detection-progress dim');
  progress.setAttribute('role', 'status');
  const track = el('progress', 'detection-track');
  track.max = pdf.numPages;
  track.setAttribute('aria-label', 'Pages indexed');
  const message = el('span', 'detection-error');
  message.setAttribute('role', 'alert');
  const cancel = button('Cancel', () => active?.controller.abort());
  cancel.dataset.cancelIndex = '';
  const retry = button('Retry', () => void runDetection('wasm'));
  retry.dataset.retryIndex = '';
  const fallback = button('Use native detector', () => void runDetection('local'));
  fallback.dataset.nativeDetector = '';
  controls.append(progress, track, message, cancel, retry, fallback);
  // A resource://zotero Reader cannot load chrome:// add-on stylesheets.
  const style = document.createElement('style');
  style.id = 'neo-paper-style';
  style.textContent = [workbenchStyle, editorStyle, byokStyle, nativeStyle].join('\n');
  document.head.append(style);
  document.body.append(root);

  function mount(cached?: IndexResult, cacheStart?: number) {
    const index: PaperVisualIndexV1 = cached?.index ?? {
      version: 1,
      docHash: hash,
      pages,
      items: [],
    };
    return (session = startSession(
      root,
      host,
      { id: hash, title, detection: index },
      pdf,
      index,
      cached?.overrides ?? new Overrides(index, host.json),
      cached?.missingMentions ?? new Set(),
      mode,
      signal,
      (actions) =>
        (surface = new NativePage(root, app, pages, pdf, actions, allowPointer, (visible) => {
          active?.preview.prioritize(visible.map(({ id }) => id - 1));
        })),
      {
        ready: Boolean(cached),
        needsUpgrade: cached?.needsUpgrade ?? false,
        reindex: () => void runDetection('wasm'),
        detectionControls: controls,
        onIndexed() {
          if (
            cacheStart !== undefined &&
            root.dataset.source === 'profile' &&
            root.dataset.cacheMs === undefined
          )
            root.dataset.cacheMs = String(performance.now() - cacheStart);
        },
      },
    ));
  }

  async function loadIndex(
    data: unknown,
    engine: Detector | 'profile',
    attempt: AbortSignal,
    onReferences?: (page: number, totals: Record<'figure' | 'table' | 'equation', number>) => void,
  ): Promise<IndexResult> {
    for (let i = 0; i < pages.length; i++) {
      attempt.throwIfAborted();
      pages[i] ??= await pdf.info(i);
    }
    const { index, missingMentions, format, engineVersion } = adaptDetection(data, hash, pages);
    const materialize = format !== 'engine' && (format === 'records' || missingMentions.size > 0);
    if ((engine === 'wasm' && format !== 'engine') || (engine === 'local' && !Array.isArray(data)))
      throw new Error('Zotero returned an unexpected figure index.');
    if (missingMentions.size) {
      const totals = counts(index.items);
      for (const { pageIndex } of pages) {
        attempt.throwIfAborted();
        onReferences?.(pageIndex + 1, totals);
        const matches = await scanMentions(pdf, index.items, pageIndex);
        for (const item of index.items) {
          const refs = matches.get(item.id);
          if (refs && missingMentions.has(item.id)) item.mentions.push(...refs);
        }
      }
      missingMentions.clear();
    }
    await session?.settled;
    attempt.throwIfAborted();
    const overrides = new Overrides(index, host.json);
    await overrides.load();
    attempt.throwIfAborted();
    // The host owns the immutable engine cache. Only materialize legacy data.
    if (materialize) {
      cancel.disabled = true;
      await host.json.write(key, index);
    }
    return {
      index,
      overrides,
      missingMentions,
      needsUpgrade: engineVersion !== release.engineVersion,
    };
  }

  function showError(error: unknown) {
    root.dataset.detection = 'error';
    controls.hidden = message.hidden = retry.hidden = fallback.hidden = false;
    progress.hidden = track.hidden = cancel.hidden = true;
    message.textContent = errorText(error);
  }

  function updateProgress(
    phase: PaperProgress['phase'],
    page: number,
    {
      figure: figures,
      table: tables,
      equation: equations,
    }: Record<'figure' | 'table' | 'equation', number>,
  ) {
    root.dataset.detection = phase;
    track.value = page;
    progress.dataset.page = String(page);
    progress.dataset.total = String(pdf.numPages);
    progress.dataset.figures = String(figures);
    const action =
      phase === 'queued'
        ? 'Waiting to index'
        : phase === 'loading'
          ? 'Preparing index'
          : 'Indexing';
    progress.textContent =
      `${action} · ${page}/${pdf.numPages} · ${figures} figure${figures === 1 ? '' : 's'}` +
      (tables ? ` · ${tables} table${tables === 1 ? '' : 's'}` : '') +
      (equations ? ` · ${equations} equation${equations === 1 ? '' : 's'}` : '');
  }

  async function runDetection(engine: Detector) {
    if (active || signal.aborted) return;
    const view = session ?? mount();
    const controller = new AbortController();
    const attempt = controller.signal;
    const preview = new DetectionPreview(pdf, view.refreshDetectedMentions);
    active = { controller, preview };
    controls.hidden = progress.hidden = track.hidden = cancel.hidden = cancel.disabled = false;
    message.hidden = retry.hidden = fallback.hidden = true;
    let phase: PaperProgress['phase'] = engine === 'local' ? 'loading' : 'queued';
    let page = 0;
    let totals = counts([]);
    let deltas = Promise.resolve();
    updateProgress(phase, page, totals);
    view.beginDetection();
    try {
      const raw = await detect(engine, attempt, (current) => {
        if (current.totalPages !== pdf.numPages)
          throw new Error('Indexing progress refers to a different PDF.');
        ({ phase, page } = current);
        updateProgress(phase, page, totals);
        if (current.phase !== 'indexing') return;
        const index = current.page - 1;
        deltas = deltas
          .then(async () => {
            attempt.throwIfAborted();
            const info =
              pages[index] ??
              (current.partialItems.length ? (pages[index] = await pdf.info(index)) : undefined);
            attempt.throwIfAborted();
            if (!info || !preview.append(info, current.partialItems)) return;
            totals = counts(preview.items);
            view.showDetected(preview.items);
            updateProgress(phase, page, totals);
          })
          .catch((error) => {
            if (!attempt.aborted) controller.abort(error);
          });
      });
      if (engine === 'wasm') cancel.disabled = true;
      await deltas;
      attempt.throwIfAborted();
      preview.close();
      const result = await loadIndex(raw, engine, attempt, (i, totals) =>
        updateProgress('indexing', i, totals),
      );
      attempt.throwIfAborted();
      signal.throwIfAborted();
      root.dataset.source = engine;
      delete root.dataset.cacheMs;
      delete root.dataset.detection;
      controls.hidden = true;
      view.endDetection(result);
    } catch (error) {
      controller.abort();
      if (signal.aborted) return;
      if (error instanceof DOMException && error.name === 'AbortError') {
        delete root.dataset.detection;
        controls.hidden = true;
        view.endDetection(undefined, true);
      } else {
        showError(error);
        view.endDetection();
      }
    } finally {
      preview.close();
      active = undefined;
    }
  }

  async function openProfile() {
    try {
      const cacheStart = performance.now();
      const [data, preference] = await Promise.all([
        host.json.read(key),
        host.preferences.read('citation-mode'),
      ]);
      signal.throwIfAborted();
      mode = preference === 'jump' ? 'jump' : 'pin';
      if (data === null) {
        launcher.textContent = 'Index figures';
        launcher.disabled = false;
      } else {
        const cache = await loadIndex(data, 'profile', signal);
        signal.throwIfAborted();
        root.dataset.source = 'profile';
        mount(cache, cacheStart);
      }
    } catch (error) {
      if (signal.aborted) return;
      showError(error);
      (session ?? mount()).showTools(true);
    }
  }
  void openProfile();
  function destroy() {
    if (signal.aborted) return;
    active?.controller.abort();
    active?.preview.close();
    active = undefined;
    for (const canvas of root.querySelectorAll('canvas')) canvas.width = canvas.height = 0;
    // Disabling a focused output button leaves body active, but Gecko still
    // retains that button. Transfer focus before abort removes the gallery.
    const focused = document.activeElement;
    if (
      document.hasFocus() &&
      (root.contains(focused) || (lostFocus && focused === document.body))
    ) {
      const viewer = app.pdfViewer.container;
      viewer.focus({ preventScroll: true });
      viewer.blur();
    }
    controller.abort();
    surface = undefined;
    session = undefined;
    root.replaceChildren();
    root.remove();
    style.remove();
    void pdf.destroy().then(() => {
      // A retained test observer can inspect the retired node; no global registry retains it.
      root.dataset.released = JSON.stringify(pdf.stats);
    });
  }
  window.addEventListener('pagehide', destroy, { signal, once: true });
  return {
    receive,
    destroy,
    hasReference: (page, x, y) => surface?.hasReference(page, x, y) ?? false,
  };
};
