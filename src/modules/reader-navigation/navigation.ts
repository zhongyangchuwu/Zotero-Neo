import type { BindingSnapshot } from '../../core/binding-types';
import { t } from '../../i18n';
import { shortcutsForAction } from '../../input/shortcut-catalog';
import { documentCaptionIdentity } from '../../../packages/pdf-figures/src/local-rules/index.js';
import { readerWindow, type ReaderNavigationHost } from '../../toolkit';
import type { PdfWindow, ReaderRuntime } from '../../reader/types';
import { outlineEntryKind } from './outline-presentation';
import type { ReaderNativeOutlineEntry, ReaderViewRuntime } from '../../toolkit/reader';
import {
  captionOrdinal,
  type ReaderCaptionTarget,
  type ReaderCaptionTargets,
} from './caption-targets';

interface ReaderNavigationDependencies {
  readonly reader: ReaderRuntime;
  readonly captions: ReaderCaptionTargets;
  readonly host: ReaderNavigationHost;
  readonly language: () => string;
  readonly bindings: () => BindingSnapshot;
  readonly showStatus: (message: string, duration?: number) => void;
}

type CaptionKind = ReaderCaptionTarget['kind'];
type TargetKind = 'heading' | CaptionKind;
type Location = NonNullable<ReaderNativeOutlineEntry['location']>;

interface Target {
  readonly location: Location;
  readonly top: number;
  readonly label: string;
  readonly clone: boolean;
}

export type CatalogCaption = Target & Pick<ReaderCaptionTarget, 'kind' | 'title'>;

function targetAt(location: Location | undefined, label: string, clone: boolean): Target | null {
  if (!location) return null;
  const position = location.position;
  if (
    !position ||
    !Number.isInteger(position.pageIndex) ||
    position.pageIndex < 0 ||
    !Array.isArray(position.rects)
  )
    return null;
  let top = -Infinity;
  for (const rect of position.rects) {
    if (!Array.isArray(rect) || rect.length < 4 || !rect.every(Number.isFinite)) return null;
    top = Math.max(top, rect[1], rect[3]);
  }
  return Number.isFinite(top) ? { location, top, label, clone } : null;
}

function headingTargets(
  outline: readonly ReaderNativeOutlineEntry[],
  captions: ReaderCaptionTargets,
): Target[] {
  const targets: Target[] = [];
  const visit = (entries: readonly ReaderNativeOutlineEntry[]): void => {
    for (const entry of entries) {
      const kind = outlineEntryKind(entry.title, 0);
      if (kind === 'section' || kind === 'subsection') {
        const correction = captions.headingPosition(entry);
        const target = targetAt(
          correction ? { position: correction } : entry.location,
          '',
          correction !== null,
        );
        if (target) targets.push(target);
      }
      if (entry.items) visit(entry.items);
    }
  };
  visit(outline);
  return targets.sort(
    (a, b) => a.location.position.pageIndex - b.location.position.pageIndex || b.top - a.top,
  );
}

/** One figure/table per kind, label and page; leaves the native outline intact. */
export function captionCatalog(
  outline: readonly ReaderNativeOutlineEntry[],
  detected: readonly ReaderCaptionTarget[],
  category?: CaptionKind,
): readonly CatalogCaption[] {
  const entries = new Map<string, CatalogCaption>();
  const key = (kind: CaptionKind, target: Target): string =>
    `${kind}:${target.location.position.pageIndex}:${target.label.toLowerCase()}`;
  const visit = (bookmarks: readonly ReaderNativeOutlineEntry[]): void => {
    for (const { title, location, items } of bookmarks) {
      const identity = documentCaptionIdentity(title);
      if (identity && (!category || identity.kind === category)) {
        const target = targetAt(location, identity.label, false);
        if (target) {
          const id = key(identity.kind, target);
          if (!entries.has(id)) entries.set(id, { ...target, kind: identity.kind, title });
        }
      }
      if (items?.length) visit(items);
    }
  };
  visit(outline);

  for (const { kind, label, title, association, location } of detected) {
    if (category && kind !== category) continue;
    const target = targetAt(location, label, true);
    if (!target) continue;
    const id = key(kind, target);
    const previous = entries.get(id);
    const landing =
      !previous ||
      association === 'geometry' ||
      association === 'backend' ||
      target.top > previous.top
        ? target
        : previous;
    // Keep the full detected title and land on the entire group when its geometry is known.
    entries.set(id, { ...landing, kind, title, label: previous?.label ?? label });
  }
  return Array.from(entries.values()).sort(
    (a, b) =>
      a.location.position.pageIndex - b.location.position.pageIndex ||
      captionOrdinal(a.label) - captionOrdinal(b.label) ||
      b.top - a.top,
  );
}

