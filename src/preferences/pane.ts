import { neoCommandLanguage } from '../core/preferences';
import { t } from '../i18n';
import { createAbortController } from '../platform/abort-controller';
import {
  checkPaperModel,
  deletePaperModel,
  downloadPaperModel,
  importPaperModel,
  inspectPaperModel,
  observePaperModelChanges,
  PaperModelBusyError,
  PaperModelError,
  paperModelMutationActive,
  readPaperModelSources,
  savePaperModelSources,
  type PaperModelStatus,
} from '../platform/paper-model';
import { zoteroLocale } from '../platform/zotero-app';
import { ZoteroPreferenceStore } from '../platform/zotero-preference-store';
import { ThemeManager, type ThemeRoot } from '../ui/theme';
import { bindOpenNeoSettingsButton, type NeoSettingsRuntime } from './open-settings';

const initializedDocuments = new WeakSet<Document>();
const observers = new WeakMap<Document, MutationObserver>();
const preferenceStore = new ZoteroPreferenceStore();

function byId<T extends Element>(doc: Document, id: string): T | null {
  return doc.getElementById(id) as T | null;
}

type NeoPreferencesRuntime = NeoSettingsRuntime & {
  withPaperIndexingStopped?(run: () => Promise<void>): Promise<void>;
};

function preferencesRuntime(): NeoPreferencesRuntime | undefined {
  return (Zotero as typeof Zotero & { Neo?: NeoPreferencesRuntime }).Neo;
}

