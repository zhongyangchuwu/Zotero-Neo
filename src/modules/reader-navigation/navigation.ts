import type { BindingSnapshot } from '../../core/binding-types';
import { t } from '../../i18n';
import { shortcutsForAction } from '../../input/shortcut-catalog';
import { documentCaptionIdentity } from '../../document-analysis/local-rules';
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
  label: string;
  readonly clone: boolean;
}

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

function outlineTargets(
  outline: readonly ReaderNativeOutlineEntry[],
  category: TargetKind,
  captions: ReaderCaptionTargets,
  local?: readonly ReaderCaptionTarget[],
): Target[] {
  const targets: Target[] = [];
  const heading = category === 'heading';
  const visit = (entries: readonly ReaderNativeOutlineEntry[]): void => {
    for (const entry of entries) {
      const identity = heading ? null : documentCaptionIdentity(entry.title);
      const kind = heading ? outlineEntryKind(entry.title, 0) : identity?.kind;
      if (heading ? kind === 'section' || kind === 'subsection' : kind === category) {
        const correction = heading ? captions.headingPosition(entry) : null;
        const target = targetAt(
          correction ? { position: correction } : entry.location,
          identity?.label ?? '',
          correction !== null,
        );
        if (target) targets.push(target);
      }
      if (entry.items) visit(entry.items);
    }
  };
  visit(outline);
  if (local?.length) {
    const key = (target: Target) =>
      `${target.location.position.pageIndex}:${target.label.toLowerCase()}`;
    const byIdentity = new Map<string, number>();
    targets.forEach((target, index) => byIdentity.set(key(target), index));
    for (const caption of local) {
      if (caption.kind !== category) continue;
      const target = targetAt(caption.location, caption.label, true);
      if (!target) continue;
      const id = key(target);
      const index = byIdentity.get(id);
      if (index === undefined) {
        byIdentity.set(id, targets.length);
        targets.push(target);
      } else if (
        caption.association === 'geometry' ||
        caption.association === 'backend' ||
        target.top > targets[index].top
      ) {
        // Keep the numbered bookmark's ordering and label, but land at the entire group.
        target.label = targets[index].label;
        targets[index] = target;
      }
    }
  }
  return targets.sort(
    (a, b) =>
      a.location.position.pageIndex - b.location.position.pageIndex ||
      (local ? captionOrdinal(a.label) - captionOrdinal(b.label) : 0) ||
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

    const targets = outlineTargets(outline.outline, category, captions, local);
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
    const { host, captions } = this.#dependencies;
    return this.navigateTarget(
      pdfWindow,
      host.preparePositionNavigation(
        pdfWindow,
        () => isCurrent() && captions.sourceCurrent(target),
      ),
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
