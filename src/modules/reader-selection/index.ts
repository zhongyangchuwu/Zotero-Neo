import type { ModuleScope } from '../../core/module-host';
import type { ReaderSelectionActionDefinition, ReaderSelectionContext } from '../../core/contracts';
import { CleanupFailure } from '../../core/cleanup';
import type { KeyGuideLanguage } from '../../core/key-guide';
import type { PdfWindow, ReaderMode, ReaderRuntime } from '../../reader/types';
import {
  captureReaderSelection,
  normalizeAnnotationText,
  computeSelectionPosition,
  prepareReaderSelectionSearch,
  readerSelectionText,
  readerSelectionIsFiltered,
  validateReaderSelection,
} from '../../toolkit';
import { t } from '../../i18n';
import { ReaderBodySelection, type SelectionLayout } from './body-selection';
import { readerStructuredParagraphs } from './structured-text';
import { ReaderFlash } from './flash';
import { ReaderSelectionRange } from './selection-range';
import { ReaderSelectionActions } from './selection-actions';
import { isContextAction, type ReaderAction } from '../../core/actions';
type ReaderSelectionAction = ReaderAction<'reader-selection'>;

export interface ReaderSelectionModulePorts {
  readonly reader: ReaderRuntime;
  readonly layout: SelectionLayout;
  readonly activeWindow: () => PdfWindow | null;
  readonly isViewCurrent: (window: PdfWindow) => boolean;
  readonly capturePresentation: (window: PdfWindow) => () => boolean;
  readonly captureView: (window: PdfWindow) => () => boolean;
  readonly mode: () => ReaderMode;
  readonly setMode: (mode: ReaderMode) => void;
  readonly enabled: () => boolean;
  readonly invalidateNativeSelection: () => void;
  readonly noteOwner: () => void;
  readonly clearOwner: () => void;
  readonly updateIndicator: () => void;
  readonly scrollContainer: (window: PdfWindow) => HTMLElement;
  readonly scrollBy: (window: PdfWindow, x: number, y: number) => void;
  readonly copyText: (text: string, current?: () => boolean) => boolean;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly language: () => KeyGuideLanguage;
  readonly contributedActions: (
    window: PdfWindow,
    language: KeyGuideLanguage,
  ) => readonly ReaderSelectionActionDefinition[];
  readonly registeredActions: (
    context: ReaderSelectionContext,
    isCurrent: () => boolean,
  ) => readonly ReaderSelectionActionDefinition[];
  readonly showStatus: (message: string, duration?: number) => void;
  readonly debug: (message: string) => void;
}

export interface ReaderSelectionModule {
  readonly flash: ReaderFlash;
  readonly range: ReaderSelectionRange;
  readonly actions: ReaderSelectionActions;
  isCurrent(): boolean;
  context(): ReaderSelectionContext | null;
  executeAction(action: ReaderSelectionAction, window: PdfWindow): boolean;
  refreshLayout(window: PdfWindow): void;
  releaseView(window: PdfWindow): void;
}