function bindPaperModelControls(root: Element, view: PreferencesWindow): void {
  const doc = root.ownerDocument;
  const language = neoCommandLanguage(preferenceStore, zoteroLocale());
  const text = (key: string) => t(`paperModel.${key}`, language);
  const control = <T extends HTMLElement>(name: string) => byId<T>(doc, `zv-paper-model-${name}`);
  const status = control('status');
  const path = control('path');
  const footprint = control('footprint');
  const footprintLabel = control('footprint-label');
  const modelHash = control('model-sha256');
  const wasmHash = control('wasm-sha256');
  const feedback = control('feedback');
  const progress = control<HTMLProgressElement>('progress');
  const exactURL = control<HTMLInputElement>('download-url');
  const proxy = control<HTMLInputElement>('proxy');
  const downloadButton = control<HTMLButtonElement>('download');
  const importButton = control<HTMLButtonElement>('import');
  const recheckButton = control<HTMLButtonElement>('recheck');
  const deleteButton = control<HTMLButtonElement>('delete');
  const cancelButton = control<HTMLButtonElement>('cancel');
  if (
    !status ||
    !path ||
    !footprint ||
    !footprintLabel ||
    !modelHash ||
    !wasmHash ||
    !feedback ||
    !progress ||
    !exactURL ||
    !proxy ||
    !downloadButton ||
    !importButton ||
    !recheckButton ||
    !deleteButton ||
    !cancelButton
  )
    return;

  const labels = {
    'zv-neo-settings-intro': 'intro',
    'zv-paper-model-title': 'title',
    'zv-paper-model-hint': 'hint',
    'zv-paper-model-path-label': 'path',
    'zv-paper-model-model-sha256-label': 'modelHash',
    'zv-paper-model-wasm-sha256-label': 'wasmHash',
    'zv-paper-model-download-url-label': 'downloadURL',
    'zv-paper-model-proxy-label': 'proxy',
    'zv-paper-model-source-hint': 'sourceHint',
    'zv-paper-model-download': 'download',
    'zv-paper-model-import': 'import',
    'zv-paper-model-recheck': 'recheck',
    'zv-paper-model-delete': 'delete',
    'zv-paper-model-cancel': 'cancel',
    'zv-paper-model-delete-hint': 'deleteHint',
  };
  for (const [id, key] of Object.entries(labels)) {
    const node = doc.getElementById(id);
    if (node) node.textContent = text(key);
  }
  progress.setAttribute('aria-label', text('progress'));
  const sources = readPaperModelSources();
  exactURL.value = sources.url;
  proxy.value = sources.proxy;
  const sourceValues = () => ({ url: exactURL.value, proxy: proxy.value });

  const lifetime = createAbortController();
  const { signal } = lifetime;
  const listener = { signal };
  let active: AbortController | undefined;
  let current: PaperModelStatus | undefined;
  let scan = 0;
  const showStatus = (result: PaperModelStatus, verified: boolean) => {
    current = result;
    status.dataset.state = result.state;
    status.textContent = text(result.state === 'ready' && !verified ? 'installed' : result.state);
    path.textContent = result.path;
    footprintLabel.textContent = text(result.state === 'ready' ? 'footprintUsed' : 'footprint');
    footprint.textContent = `${new Intl.NumberFormat(language, { maximumFractionDigits: 2 }).format(
      result.bytes / (1024 * 1024),
    )} MiB`;
    modelHash.textContent = result.modelSha256;
    wasmHash.textContent = result.wasmSha256;
  };
  const showFeedback = (key = '') => {
    feedback.dataset.state = key;
    feedback.textContent = key ? text(key) : '';
  };
  const updateControls = () => {
    const busy = !!active || paperModelMutationActive();
    downloadButton.disabled = importButton.disabled = recheckButton.disabled = busy;
    exactURL.disabled = proxy.disabled = busy;
    deleteButton.disabled = busy || !current || current.state === 'missing';
  };
  async function refresh() {
    const id = ++scan;
    try {
      const result = await inspectPaperModel(signal);
      if (signal.aborted || id !== scan) return;
      showStatus(result, false);
      updateControls();
    } catch {
      if (!signal.aborted && id === scan) showFeedback('failed');
    }
  }
  const unobserve = observePaperModelChanges(() => {
    if (signal.aborted) return;
    if (active) {
      ++scan;
      return;
    }
    updateControls();
    if (!paperModelMutationActive()) void refresh();
  });
  const observer = new view.MutationObserver(() => {
    if (!root.isConnected) dispose();
  });
  function dispose() {
    if (signal.aborted) return;
    observer.disconnect();
    unobserve();
    lifetime.abort();
    active?.abort();
  }
  // A plugin pane can also be removed without closing the Zotero Preferences window.
  for (let ancestor = root.parentNode; ancestor; ancestor = ancestor.parentNode)
    observer.observe(ancestor, { childList: true });
  // Zotero dispatches a non-bubbling unload on the pane before nuking its sandbox.
  root.addEventListener('unload', dispose, { once: true, signal });
  view.addEventListener('unload', dispose, { once: true, signal });

  const run = async (
    operation: (operationSignal: AbortSignal) => Promise<PaperModelStatus | null>,
    kind: 'download' | 'import' | 'recheck' | 'delete',
  ) => {
    if (active || signal.aborted) return;
    const controller = createAbortController();
    active = controller;
    const id = ++scan;
    updateControls();
    progress.hidden = cancelButton.hidden = kind !== 'download';
    cancelButton.disabled = false;
    progress.value = 0;
    showFeedback(
      { download: 'downloading', import: 'importing', recheck: 'verifying', delete: 'deleting' }[
        kind
      ],
    );
    try {
      const result = await operation(controller.signal);
      if (!signal.aborted) {
        if (result && (kind !== 'recheck' || scan === id)) showStatus(result, true);
        showFeedback('');
      }
    } catch (error) {
      if (!signal.aborted) {
        if (controller.signal.aborted) showFeedback('cancelled');
        else if (error instanceof PaperModelBusyError) showFeedback('busy');
        else if (error instanceof PaperModelError)
          showFeedback(error.code === 'missing' ? 'fileMissing' : 'fileInvalid');
        else if (kind === 'download') showFeedback('downloadFailed');
        else showFeedback('failed');
      }
    } finally {
      active = undefined;
      if (!signal.aborted) {
        progress.hidden = cancelButton.hidden = true;
        updateControls();
        if (!current || (kind === 'recheck' && scan !== id) || paperModelMutationActive())
          void refresh();
      }
    }
  };

  function saveSources() {
    try {
      savePaperModelSources(sourceValues());
      showFeedback();
    } catch {
      showFeedback('invalidSource');
    }
  }
  exactURL.addEventListener('change', saveSources, listener);
  proxy.addEventListener('change', saveSources, listener);
  downloadButton.addEventListener(
    'click',
    () => {
      const source = sourceValues();
      try {
        savePaperModelSources(source);
      } catch {
        showFeedback('invalidSource');
        return;
      }
      void run(
        (operationSignal) =>
          downloadPaperModel(
            view,
            source,
            (received, total) => {
              if (signal.aborted || operationSignal.aborted) return;
              progress.max = total;
              progress.value = received;
              if (received === total) showFeedback('verifying');
            },
            operationSignal,
          ),
        'download',
      );
    },
    listener,
  );
  cancelButton.addEventListener(
    'click',
    () => {
      cancelButton.disabled = true;
      active?.abort();
    },
    listener,
  );
  importButton.addEventListener(
    'click',
    () => {
      void run(
        (operationSignal) =>
          importPaperModel(
            view,
            {
              packTitle: text('import'),
              packFilter: text('packFilter'),
              wasmTitle: text('pickWasm'),
              wasmFilter: text('wasmFilter'),
            },
            operationSignal,
          ),
        'import',
      );
    },
    listener,
  );
  recheckButton.addEventListener(
    'click',
    () => {
      void run((operationSignal) => checkPaperModel(view, operationSignal), 'recheck');
    },
    listener,
  );
  deleteButton.addEventListener(
    'click',
    () => {
      const runtime = preferencesRuntime();
      const stop = runtime?.withPaperIndexingStopped?.bind(runtime);
      if (!stop) {
        showFeedback('failed');
        return;
      }
      if (!view.confirm(text('confirmDelete'))) return;
      void run((operationSignal) => deletePaperModel(stop, operationSignal), 'delete');
    },
    listener,
  );
  status.dataset.state = 'checking';
  status.textContent = text('checking');
  updateControls();
  void refresh();
}

