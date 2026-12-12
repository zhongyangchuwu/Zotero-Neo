import type { BindingSnapshot } from '../../core/binding-types';
import { t } from '../../i18n';
import { shortcutsForAction } from '../../input/shortcut-catalog';
import { documentCaptionIdentity } from '../../document-analysis/local-rules';
import { readerWindow, type ReaderNavigationHost } from '../../toolkit';
import type { PdfWindow, ReaderRuntime } from '../../reader/types';
import { outlineEntryKind } from './outline-presentation';
import type { ReaderNativeOutlineEntry } from '../../toolkit/reader';
import {
  captionOrdinal,
  type ReaderCaptionTarget,
  type ReaderCaptionTargets,
} from './caption-targets';
import type { ReaderNativeNavigation } from '../../toolkit';
import type { NavigationOutcome } from '../../core/navigation';

interface ReaderNavigationDependencies {
  readonly reader: ReaderRuntime;
  readonly captions: ReaderCaptionTargets;
  readonly host: ReaderNavigationHost;
  readonly language: () => string;
  readonly bindings: () => BindingSnapshot;
  readonly showStatus: (message: string, duration?: number) => void;
  readonly debug: (message: string) => void;
}

/** Semantic traversal over the Reader's shared native navigation host. */
export class ReaderNavigation {
  readonly #dependencies: ReaderNavigationDependencies;
  readonly #host: ReaderNavigationHost;
  #captionLookup: (() => boolean) | null = null;
  readonly #landings = new WeakMap<
    Document,
    { kind: 'figure' | 'table'; page: number; label: string }
  >();

  constructor(dependencies: ReaderNavigationDependencies) {
    this.#dependencies = dependencies;
    this.#host = dependencies.host;
  }

  /** Only the initiating view can cancel a lookup, and only before native navigation starts. */
  get captionJumpPending(): boolean {
    return this.#captionLookup?.() ?? false;
  }

