import type { ModuleHost } from '../../core/module-host';
import type { ReaderSelectionActionDefinition, ReaderSelectionContext } from '../../core/contracts';
import { CleanupFailure } from '../../core/cleanup';
import type { KeyGuideLanguage } from '../../core/key-guide';
import type { PdfWindow, ReaderMode, ReaderRuntime } from '../../reader/types';
import {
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
import { selectionClipboardText } from './selection-text';
import {
  READER_SELECTION_NORMAL_ACTIONS,
  READER_SELECTION_SELECT_ACTIONS,
  unhandledAction,
} from '../../core/actions';
import type { ReaderSelectionAction } from './actions';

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
  readonly copyText: (text: string) => void;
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

function selectionText(value: string): string {
  return value.normalize('NFKC').replace(/\n/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** Owns selection-domain state; the Surface still owns modes, exact views and input admission. */
export function createReaderSelectionModule(
  host: ModuleHost,
  ports: ReaderSelectionModulePorts,
): ReaderSelectionModule {
  return host.activate('reader-selection', (scope) => {
    const isCurrent = (window: PdfWindow): boolean =>
      scope.isCurrent() && ports.isViewCurrent(window);
    const showStatus = (message: string, duration?: number): void => {
      if (scope.isCurrent()) ports.showStatus(message, duration);
    };
    // A Reader owns only its latest Find request, including across split changes.
    type FindRequest = {
      window: PdfWindow;
      timer?: ReturnType<typeof setTimeout>;
      dispose(): void;
    };
    let pendingFind: FindRequest | null = null;
    const cancelFind = (): void => {
      const search = pendingFind;
      if (!search) return;
      pendingFind = null;
      clearTimeout(search.timer);
      search.dispose();
    };
    scope.add(cancelFind);
    scope.add(ports.clearOwner);
    const body = new ReaderBodySelection({
      layout: ports.layout,
      isCurrent: () => scope.isCurrent(),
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
      const text = selectionText(readerSelectionText(window, selection));
      if (!text) return null;
      const computed = computeSelectionPosition(window, selection);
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
    const run = (action: ReaderSelectionAction, window: PdfWindow): void => {
      if (!isCurrent(window)) return;
      switch (action) {
        case 'enterVisual':
          if (ports.enabled()) range.enter(window);
          return;
        case 'flashText':
          flash.open(window, 'visual-end');
          return;
        case 'openSelectionActions': {
          const snapshot = context();
          if (!snapshot) {
            showStatus(t('reader.selection.none', ports.language()), 1500);
            return;
          }
          ports.noteOwner();
          actions.open(window, snapshot);
          return;
        }
        case 'exitMode':
          ports.setMode('normal');
          window.getSelection()?.removeAllRanges();
          return;
        case 'extendDown':
          range.extendByLine(window, 1);
          return;
        case 'extendTokenDown':
          range.extendByTokenLine(window, 1);
          return;
        case 'extendTokenUp':
          range.extendByTokenLine(window, -1);
          return;
        case 'extendTokenBackward':
          range.extendByToken(window, -1);
          return;
        case 'extendTokenForward':
          range.extendByToken(window, 1);
          return;
        case 'extendUp':
          range.extendByLine(window, -1);
          return;
        case 'extendLeft':
          range.modify(window, 'backward', 'character');
          return;
        case 'extendRight':
          range.modify(window, 'forward', 'character');
          return;
        case 'extendWordForward':
          range.modify(window, 'forward', 'word');
          return;
        case 'extendWordBackward':
          range.modify(window, 'backward', 'word');
          return;
        case 'extendSentenceForward':
          extendStructure(window, 'forward', 'sentence');
          return;
        case 'extendSentenceBackward':
          extendStructure(window, 'backward', 'sentence');
          return;
        case 'extendParagraphForward':
          extendStructure(window, 'forward', 'paragraph');
          return;
        case 'extendParagraphBackward':
          extendStructure(window, 'backward', 'paragraph');
          return;
        case 'extendLineStart':
          range.extendLineBoundary(window, false);
          return;
        case 'extendLineEnd':
          range.extendLineBoundary(window, true);
          return;
        case 'swapVisualEnds':
          range.swapEnds(window);
          return;
        case 'copySelection': {
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed)
            ports.copyText(selectionClipboardText(readerSelectionText(window, selection)));
          if (!isCurrent(window)) return;
          ports.setMode('normal');
          selection?.removeAllRanges();
          if (isCurrent(window)) window.focus();
          return;
        }
        case 'searchSelection': {
          const selection = window.getSelection();
          if (!selection || selection.isCollapsed) return;
          const text = selectionText(readerSelectionText(window, selection));
          if (!text) return;
          cancelFind();
          const viewCurrent = ports.captureView(window);
          const search = prepareReaderSelectionSearch(ports.reader, window);
          if (!search) return;
          const request: FindRequest = { window, dispose: search.dispose };
          pendingFind = request;
          try {
            ports.setMode('normal');
            selection.removeAllRanges();
            if (pendingFind !== request) return;
            if (!isCurrent(window) || !viewCurrent()) return cancelFind();
            request.timer = setTimeout(() => {
              if (pendingFind !== request) return;
              pendingFind = null;
              try {
                if (isCurrent(window) && viewCurrent()) search.write(text);
              } finally {
                search.dispose();
              }
            }, 200);
          } catch (error) {
            if (pendingFind === request) cancelFind();
            throw error;
          }
          return;
        }
        default:
          return unhandledAction(action);
      }
    };
    const execute = scope.bindGroup(
      [
        ['reader-normal', READER_SELECTION_NORMAL_ACTIONS],
        ['reader-select', READER_SELECTION_SELECT_ACTIONS],
      ],
      (action, window: PdfWindow) => {
        if (
          !readerSelectionIsFiltered(window) ||
          !['copySelection', 'searchSelection', 'openSelectionActions'].includes(action)
        ) {
          run(action, window);
          return;
        }
        const current = ports.capturePresentation(window);
        void validateReaderSelection(window)
          .then((valid) => {
            if (!scope.isCurrent() || !current()) return;
            if (valid) run(action, window);
            else showStatus(t('bodySelection.changed', ports.language()));
          })
          .catch((error: unknown) =>
            ports.debug(`Reader selection source check failed: ${String(error)}`),
          );
      },
    );
    return {
      flash,
      range,
      actions,
      isCurrent: () => scope.isCurrent(),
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
        const normal = (
          READER_SELECTION_NORMAL_ACTIONS as readonly ReaderSelectionAction[]
        ).includes(action);
        if (!isCurrent(window) || ports.mode() !== (normal ? 'normal' : 'visual')) return false;
        return execute(action, window);
      },
    };
  });
}