function initializePane(doc: Document): void {
  if (initializedDocuments.has(doc)) return;
  const paneRoot = byId<Element>(doc, 'zotero-neo-prefs') as ThemeRoot | null;
  if (!paneRoot) return;
  initializedDocuments.add(doc);
  observers.get(doc)?.disconnect();
  observers.delete(doc);

  const view = doc.defaultView as PreferencesWindow | null;
  if (view) {
    const theme = new ThemeManager(view, preferenceStore);
    theme.add(paneRoot);
    bindPaperModelControls(paneRoot, view);
    const dispose = () => theme.dispose();
    paneRoot.addEventListener('unload', dispose, { once: true });
    view.addEventListener('unload', dispose, { once: true });
  }

  bindOpenNeoSettingsButton(
    byId<HTMLElement>(doc, 'zv-open-neo-settings'),
    byId<HTMLElement>(doc, 'zv-open-neo-settings-status'),
    view,
    preferencesRuntime,
    (opened) =>
      opened
        ? 'Neo Settings opened in the Main window.'
        : 'Open a single Zotero Main window, then try again.',
  );
}

type PreferencesWindow = Window & Pick<typeof globalThis, 'MutationObserver'>;

/** Run in Neo's long-lived compartment so cancelling can finish after a pane closes. */
export function initializePreferencesPane(doc: Document): void {
  if (initializedDocuments.has(doc) || observers.has(doc)) return;
  const view = doc.defaultView as PreferencesWindow | null;
  if (!view) return;
  const observer = new view.MutationObserver(() => initializePane(doc));
  observers.set(doc, observer);
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  view.addEventListener(
    'unload',
    () => {
      observer.disconnect();
      observers.delete(doc);
    },
    { once: true },
  );
  initializePane(doc);
}
