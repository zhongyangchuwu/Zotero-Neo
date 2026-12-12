import type { ModuleScope } from '../../core/module-host';
import type { ReaderSelectionActionDefinition } from '../../core/contracts';
import { ACTION_LABELS } from '../../input/action-labels';
import type { KeyGuideLanguage } from '../../core/key-guide';
import { t } from '../../i18n';
import { batchStatus } from '../../i18n/batch-result';
import {
  captureReaderSelection,
  normalizeAnnotationText,
  computeSelectionPosition,
  filteredReaderPdfSelection,
  readerAnnotationCommentFocus,
  readerAnnotationSource,
  readerOwnerWindow,
  readerReadingMode,
  readerSelectionIsFiltered,
  readerSelectionText,
  selectedAnnotationIDs,
  setAnnotationColorFilter,
  validateReaderSelection,
} from '../../toolkit';
import {
  COLORS,
  type AnnotationColor,
  type PdfWindow,
  type ReaderRuntime,
} from '../../reader/types';
import type { AnnotationSelectionParams, ReaderTimer, TutorSave } from '../../toolkit/reader';
import type { ReaderAction } from '../../core/actions';
type ReaderAnnotationAction = ReaderAction<'reader-annotations'>;

export interface ReaderAnnotationsModulePorts {
  readonly reader: ReaderRuntime;
  readonly target:
    | { readonly save: TutorSave; readonly selectionParams?: never }
    | {
        readonly save?: never;
        readonly selectionParams: (window: PdfWindow) => AnnotationSelectionParams | null;
      };
  readonly capturePresentation: (window: PdfWindow) => () => boolean;
  readonly captureView: (window: PdfWindow) => () => boolean;
  readonly selectedAnnotationKey: () => string | null;
  readonly rememberAnnotation: (key: string) => void;
  readonly clearAnnotation: (key?: string) => void;
  readonly clearNativeSelection: () => void;
  readonly setModeNormal: () => void;
  readonly defaultHighlightColor: () => AnnotationColor;
  readonly language: () => KeyGuideLanguage;
  readonly copyText: (text: string) => void;
  readonly beginSelectionAction: (closePanel?: boolean) => void;
  readonly showStatus: (message: string, duration?: number) => void;
  readonly debug: (message: string) => void;
}

export interface ReaderAnnotationsModule {
  filterColor(): AnnotationColor | null;
  executeAction(action: ReaderAnnotationAction, window: PdfWindow): boolean;
  highlight(
    window: PdfWindow,
    color: AnnotationColor,
    focusComment?: boolean,
    annotationType?: 'highlight' | 'underline',
  ): Promise<void>;
  recolor(window: PdfWindow, color: AnnotationColor): Promise<void>;
  openComment(window: PdfWindow): boolean;
  cancelCommentFocus(window?: PdfWindow): void;
  ownsPendingSelection(window: PdfWindow): boolean;
  selectionActions(
    window: PdfWindow,
    language: KeyGuideLanguage,
  ): readonly ReaderSelectionActionDefinition[];
}

