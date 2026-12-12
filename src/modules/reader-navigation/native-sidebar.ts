import {
  readerWindow,
  ReaderSidebarDecoration,
  readerSidebarState,
  readerOpenSidebarPane,
  readerPageLabels,
  setReaderSidebar,
  closeReaderSidebar,
  readerSidebarPaneForTarget,
  readerSidebarTargetHidden,
  readerOutlineContainer,
  readerSidebarFocusTarget,
  readerTextLayerFocused,
  dispatchReaderSidebarKey,
  observeReaderSidebar,
  type ReaderOutlineDecoration,
} from '../../toolkit/reader';
import { CleanupFailure, CleanupScope } from '../../core/cleanup';
import { t } from '../../i18n';
import type { BindingSnapshot, BindingContext } from '../../core/binding-types';
import type { ModuleScope } from '../../core/module-host';
import type { ActionId } from '../../core/actions';
import { compositionOwnsKey } from '../../input/composition';
import { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { keyString } from '../../input/keys';
import { nativeTokenReservation } from '../../input/shortcut-catalog';
import { isDeadObject, sameNativeNode } from '../../platform/cross-compartment';
import { asElement, isEditableElement } from '../../platform/dom';
import type { ReaderMarks } from './marks';
import { outlineEntryKind } from './outline-presentation';
import type { ReaderCaptionTarget, ReaderCaptionTargets } from './caption-targets';
import { mountNativeReactView } from '../../platform/native-ui';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { ReaderSidebarCommand, ReaderSidebarViewModel } from './react-model';
import type { PdfWindow, ReaderRuntime } from '../../reader/types';
import type { ReaderNativeOutlineEntry, ReaderTimer } from '../../toolkit/reader';

type NativePane = 'outline' | 'annotations' | 'thumbnails';
type SidebarPane = NativePane | 'marks';
type SidebarTarget = NativePane | SectionKind;
type SectionKind = ReaderSidebarViewModel['kind'];
const SECTION_KINDS = ['captions', 'marks'] as const satisfies readonly SectionKind[];

interface Section {
  readonly kind: SectionKind;
  readonly lifetime: CleanupScope;
  readonly root: HTMLElement;
  view?: NativeReactView<ReaderSidebarViewModel>;
  renderKey?: string;
  captions?: readonly ReaderCaptionTarget[];
}

interface Attachment {
  readonly window: Window;
  readonly document: Document;
  readonly decoration: ReaderSidebarDecoration;
  readonly sections: Partial<Record<SectionKind, Section>>;
  readonly fallbacks: Set<HTMLElement>;
  readonly lifetime: CleanupScope;
  language?: string;
  labels?: readonly string[];
  seenPane: NativePane | null;
  focusRequest?: { pane: SidebarPane; waitingFrom: NativePane | null };
  interrupted?: { target: HTMLElement; pdf: Document };
}

export const SIDEBAR_FOCUS_PANE = {
  focusReaderOutline: 'outline',
  focusReaderMarks: 'marks',
  focusReaderAnnotations: 'annotations',
  focusReaderThumbnails: 'thumbnails',
} as const;

const NATIVE_KEYS = {
  uiNext: 'ArrowDown',
  uiPrevious: 'ArrowUp',
  uiParent: 'ArrowLeft',
  uiChild: 'ArrowRight',
  uiConfirm: 'Enter',
} as const;

function nativePane(pane: SidebarTarget): NativePane {
  return pane === 'marks' || pane === 'captions' ? 'outline' : pane;
}

function bindingContext(pane: SidebarTarget): BindingContext {
  return `reader-${pane === 'marks' ? pane : nativePane(pane)}`;
}

export interface ReaderNativeSidebarHost {
  readonly scope: Pick<ModuleScope, 'claimContext' | 'isCurrent'>;
  readonly reader: ReaderRuntime;
  readonly marks: ReaderMarks | null;
  readonly captions: ReaderCaptionTargets;
  readonly onCaptionTarget: (target: ReaderCaptionTarget, pdfWindow: PdfWindow) => void;
  readonly onAnnotation: (key: string | null) => void;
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

/** Owns one reversible native-sidebar enhancement, never the host's sidebar or annotation state. */
export class ReaderNativeSidebar {
  readonly #host: ReaderNativeSidebarHost;
  #attachment: Attachment | null = null;
  readonly #local: LocalBindingRuntime;
  #localTimer: ReaderTimer | null = null;
  #dispatching = false;
  #disposed = false;

  constructor(host: ReaderNativeSidebarHost) {
    this.#host = host;
    for (const pane of Object.values(SIDEBAR_FOCUS_PANE)) {
      if (pane !== 'marks' || host.marks) host.scope.claimContext(bindingContext(pane));
    }
    this.#local = new LocalBindingRuntime({
      bindings: host.bindings,
      execute: (action, event) => this.executeLocal(action, event),
      schedule: (callback, delay) => {
        this.#localTimer = host.schedule(delay, callback);
        return 0;
      },
      clearTimer: () => {
        const timer = this.#localTimer;
        this.#localTimer = null;
        if (timer !== null) host.clearTimer(timer);
      },
    });
  }

  private isCurrent(): boolean {
    return !this.#disposed && this.#host.scope.isCurrent();
  }

  private attachmentCurrent(attachment = this.#attachment): attachment is Attachment {
    if (!this.isCurrent() || !attachment || this.#attachment !== attachment) return false;
    const { window, document } = attachment;
    return (
      !isDeadObject(window) &&
      !window.closed &&
      !isDeadObject(document) &&
      readerWindow(this.#host.reader) === window &&
      window.document === document
    );
  }

  start(): void {
    if (!this.isCurrent() || this.attachmentCurrent()) return;
    this.releaseAttachment();
    if (!this.isCurrent() || this.#attachment) return;
    const window = readerWindow(this.#host.reader) as (Window & typeof globalThis) | undefined;
    if (!window || isDeadObject(window) || window.closed) return;
    const document = window.document;
    if (!document) return;
    const attachment: Attachment = {
      window,
      document,
      decoration: new ReaderSidebarDecoration(),
      sections: {},
      fallbacks: new Set(),
      seenPane: null,
      lifetime: new CleanupScope(),
    };
    this.#attachment = attachment;
    try {
      const input = (): void => {
        if (!this.attachmentCurrent(attachment)) return;
        this.deactivate();
        this.#host.onInput();
      };
      for (const event of ['focusin', 'pointerdown'])
        attachment.lifetime.addEventListener(document, event, input, true);
      attachment.lifetime.addEventListener(
        document,
        'focusout',
        (event) => {
          if (!this.attachmentCurrent(attachment)) return;
          const context = this.#local.context;
          if (context !== 'reader-thumbnails' && context !== 'reader-annotations') return;
          const pane = context === 'reader-thumbnails' ? 'thumbnails' : 'annotations';
          const target = readerSidebarFocusTarget(document, pane);
          if (!target || !sameNativeNode(target, asElement(event.target))) return;
          const pdf = this.#host.activePdfWindow()?.document;
          if (!pdf) return;
          // PDF.js focuses a link destination *inside* textlayerrendered, before external
          // listeners. Only the same dispatch may return input to the interrupted list.
          const loss = (attachment.interrupted = { target, pdf });
          void Promise.resolve().then(() => {
            if (attachment.interrupted === loss) delete attachment.interrupted;
          });
        },
        true,
      );
      attachment.lifetime.add(
        observeReaderSidebar(window, document, (outlineChanged) => {
          if (!this.attachmentCurrent(attachment)) return;
          if (outlineChanged || attachment.language !== this.#host.language())
            this.render(attachment);
          else {
            if (attachment.labels !== readerPageLabels(this.#host.reader)) this.refreshMarks();
            this.refreshFocus(attachment);
          }
        }),
      );
      this.render(attachment);
    } catch (error) {
      const failure = new CleanupFailure();
      failure.record(error);
      if (this.#attachment === attachment) failure.run(() => this.dispose());
      failure.rethrow();
    }
  }

  onTextLayerRendered(window: PdfWindow): void {
    const attachment = this.#attachment;
    const loss = attachment?.interrupted;
    if (!loss || !this.attachmentCurrent(attachment) || window.document !== loss.pdf) return;
    delete attachment.interrupted;
    const pane = readerSidebarPaneForTarget(this.#host.reader, loss.target);
    if (
      pane &&
      bindingContext(pane) === this.#local.context &&
      readerTextLayerFocused(loss.pdf) &&
      this.attachmentCurrent(attachment)
    )
      loss.target.focus({ preventScroll: true });
  }

  toggle(group: 'outline' | 'marks', _pdfWindow: PdfWindow): void {
    this.open(group, true);
  }

  focus(group: SidebarPane, _pdfWindow: PdfWindow): void {
    this.open(group);
  }

  private open(group: SidebarPane, toggle = false): void {
    if (group === 'marks' && !this.#host.marks) return;
    this.start();
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment)) return;
    const state = readerSidebarState(this.#host.reader);
    const pane = readerOpenSidebarPane(state);
    const native = nativePane(group);
    const active = asElement(attachment.document.activeElement);
    if (
      toggle &&
      pane === native &&
      (group === 'outline' || (active && this.paneForTarget(attachment, active, pane) === group))
    ) {
      this.close();
      return;
    }
    this.deactivate();
    const request = (attachment.focusRequest = {
      pane: group,
      waitingFrom: state?.sidebarView ?? null,
    });
    try {
      setReaderSidebar(
        this.#host.reader,
        native,
        () => this.attachmentCurrent(attachment) && attachment.focusRequest === request,
      );
    } catch (error) {
      if (attachment.focusRequest === request) delete attachment.focusRequest;
      throw error;
    }
    this.refreshFocus(attachment);
  }

  private keyTarget({ document }: Attachment, event: KeyboardEvent): Element | null {
    const active = asElement(document.activeElement);
    return active?.isConnected && sameNativeNode(active, asElement(event.target)) ? active : null;
  }

  /** Only configurable Neo aliases are consumed; genuine host keys and editors stay native. */
  handleKey(event: KeyboardEvent): void {
    if (!this.isCurrent() || this.#dispatching) return;
    if (!this.attachmentCurrent()) this.start();
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment)) return;
    const target = this.keyTarget(attachment, event);
    if (!target) return;
    delete attachment.focusRequest;
    delete attachment.interrupted;
    this.#host.onInput();
    if (!this.attachmentCurrent(attachment)) return;
    if (isEditableElement(target) || compositionOwnsKey(event, false)) {
      this.#local.deactivate();
      return;
    }
    const pane = this.paneForTarget(attachment, target);
    const context = pane && bindingContext(pane);
    const key = keyString(event);
    if (!context || (key && nativeTokenReservation(context, key))) {
      this.#local.deactivate();
      return;
    }
    if (this.#local.handle(event, context, key)) this.consume(event);
  }

  private paneForTarget(
    attachment: Attachment,
    target: Element,
    pane = readerOpenSidebarPane(readerSidebarState(this.#host.reader)),
  ): SidebarTarget | null {
    const { document, sections } = attachment;
    // Synthetic sections are siblings of the Outline list, inside the same native pane.
    if (!pane || !target.isConnected || !sameNativeNode(document, target.ownerDocument))
      return null;
    if (pane === 'outline') {
      for (const kind of SECTION_KINDS) {
        const section = sections[kind];
        if (section?.root.contains(target))
          return this.sectionCurrent(attachment, section) && !readerSidebarTargetHidden(target)
            ? kind
            : null;
      }
    }
    return readerSidebarPaneForTarget(this.#host.reader, target);
  }

  private executeLocal(action: ActionId, event: KeyboardEvent): boolean {
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment)) return false;
    const target = this.keyTarget(attachment, event);
    if (!target || isEditableElement(target)) return false;
    const pane = this.paneForTarget(attachment, target);
    if (!pane || bindingContext(pane) !== this.#local.context) return false;
    const focusPane = Object.hasOwn(SIDEBAR_FOCUS_PANE, action)
      ? SIDEBAR_FOCUS_PANE[action as keyof typeof SIDEBAR_FOCUS_PANE]
      : null;
    if (focusPane || action === 'prevHeading' || action === 'nextHeading') {
      const pdfWindow = this.#host.activePdfWindow();
      if (
        !pdfWindow ||
        !this.attachmentCurrent(attachment) ||
        target !== attachment.document.activeElement ||
        this.paneForTarget(attachment, target) !== pane
      )
        return false;
      if (action === 'prevHeading' || action === 'nextHeading')
        return this.#host.onDocumentAction(action, pdfWindow);
      if (focusPane) this.focus(focusPane, pdfWindow);
      return true;
    }
    if (action === 'uiCancel') {
      this.close();
      return true;
    }
    if (pane !== 'marks' && pane !== 'captions') {
      if (
        action !== 'uiNext' &&
        action !== 'uiPrevious' &&
        (pane !== 'outline' || !Object.hasOwn(NATIVE_KEYS, action))
      )
        return false;
      this.dispatchNativeKey(target, NATIVE_KEYS[action as keyof typeof NATIVE_KEYS]);
      return true;
    }
    if (action === 'uiConfirm') {
      target.closest<HTMLElement>('button, summary')?.click();
      return true;
    }
    const captions = pane === 'captions';
    if (captions && (action === 'uiParent' || action === 'uiChild')) {
      const details = target.closest<HTMLDetailsElement>('details');
      if (details) details.open = action === 'uiChild';
      return true;
    }
    const root = attachment.sections[pane]?.root;
    if (!root) return false;
    const mark = captions ? null : target.closest<HTMLButtonElement>('button[data-zv-mark]');
    if (!captions && (action === 'uiDelete' || action === 'uiClear')) {
      if (action === 'uiClear' || mark)
        this.deleteMark(action === 'uiClear' ? null : (mark?.dataset.zvMark ?? ''));
      return true;
    }
    if (
      action !== 'uiNext' &&
      action !== 'uiPrevious' &&
      (captions || (action !== 'uiFirst' && action !== 'uiLast'))
    )
      return false;
    this.moveFocus(
      root,
      captions ? 'summary, button' : 'button[data-zv-mark]',
      captions ? target : mark,
      action,
      captions,
    );
    return true;
  }

  private moveFocus(
    root: HTMLElement,
    selector: string,
    target: Element | null,
    action: ActionId,
    disclosure = false,
  ): void {
    let first: HTMLElement | undefined;
    let last: HTMLElement | undefined;
    let matched = false;
    const elements = root.querySelectorAll<HTMLElement>(selector);
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i];
      if (disclosure) {
        // A closed details exposes only its own summary and none of its nested controls.
        let details = element.parentElement?.closest<HTMLDetailsElement>('details');
        while (details && (details.open || details.querySelector('summary') === element))
          details = details.parentElement?.closest<HTMLDetailsElement>('details');
        if (details) continue;
      }
      first ??= element;
      if (action === 'uiPrevious' && element === target) return (last ?? element).focus();
      if (action === 'uiNext' && matched) return element.focus();
      if (element === target) matched = true;
      last = element;
    }
    (action === 'uiLast' || (action === 'uiNext' && matched) ? last : first)?.focus();
  }

  /** Rebinds only Neo DOM/attributes after native React rerenders; never replaces native children. */
  refresh(): void {
    const attachment = this.#attachment;
    if (this.attachmentCurrent(attachment)) this.render(attachment);
    else this.start();
  }

  private render(attachment: Attachment): void {
    if (!this.attachmentCurrent(attachment)) return;
    const { document } = attachment;
    const rows: ReaderOutlineDecoration[] = [];
    let renderedIndex = 0;
    const language = this.#host.language();
    const visit = (
      entries: readonly ReaderNativeOutlineEntry[],
      depth: number,
      parentOrdinal: string | null,
    ): void => {
      let headingIndex = 0;
      for (const entry of entries) {
        const count = entry.items?.length ?? 0;
        const kind = outlineEntryKind(entry.title, depth);
        const ordinal =
          kind === 'section' || kind === 'subsection'
            ? `${parentOrdinal ? `${parentOrdinal}.` : ''}${++headingIndex}`
            : null;
        const rowIndex = renderedIndex++;
        const rendered = entry.matched !== false || entry.childMatched !== false;
        if (rendered) {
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
        if (rendered && entry.expanded && entry.items)
          visit(entry.items, depth + 1, ordinal ?? parentOrdinal);
      }
    };
    const wrapper = readerOutlineContainer(document);
    attachment.language = language;
    if (wrapper) {
      visit(readerSidebarState(this.#host.reader)?.outline ?? [], 0, null);
      attachment.decoration.update(document, rows);
      if (this.attachmentCurrent(attachment)) this.refreshCaptions();
      if (this.attachmentCurrent(attachment)) this.refreshMarks();
    } else {
      const failure = new CleanupFailure();
      for (const kind of SECTION_KINDS)
        failure.run(() => this.releaseSection(attachment.sections, kind));
      failure.run(() => attachment.decoration.dispose());
      failure.rethrow();
    }
    this.refreshFocus(attachment);
  }

  /** Render session results without starting extraction when the sidebar opens. */
  refreshCaptions(): void {
    const section = this.section('captions');
    if (!section) return;
    const { root } = section;
    const entries = this.#host.captions.entries;
    const state = this.#host.captions.state;
    const language = this.#host.language();
    const renderKey = `${state}:${language}`;
    if (section.renderKey === renderKey && section.captions === entries) return;
    const empty = {
      loading: 'reader.sidebar.captionsLoading',
      idle: 'reader.sidebar.captionsIdle',
      unavailable: 'reader.sidebar.captionsUnavailable',
      ready: 'reader.sidebar.captionsEmpty',
    } as const;
    const groups = (['figure', 'table'] as const).map((kind) => ({
      kind,
      label: t(`reader.sidebar.${kind}`, language),
      open:
        root.querySelector<HTMLDetailsElement>(`details[data-zv-caption-kind="${kind}"]`)?.open ??
        false,
      entries: [] as { index: number; title: string; label: string }[],
    }));
    for (const [index, caption] of entries.entries()) {
      const group = groups[caption.kind === 'figure' ? 0 : 1];
      const description = caption.title
        .slice(caption.title.indexOf(caption.label) + caption.label.length)
        .replace(/^\s*[:：.．、]\s*/, '')
        .trimStart();
      const page = t('reader.sidebar.page', language).replace(
        '{page}',
        String(caption.location.position.pageIndex + 1),
      );
      group.entries.push({
        index,
        title: `${caption.title} · ${page}`,
        label: `${group.label} ${caption.label} · ${page}${description ? ` · ${description}` : ''}`,
      });
    }
    section.captions = entries;
    for (const group of groups) group.label += ` · ${group.entries.length}`;
    this.renderSection(section, renderKey, {
      kind: 'captions',
      label: t('reader.sidebar.captions', language),
      open: root.querySelector<HTMLDetailsElement>('details')?.open ?? true,
      cost: t('reader.sidebar.captionsCost', language),
      scanLabel:
        state === 'idle' || state === 'unavailable'
          ? t('reader.sidebar.scanCaptions', language)
          : null,
      status: state === 'ready' && entries.length ? '' : t(empty[state], language),
      groups,
    });
  }

  refreshMarks(): void {
    const marks = this.#host.marks;
    if (!marks) return;
    const section = this.section('marks');
    const attachment = this.#attachment;
    if (!section || !attachment) return;
    const { root } = section;
    const language = this.#host.language();
    const labels = (attachment.labels = readerPageLabels(this.#host.reader));
    const entries = Object.entries(marks.values())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([char, mark]) => {
        const location =
          mark.pageIndex === null
            ? `${Math.round(mark.ratio * 100)}%`
            : t('reader.sidebar.page', language).replace(
                '{page}',
                labels?.[mark.pageIndex] ?? String(mark.pageIndex + 1),
              );
        return {
          char,
          label: `${char} · ${location}${mark.key ? ` · ${t('reader.sidebar.annotationMark', language)}` : ''}`,
          deleteLabel: `${t('reader.sidebar.deleteMark', language)} ${char}`,
        };
      });
    const signature = JSON.stringify([language, entries]);
    if (signature === section.renderKey) return;
    this.renderSection(section, signature, {
      kind: 'marks',
      label: t('reader.sidebar.marks', language),
      empty: t('reader.sidebar.emptyMarks', language),
      open: root.querySelector<HTMLDetailsElement>('details')?.open ?? true,
      entries,
    });
  }

  deactivate(): void {
    if (this.#attachment) {
      delete this.#attachment.focusRequest;
      delete this.#attachment.interrupted;
    }
    this.#local.deactivate();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.releaseAttachment();
  }

  private releaseAttachment(): void {
    const attachment = this.#attachment;
    this.#attachment = null;
    const failure = new CleanupFailure();
    failure.run(() => this.#local.deactivate());
    if (attachment) {
      const { fallbacks, sections, decoration, lifetime } = attachment;
      lifetime.dispose(failure);
      for (const element of fallbacks)
        failure.run(() => {
          if (!isDeadObject(element) && element.getAttribute('tabindex') === '-1')
            element.removeAttribute('tabindex');
        });
      for (const kind of SECTION_KINDS) failure.run(() => this.releaseSection(sections, kind));
      failure.run(() => decoration.dispose());
    }
    failure.rethrow();
  }

  private releaseSection(sections: Attachment['sections'], kind: SectionKind): void {
    const section = sections[kind];
    if (!section) return;
    delete sections[kind];
    const failure = new CleanupFailure();
    section.lifetime.dispose(failure);
    failure.rethrow();
  }

  private sectionCurrent(attachment: Attachment | null, section: Section): boolean {
    return (
      this.attachmentCurrent(attachment) &&
      attachment.sections[section.kind] === section &&
      !isDeadObject(section.root) &&
      section.root.isConnected &&
      section.root.parentElement === readerOutlineContainer(attachment.document)
    );
  }

  private section(kind: SectionKind): Section | null {
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment)) {
      // A replacement renders its own sections during startup.
      if (attachment) this.start();
      return null;
    }
    const { document, sections } = attachment;
    const wrapper = readerOutlineContainer(document);
    const existing = sections[kind];
    if (existing && this.sectionCurrent(attachment, existing)) return existing;
    this.releaseSection(sections, kind);
    if (
      !wrapper ||
      !this.attachmentCurrent(attachment) ||
      readerOutlineContainer(document) !== wrapper
    )
      return null;
    if (sections[kind]) return sections[kind];
    const root = document.createElement('section');
    const section: Section = { kind, root, lifetime: new CleanupScope() };
    section.lifetime.add(() => {
      if (!isDeadObject(root)) root.remove();
    });
    sections[kind] = section;
    root.id = `zv-reader-${kind}`;
    root.className = 'neo-appearance neo-sidebar';
    root.setAttribute('role', 'group');
    if (kind === 'marks') {
      root.dataset.tabstop = '1';
      root.tabIndex = -1;
    }
    const marksRoot = kind === 'captions' ? sections.marks?.root : null;
    wrapper.insertBefore(root, marksRoot?.parentElement === wrapper ? marksRoot : null);
    if (!this.sectionCurrent(attachment, section)) return null;
    section.lifetime.add(this.#host.themeRoot(root));
    return this.sectionCurrent(attachment, section) ? section : null;
  }

  private renderSection(section: Section, renderKey: string, model: ReaderSidebarViewModel): void {
    const attachment = this.#attachment;
    if (!attachment) return;
    const { root } = section;
    const { document } = attachment;
    const current = (): boolean => this.sectionCurrent(attachment, section);
    const interactive = (): boolean =>
      current() && this.paneForTarget(attachment, root) === model.kind;
    if (!current()) return;
    const active = asElement(document.activeElement);
    const restoreFocus =
      active && root.contains(active) ? this.captureSectionFocus(root, active, model.kind) : null;
    section.renderKey = renderKey;
    root.setAttribute('aria-label', model.label);
    if (section.view) section.view.update(model);
    else {
      const view = mountNativeReactView({
        surface: 'reader-sidebar',
        root,
        model,
        isCurrent: current,
        loadingText: '',
        errorText: '',
        onError: (error) => this.#host.log(`reader sidebar view failed: ${String(error)}`),
        dispatch: (command: ReaderSidebarCommand) => {
          if (interactive()) this.dispatchSection(section, command, interactive);
        },
      });
      section.lifetime.add(() => view.dispose());
      if (!current()) return;
      section.view = view;
      void view.ready
        .then(() => {
          if (current()) this.refreshFocus(attachment);
        })
        .catch(() => {});
    }
    if (
      restoreFocus &&
      interactive() &&
      (document.activeElement === active ||
        (!active?.isConnected &&
          (!document.activeElement || document.activeElement === document.body)))
    )
      restoreFocus();
  }

  private captureSectionFocus(root: HTMLElement, active: Element, kind: SectionKind): () => void {
    const caption = active.closest<HTMLElement>('[data-zv-caption]')?.dataset.zvCaption;
    const group = active.closest<HTMLElement>('[data-zv-caption-kind]')?.dataset.zvCaptionKind;
    const selector =
      caption !== undefined
        ? `button[data-zv-caption="${caption}"]`
        : group
          ? `details[data-zv-caption-kind="${group}"] > summary`
          : null;
    const mark = active.closest<HTMLElement>('button[data-zv-mark], button[data-zv-delete-mark]');
    const char = mark?.dataset.zvMark ?? mark?.dataset.zvDeleteMark;
    const markIndex = (buttons: NodeListOf<HTMLButtonElement>): number => {
      for (let index = 0; index < buttons.length; index += 1)
        if (buttons[index].dataset.zvMark === char) return index;
      return -1;
    };
    const index =
      kind === 'marks' && char ? markIndex(root.querySelectorAll('button[data-zv-mark]')) : -1;
    return () => {
      let target = selector ? root.querySelector<HTMLElement>(selector) : null;
      if (char) {
        const buttons = root.querySelectorAll<HTMLButtonElement>('button[data-zv-mark]');
        const next = markIndex(buttons);
        target = buttons.item(next >= 0 ? next : Math.min(Math.max(0, index), buttons.length - 1));
      }
      (target ?? root.querySelector<HTMLElement>('summary'))?.focus();
    };
  }

  private dispatchSection(
    section: Section,
    command: ReaderSidebarCommand,
    current: () => boolean,
  ): void {
    if (!command || typeof command !== 'object') return;
    const { marks, reader, captions } = this.#host;
    if (section.kind === 'marks') {
      if (command.type === 'delete-mark' && typeof command.char === 'string') {
        this.deleteMark(command.char);
        return;
      }
      if (command.type !== 'jump-mark' || typeof command.char !== 'string') return;
    } else {
      if (command.type === 'scan-captions') {
        void captions.load();
        return;
      }
      if (command.type !== 'caption' || !Number.isInteger(command.index)) return;
    }
    const window = this.#host.activePdfWindow();
    if (!window || !current()) return;
    if (command.type !== 'caption') {
      void marks
        ?.jump(reader, window, command.char, this.#host.onAnnotation)
        .catch((error: unknown) => {
          if (this.isCurrent()) this.#host.log(`reader bookmark jump failed: ${String(error)}`);
        });
      return;
    }
    const target = section.captions?.[command.index];
    if (!target || !captions.sourceCurrent(target)) return;
    window.focus();
    if (current() && window === this.#host.activePdfWindow() && captions.sourceCurrent(target))
      this.#host.onCaptionTarget(target, window);
  }

  private close(): void {
    const attachment = this.#attachment;
    const pdf = this.#host.activePdfWindow();
    if (!this.attachmentCurrent(attachment)) return;
    this.deactivate();
    closeReaderSidebar(this.#host.reader);
    if (this.attachmentCurrent(attachment) && pdf === this.#host.activePdfWindow()) pdf?.focus();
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
    const attachment = this.#attachment;
    this.#dispatching = true;
    try {
      dispatchReaderSidebarKey(this.#host.reader, target, key, () =>
        this.attachmentCurrent(attachment),
      );
    } finally {
      this.#dispatching = false;
    }
  }

  /** A request is valid only while its native pane remains open and authoritative. */
  private refreshFocus(attachment = this.#attachment): void {
    if (!this.attachmentCurrent(attachment)) return;
    const { document, sections } = attachment;
    const state = readerSidebarState(this.#host.reader);
    const pane = readerOpenSidebarPane(state);
    const request = attachment.focusRequest;
    const active = asElement(document.activeElement);
    const activePane = active && this.paneForTarget(attachment, active, pane);
    const local = this.#local.context;
    const paneChanged = attachment.seenPane && attachment.seenPane !== pane;
    attachment.seenPane = pane;
    if (paneChanged || (local && (!activePane || bindingContext(activePane) !== local))) {
      this.#local.deactivate();
      this.#host.onInput();
    }
    if (!request || attachment.focusRequest !== request || !this.attachmentCurrent(attachment))
      return;
    if (pane !== nativePane(request.pane)) {
      if (pane ? pane !== request.waitingFrom : paneChanged) this.deactivate();
      return;
    }
    // Once it has arrived, only the requested pane may keep this focus request.
    request.waitingFrom = pane;
    let target: HTMLElement | null;
    if (request.pane === 'marks') {
      const section = sections.marks;
      if (!section || !this.sectionCurrent(attachment, section)) return;
      const { root } = section;
      const details = root.querySelector<HTMLDetailsElement>('details');
      if (!details || readerSidebarTargetHidden(root)) return;
      details.open = true;
      target =
        root.querySelector<HTMLElement>('button[data-zv-mark]') ??
        root.querySelector<HTMLElement>('summary') ??
        root;
    } else {
      if (request.pane === 'outline' && state?.outline == null) return;
      target = readerSidebarFocusTarget(document, request.pane);
    }
    if (
      attachment.focusRequest !== request ||
      !this.attachmentCurrent(attachment) ||
      !target ||
      this.paneForTarget(attachment, target) !== request.pane
    )
      return;
    if (
      !target.hasAttribute('tabindex') &&
      target.tagName !== 'BUTTON' &&
      target.tagName !== 'SUMMARY'
    ) {
      target.setAttribute('tabindex', '-1');
      attachment.fallbacks.add(target);
    }
    delete attachment.focusRequest;
    target.focus();
  }

  private consume(event: KeyboardEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