/** Semantic traversal over the Reader's shared native navigation host. */
export class ReaderNavigation {
  readonly #dependencies: ReaderNavigationDependencies;
  #captionLookup: (() => boolean) | null = null;
  readonly #landings = new WeakMap<
    ReaderViewRuntime,
    { document: Document; kind: CaptionKind; page: number; label: string }
  >();

  constructor(dependencies: ReaderNavigationDependencies) {
    this.#dependencies = dependencies;
  }

  /** Only the initiating view can cancel a lookup, and only before native navigation starts. */
  get captionJumpPending(): boolean {
    return this.#captionLookup?.() ?? false;
  }

  /** Uses authored, resolved Outline locations and the exact view's native history producer. */
  async traverseOutline(
    category: TargetKind,
    direction: -1 | 1,
    pdfWindow: PdfWindow,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!isCurrent()) return false;
    const { host, captions, showStatus, language, reader } = this.#dependencies;
    if (!host.canNavigate(pdfWindow)) {
      showStatus('✗ Outline navigation unavailable', 2000);
      return false;
    }
    const caption = category === 'heading' ? null : category;
    const lookup = caption ? () => isCurrent() : null;
    let outline;
    let local: readonly ReaderCaptionTarget[] | undefined;
    try {
      if (lookup) {
        this.#captionLookup = lookup;
        if (captions.state !== 'ready')
          showStatus(`→ ${t('reader.sidebar.captionsLoading', language())}`, 3000);
      }
      outline = await host.prepareOutline(pdfWindow, isCurrent);
      if (!outline?.isCurrent()) return false;
      if (caption) local = await captions.load();
      else await captions.loadHeadings();
    } finally {
      if (this.#captionLookup === lookup) this.#captionLookup = null;
    }
    if (!outline.isCurrent()) return false;

    const targets = caption
      ? captionCatalog(outline.outline, local ?? [], caption)
      : headingTargets(outline.outline, captions);
    if (!outline.isCurrent()) return false;
    if (!targets.length) {
      showStatus(
        !caption
          ? '✗ no headings in Outline'
          : t(
              captions.state === 'unavailable'
                ? 'reader.sidebar.captionsUnavailable'
                : caption === 'figure'
                  ? 'reader.navigation.noFigures'
                  : 'reader.navigation.noTables',
              language(),
            ),
        4500,
      );
      return false;
    }
    if (!readerWindow(reader)) return false;
    const distance = outline.distance();
    if (!outline.isCurrent()) return false;
    if (!distance) {
      showStatus('✗ PDF position unavailable', 2000);
      return false;
    }
    const relative = (target: Target) =>
      distance(target.location.position, target.top, target.clone);
    // Two columns may land on the same pixel. Continue by identity only until the user scrolls.
    const last = this.#landings.get(outline.view);
    const index =
      last?.kind === category && last.document === pdfWindow.document
        ? targets.findIndex(
            (target) =>
              target.label === last.label &&
              target.location.position.pageIndex === last.page &&
              relative(target) === 0,
          )
        : -1;
    const target =
      index >= 0
        ? targets[(index + direction + targets.length) % targets.length]
        : direction > 0
          ? (targets.find((target) => relative(target) > 0) ?? targets[0])
          : (targets.findLast((target) => relative(target) < 0) ?? targets[targets.length - 1]);
    return this.navigateTarget(
      pdfWindow,
      outline,
      target,
      caption,
      caption ? () => captions.sourceCurrent() : undefined,
    );
  }

  /** A caption choice uses the exact active view's native position/history producer. */
  async navigateCaption(
    target: ReaderCaptionTarget,
    pdfWindow: PdfWindow,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const { host } = this.#dependencies;
    return this.navigateTarget(
      pdfWindow,
      host.preparePositionNavigation(pdfWindow, isCurrent),
      target,
      target.kind,
    );
  }

  private async navigateTarget(
    pdfWindow: PdfWindow,
    origin: ReturnType<ReaderNavigationHost['preparePositionNavigation']>,
    target: Pick<Target, 'label' | 'location'>,
    caption: CaptionKind | null,
    targetCurrent?: () => boolean,
  ): Promise<boolean> {
    if (
      !origin ||
      !(await origin.navigate(target.location, targetCurrent)) ||
      !origin.isCurrent() ||
      targetCurrent?.() === false
    )
      return false;
    if (!caption || !target.label) return true;
    const { label, location } = target;
    const pageIndex = location.position.pageIndex;
    this.#landings.set(origin.view, {
      document: pdfWindow.document,
      kind: caption,
      page: pageIndex,
      label,
    });
    const language = this.#dependencies.language();
    const object = t(`reader.sidebar.${caption}`, language);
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
    return true;
  }
}
