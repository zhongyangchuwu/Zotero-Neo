import { neoCommandLanguage } from '../core/preferences';
import { t } from '../i18n';
import {
  checkPaperModel,
  choosePaperModel,
  PaperModelError,
  resetPaperModel,
  type PaperModelStatus,
} from '../platform/paper-model';
import { zoteroLocale } from '../platform/zotero-app';
import { ZoteroPreferenceStore } from '../platform/zotero-preference-store';
import { ThemeManager, type ThemeRoot } from '../ui/theme';
import { bindOpenNeoSettingsButton, type NeoSettingsRuntime } from './open-settings';

const INITIAL_DELAY_MS = 50;
const MAX_DELAY_MS = 1_000;

const initializedDocuments = new WeakSet<Document>();
const observers = new WeakMap<Document, MutationObserver>();
const preferenceStore = new ZoteroPreferenceStore();

function byId<T extends Element>(doc: Document, id: string): T | null {
  return doc.getElementById(id) as T | null;
}

function bindPaperModelControls(root: Element, view: Window): void {
  const doc = root.ownerDocument;
  const text = (key: string) =>
    t(`paperModel.${key}`, neoCommandLanguage(preferenceStore, zoteroLocale()));
  const status = byId<HTMLElement>(doc, 'zv-paper-model-status');
  const path = byId<HTMLElement>(doc, 'zv-paper-model-path');
  const feedback = byId<HTMLElement>(doc, 'zv-paper-model-feedback');
  const importButton = byId<HTMLButtonElement>(doc, 'zv-paper-model-import');
  const pathButton = byId<HTMLButtonElement>(doc, 'zv-paper-model-choose-path');
  const recheckButton = byId<HTMLButtonElement>(doc, 'zv-paper-model-recheck');
  const resetButton = byId<HTMLButtonElement>(doc, 'zv-paper-model-reset');
  const buttons = [importButton, pathButton, recheckButton, resetButton];
  if (!status || !path || !feedback) return;

  const labels = {
    'zv-neo-settings-intro': 'intro',
    'zv-paper-model-title': 'title',
    'zv-paper-model-hint': 'hint',
    'zv-paper-model-path-label': 'path',
    'zv-paper-model-import': 'import',
    'zv-paper-model-choose-path': 'choosePath',
    'zv-paper-model-recheck': 'recheck',
    'zv-paper-model-reset': 'reset',
  };
  for (const [id, key] of Object.entries(labels)) {
    const node = doc.getElementById(id);
    if (node) node.textContent = text(key);
  }

  const lifetime = new AbortController();
  const { signal } = lifetime;
  const observer = new MutationObserver(() => {
    if (!root.isConnected) dispose();
  });
  function dispose() {
    observer.disconnect();
    view.removeEventListener('unload', dispose);
    lifetime.abort();
  }
  // A plugin pane can also be removed without closing the Zotero Preferences window.
  for (let ancestor = root.parentNode; ancestor; ancestor = ancestor.parentNode)
    observer.observe(ancestor, { childList: true });
  view.addEventListener('unload', dispose, { once: true });

  let busy = false;
  const check = () => checkPaperModel(view, signal);
  const run = async (operation: () => Promise<PaperModelStatus | null>, rechecking = false) => {
    if (busy || signal.aborted) return;
    busy = true;
    for (const button of buttons) if (button) button.disabled = true;
    feedback.textContent = '';
    if (rechecking) status.textContent = text('checking');
    try {
      const current = await operation();
      if (!signal.aborted && current) {
        status.textContent = text(current.state);
        path.textContent = current.path || text('noPath');
      }
    } catch (error) {
      if (!signal.aborted) {
        if (rechecking) status.textContent = text('invalid');
        let key = 'failed';
        if (error instanceof PaperModelError)
          key = error.code === 'missing' ? 'fileMissing' : 'fileInvalid';
        feedback.textContent = text(key);
      }
    } finally {
      busy = false;
      if (!signal.aborted) for (const button of buttons) if (button) button.disabled = false;
    }
  };

  importButton?.addEventListener('click', () => {
    void run(() => choosePaperModel(view, 'import', text('import'), text('filter'), signal));
  });
  pathButton?.addEventListener('click', () => {
    void run(() => choosePaperModel(view, 'path', text('choosePath'), text('filter'), signal));
  });
  recheckButton?.addEventListener('click', () => void run(check, true));
  resetButton?.addEventListener('click', () => {
    if (!view.confirm(text('confirmReset'))) return;
    void run(async () => {
      resetPaperModel();
      return check();
    });
  });
  void run(check, true);
}

function initializePane(doc: Document): void {
  if (initializedDocuments.has(doc)) return;
  const paneRoot = byId<Element>(doc, 'zotero-neo-prefs') as ThemeRoot | null;
  if (!paneRoot) return;
  initializedDocuments.add(doc);
  observers.get(doc)?.disconnect();
  observers.delete(doc);

  const view = doc.defaultView;
  if (view) {
    const theme = new ThemeManager(view, preferenceStore);
    theme.add(paneRoot);
    bindPaperModelControls(paneRoot, view);
    view.addEventListener('unload', () => theme.dispose(), { once: true });
  }

  bindOpenNeoSettingsButton(
    byId<HTMLElement>(doc, 'zv-open-neo-settings'),
    byId<HTMLElement>(doc, 'zv-open-neo-settings-status'),
    view,
    () => (Zotero as typeof Zotero & { Neo?: NeoSettingsRuntime }).Neo,
    (opened) =>
      opened
        ? 'Neo Settings opened in the Main window.'
        : 'Open a single Zotero Main window, then try again.',
  );
}

function initializePreferencesPane(doc: Document = document): void {
  let attempts = 0;
  const schedule = () => {
    if (initializedDocuments.has(doc)) return;
    const delay = Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** Math.min(5, attempts));
    attempts += 1;
    window.setTimeout(() => {
      if (!initializedDocuments.has(doc)) {
        initializePane(doc);
        schedule();
      }
    }, delay);
  };
  observers.get(doc)?.disconnect();
  const observer = new MutationObserver(() => initializePane(doc));
  observers.set(doc, observer);
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  initializePane(doc);
  schedule();
}

initializePreferencesPane();