/** Owns annotation operations; the Surface owns target and view identity. */
export function createReaderAnnotationsModule(
  scope: ModuleScope,
  ports: ReaderAnnotationsModulePorts,
): ReaderAnnotationsModule {
  let filter: AnnotationColor | null = null;
  const { target } = ports;
  let commentFocus: { window: PdfWindow; timer?: ReaderTimer } | null = null;
  const cancelCommentFocus = (window?: PdfWindow): void => {
    if (!commentFocus || (window && window !== commentFocus.window)) return;
    clearTimeout(commentFocus.timer);
    commentFocus = null;
  };
  scope.add(cancelCommentFocus);
  const captureView = (window: PdfWindow): (() => boolean) => {
    const current = ports.captureView(window);
    return () => scope.isCurrent() && current();
  };
  const capturePresentation = (window: PdfWindow): (() => boolean) => {
    const current = ports.capturePresentation(window);
    return () => scope.isCurrent() && current();
  };
  const statusText = (key: string, duration: number): void =>
    ports.showStatus(t(key, ports.language()), duration);
  const requestCommentFocus = (
    window: PdfWindow,
    key: string,
    current = captureView(window),
  ): void => {
    cancelCommentFocus();
    if (!current()) return;
    const request: NonNullable<typeof commentFocus> = { window };
    commentFocus = request;
    const ownsFocus = (): boolean => commentFocus === request && current();
    const finish = (status?: string): void => {
      if (commentFocus !== request) return;
      cancelCommentFocus();
      if (status && current()) statusText(status, 2000);
    };
    const deadline = Date.now() + 2000;
    try {
      const attempt = readerAnnotationCommentFocus(ports.reader, window, key);
      if (!attempt) {
        finish('comment.unavailable');
        return;
      }
      const check = (): void => {
        try {
          if (!ownsFocus()) return finish();
          if (Date.now() >= deadline) return finish('comment.unavailable');
          const result = attempt();
          if (!ownsFocus() || result === 'cancelled') return finish();
          if (result === 'readOnly') return finish('comment.readOnly');
          if (result === 'unavailable') return finish('comment.unavailable');
          if (result === 'pending') {
            request.timer = setTimeout(check, 25);
            return;
          }
          // Retire before focus: focus/blur events synchronously hand input to Zotero.
          finish();
          try {
            result.focus();
          } catch (error) {
            ports.debug(`focus native Reader comment failed: ${String(error)}`);
          }
          if (result.ownerDocument.activeElement !== result && current())
            statusText('comment.unavailable', 2000);
        } catch (error) {
          ports.debug(`focus native Reader comment failed: ${String(error)}`);
          if (commentFocus === request) finish('comment.unavailable');
        }
      };
      check();
    } catch (error) {
      ports.debug(`resolve native Reader comment failed: ${String(error)}`);
      finish('comment.unavailable');
    }
  };
  let pendingSelection: ((candidate: PdfWindow) => boolean) | null = null;
  const highlight = async (
    window: PdfWindow,
    color: AnnotationColor,
    focusComment = false,
    annotationType: 'highlight' | 'underline' = 'highlight',
  ): Promise<void> => {
    const current = capturePresentation(window);
    if (!current()) return;
    const focusCurrent = focusComment ? captureView(window) : null;
    const params = target.selectionParams?.(window);
    const selection = window.getSelection();
    const hasDomSelection = selection && !selection.isCollapsed;
    const unchanged = selection && captureReaderSelection(window, selection);
    const present = () => current() && (!unchanged || unchanged());
    const owns = hasDomSelection
      ? (candidate: PdfWindow) => candidate === window && present()
      : null;
    let key: string | undefined;
    let native = false;
    try {
      const source = target.save ? null : readerAnnotationSource(ports.reader);
      if (!target.save && !source) {
        if (present()) statusText('reader.annotation.noAttachment', 2000);
        return;
      }
      const filtered = readerSelectionIsFiltered(window);
      const split = hasDomSelection && filtered && !readerReadingMode(window);
      const parts = split ? filteredReaderPdfSelection(window, selection) : null;
      const computed =
        hasDomSelection && !split ? computeSelectionPosition(window, selection) : null;
      if (!present()) return;
      if (hasDomSelection && (split ? !parts?.length : !computed?.position)) {
        statusText(
          computed?.failure === 'unsupported-page-span'
            ? 'reader.annotation.unsupportedSpan'
            : 'reader.annotation.invalidGeometry',
          2000,
        );
        return;
      }
      const text =
        hasDomSelection && !parts
          ? normalizeAnnotationText(readerSelectionText(window, selection))
          : '';
      const original = !filtered && params?.annotation;
      const useNative =
        original && (!hasDomSelection || normalizeAnnotationText(original.text ?? '') === text);
      native = !!useNative;
      const ranges = parts ?? (useNative ? [original] : computed ? [{ ...computed, text }] : null);
      if (!ranges) {
        statusText('reader.selection.none', 1500);
        return;
      }
      const drafts = ranges.map(({ text = '', position, sortIndex, pageLabel }) => ({
        type: annotationType,
        color,
        text: normalizeAnnotationText(text),
        position,
        sortIndex,
        pageLabel,
      }));
      if (!present()) return;
      pendingSelection = owns;
      if (filtered) {
        const valid = await validateReaderSelection(window);
        if (!present()) return;
        if (!valid) return statusText('bodySelection.changed', 2000);
      }
      if (target.save) {
        for (const draft of drafts) {
          if (!present()) return;
          const saved = target.save(draft);
          key ??= saved;
        }
      } else key = await source!.create(drafts);
    } catch (error) {
      ports.debug(`create Reader annotation failed: ${String(error)}`);
      if (present()) statusText('reader.annotation.createFailed', 4000);
      return;
    } finally {
      if (pendingSelection === owns) pendingSelection = null;
    }
    if (!key || !present()) return;
    ports.clearNativeSelection();
    ports.rememberAnnotation(key);
    if (!native) {
      selection?.removeAllRanges();
      if (!focusComment) ports.setModeNormal();
    }
    statusText('reader.annotation.created', 1200);
    if (focusCurrent && focusCurrent() && current()) {
      ports.setModeNormal();
      requestCommentFocus(window, key, focusCurrent);
    }
  };
  const deleteAnnotation = async (window: PdfWindow): Promise<void> => {
    if (ports.target.save) return;
    const current = capturePresentation(window);
    const attached = captureView(window);
    if (!current()) return;
    const language = ports.language();
    const summary = t('target.readerAnnotation', language);
    const notice = (prefix: string, key: string, duration = 2000) => {
      if (current())
        ports.showStatus(prefix + t(key, language).replace('{target}', summary), duration);
    };
    try {
      const key = ports.selectedAnnotationKey();
      const source = readerAnnotationSource(ports.reader);
      const item = key && source?.get(key);
      if (!item || !source) return statusText('reader.annotation.selectFirst', 2000);
      const owner = readerOwnerWindow(ports.reader);
      if (!owner) return notice('✗ ', 'status.readerAnnotationDeleteUnconfirmable');
      const prompt = t('confirm.readerAnnotationDelete', language).replace('{target}', summary);
      if (!owner.confirm(prompt)) return notice('→ ', 'status.destructiveCancelled');
      const confirmed = () =>
        current() &&
        readerOwnerWindow(ports.reader) === owner &&
        ports.selectedAnnotationKey() === key;
      if (!current()) return;
      const retire = await source.erase(key, item, confirmed);
      if (!retire) return notice('✗ ', 'status.readerAnnotationDeleteFailed');
      // Confirmation may deliver blur after erase has begun. It retires feedback,
      // not the exact view's responsibility to forget the committed deletion.
      if (!attached()) return;
      ports.clearAnnotation(key);
      try {
        retire();
      } catch (error) {
        ports.debug(`clear deleted Reader annotation selection failed: ${String(error)}`);
      }
      notice('✓ ', 'status.readerAnnotationDeleteComplete', 1500);
    } catch (error) {
      ports.debug(`delete Reader annotation failed: ${String(error)}`);
      notice('✗ ', 'status.readerAnnotationDeleteFailed');
    }
  };
  const batch = async (
    window: PdfWindow,
    action: 'text' | 'comment' | AnnotationColor,
  ): Promise<void> => {
    const current = capturePresentation(window);
    if (target.save || !current()) return;
    const copy = action === 'text' || action === 'comment';
    const result = { done: 0, unchanged: 0, unavailable: 0, failed: 0, missingData: 0 };
    const parts: string[] = [];
    const writes: (() => Promise<boolean>)[] = [];
    try {
      const source = readerAnnotationSource(ports.reader);
      const selected = selectedAnnotationIDs(ports.reader);
      const keys = new Set<string>();
      const add = (key: unknown) => {
        if (typeof key === 'string' && key) keys.add(key);
        else result.unavailable++;
      };
      if (selected.length) {
        for (let i = 0; i < selected.length; i++) add(selected[i]);
      } else {
        const key = ports.selectedAnnotationKey();
        if (key) add(key);
      }
      // Capture all records and old colors before awaiting the first write. The next
      // key may disappear, move or receive a competing edit while the host is busy.
      for (const key of keys) {
        try {
          const item = source?.get(key);
          if (!item || !source) result.unavailable++;
          else if (copy) {
            const field = action === 'comment' ? item.annotationComment : item.annotationText;
            const text = normalizeAnnotationText(field ?? '');
            if (text) parts.push(text);
            else result.missingData++;
          } else {
            const previous = item.annotationColor ?? '';
            if (previous === action) result.unchanged++;
            else writes.push(() => source.recolor(key, item, previous, action, current));
          }
        } catch (error) {
          result.failed++;
          ports.debug(`read Reader annotation failed: ${String(error)}`);
        }
      }
      if (parts.length && current()) {
        ports.copyText(parts.join('\n\n'));
        result.done = parts.length;
      }
      for (const write of writes) {
        if (!current()) return;
        try {
          if (await write()) result.done++;
          else result.unavailable++;
        } catch (error) {
          result.failed++;
          ports.debug(`recolor Reader annotation failed: ${String(error)}`);
        }
      }
    } catch (error) {
      result.failed += parts.length || 1;
      ports.debug(`Reader annotation batch failed: ${String(error)}`);
    }
    if (current())
      ports.showStatus(
        batchStatus(
          copy ? 'readerAnnotationCopy' : 'readerAnnotationRecolor',
          result,
          ports.language(),
        ),
        1500,
      );
  };
  const recolor = (window: PdfWindow, color: AnnotationColor) => batch(window, color);
  const openComment = (window: PdfWindow): boolean => {
    let key: string | undefined;
    try {
      key = selectedAnnotationIDs(ports.reader)[0];
    } catch (error) {
      ports.debug(`read native Reader annotation selection failed: ${String(error)}`);
      statusText('comment.unavailable', 2000);
      return true;
    }
    if (!key) return false;
    requestCommentFocus(window, key);
    return true;
  };
  const byColor =
    (run: (window: PdfWindow, color: AnnotationColor) => void, color: AnnotationColor) =>
    (window: PdfWindow) =>
      run(window, color);
  const applyFilter = (color: AnnotationColor | null) => () => {
    if (!setAnnotationColorFilter(ports.reader, color ? [color] : []))
      return statusText('reader.annotation.filterUnavailable', 2000);
    filter = color;
    statusText(color ? 'reader.annotation.filterSet' : 'reader.annotation.filterCleared', 1200);
  };
  const commands: Record<ReaderAnnotationAction, (window: PdfWindow) => void> = {
    editAnnotation: (window) => {
      if (!openComment(window)) statusText('reader.annotation.selectFirst', 2000);
    },
    deleteAnnotation,
    yankAnnotation: (window) => batch(window, 'text'),
    yankAnnotationComment: (window) => batch(window, 'comment'),
    underlineSelection: (window) =>
      highlight(window, ports.defaultHighlightColor(), false, 'underline'),
    addNote: (window) => highlight(window, ports.defaultHighlightColor(), true),
    highlightYellow: byColor(highlight, COLORS.yellow),
    highlightRed: byColor(highlight, COLORS.red),
    highlightGreen: byColor(highlight, COLORS.green),
    highlightBlue: byColor(highlight, COLORS.blue),
    highlightPurple: byColor(highlight, COLORS.purple),
    recolorYellow: byColor(recolor, COLORS.yellow),
    recolorRed: byColor(recolor, COLORS.red),
    recolorGreen: byColor(recolor, COLORS.green),
    recolorPurple: byColor(recolor, COLORS.purple),
    filterYellow: applyFilter(COLORS.yellow),
    filterRed: applyFilter(COLORS.red),
    filterGreen: applyFilter(COLORS.green),
    filterBlue: applyFilter(COLORS.blue),
    filterPurple: applyFilter(COLORS.purple),
    filterClear: applyFilter(null),
  };
  const execute = scope.guard((action: ReaderAnnotationAction, window: PdfWindow) => {
    if (capturePresentation(window)()) commands[action](window);
  });
  return {
    filterColor: () => filter,
    executeAction: execute,
    highlight,
    recolor,
    openComment,
    cancelCommentFocus,
    ownsPendingSelection: (window) => pendingSelection?.(window) ?? false,
    selectionActions: (window, language) => [
      {
        id: 'neo.underline',
        label: ACTION_LABELS.underlineSelection[language],
        run: () => {
          ports.beginSelectionAction();
          commands.underlineSelection(window);
        },
      },
      {
        id: 'neo.add-note',
        label: t('reader.selection.actions.highlightAndComment', language),
        run: () => {
          ports.beginSelectionAction(true);
          commands.addNote(window);
        },
      },
      {
        id: 'neo.highlight',
        label: t('reader.selection.actions.highlight', language),
        run: () => {
          ports.beginSelectionAction();
          void highlight(window, ports.defaultHighlightColor());
        },
      },
    ],
  };
}
