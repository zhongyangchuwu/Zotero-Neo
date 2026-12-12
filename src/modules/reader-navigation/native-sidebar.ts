import {
  readerWindow,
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
import type { ModuleScope } from '../../core/module-host';
import type { ActionId } from '../../core/actions';
import { compositionOwnsKey } from '../../input/composition';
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

type NativePane = 'outline' | 'annotations' | 'thumbnails';
type SidebarPane = NativePane | 'marks';
type SidebarTarget = SidebarPane | 'captions';
type SectionKind = ReaderSidebarViewModel['kind'];

interface Section {
  readonly root: HTMLElement;
  theme?: () => void;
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
  readonly onInput: () => void;
  observer?: MutationObserver;
  language?: string;
  labels?: readonly string[];
  pane?: NativePane;
}

const FOCUS_PANE = {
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

function selectedPane(
  state: { readonly sidebarOpen?: boolean; readonly sidebarView?: NativePane } | undefined,
): NativePane | undefined {
  return state?.sidebarOpen ? state.sidebarView : undefined;
}

function bindingContext(pane: SidebarTarget): BindingContext {
  return `reader-${pane === 'captions' ? 'outline' : pane}`;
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
  #focusRequest: { pane: SidebarPane; waitingFrom: NativePane | undefined } | null = null;
  readonly #local: LocalBindingRuntime;
  #localTimer: ReaderTimer | null = null;
  #dispatching = false;
  #disposed = false;

  constructor(host: ReaderNativeSidebarHost) {
    this.#host = host;
    for (const pane of Object.values(FOCUS_PANE)) {
      if (pane !== 'marks' || host.marks) host.scope.claimContext(`reader-${pane}`);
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
      onInput: () => {
        if (!this.attachmentCurrent(attachment)) return;
        this.deactivate();
        this.#host.onInput();
      },
    };
    this.#attachment = attachment;
    try {
      for (const event of ['focusin', 'pointerdown'])
        document.addEventListener(event, attachment.onInput, true);
      if (window.MutationObserver && document.body) {
        const observer = new window.MutationObserver((records) => {
          if (!this.attachmentCurrent(attachment)) return;
          if (attachment.language !== this.#host.language() || records.some(readerOutlineMutation))
            this.refresh();
          else {
            if (attachment.labels !== readerPageLabels(this.#host.reader)) this.refreshMarks();
            this.refreshFocus();
          }
        });
        attachment.observer = observer;
        observer.observe(
          document.body,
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
      this.render(attachment);
    } catch (error) {
      const failure = new CleanupFailure();
      failure.record(error);
      failure.run(() => this.dispose());
      failure.rethrow();
    }
  }

  toggle(group: 'outline' | 'marks', _pdfWindow: PdfWindow): void {
    if (!this.isCurrent() || (group === 'marks' && !this.#host.marks)) return;
    this.start();
    if (!this.attachmentCurrent()) return;
    const attachment = this.#attachment;
    const marksFocused = attachment?.sections.marks?.root.contains(
      attachment.document.activeElement,
    );
    if (
      selectedPane(readerSidebarState(this.#host.reader)) === 'outline' &&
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
    if (!this.attachmentCurrent()) return;
    this.#local.deactivate();
    this.#focusRequest = {
      pane: group,
      waitingFrom: selectedPane(readerSidebarState(this.#host.reader)),
    };
    setReaderSidebar(this.#host.reader, nativePane(group));
    this.refreshFocus();
  }

  /** Only configurable Neo aliases are consumed; genuine host keys and editors stay native. */
  handleKey(event: KeyboardEvent): void {
    const target = asElement(event.target);
    if (!this.isCurrent() || this.#dispatching || !target) return;
    if (!this.attachmentCurrent()) this.start();
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment) || target.ownerDocument !== attachment.document) return;
    this.#focusRequest = null;
    this.#host.onInput();
    if (isEditableElement(target) || compositionOwnsKey(event, false)) {
      this.#local.deactivate();
      return;
    }
    const pane = this.paneForTarget(target);
    const context = pane && bindingContext(pane);
    const key = keyString(event);
    if (!context || (key && nativeTokenReservation(context, key))) {
      this.#local.deactivate();
      return;
    }
    if (this.#local.handle(event, context, key)) this.consume(event);
  }

  private paneForTarget(target: Element): SidebarTarget | null {
    const attachment = this.#attachment;
    if (
      !this.attachmentCurrent(attachment) ||
      target.ownerDocument !== attachment.document ||
      !target.isConnected ||
      readerSidebarTargetHidden(target)
    )
      return null;
    if (selectedPane(readerSidebarState(this.#host.reader)) === 'outline') {
      const { marks, captions } = attachment.sections;
      if (marks?.root.contains(target)) return 'marks';
      if (captions?.root.contains(target)) return 'captions';
    }
    return readerSidebarPaneForTarget(this.#host.reader, target);
  }

  private executeLocal(action: ActionId, event: KeyboardEvent): boolean {
    const target = asElement(event.target);
    if (!target || target !== this.#attachment?.document.activeElement) return false;
    const pane = this.paneForTarget(target);
    if (!pane || bindingContext(pane) !== this.#local.context || isEditableElement(target))
      return false;
    if (action === 'prevHeading' || action === 'nextHeading') {
      const pdfWindow = this.#host.activePdfWindow();
      if (!pdfWindow) return false;
      return this.#host.onDocumentAction(action, pdfWindow);
    }
    if (Object.hasOwn(FOCUS_PANE, action)) {
      const pdfWindow = this.#host.activePdfWindow();
      if (!pdfWindow) return false;
      this.focus(FOCUS_PANE[action as keyof typeof FOCUS_PANE], pdfWindow);
      return true;
    }
    if (action === 'uiCancel') {
      this.close();
      return true;
    }
    const section =
      pane === 'marks' || pane === 'captions' ? this.#attachment?.sections[pane] : null;
    if (section && action === 'uiConfirm') {
      target.closest<HTMLElement>('button, summary')?.click();
      return true;
    }
    if (pane === 'captions' && section) {
      const details = target.closest<HTMLDetailsElement>('details');
      if (action === 'uiParent' || action === 'uiChild') {
        if (details) details.open = action === 'uiChild';
        return true;
      }
      if (action !== 'uiNext' && action !== 'uiPrevious') return false;
      this.moveFocus(section.root, 'summary, button', target, action, true);
      return true;
    }
    if (!section) {
      if (
        action !== 'uiNext' &&
        action !== 'uiPrevious' &&
        (pane !== 'outline' || !Object.hasOwn(NATIVE_KEYS, action))
      )
        return false;
      this.dispatchNativeKey(target, NATIVE_KEYS[action as keyof typeof NATIVE_KEYS]);
      return true;
    }
    const current = target.closest<HTMLButtonElement>('button[data-zv-mark]');
    if (action === 'uiDelete') {
      if (current) this.deleteMark(current.dataset.zvMark ?? '');
      return true;
    }
    if (action === 'uiClear') {
      this.deleteMark(null);
      return true;
    }
    if (!['uiNext', 'uiPrevious', 'uiFirst', 'uiLast'].includes(action)) return false;
    this.moveFocus(section.root, 'button[data-zv-mark]', current, action);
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
    } else {
      const failure = new CleanupFailure();
      failure.run(() => this.releaseSection(attachment.sections, 'captions'));
      failure.run(() => this.releaseSection(attachment.sections, 'marks'));
      failure.run(() => attachment.decoration.dispose());
      failure.rethrow();
      this.refreshFocus();
      return;
    }
    this.refreshCaptions();
    this.refreshMarks();
    this.refreshFocus();
  }

  /** Render session results without starting extraction when the sidebar opens. */
  refreshCaptions(): void {
    if (this.#attachment && !this.attachmentCurrent()) this.start();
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
    const attachment = this.#attachment;
    if (!marks) return;
    if (attachment && !this.attachmentCurrent(attachment)) {
      this.start();
      return;
    }
    if (!attachment) return;
    const section = this.section('marks');
    if (!section) return;
    const { root } = section;
    const language = this.#host.language();
    attachment.labels = readerPageLabels(this.#host.reader);
    const labels = attachment.labels ?? [];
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
    if (signature === section.renderKey) return;
    const label = t('reader.sidebar.marks', language);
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
    this.renderSection(section, signature, model);
  }

  deactivate(): void {
    this.#focusRequest = null;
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
    failure.run(() => this.deactivate());
    if (attachment) {
      const { document, observer, fallbacks, sections, decoration, onInput } = attachment;
      if (!isDeadObject(document))
        for (const event of ['focusin', 'pointerdown'])
          failure.run(() => document.removeEventListener(event, onInput, true));
      if (observer && !isDeadObject(observer)) failure.run(() => observer.disconnect());
      for (const element of fallbacks)
        failure.run(() => {
          if (!isDeadObject(element) && element.getAttribute('tabindex') === '-1')
            element.removeAttribute('tabindex');
        });
      for (const kind of ['captions', 'marks'] as const)
        failure.run(() => this.releaseSection(sections, kind));
      failure.run(() => decoration.dispose());
    }
    failure.rethrow();
  }

  private releaseSection(sections: Attachment['sections'], kind: SectionKind): void {
    const section = sections[kind];
    if (!section) return;
    delete sections[kind];
    const failure = new CleanupFailure();
    failure.run(() => section.view?.dispose());
    failure.run(() => section.theme?.());
    if (!isDeadObject(section.root)) failure.run(() => section.root.remove());
    failure.rethrow();
  }

  private section(kind: SectionKind): Section | null {
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment)) return null;
    const { document, sections } = attachment;
    const wrapper = readerOutlineContainer(document);
    const existing = sections[kind];
    if (
      existing &&
      wrapper &&
      !isDeadObject(existing.root) &&
      existing.root.parentElement === wrapper
    )
      return existing;
    this.releaseSection(sections, kind);
    if (
      !wrapper ||
      !this.attachmentCurrent(attachment) ||
      readerOutlineContainer(document) !== wrapper
    )
      return null;
    if (sections[kind]) return sections[kind];
    const root = document.createElement('section');
    const section: Section = { root };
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
    const theme = this.#host.themeRoot(root);
    if (sections[kind] !== section || !this.attachmentCurrent(attachment)) {
      theme();
      return null;
    }
    section.theme = theme;
    return section;
  }

  private renderSection(section: Section, renderKey: string, model: ReaderSidebarViewModel): void {
    const attachment = this.#attachment;
    if (!attachment) return;
    const { root } = section;
    const { document } = attachment;
    const current = (): boolean =>
      this.attachmentCurrent(attachment) &&
      attachment.sections[model.kind] === section &&
      root.isConnected &&
      root.parentElement === readerOutlineContainer(document);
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
          if (
            current() &&
            selectedPane(readerSidebarState(this.#host.reader)) === 'outline' &&
            !readerSidebarTargetHidden(root)
          )
            this.dispatchSection(model.kind, command, current);
        },
      });
      if (!current()) {
        view.dispose();
        return;
      }
      section.view = view;
      void view.ready
        .then(() => {
          if (current()) this.refreshFocus();
        })
        .catch(() => {});
    }
    if (
      current() &&
      (document.activeElement === active ||
        (!active?.isConnected &&
          (!document.activeElement || document.activeElement === document.body)))
    )
      restoreFocus?.();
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
    kind: SectionKind,
    command: ReaderSidebarCommand,
    current: () => boolean,
  ): void {
    if (!command || typeof command !== 'object') return;
    if (kind === 'marks') {
      if (command.type === 'jump-mark' && typeof command.char === 'string')
        this.jumpMark(command.char);
      if (command.type === 'delete-mark' && typeof command.char === 'string')
        this.deleteMark(command.char);
    } else if (command.type === 'scan-captions') {
      void this.#host.captions.load();
    } else if (command.type === 'caption' && Number.isInteger(command.index)) {
      const target = this.#host.captions.entries[command.index];
      const window = this.#host.activePdfWindow();
      if (target && window && this.#host.captions.sourceCurrent(target)) {
        window.focus();
        if (
          current() &&
          this.#host.activePdfWindow() === window &&
          this.#host.captions.sourceCurrent(target)
        )
          this.#host.onCaptionTarget(target, window);
      }
    }
  }

  private close(): void {
    const attachment = this.#attachment;
    const pdf = this.#host.activePdfWindow();
    this.deactivate();
    closeReaderSidebar(this.#host.reader);
    if (this.attachmentCurrent(attachment) && pdf === this.#host.activePdfWindow()) pdf?.focus();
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
    this.#dispatching = true;
    try {
      dispatchReaderSidebarKey(this.#host.reader, target, key);
    } finally {
      this.#dispatching = false;
    }
  }

  /** A request is valid only while its native pane remains open and authoritative. */
  private refreshFocus(): void {
    const attachment = this.#attachment;
    if (!this.attachmentCurrent(attachment)) return;
    const { document, sections } = attachment;
    const state = readerSidebarState(this.#host.reader);
    const pane = selectedPane(state);
    const request = this.#focusRequest;
    const active = asElement(document.activeElement);
    const activePane = active && this.paneForTarget(active);
    const local = this.#local.context;
    const paneChanged = attachment.pane && attachment.pane !== pane;
    attachment.pane = pane;
    if (paneChanged || (local && (!activePane || bindingContext(activePane) !== local))) {
      this.#local.deactivate();
      this.#host.onInput();
    }
    if (!request || this.#focusRequest !== request || !this.attachmentCurrent(attachment)) return;
    if (pane !== nativePane(request.pane)) {
      if (pane !== request.waitingFrom) this.deactivate();
      return;
    }
    // Once the requested pane appears, a later native switch or close retires its request.
    request.waitingFrom = pane;
    let target: HTMLElement | null;
    if (request.pane === 'marks') {
      const root = sections.marks?.root;
      const details = root?.querySelector<HTMLDetailsElement>('details');
      if (!details || !root) return;
      details.open = true;
      target =
        root.querySelector<HTMLElement>('button[data-zv-mark]') ??
        root.querySelector<HTMLElement>('summary') ??
        root;
    } else {
      if (request.pane === 'outline' && state?.outline == null) return;
      target = readerSidebarFocusTarget(document, request.pane);
    }
    if (!target?.isConnected || readerSidebarTargetHidden(target)) return;
    if (
      !target.hasAttribute('tabindex') &&
      target.tagName !== 'BUTTON' &&
      target.tagName !== 'SUMMARY'
    ) {
      target.setAttribute('tabindex', '-1');
      attachment.fallbacks.add(target);
    }
    this.#focusRequest = null;
    target.focus();
  }

  private consume(event: KeyboardEvent): void {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