  /** Uses authored, resolved Outline locations and the exact view's native history producer. */
  async traverseOutline(
    category: 'heading' | 'figure' | 'table',
    direction: -1 | 1,
    pdfWindow: PdfWindow,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!this.#host.canNavigate(pdfWindow)) {
      this.#dependencies.showStatus('✗ Outline navigation unavailable', 2000);
      return false;
    }
    let outline;
    let captions: readonly ReaderCaptionTarget[] = [];
    if (category !== 'heading') {
      this.#captionLookup = isCurrent;
      if (this.#dependencies.captions.state !== 'ready')
        this.#dependencies.showStatus(
          `→ ${t('reader.sidebar.captionsLoading', this.#dependencies.language())}`,
          3000,
        );
    }
    try {
      outline = await this.#host.prepareOutline(pdfWindow, isCurrent);
      if (!outline) return false;
      // Printed heading correction is native; captions belong to the loaded local PDF.
      if (category === 'heading') await this.#dependencies.captions.loadHeadings();
      else captions = await this.#dependencies.captions.load();
    } finally {
      if (this.#captionLookup === isCurrent) this.#captionLookup = null;
    }
    if (!outline.isCurrent()) return false;
    const entries: {
      entry: ReaderNativeOutlineEntry;
      label: string;
      page: number;
      top: number;
      order: number;
      clonePosition: boolean;
    }[] = [];
    let order = 0;
    const visit = (
      outline: readonly ReaderNativeOutlineEntry[],
      depth: number,
      clonePosition = false,
    ): void => {
      for (const entry of outline) {
        const currentOrder = order++;
        const kind = outlineEntryKind(entry.title, depth);
        const heading = kind === 'section' || kind === 'subsection';
        // Some authored bookmarks precede their printed heading by a page. Keep their
        // hierarchy and identity, but land at the genuine semantic heading when available.
        const headingPosition =
          category === 'heading' && heading
            ? this.#dependencies.captions.headingPosition(entry)
            : null;
        const position = headingPosition ?? entry.location?.position;
        if (
          position &&
          Number.isInteger(position.pageIndex) &&
          position.pageIndex >= 0 &&
          Array.isArray(position.rects) &&
          (kind === category ||
            (category === 'heading' && (kind === 'section' || kind === 'subsection')))
        ) {
          let top = -Infinity;
          for (const rect of position.rects) {
            if (!Array.isArray(rect) || rect.length < 4 || !rect.every(Number.isFinite)) {
              top = -Infinity;
              break;
            }
            top = Math.max(top, rect[1], rect[3]);
          }
          if (Number.isFinite(top))
            entries.push({
              entry: headingPosition
                ? { ...entry, location: { position: headingPosition } }
                : entry,
              label:
                category === 'heading' ? '' : (documentCaptionIdentity(entry.title)?.label ?? ''),
              page: position.pageIndex,
              top,
              order: currentOrder,
              clonePosition: clonePosition || headingPosition !== null,
            });
        }
        if (entry.items) visit(entry.items, depth + 1, clonePosition);
      }
    };
    visit(outline.outline, 0);
    if (category !== 'heading') {
      const seen = new Map(
        entries.map((entry) => [`${entry.page}:${entry.label.toLowerCase()}`, entry]),
      );
      for (const caption of captions) {
        if (caption.kind !== category) continue;
        const top = Math.max(
          ...caption.location.position.rects.map((rect) => Math.max(rect[1], rect[3])),
        );
        if (!Number.isFinite(top)) continue;
        const key = `${caption.location.position.pageIndex}:${caption.label.toLowerCase()}`;
        const existing = seen.get(key);
        if (existing) {
          // A resolved group retains all panels and its caption, including tables
          // whose caption already starts at the authored bookmark's top.
          if (
            caption.association === 'geometry' ||
            caption.association === 'backend' ||
            top > existing.top
          ) {
            existing.entry = caption;
            existing.top = top;
            existing.clonePosition = true;
          }
          continue;
        }
        const added = {
          entry: caption,
          label: caption.label,
          page: caption.location.position.pageIndex,
          top,
          order: order++,
          clonePosition: true,
        };
        entries.push(added);
        seen.set(key, added);
      }
    }
    if (!entries.length) {
      this.#dependencies.showStatus(
        category === 'heading'
          ? '✗ no headings in Outline'
          : t(
              this.#dependencies.captions.state === 'unavailable'
                ? 'reader.sidebar.captionsUnavailable'
                : category === 'figure'
                  ? 'reader.navigation.noFigures'
                  : 'reader.navigation.noTables',
              this.#dependencies.language(),
            ),
        4500,
      );
      return false;
    }
    entries.sort(
      (a, b) =>
        a.page - b.page ||
        (category === 'heading' ? 0 : captionOrdinal(a.label) - captionOrdinal(b.label)) ||
        b.top - a.top ||
        a.order - b.order,
    );
    if (!readerWindow(this.#dependencies.reader)) return false;
    const position = this.#host.outlinePosition(pdfWindow);
    if (!position) {
      this.#dependencies.showStatus('✗ PDF position unavailable', 2000);
      return false;
    }
    const relative = (entry: (typeof entries)[number]): number => {
      const targetPosition = entry.entry.location?.position;
      if (targetPosition) {
        const distance = this.#host.outlineTargetDistance(
          outline.view,
          targetPosition,
          entry.clonePosition,
        );
        if (distance !== null) return distance;
      }
      if (entry.page !== position.pageIndex) return entry.page - position.pageIndex;
      const distance = position.top - entry.top;
      return Math.abs(distance) <= position.tolerance ? 0 : distance;
    };
    // Two columns can land on the same pixel. Continue by identity only while the
    // initiating pane is still at that target; after a scroll, use the viewport.
    const last = this.#landings.get(pdfWindow.document);
    const index =
      last?.kind === category
        ? entries.findIndex(
            (entry) =>
              entry.page === last.page && entry.label === last.label && relative(entry) === 0,
          )
        : -1;
    const target =
      index >= 0
        ? entries[(index + direction + entries.length) % entries.length]
        : direction > 0
          ? (entries.find((entry) => relative(entry) > 0) ?? entries[0])
          : (entries.findLast((entry) => relative(entry) < 0) ?? entries.at(-1));
    if (!target?.entry.location || !isCurrent() || this.#host.activePdfWindow() !== pdfWindow)
      return false;
    if (category !== 'heading' && !this.#dependencies.captions.sourceCurrent()) return false;
    if (!outline.isCurrent() || !isCurrent() || this.#host.activePdfWindow() !== pdfWindow)
      return false;
    await this.#host.navigatePosition(outline.view, target.entry.location);
    if (!isCurrent() || this.#host.activePdfWindow() !== pdfWindow) return false;
    if (category !== 'heading' && target.label)
      this.#reportLanding(pdfWindow, category, target.label, target.page);
    return true;
  }

  /** A caption choice uses the exact active view's native position/history producer. */
  async navigateCaption(
    target: ReaderCaptionTarget,
    pdfWindow: PdfWindow,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (
      !this.#dependencies.captions.sourceCurrent(target) ||
      this.#host.activePdfWindow() !== pdfWindow ||
      !this.#host.canNavigate(pdfWindow)
    )
      return false;
    await this.#host.navigateToRegion(pdfWindow, target.location);
    if (
      !isCurrent() ||
      this.#host.activePdfWindow() !== pdfWindow ||
      !this.#dependencies.captions.sourceCurrent(target)
    )
      return false;
    this.#reportLanding(pdfWindow, target.kind, target.label, target.location.position.pageIndex);
    return true;
  }

  #reportLanding(
    pdfWindow: PdfWindow,
    kind: 'figure' | 'table',
    label: string,
    pageIndex: number,
  ): void {
    this.#landings.set(pdfWindow.document, { kind, page: pageIndex, label });
    const language = this.#dependencies.language();
    const object = t(`reader.sidebar.${kind}`, language);
    const page = t('reader.navigation.page', language).replace('{page}', String(pageIndex + 1));
    const back = shortcutsForAction(
      this.#dependencies.bindings(),
      'reader-normal',
      'navigateBack',
    )[0];
    const key = back?.replace(
      /<C-([a-z])>/g,
      (_, letter: string) => `Ctrl+${letter.toUpperCase()}`,
    );
    this.#dependencies.showStatus(
      `→ ${object} ${label} · ${page}${key ? ` · ${key} ${t('action.navigateBack', language)}` : ''}`,
      3600,
    );
  }

  toggleReadingMode(window: PdfWindow): Promise<void> {
    return this.#host.toggleReadingMode(window);
  }

  zoom(direction: 'in' | 'out' | 'reset', steps: number): void {
    this.#host.zoom(direction, steps);
  }

  pageNavigationSupported(pdfWindow?: PdfWindow): boolean {
    return this.#host.pageNavigationSupported(pdfWindow);
  }

  navigatePage(
    direction: number,
    pdfWindow?: PdfWindow,
    navigation?: ReaderNativeNavigation,
  ): void {
    this.#host.navigatePage(direction, pdfWindow, navigation);
  }

  /**
   * Resolves a counted page start, the first page, or the document bottom in the active view.
   * An uncounted last-page jump uses one native XYZ destination; count overrides the boundary.
   */
  navigateBoundary(
    count: number,
    last: boolean,
    pdfWindow: PdfWindow,
    navigation?: ReaderNativeNavigation,
  ): void {
    this.#host.navigateBoundary(count, last, pdfWindow, navigation);
  }

  openSearch(pdfWindow: PdfWindow): void {
    this.#host.openSearch(pdfWindow);
  }

  clearSearch(): void {
    this.#host.clearSearch();
  }

  find(
    next: boolean,
    pdfWindow?: PdfWindow,
    navigation?: ReaderNativeNavigation,
  ): NavigationOutcome | Promise<NavigationOutcome> | void {
    return this.#host.find(next, pdfWindow, navigation);
  }
}
