import { readerWindow } from '../../toolkit/reader';
import {
  ReaderSidebarDecoration,
  readerSidebarState,
  readerPageLabels,
  setReaderSidebar,
  closeReaderSidebar,
  readerSidebarPaneForTarget,
  readerSidebarTargetHidden,
  readerOutlineContainer,
  readerSidebarFocusTarget,
  dispatchReaderSidebarKey,
  readerOutlineMutation,
  type ReaderOutlineDecoration,
} from '../../toolkit/reader';
import { CleanupFailure } from '../../core/cleanup';
import { t } from '../../i18n';
import type { BindingSnapshot, BindingContext } from '../../core/binding-types';
import type { ActionId } from '../../core/actions';
import { compositionOwnsKey } from '../../input/composition';
import {
  READER_OUTLINE_ACTIONS,
  READER_MARKS_ACTIONS,
  READER_ANNOTATIONS_ACTIONS,
  READER_THUMBNAILS_ACTIONS,
} from '../../reader/action-capabilities';
import { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { keyString } from '../../input/keys';
import { nativeTokenReservation } from '../../input/shortcut-catalog';
import { cloneInto, isDeadObject } from '../../platform/cross-compartment';
import { asElement, isEditableElement } from '../../platform/dom';
import type { ReaderMarks } from './marks';
import { outlineEntryKind } from './outline-presentation';
import type { ReaderCaptionTarget, ReaderCaptionTargets } from './caption-targets';
import { mountNativeReactView } from '../../platform/native-ui';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { ReaderSidebarCommand, ReaderSidebarViewModel } from './react-model';
import type { PdfWindow, ReaderRuntime } from '../../reader/types';
import type { ReaderNativeOutlineEntry, ReaderTimer } from '../../toolkit/reader';

interface NativeSidebarWindow extends Window {
  readonly MutationObserver?: typeof MutationObserver;
  readonly KeyboardEvent: typeof KeyboardEvent;
}

export interface ReaderNativeSidebarHost {
  readonly isCurrent: () => boolean;
  readonly reader: ReaderRuntime;
  readonly marks: ReaderMarks | null;
  readonly captions: ReaderCaptionTargets;
  readonly onCaptionTarget: (target: ReaderCaptionTarget, pdfWindow: PdfWindow) => void;
  readonly onAnnotation: (key: string | null) => void;
  readonly bindAction: (
    context: BindingContext,
    action: ActionId,
    run: (event: KeyboardEvent | null) => boolean,
  ) => (event: KeyboardEvent | null) => boolean;
  readonly bindings: () => BindingSnapshot;
  readonly language: () => string;
  readonly activePdfWindow: () => PdfWindow | null;
  readonly onDocumentAction: (
    action: 'prevHeading' | 'nextHeading',
    pdfWindow: PdfWindow,
  ) => boolean;
  readonly onInput: () => void;
  readonly schedule: (delay: number, task: () => void) => ReaderTimer;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly clearTimer: (timer: ReaderTimer | null) => void;
  readonly log: (message: string) => void;
}

type OutlineBadgeKind = 'figure' | 'table' | 'section' | 'subsection';

const OUTLINE_ICON: Readonly<Record<OutlineBadgeKind, string>> = {
  figure: '▧',
  table: '▤',
  section: '§',
  subsection: '↳',
};

type SidebarPane = 'outline' | 'marks' | 'annotations' | 'thumbnails';

/** Owns one reversible native-sidebar enhancement, never the host's sidebar or annotation state. */
export class ReaderNativeSidebar {
  readonly #host: ReaderNativeSidebarHost;
  #document: Document | null = null;
  #observer: MutationObserver | null = null;
  readonly #decoration = new ReaderSidebarDecoration();
  #marksRoot: HTMLElement | null = null;
  #captionsRoot: HTMLElement | null = null;
  #marksThemeCleanup: (() => void) | null = null;
  #captionsThemeCleanup: (() => void) | null = null;
  #marksView: NativeReactView<ReaderSidebarViewModel> | null = null;
  #captionsView: NativeReactView<ReaderSidebarViewModel> | null = null;
  #captionEntries: readonly ReaderCaptionTarget[] | null = null;
  #captionState = '';
  #captionLanguage = '';
  #marksSignature = '';
  #pageLabels: readonly string[] | undefined;
  #language = '';
  #focusRequest: SidebarPane | null = null;
  readonly #local: LocalBindingRuntime;
  readonly #invokers = new Map<
    BindingContext,
    Map<ActionId, (event: KeyboardEvent | null) => boolean>
  >();
  readonly #localTimers = new Map<number, ReaderTimer>();
  #nextTimer = 0;
  #localContext: BindingContext | null = null;
  #observedOpen: boolean | undefined;
  #observedView: 'outline' | 'annotations' | 'thumbnails' | undefined;
  readonly #focusableFallbacks = new Set<HTMLElement>();
  readonly #onFocus = (): void => {
    if (!this.isCurrent()) return;
    this.deactivate();
    this.#host.onInput();
  };
  readonly #onPointer = (): void => {
    if (!this.isCurrent()) return;
    this.deactivate();
    this.#host.onInput();
  };
  #dispatching = false;
  #disposed = false;

  constructor(host: ReaderNativeSidebarHost) {
    this.#host = host;
    const capabilities = [
      ['reader-outline', READER_OUTLINE_ACTIONS],
      ['reader-marks', READER_MARKS_ACTIONS],
      ['reader-annotations', READER_ANNOTATIONS_ACTIONS],
      ['reader-thumbnails', READER_THUMBNAILS_ACTIONS],
    ] as const;
    for (const [context, actions] of capabilities) {
      if (context === 'reader-marks' && !host.marks) continue;
      const invokers = new Map<ActionId, (event: KeyboardEvent | null) => boolean>();
      for (const action of actions) {
        invokers.set(
          action,
          host.bindAction(context, action, (event) => this.executeLocal(context, action, event)),
        );
      }
      this.#invokers.set(context, invokers);
    }
    this.#local = new LocalBindingRuntime({
      bindings: host.bindings,
      execute: (action, event) =>
        this.#localContext
          ? (this.#invokers.get(this.#localContext)?.get(action)?.(event) ?? false)
          : false,
      schedule: (callback, delay) => {
        const id = ++this.#nextTimer;
        this.#localTimers.set(
          id,
          host.schedule(delay, () => {
            this.#localTimers.delete(id);
            if (this.isCurrent()) callback();
          }),
        );
        return id;
      },
      clearTimer: (id) => {
        if (id === undefined) return;
        host.clearTimer(this.#localTimers.get(id) ?? null);
        this.#localTimers.delete(id);
      },
    });
  }

  private isCurrent(): boolean {
    return !this.#disposed && this.#host.isCurrent();
  }

  start(): void {
    if (!this.isCurrent() || this.#document) return;
    const window = readerWindow(this.#host.reader) as NativeSidebarWindow | undefined;
    if (!window || isDeadObject(window)) return;
    try {
      this.#document = window.document;
      window.document.addEventListener('focusin', this.#onFocus, true);
      window.document.addEventListener('pointerdown', this.#onPointer, true);
      if (window.MutationObserver && window.document.body) {
        this.#observer = new window.MutationObserver((records) => {
          if (!this.isCurrent()) return;
          if (
            this.#language !== this.#host.language() ||
            records.some((record) => readerOutlineMutation(record))
          )
            this.refresh();
          else if (this.#pageLabels !== readerPageLabels(this.#host.reader)) this.refreshMarks();
          this.refreshFocus();
        });
        this.#observer.observe(
          window.document.body,
          cloneInto(
            {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
              attributeFilter: ['class', 'aria-selected'],
            },
            window,
          ),
        );
      }
      this.refresh();
    } catch (error) {
      const failure = new CleanupFailure();
      failure.run(() => {
        throw error;
      });
      failure.run(() => this.dispose());
      failure.rethrow();
    }
  }

  toggle(group: 'outline' | 'marks', _pdfWindow: PdfWindow): void {
    if (!this.isCurrent() || (group === 'marks' && !this.#host.marks)) return;
    this.start();
    const state = readerSidebarState(this.#host.reader);
    if (!state) return;
    const marksFocused = !!this.#document?.activeElement?.closest('#zv-reader-marks');
    if (
      state?.sidebarOpen &&
      state.sidebarView === 'outline' &&
      (group === 'outline' || marksFocused)
    ) {
      this.close();
      return;
    }
    this.focus(group, _pdfWindow);
  }

  focus(group: SidebarPane, _pdfWindow: PdfWindow): void {
    if (!this.isCurrent() || (group === 'marks' && !this.#host.marks)) return;
    this.start();
    this.#local.deactivate();
    setReaderSidebar(this.#host.reader, group === 'marks' ? 'outline' : group);
    this.#focusRequest = group;
    this.refresh();
    this.refreshFocus();
  }

  /** Only configurable Neo aliases are consumed; genuine host keys and editors stay native. */
  handleKey(event: KeyboardEvent): void {
    const target = asElement(event.target);
    if (!this.isCurrent() || this.#dispatching || !target) return;
    this.#host.onInput();
    this.#focusRequest = null;
    if (isEditableElement(target) || compositionOwnsKey(event, false)) {
      this.#local.deactivate();
      return;
    }
    const context = this.contextForTarget(target);
    const key = keyString(event);
    if (!context || (key && nativeTokenReservation(context, key))) {
      this.#local.deactivate();
      return;
    }
    this.#localContext = context;
    if (this.#local.handle(event, context, key)) this.consume(event);
  }

  private contextForTarget(target: Element): BindingContext | null {
    const state = readerSidebarState(this.#host.reader);
    if (!state?.sidebarOpen || readerSidebarTargetHidden(target)) return null;
    if (state.sidebarView === 'outline') {
      if (target.closest('#zv-reader-marks')) return 'reader-marks';
      if (target.closest('#zv-reader-captions')) return 'reader-outline';
    }
    const pane = readerSidebarPaneForTarget(this.#host.reader, target);
    return pane ? `reader-${pane}` : null;
  }

  private executeLocal(
    registeredContext: BindingContext,
    action: ActionId,
    _event: KeyboardEvent | null,
  ): boolean {
    if (!this.isCurrent()) return false;
    const target = asElement(this.#document?.activeElement ?? null);
    const context = target && this.contextForTarget(target);
    if (!target || context !== registeredContext || isEditableElement(target)) return false;
    if (action === 'prevHeading' || action === 'nextHeading') {
      const pdfWindow = this.#host.activePdfWindow();
      if (!pdfWindow) return false;
      return this.#host.onDocumentAction(action, pdfWindow);
    }
    if (
      action === 'focusReaderOutline' ||
      action === 'focusReaderMarks' ||
      action === 'focusReaderAnnotations' ||
      action === 'focusReaderThumbnails'
    ) {
      const pdfWindow = this.#host.activePdfWindow();
      if (!pdfWindow) return false;
      this.focus(
        action === 'focusReaderOutline'
          ? 'outline'
          : action === 'focusReaderMarks'
            ? 'marks'
            : action === 'focusReaderAnnotations'
              ? 'annotations'
              : 'thumbnails',
        pdfWindow,
      );
      return true;
    }
    if (action === 'uiCancel') {
      this.close();
      return true;
    }
    const captions = target.closest('#zv-reader-captions');
    if (captions) {
      if (action === 'uiConfirm') {
        target.closest<HTMLElement>('button, summary')?.click();
        return true;
      }
      const details = target.closest<HTMLDetailsElement>('details');
      if (action === 'uiParent' || action === 'uiChild') {
        if (details) details.open = action === 'uiChild';
        return true;
      }
      if (action !== 'uiNext' && action !== 'uiPrevious') return false;
      const choices: HTMLElement[] = [];
      const elements = captions.querySelectorAll<HTMLElement>('summary, button');
      for (let index = 0; index < elements.length; index += 1) {
        const element = elements[index];
        let details = element.parentElement?.closest<HTMLDetailsElement>('details');
        let visible = true;
        while (details) {
          if (!details.open && details.querySelector('summary') !== element) {
            visible = false;
            break;
          }
          details = details.parentElement?.closest<HTMLDetailsElement>('details') ?? null;
        }
        if (visible) choices.push(element);
      }
      const index = choices.indexOf(target as HTMLElement);
      const next = Math.max(
        0,
        Math.min(choices.length - 1, index + (action === 'uiNext' ? 1 : -1)),
      );
      choices[next]?.focus();
      return true;
    }
    if (context !== 'reader-marks') {
      const outline = context === 'reader-outline';
      const key =
        action === 'uiNext'
          ? 'ArrowDown'
          : action === 'uiPrevious'
            ? 'ArrowUp'
            : outline && action === 'uiParent'
              ? 'ArrowLeft'
              : outline && action === 'uiChild'
                ? 'ArrowRight'
                : outline && action === 'uiConfirm'
                  ? 'Enter'
                  : null;
      if (!key) return false;
      this.dispatchNativeKey(target, key);
      return true;
    }
    const marks = target.closest('#zv-reader-marks');
    if (!marks) return false;
    const current = target.closest<HTMLButtonElement>('button[data-zv-mark]');
    if (action === 'uiConfirm') {
      const button = target.closest<HTMLButtonElement>('button');
      if (button) button.click();
      else if (target.tagName === 'SUMMARY') (target as HTMLElement).click();
      return true;
    }
    if (action === 'uiDelete') {
      if (current) this.deleteMark(current.dataset.zvMark ?? '');
      return true;
    }
    if (action === 'uiClear') {
      this.deleteMark(null);
      return true;
    }
    if (!['uiNext', 'uiPrevious', 'uiFirst', 'uiLast'].includes(action)) return false;
    const buttons = marks.querySelectorAll<HTMLButtonElement>('button[data-zv-mark]');
    let index = -1;
    for (let i = 0; i < buttons.length; i += 1)
      if (buttons[i] === current) {
        index = i;
        break;
      }
    const next =
      action === 'uiFirst'
        ? 0
        : action === 'uiLast'
          ? buttons.length - 1
          : Math.max(0, Math.min(buttons.length - 1, index + (action === 'uiNext' ? 1 : -1)));
    buttons.item(next)?.focus();
    return true;
  }

  /** Rebinds only Neo DOM/attributes after native React rerenders; never replaces native children. */
  refresh(): void {
    const document = this.#document;
    if (!this.isCurrent() || !document || isDeadObject(document)) return;
    const rows: ReaderOutlineDecoration[] = [];
    let renderedIndex = 0;
    const language = this.#host.language();
    const visit = (
      entries: readonly ReaderNativeOutlineEntry[],
      depth: number,
      parentOrdinal: string | null,
      rendered: boolean,
    ): void => {
      let headingIndex = 0;
      for (const entry of entries) {
        const count = entry.items?.length ?? 0;
        const kind = outlineEntryKind(entry.title, depth);
        const ordinal =
          kind === 'section' || kind === 'subsection'
            ? `${parentOrdinal ? `${parentOrdinal}.` : ''}${++headingIndex}`
            : null;
        const rowIndex = rendered ? renderedIndex++ : -1;
        if (rendered && (entry.matched !== false || entry.childMatched !== false)) {
          const label = kind ? t(`reader.sidebar.${kind}`, language) : '';
          rows.push({
            rowIndex,
            badge: kind
              ? {
                  kind,
                  label: ordinal ? `${label} ${ordinal}` : label,
                  text: ordinal ? `${OUTLINE_ICON[kind]} ${ordinal}` : OUTLINE_ICON[kind],
                }
              : null,
            count: count
              ? {
                  label: t('reader.sidebar.children', language).replace('{count}', String(count)),
                  text: String(count),
                }
              : null,
          });
        }
        if (entry.items)
          visit(entry.items, depth + 1, ordinal ?? parentOrdinal, rendered && !!entry.expanded);
      }
    };
    visit(readerSidebarState(this.#host.reader)?.outline ?? [], 0, null, true);
    const wrapper = this.#decoration.update(document, rows);
    if (!wrapper) {
      const failure = new CleanupFailure();
      failure.run(() => this.#releaseSection('captions'));
      failure.run(() => this.#releaseSection('marks'));
      failure.rethrow();
      return;
    }
    this.refreshCaptions();
    if (this.#host.marks && (!this.#marksRoot || this.#marksRoot.parentElement !== wrapper)) {
      this.#releaseSection('marks');
      const root = document.createElement('section');
      this.#marksRoot = root;
      root.id = 'zv-reader-marks';
      root.className = 'neo-appearance neo-sidebar';
      root.setAttribute('role', 'group');
      root.dataset.tabstop = '1';
      root.tabIndex = -1;
      wrapper.appendChild(root);
      this.#marksThemeCleanup = this.#host.themeRoot(root);
      this.#marksSignature = '';
      this.refreshMarks();
    }
    if (
      this.#pageLabels !== readerPageLabels(this.#host.reader) ||
      this.#language !== this.#host.language()
    )
      this.refreshMarks();
    this.#language = this.#host.language();
    this.refreshFocus();
  }

  /** Render session results without starting extraction when the sidebar opens. */
  refreshCaptions(): void {
    const document = this.#document;
    if (!this.isCurrent() || !document || isDeadObject(document)) return;
    const wrapper = readerOutlineContainer(document);
    if (!wrapper) {
      this.#releaseSection('captions');
      return;
    }
    if (!this.#captionsRoot || this.#captionsRoot.parentElement !== wrapper) {
      this.#releaseSection('captions');
      const root = document.createElement('section');
      this.#captionsRoot = root;
      root.id = 'zv-reader-captions';
      root.className = 'neo-appearance neo-sidebar';
      root.setAttribute('role', 'group');
      wrapper.insertBefore(
        root,
        this.#marksRoot?.parentElement === wrapper ? this.#marksRoot : null,
      );
      this.#captionsThemeCleanup = this.#host.themeRoot(root);
      this.#captionEntries = null;
    }
    const root = this.#captionsRoot;
    const entries = this.#host.captions.entries;
    const state = this.#host.captions.state;
    const language = this.#host.language();
    if (
      this.#captionEntries === entries &&
      this.#captionState === state &&
      this.#captionLanguage === language
    )
      return;
    const open = root.querySelector<HTMLDetailsElement>('details')?.open ?? false;
    const active = asElement(document.activeElement);
    const focusOwned = !!active && root.contains(active);
    const focusedIndex = active?.closest<HTMLElement>('button[data-zv-caption]')?.dataset.zvCaption;
    const focusedKind = active?.closest<HTMLElement>('details[data-zv-caption-kind]')?.dataset
      .zvCaptionKind;
    const groupOpen = new Map<string, boolean>();
    const groups = root.querySelectorAll<HTMLDetailsElement>('details[data-zv-caption-kind]');
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      groupOpen.set(group.dataset.zvCaptionKind!, group.open);
    }
    const label = t('reader.sidebar.captions', language);
    root.setAttribute('aria-label', label);
    const model: ReaderSidebarViewModel = {
      kind: 'captions',
      label,
      open,
      cost: t('reader.sidebar.captionsCost', language),
      scanLabel:
        state === 'idle' || state === 'unavailable'
          ? t('reader.sidebar.scanCaptions', language)
          : null,
      status:
        state !== 'ready' || !entries.length
          ? t(
              state === 'loading'
                ? 'reader.sidebar.captionsLoading'
                : state === 'idle'
                  ? 'reader.sidebar.captionsIdle'
                  : state === 'unavailable'
                    ? 'reader.sidebar.captionsUnavailable'
                    : 'reader.sidebar.captionsEmpty',
              language,
            )
          : '',
      groups: (['figure', 'table'] as const).map((kind) => {
        const items = entries.flatMap((caption, index) => {
          if (caption.kind !== kind) return [];
          const description = caption.title
            .slice(caption.title.indexOf(caption.label) + caption.label.length)
            .replace(/^\s*[:：.．、]\s*/, '')
            .trimStart();
          const page = t('reader.sidebar.page', language).replace(
            '{page}',
            String(caption.location.position.pageIndex + 1),
          );
          return [
            {
              index,
              title: `${caption.title} · ${page}`,
              label: `${t(`reader.sidebar.${kind}`, language)} ${caption.label} · ${page}${description ? ` · ${description}` : ''}`,
            },
          ];
        });
        return {
          kind,
          open: groupOpen.get(kind) ?? false,
          label: `${t(`reader.sidebar.${kind}`, language)} · ${items.length}`,
          entries: items,
        };
      }),
    };
    if (this.#captionsView) this.#captionsView.update(model);
    else this.#captionsView = this.mountView(root, model);
    this.#captionEntries = entries;
    this.#captionState = state;
    this.#captionLanguage = language;
    if (focusOwned) {
      const target =
        focusedIndex !== undefined
          ? root.querySelector<HTMLElement>(`button[data-zv-caption="${focusedIndex}"]`)
          : focusedKind
            ? root.querySelector<HTMLElement>(
                `details[data-zv-caption-kind="${focusedKind}"] > summary`,
              )
            : root.querySelector<HTMLElement>('summary');
      (target ?? root.querySelector<HTMLElement>('summary'))?.focus();
    }
  }

  refreshMarks(): void {
    const root = this.#marksRoot;
    const marks = this.#host.marks;
    if (!this.isCurrent() || !marks || !root || isDeadObject(root)) return;
    const language = this.#host.language();
    const labels = readerPageLabels(this.#host.reader) ?? [];
    this.#pageLabels = readerPageLabels(this.#host.reader);
    const entries = Object.entries(marks.values()).sort(([a], [b]) => a.localeCompare(b));
    const signature = JSON.stringify([
      language,
      entries.map(([char, mark]) => [
        char,
        mark.pageIndex,
        mark.ratio,
        mark.key,
        mark.pageIndex === null ? null : labels[mark.pageIndex],
      ]),
    ]);
    if (signature === this.#marksSignature) return;
    const active = root.ownerDocument.activeElement;
    const focusOwned = !!active && root.contains(active);
    const focused = active?.closest<HTMLButtonElement>(
      'button[data-zv-mark], button[data-zv-delete-mark]',
    );
    const focusedChar = focused?.dataset.zvMark ?? focused?.dataset.zvDeleteMark;
    const oldButtons = focusOwned
      ? root.querySelectorAll<HTMLButtonElement>('button[data-zv-mark]')
      : null;
    let focusedIndex = 0;
    if (oldButtons && focusedChar) {
      for (let i = 0; i < oldButtons.length; i += 1)
        if (oldButtons[i]?.dataset.zvMark === focusedChar) {
          focusedIndex = i;
          break;
        }
    }
    const label = t('reader.sidebar.marks', language);
    root.setAttribute('aria-label', label);
    const model: ReaderSidebarViewModel = {
      kind: 'marks',
      label,
      empty: t('reader.sidebar.emptyMarks', language),
      open: root.querySelector<HTMLDetailsElement>('details')?.open ?? true,
      entries: entries.map(([char, mark]) => {
        const location =
          mark.pageIndex === null
            ? `${Math.round(mark.ratio * 100)}%`
            : t('reader.sidebar.page', language).replace(
                '{page}',
                labels[mark.pageIndex] ?? String(mark.pageIndex + 1),
              );
        return {
          char,
          label: `${char} · ${location}${mark.key ? ` · ${t('reader.sidebar.annotationMark', language)}` : ''}`,
          deleteLabel: `${t('reader.sidebar.deleteMark', language)} ${char}`,
        };
      }),
    };
    if (this.#marksView) this.#marksView.update(model);
    else this.#marksView = this.mountView(root, model);
    this.#marksSignature = signature;
    if (focusOwned) {
      const buttons = root.querySelectorAll<HTMLButtonElement>('button[data-zv-mark]');
      let target: HTMLElement | null = null;
      if (focusedChar) {
        for (let i = 0; i < buttons.length; i += 1) {
          const button = buttons[i];
          if (button && button.dataset.zvMark === focusedChar) {
            target = button;
            break;
          }
        }
        target ??= buttons.item(Math.min(focusedIndex, buttons.length - 1));
      }
      (target ?? root.querySelector<HTMLElement>('summary'))?.focus();
    }
  }

  deactivate(): void {
    this.#focusRequest = null;
    this.#local.deactivate();
    this.#localContext = null;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#focusRequest = null;
    const failure = new CleanupFailure();
    failure.run(() => this.#local.deactivate());
    for (const timer of this.#localTimers.values()) failure.run(() => this.#host.clearTimer(timer));
    this.#localTimers.clear();
    const document = this.#document;
    failure.run(() => {
      if (document && !isDeadObject(document))
        document.removeEventListener('focusin', this.#onFocus, true);
    });
    failure.run(() => {
      if (document && !isDeadObject(document))
        document.removeEventListener('pointerdown', this.#onPointer, true);
    });
    for (const element of this.#focusableFallbacks)
      failure.run(() => {
        if (!isDeadObject(element) && element.getAttribute('tabindex') === '-1')
          element.removeAttribute('tabindex');
      });
    this.#focusableFallbacks.clear();
    const observer = this.#observer;
    this.#observer = null;
    failure.run(() => {
      if (observer && !isDeadObject(observer)) observer.disconnect();
    });
    failure.run(() => this.#releaseSection('captions'));
    failure.run(() => this.#releaseSection('marks'));
    this.#captionEntries = null;
    this.#document = null;
    failure.run(() => this.#decoration.dispose());
    failure.rethrow();
  }

  #releaseSection(kind: 'marks' | 'captions'): void {
    const failure = new CleanupFailure();
    const marks = kind === 'marks';
    const root = marks ? this.#marksRoot : this.#captionsRoot;
    const view = marks ? this.#marksView : this.#captionsView;
    const untheme = marks ? this.#marksThemeCleanup : this.#captionsThemeCleanup;
    if (marks) {
      this.#marksRoot = null;
      this.#marksView = null;
      this.#marksThemeCleanup = null;
    } else {
      this.#captionsRoot = null;
      this.#captionsView = null;
      this.#captionsThemeCleanup = null;
    }
    failure.run(() => view?.dispose());
    failure.run(() => untheme?.());
    if (root && !isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
  }

  private close(): void {
    this.deactivate();
    closeReaderSidebar(this.#host.reader);
    this.#host.activePdfWindow()?.focus();
  }

  private mountView(
    root: HTMLElement,
    model: ReaderSidebarViewModel,
  ): NativeReactView<ReaderSidebarViewModel> {
    const document = root.ownerDocument;
    const current = (): boolean => {
      if (!this.isCurrent() || !root.isConnected || isDeadObject(document)) return false;
      try {
        return (
          this.#document === document &&
          readerWindow(this.#host.reader)?.document === document &&
          (model.kind === 'marks' ? this.#marksRoot === root : this.#captionsRoot === root) &&
          root.parentElement === readerOutlineContainer(document)
        );
      } catch {
        return false;
      }
    };
    const view = mountNativeReactView({
      surface: 'reader-sidebar',
      root,
      model,
      isCurrent: current,
      loadingText: '',
      errorText: '',
      onError: (error) => this.#host.log(`reader sidebar view failed: ${String(error)}`),
      dispatch: (command: ReaderSidebarCommand) => {
        if (!current() || !command || typeof command !== 'object') return;
        if (model.kind === 'marks') {
          if (command.type === 'jump-mark' && typeof command.char === 'string')
            this.jumpMark(command.char);
          else if (command.type === 'delete-mark' && typeof command.char === 'string')
            this.deleteMark(command.char);
        } else if (command.type === 'scan-captions') {
          void this.#host.captions.load();
        } else if (command.type === 'caption' && Number.isInteger(command.index)) {
          const target = this.#host.captions.entries[command.index];
          const window = this.#host.activePdfWindow();
          if (target && window && this.#host.captions.sourceCurrent(target)) {
            // Return ownership before capturing the jump; never reclaim focus after async work.
            window.focus();
            this.#host.onCaptionTarget(target, window);
          }
        }
      },
    });
    void view.ready
      .then(() => {
        if (current()) this.refreshFocus();
      })
      .catch(() => {});
    return view;
  }

  private jumpMark(char: string): void {
    const marks = this.#host.marks;
    if (!this.isCurrent() || !marks) return;
    const pdfWindow = this.#host.activePdfWindow();
    if (!pdfWindow) return;
    void marks
      .jump(this.#host.reader, pdfWindow, char, this.#host.onAnnotation)
      .catch((error: unknown) => {
        if (this.isCurrent()) this.#host.log(`reader bookmark jump failed: ${String(error)}`);
      });
  }

  private deleteMark(char: string | null): void {
    const marks = this.#host.marks;
    if (char === '' || !this.isCurrent() || !marks) return;
    // onChange keeps focus synchronously; persistence must never reclaim later ownership.
    const deletion =
      char === null ? marks.clear(this.#host.reader) : marks.delete(this.#host.reader, char);
    void deletion.catch((error: unknown) => {
      if (this.isCurrent()) this.#host.log(`reader bookmark deletion failed: ${String(error)}`);
    });
  }

  private dispatchNativeKey(target: Element, key: string): void {
    if (!readerWindow(this.#host.reader)) return;
    this.#dispatching = true;
    try {
      dispatchReaderSidebarKey(this.#host.reader, target, key);
    } finally {
      this.#dispatching = false;
    }
  }

  /** A request is valid only while its native pane remains open and authoritative. */
  private refreshFocus(): void {
    const request = this.#focusRequest;
    const document = this.#document;
    if (!document || !this.isCurrent() || isDeadObject(document)) return;
    const state = readerSidebarState(this.#host.reader);
    const open = state?.sidebarOpen ?? false;
    if (this.#observedOpen && (!open || state?.sidebarView !== this.#observedView)) {
      this.#local.deactivate();
      this.#localContext = null;
      this.#host.onInput();
    }
    this.#observedOpen = open;
    this.#observedView = state?.sidebarView;
    const active = asElement(document.activeElement);
    if (
      (!state?.sidebarOpen && (request || this.#localContext)) ||
      (this.#localContext && (!active || this.contextForTarget(active) !== this.#localContext))
    ) {
      this.deactivate();
      this.#host.onInput();
      return;
    }
    if (!request) return;
    const view = request === 'marks' ? 'outline' : request;
    if (state?.sidebarView !== view) {
      this.deactivate();
      this.#host.onInput();
      return;
    }
    let target: HTMLElement | null = null;
    if (request === 'outline' && state.outline != null)
      target = readerSidebarFocusTarget(document, 'outline');
    else if (request === 'marks') {
      const details = this.#marksRoot?.querySelector<HTMLDetailsElement>('details');
      if (!details) return;
      details.open = true;
      target =
        this.#marksRoot?.querySelector<HTMLElement>('button[data-zv-mark]') ??
        this.#marksRoot?.querySelector<HTMLElement>('summary') ??
        this.#marksRoot;
    } else if (request === 'annotations' || request === 'thumbnails')
      target = readerSidebarFocusTarget(document, request);
    if (!target || readerSidebarTargetHidden(target)) return;
    if (
      !target.hasAttribute('tabindex') &&
      target.tagName !== 'BUTTON' &&
      target.tagName !== 'SUMMARY'
    ) {
      target.setAttribute('tabindex', '-1');
      this.#focusableFallbacks.add(target);
    }
    this.#focusRequest = null;
    target.focus();
  }

  private consume(event: KeyboardEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