/** Owns selection-domain state; the Surface still owns modes, exact views and input admission. */
export function createReaderSelectionModule(
  scope: ModuleScope,
  ports: ReaderSelectionModulePorts,
): ReaderSelectionModule {
  const isCurrent = (window: PdfWindow): boolean =>
    scope.isCurrent() && ports.isViewCurrent(window);
  const showStatus = (message: string, duration?: number): void => {
    if (scope.isCurrent()) ports.showStatus(message, duration);
  };
  // A Reader owns only its latest Find request, including across split changes.
  type FindRequest = {
    window: PdfWindow;
    timer?: ReturnType<typeof setTimeout>;
    dispose?(): void;
  };
  let pendingFind: FindRequest | null = null;
  const cancelFind = (): void => {
    const search = pendingFind;
    if (!search) return;
    pendingFind = null;
    clearTimeout(search.timer);
    search.dispose?.();
  };
  scope.add(cancelFind);
  scope.add(ports.clearOwner);
  const body = new ReaderBodySelection({
    layout: ports.layout,
    isCurrent: scope.isCurrent,
    captureView: ports.captureView,
    debug: ports.debug,
    onChange: () => {
      // A newly rendered text layer changes the selection label, not a pending jump notice.
      if (ports.mode() === 'visual') ports.updateIndicator();
    },
  });
  scope.add(() => body.dispose());
  const flash = new ReaderFlash({
    isCurrent,
    captureView: ports.captureView,
    themeRoot: ports.themeRoot,
    language: ports.language,
    activate: (intent, window, target) => range.activateFlashTarget(intent, window, target),
    showStatus,
    debug: ports.debug,
  });
  scope.add(() => flash.dispose());
  const range = new ReaderSelectionRange({
    isCurrent,
    captureView: ports.captureView,
    themeRoot: ports.themeRoot,
    mode: ports.mode,
    setModeVisual: () => ports.setMode('visual'),
    invalidateNativeSelection: ports.invalidateNativeSelection,
    noteOwner: ports.noteOwner,
    updateIndicator: ports.updateIndicator,
    scrollContainer: ports.scrollContainer,
    scrollBy: ports.scrollBy,
    openFlash: (window, intent) => flash.open(window, intent),
  });
  scope.add(() => range.dispose());
  const extendStructure = (
    window: PdfWindow,
    direction: 'forward' | 'backward',
    granularity: 'sentence' | 'paragraph',
  ): void => {
    const selection = window.getSelection();
    const focus = selection?.focusNode;
    const paragraphs =
      selection && focus?.nodeType === 3
        ? readerStructuredParagraphs(ports.layout, window, {
            textNode: focus as Text,
            offset: selection.focusOffset,
          })
        : null;
    range.modify(window, direction, granularity, paragraphs);
  };
  const context = (): ReaderSelectionContext | null => {
    if (!scope.isCurrent() || ports.mode() !== 'visual') return null;
    const window = ports.activeWindow();
    if (!window || !isCurrent(window)) return null;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return null;
    const current = ports.capturePresentation(window);
    const unchanged = captureReaderSelection(window, selection);
    const text = normalizeAnnotationText(readerSelectionText(window, selection));
    if (!text) return null;
    const computed = computeSelectionPosition(window, selection);
    if (!scope.isCurrent() || !current() || !unchanged()) return null;
    return Object.freeze({
      text,
      itemID: ports.reader.itemID ?? null,
      pageLabel: computed?.pageLabel ?? null,
      position: computed?.position ?? null,
    });
  };
  const actions = new ReaderSelectionActions({
    isCurrent,
    captureView: ports.captureView,
    capturePresentation: ports.capturePresentation,
    language: ports.language,
    actions: (snapshot, window, queryCurrent) => {
      if (!queryCurrent()) return [];
      const language = ports.language();
      const result: ReaderSelectionActionDefinition[] = [];
      result.push(...ports.contributedActions(window, language));
      if (!queryCurrent()) return [];
      result.push(...ports.registeredActions(snapshot, queryCurrent));
      return queryCurrent() ? result : [];
    },
    themeRoot: ports.themeRoot,
    copyText: ports.copyText,
    showStatus,
    debug: ports.debug,
  });
  scope.add(() => actions.dispose());
  const consume = (window: PdfWindow, action: 'exit' | 'copy' | 'search') => {
    const presentation = ports.capturePresentation(window);
    const view = ports.captureView(window);
    const selection = window.getSelection();
    const unchanged = selection && captureReaderSelection(window, selection);
    const live = () => scope.isCurrent() && view() && (!unchanged || unchanged());
    const current = () => presentation() && live();
    const leave = () => {
      ports.setMode('normal');
      if (live()) selection?.removeAllRanges();
    };
    if (action !== 'search') {
      if (action === 'copy' && selection && !selection.isCollapsed) {
        // PDF layout whitespace is not semantic; unlike annotation/search, preserve compatibility forms.
        const text = readerSelectionText(window, selection)
          .normalize('NFC')
          .replace(/\s+/gu, ' ')
          .trim();
        if (!current() || !ports.copyText(text, current)) return;
      }
      if (!current()) return;
      leave();
      if (action === 'copy' && view() && isCurrent(window)) window.focus();
      return;
    }
    if (!selection || selection.isCollapsed) return;
    const text = normalizeAnnotationText(readerSelectionText(window, selection));
    if (!text || !current()) return;
    cancelFind();
    const request: FindRequest = { window };
    pendingFind = request;
    try {
      const search = prepareReaderSelectionSearch(ports.reader, window);
      if (pendingFind !== request) return search?.dispose();
      if (!search) return cancelFind();
      request.dispose = search.dispose;
      if (!current()) return cancelFind();
      leave();
      if (pendingFind !== request) return;
      if (!isCurrent(window) || !view()) return cancelFind();
      request.timer = setTimeout(() => {
        if (pendingFind !== request) return;
        pendingFind = null;
        try {
          if (isCurrent(window) && view()) search.write(text);
        } finally {
          search.dispose();
        }
      }, 200);
    } catch (error) {
      if (pendingFind === request) cancelFind();
      throw error;
    }
  };
  const commands: Record<ReaderSelectionAction, (window: PdfWindow) => void> = {
    enterVisual: (window) => {
      if (ports.enabled()) range.enter(window);
    },
    flashText: (window) => flash.open(window, 'visual-end'),
    openSelectionActions: (window) => {
      const snapshot = context();
      if (!snapshot) return showStatus(t('reader.selection.none', ports.language()), 1500);
      ports.noteOwner();
      actions.open(window, snapshot);
    },
    exitMode: (window) => consume(window, 'exit'),
    copySelection: (window) => consume(window, 'copy'),
    searchSelection: (window) => consume(window, 'search'),
    extendDown: (window) => range.extendByLine(window, 1),
    extendUp: (window) => range.extendByLine(window, -1),
    extendTokenDown: (window) => range.extendByTokenLine(window, 1),
    extendTokenUp: (window) => range.extendByTokenLine(window, -1),
    extendTokenBackward: (window) => range.extendByToken(window, -1),
    extendTokenForward: (window) => range.extendByToken(window, 1),
    extendLeft: (window) => range.modify(window, 'backward', 'character'),
    extendRight: (window) => range.modify(window, 'forward', 'character'),
    extendWordForward: (window) => range.modify(window, 'forward', 'word'),
    extendWordBackward: (window) => range.modify(window, 'backward', 'word'),
    extendSentenceForward: (window) => extendStructure(window, 'forward', 'sentence'),
    extendSentenceBackward: (window) => extendStructure(window, 'backward', 'sentence'),
    extendParagraphForward: (window) => extendStructure(window, 'forward', 'paragraph'),
    extendParagraphBackward: (window) => extendStructure(window, 'backward', 'paragraph'),
    extendLineStart: (window) => range.extendLineBoundary(window, false),
    extendLineEnd: (window) => range.extendLineBoundary(window, true),
    swapVisualEnds: (window) => range.swapEnds(window),
  };
  const execute = scope.guard((action: ReaderSelectionAction, window: PdfWindow) => {
    if (
      !readerSelectionIsFiltered(window) ||
      !['copySelection', 'searchSelection', 'openSelectionActions'].includes(action)
    ) {
      commands[action](window);
      return;
    }
    const current = ports.capturePresentation(window);
    void validateReaderSelection(window)
      .then((valid) => {
        if (!scope.isCurrent() || !current()) return;
        if (valid && isCurrent(window)) commands[action](window);
        else showStatus(t('bodySelection.changed', ports.language()));
      })
      .catch((error: unknown) =>
        ports.debug(`Reader selection source check failed: ${String(error)}`),
      );
  });
  return {
    flash,
    range,
    actions,
    isCurrent: scope.isCurrent,
    context,
    refreshLayout: (window) => {
      if (isCurrent(window)) body.refreshLayout(window);
    },
    releaseView: (window) => {
      const failure = new CleanupFailure();
      if (pendingFind?.window === window) failure.run(cancelFind);
      failure.run(() => range.releaseView(window));
      failure.run(() => body.releaseView(window));
      failure.rethrow();
    },
    executeAction: (action, window) => {
      const normal = isContextAction('reader-normal', action);
      if (!isCurrent(window) || ports.mode() !== (normal ? 'normal' : 'visual')) return false;
      return execute(action, window);
    },
  };
}
