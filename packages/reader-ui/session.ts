import type {
  PaperDetectionMode,
  PaperJumpPin,
  PaperPinRaster,
  PaperVisualJump,
} from '../../src/core/paper-port';
import { createByok } from './byok.ts';
import { mountEditor } from './editor.ts';
import { footnoteDetails, Gallery, Inspector } from './gallery.ts';
import { extractBoxText, scanMentions } from './mentions.ts';
import { Overrides, regressionFixture } from './model.ts';
import type {
  Box,
  Change,
  Mention,
  PageInfo,
  PaperInput,
  PaperVisualIndexV1,
  VisualItem,
  WorkbenchServices,
} from './model.ts';
import type { PdfSource } from './pdf.ts';
import { equationAction, reviewFlags } from './reader-equation.ts';
import { PinDock, type PageActions } from './reader.ts';
import { ReaderOutput } from './reader-output.ts';
import { button, cropOf, el, errorText, label, thumbnail } from './view.ts';

export interface PageSurface {
  readonly element: HTMLElement;
  readonly toolbar: HTMLElement;
  readonly canvas: HTMLElement | null;
  readonly pageIndex: number;
  readonly coordinates?: Pick<PdfSource, 'project' | 'unproject'>;
  clickMode: 'pin' | 'jump';
  show(pageIndex: number, boxes?: Box[], notify?: boolean): void;
  refresh(items: VisualItem[]): void;
  setEditing(value: boolean): void;
  closePreview(): void;
  destroy(): void;
}

interface NativeSessionOptions {
  jump: PaperVisualJump;
  ready: boolean;
  needsUpgrade: boolean;
  reindex(mode?: PaperDetectionMode): void;
  detectionControls: HTMLElement;
  onIndexed(): void;
}

export interface IndexResult {
  index: PaperVisualIndexV1;
  overrides: Overrides;
  missingMentions: Set<string>;
  mode: PaperDetectionMode | 'legacy';
  needsUpgrade: boolean;
}

export interface WorkbenchSession {
  beginDetection(): void;
  showDetected(items: VisualItem[]): void;
  refreshDetectedMentions(): void;
  endDetection(result?: IndexResult, cancelled?: boolean): void;
  pinLocation(pin: PaperJumpPin, current: () => boolean, raster?: PaperPinRaster): Promise<boolean>;
  showTools(open: boolean): void;
  readonly settled: Promise<void>;
}

const shortcuts = [
  ['J / K', 'Next / previous visual'],
  ['Space', 'Inspect or return'],
  ['P', 'Pin for comparison'],
  ['G', 'Jump to original page'],
  ['E', 'Edit page boxes'],
  ['/', 'Search gallery'],
  ['Esc', 'Close active view'],
  ['?', 'Show shortcuts'],
  ['Ctrl / Cmd + click', 'Jump directly from a reference'],
];

const noVisuals: readonly VisualItem[] = [];

function sameBox(a: Box | null | undefined, b: Box | null | undefined) {
  return a === b || Boolean(a && b && a.every((coordinate, i) => coordinate === b[i]));
}

export function startSession(
  root: HTMLElement,
  host: WorkbenchServices,
  paper: PaperInput,
  pdf: PdfSource,
  index: PaperVisualIndexV1,
  overrides: Overrides,
  missingMentions: Set<string>,
  clickMode: 'pin' | 'jump',
  signal: AbortSignal,
  createPage: (actions: PageActions) => PageSurface,
  native?: NativeSessionOptions,
): WorkbenchSession {
  let items = overrides.items;
  let originals = new Map(index.items.map((item) => [item.id, item]));
  let hasIndex = native?.ready ?? true;
  let needsUpgrade = native?.needsUpgrade ?? false;
  let detecting = false;
  let beforeDetection:
    | { selection: string; mode: 'reader' | 'gallery'; directory: boolean }
    | undefined;
  let selected = items[0]?.id ?? '';
  let mode: 'reader' | 'gallery' = 'reader';
  let inspector: Inspector | undefined;
  let editing = false;
  let releaseEditor: (() => void) | undefined;
  let pending = Promise.resolve();
  let outputEdits = 0;
  let indexingReferences = false;
  let scanGeneration = 0;
  let toastTimer: number | undefined;
  let thumbScope = new AbortController();
  let thumbObserver: IntersectionObserver | undefined;
  const toolbar = el('header', 'workbench-toolbar');
  const app = el('div', 'workbench-layout');
  const nav = el('nav', 'directory');
  nav.setAttribute('aria-label', 'Visual directory');
  const directory = el('div', 'directory-rows');
  const stats = el('span', 'dim');
  const metadata = el('div', 'directory-header');
  const directoryFilter = el('select', 'directory-kind');
  directoryFilter.setAttribute('aria-label', 'Filter directory by kind');
  directoryFilter.add(new Option('All kinds', 'all'));
  directoryFilter.add(new Option('Figures', 'figure'));
  directoryFilter.add(new Option('Tables', 'table'));
  directoryFilter.add(new Option('Equations', 'equation'));
  directoryFilter.addEventListener('change', renderDirectory);
  metadata.append(el('h2', '', 'Visuals'), stats, directoryFilter);
  nav.append(metadata, directory);
  const main = el('div', 'workspace');
  const footer = el('footer', 'workbench-status');
  const scanStatus = el('span', 'dim');
  const storageStatus = el('span', 'dim', 'Local only');
  const toast = el('div', 'workbench-notice');
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  const shortcutsDialog = el('dialog', 'shortcuts');
  const heading = el('div', 'row');
  heading.append(
    el('h2', '', 'Keyboard shortcuts'),
    el('span', 'spacer'),
    button('×', () => shortcutsDialog.close(), 'Close shortcuts', 'close-button'),
  );
  shortcutsDialog.append(heading);
  for (const [key, name] of shortcuts) {
    const row = el('div', 'shortcut-row');
    row.append(el('span', '', name), el('kbd', '', key));
    shortcutsDialog.append(row);
  }
  const inspection = el('div', 'inspector-host');
  inspection.hidden = true;
  const editorRoot = el('div', 'editor-host');
  const byokRoot = el('div', 'byok-host');
  root.replaceChildren(
    toolbar,
    app,
    footer,
    inspection,
    editorRoot,
    byokRoot,
    shortcutsDialog,
    toast,
  );

  function notify(message: string) {
    if (signal.aborted) return;
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.hidden = false;
    toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, 4400);
  }
  function report(error: unknown) {
    notify(errorText(error));
  }
  const writeOutput = host.output?.bind(host);
  const output = writeOutput && new ReaderOutput(writeOutput, notify, signal);
  function syncOutput() {
    output?.update(
      detecting ? noVisuals : items,
      detecting || !hasIndex || editing || outputEdits > 0,
      indexingReferences,
    );
  }
  function savePreference(key: string, value: unknown) {
    void host.preferences.write(key, value).catch(report);
  }

  const reader = createPage({
    pin,
    inspect,
    original,
    error: report,
    pageChanged(page, boxes) {
      if (editing) {
        releaseEditor?.();
        releaseEditor = undefined;
      }
      if (!boxes.length) {
        const onPage = items.find((item) => item.pageIndex === page.pageIndex);
        if (onPage) select(onPage.id);
      }
      host.jump?.({ documentId: paper.id, pageIndex: page.pageIndex, boxes });
    },
    painted(page, image) {
      if (editing) attachEditor(page, image);
      if (root.dataset.indexed === 'pending-paint') root.dataset.indexed = 'true';
    },
  });
  reader.clickMode = clickMode;
  const dock = new PinDock(pdf, inspect, notify);
  const byok = createByok({
    root: byokRoot,
    host,
    pdf,
    docHash: index.docHash,
    signal,
    onApply: (changes) => commit(changes, true),
    onUndo: (ids) => update(() => overrides.undo(ids), true),
    onError: report,
  });
  const galleryActions = {
    select,
    inspect,
    original,
    jump,
    pin,
    step,
    closeInspector,
    read: (item: VisualItem) => {
      if (item.kind !== 'equation' && !detecting && hasIndex) byok.read(item);
    },
    latex: (item: VisualItem) => {
      if (!detecting && hasIndex && item.kind === 'equation' && item.subjectBox) byok.latex(item);
    },
    edit: (item: VisualItem) => edit(item),
    refine: (pageIndex: number) => {
      if (!detecting && hasIndex)
        byok.refine(
          index.pages[pageIndex],
          items.filter((item) => item.pageIndex === pageIndex),
        );
    },
  };
  const gallery = new Gallery(pdf, galleryActions, output);
  gallery.element.hidden = true;
  main.append(reader.element, gallery.element);
  app.append(nav, main, dock.element);

  const launcher = button(
    hasIndex ? 'Figures' : 'Index figures',
    () => {
      if (!hasIndex && !root.dataset.detection) native?.reindex();
      else showTools(true);
    },
    hasIndex ? 'Figure tools' : 'Index figures',
    'paper-launcher',
  );
  launcher.setAttribute('aria-expanded', 'false');
  const upgradeControl = native
    ? button('Upgrade index', () => native.reindex('precise'), undefined, 'paper-upgrade')
    : undefined;
  if (native && upgradeControl) {
    nav.hidden = true;
    const launchers = el('div', 'paper-launchers');
    launchers.append(launcher, upgradeControl);
    root.append(launchers);
    toolbar.after(native.detectionControls);
  }

  function showTools(open: boolean, focus = open) {
    if (!native) return;
    root.dataset.tools = open ? 'open' : 'closed';
    launcher.setAttribute('aria-expanded', String(open));
    if (open) {
      if (focus) root.focus({ preventScroll: true });
    } else {
      changeView('reader');
      showDirectory(false);
      root.blur();
    }
  }
  const directoryControl = button(
    '☰',
    () => showDirectory(nav.hidden),
    'Toggle directory',
    'icon-button',
  );
  function showDirectory(open: boolean) {
    nav.hidden = !open;
    directoryControl.setAttribute('aria-expanded', String(open));
  }
  showDirectory(!nav.hidden);
  const views = el('div', 'segmented');
  const readControl = button('Reader', () => changeView('reader'));
  const galleryControl = button('Gallery', () => changeView('gallery'));
  views.append(readControl, galleryControl);
  const citationMode = el('select', 'citation-mode');
  citationMode.setAttribute('aria-label', 'Reference click action');
  citationMode.add(new Option('Click: pin', 'pin'));
  citationMode.add(new Option('Click: jump', 'jump'));
  citationMode.value = clickMode;
  citationMode.addEventListener('change', () => {
    reader.clickMode = citationMode.value === 'jump' ? 'jump' : 'pin';
    savePreference('citation-mode', reader.clickMode);
  });
  const editControl = button('Edit boxes', () =>
    editing ? closeEditor() : edit(mode === 'gallery' ? current() : undefined),
  );
  const vlmControl = button('VLM refine page', () =>
    galleryActions.refine(
      mode === 'gallery' ? (current()?.pageIndex ?? reader.pageIndex) : reader.pageIndex,
    ),
  );
  const reindexControl = native ? button('Re-index figures', () => native.reindex()) : undefined;
  const quickControl = native
    ? button('Quick', () => native.reindex('quick'), undefined, 'detector-choice')
    : undefined;
  const preciseControl = native
    ? button('Precise', () => native.reindex('precise'), undefined, 'detector-choice')
    : undefined;
  if (reindexControl) reindexControl.dataset.reindex = '';
  function updateIndexControls() {
    editControl.disabled = vlmControl.disabled = detecting || !hasIndex;
    if (reindexControl) reindexControl.hidden = detecting || !hasIndex;
    if (quickControl) quickControl.hidden = detecting || !hasIndex;
    if (preciseControl) preciseControl.hidden = detecting || !hasIndex;
    if (upgradeControl) upgradeControl.hidden = detecting || !needsUpgrade;
  }
  const themeControl = button(
    '',
    () => {
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      updateTheme();
      savePreference('theme', root.dataset.theme);
    },
    undefined,
    'icon-button',
  );
  function updateTheme() {
    const isDark = root.dataset.theme === 'dark';
    themeControl.setAttribute(
      'aria-label',
      isDark ? 'Switch to light theme' : 'Switch to dark theme',
    );
    themeControl.textContent = isDark ? '☀' : '◐';
  }
  updateTheme();
  toolbar.append(
    directoryControl,
    views,
    reader.toolbar,
    el('span', 'spacer'),
    citationMode,
    editControl,
    vlmControl,
    ...(reindexControl ? [reindexControl] : []),
    button('BYOK', byok.settings, 'BYOK settings'),
    native
      ? button('×', () => showTools(false), 'Close figure tools', 'close-button')
      : themeControl,
    button('?', () => shortcutsDialog.showModal(), 'Keyboard shortcuts', 'icon-button'),
  );
  if (quickControl && preciseControl) toolbar.append(quickControl, preciseControl);
  const title = el('span', 'paper-title', paper.title);
  title.title = paper.title;
  footer.append(title, el('span', 'spacer'), scanStatus, storageStatus);

  function current() {
    return items.find((item) => item.id === selected);
  }

  function select(id: string) {
    selected = id;
    directory.querySelectorAll<HTMLElement>('[data-directory-item]').forEach((row) => {
      row.setAttribute('aria-current', String(row.dataset.directoryItem === id));
    });
    if (mode === 'gallery') gallery.select(id);
  }

  function showGallery() {
    gallery.show(items, selected, detecting || !hasIndex);
  }

  function renderDirectory() {
    const focus = document.activeElement as HTMLElement | null;
    const active = directory.contains(focus) ? focus : null;
    const focusedNote = active?.closest<HTMLDetailsElement>('details[data-footnotes]');
    const focusedItem = active?.dataset.directoryItem ?? active?.dataset.equationRecognize;
    const openNotes = new Set<string>();
    directory
      .querySelectorAll<HTMLDetailsElement>('details[data-footnotes][open]')
      .forEach((note) => openNotes.add(note.dataset.footnotes!));
    let nextFocus: HTMLElement | undefined;
    thumbScope.abort();
    thumbScope = new AbortController();
    const thumbSignal = thumbScope.signal;
    thumbObserver?.disconnect();
    const pendingThumbs = new Map<Element, VisualItem>();
    thumbObserver = new IntersectionObserver(
      (entries) => {
        if (thumbSignal.aborted) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const item = pendingThumbs.get(entry.target);
          if (!item) continue;
          pendingThumbs.delete(entry.target);
          thumbObserver?.unobserve(entry.target);
          const equation = item.kind === 'equation';
          void thumbnail(
            pdf,
            item,
            entry.target as HTMLElement,
            equation ? 72 : 54,
            equation ? 30 : 40,
            thumbSignal,
          );
        }
      },
      { root: directory, rootMargin: '90px' },
    );
    const rows = document.createDocumentFragment();
    const groups = new Map<number, HTMLElement>();
    const sorted = [...items].sort((a, b) => a.pageIndex - b.pageIndex);
    const counts = { figure: 0, table: 0, equation: 0 };
    for (const item of sorted) counts[item.kind]++;
    stats.textContent = (['figure', 'table', 'equation'] as const)
      .map((kind) => `${counts[kind]} ${kind}${counts[kind] === 1 ? '' : 's'}`)
      .join(' · ');
    const kind = directoryFilter.value;
    for (const item of sorted) {
      if (kind !== 'all' && kind !== item.kind) continue;
      let group = groups.get(item.pageIndex);
      if (!group) {
        const section = el('details', 'page-branch');
        section.open = true;
        const summary = el('summary', '', `Page ${item.pageIndex + 1}`);
        group = el('div');
        section.append(summary, group);
        rows.append(section);
        groups.set(item.pageIndex, group);
      }
      const row = button(
        '',
        () => {
          select(item.id);
          inspect(item);
        },
        `Inspect ${label(item)} on page ${item.pageIndex + 1}`,
        'directory-item',
      );
      row.dataset.directoryItem = item.id;
      row.dataset.kind = item.kind;
      if (item.id === focusedItem) nextFocus = row;
      row.setAttribute('aria-current', String(item.id === selected));
      row.title = item.caption;
      const thumb = el('span', 'directory-image');
      pendingThumbs.set(thumb, item);
      thumbObserver.observe(thumb);
      const brief = el('span', 'directory-copy');
      brief.append(el('strong', '', label(item)));
      const caption = item.caption.split('\n', 1)[0];
      if (caption || item.kind !== 'equation')
        brief.append(el('span', '', caption || 'No caption'));
      if (reviewFlags(item).length) brief.append(el('span', 'review-flag', 'Needs review'));
      row.append(thumb, brief);
      if (item.kind === 'equation') {
        const shell = el('div', 'directory-equation');
        const action = equationAction(item, galleryActions.latex, !detecting && hasIndex);
        if (active?.dataset.equationRecognize === item.id && !action.disabled) nextFocus = action;
        shell.append(row, action);
        group.append(shell);
      } else group.append(row);
      const notes = footnoteDetails(item);
      if (notes) {
        notes.open = openNotes.has(item.id);
        if (focusedNote?.dataset.footnotes === item.id)
          nextFocus = notes.querySelector('summary') ?? undefined;
        group.append(notes);
      }
    }
    if (!items.length)
      rows.append(
        el(
          'p',
          'dim',
          detecting || !hasIndex ? 'No visuals yet.' : 'Use Edit boxes to draw missing visuals.',
        ),
      );
    else if (!groups.size) rows.append(el('p', 'dim', 'No visuals of this kind.'));
    directory.replaceChildren(rows);
    nextFocus?.focus({ preventScroll: true });
  }

  function renderVisuals(refreshPins: boolean) {
    syncOutput();
    if (!current()) selected = items[0]?.id ?? '';
    renderDirectory();
    reader.refresh(items);
    if (refreshPins) dock.refresh(items);
    if (mode === 'gallery') showGallery();
    if (inspector) {
      const next = current();
      if (!next) closeInspector();
      else if (refreshPins || inspector.item !== next) inspect(next);
    }
  }

  function restoreIndexMentions() {
    // Stored overrides can carry old citation snapshots. Renamed targets are
    // rescanned; matching identities get the current index's citations.
    for (const item of items) {
      const prior = originals.get(item.id);
      if (prior && prior !== item && prior.kind === item.kind && prior.label === item.label)
        item.mentions = prior.mentions;
    }
  }

  function beginDetection() {
    beforeDetection = { selection: selected, mode, directory: !nav.hidden };
    detecting = true;
    scanGeneration++;
    indexingReferences = false;
    output?.clear();
    syncOutput();
    root.dataset.indexed = 'false';
    scanStatus.textContent = '';
    closeInspector();
    showTools(true);
    showDirectory(true);
    changeView('gallery');
    updateIndexControls();
    if (!hasIndex) renderDirectory();
  }

  function showDetected(next: VisualItem[]) {
    items = next;
    renderVisuals(false);
  }

  function refreshDetectedMentions() {
    reader.refresh(items);
    inspector?.refreshDiscussion(false);
  }

  function endDetection(result: IndexResult | undefined, cancelled = false) {
    const previous = beforeDetection;
    beforeDetection = undefined;
    detecting = false;
    if (result) {
      ({ index, overrides, missingMentions, needsUpgrade } = result);
      originals = new Map(index.items.map((item) => [item.id, item]));
      hasIndex = true;
      launcher.textContent = 'Figures';
      launcher.setAttribute('aria-label', 'Figure tools');
    } else if (previous) {
      selected = previous.selection;
      showDirectory(previous.directory);
    }
    items = overrides.items;
    if (result) restoreIndexMentions();
    else if (previous) changeView(previous.mode);
    if (hasIndex) startIndex();
    updateIndexControls();
    renderVisuals(true);
    if (!hasIndex && cancelled) showTools(false);
  }

  function refreshVisuals() {
    const previous = items;
    items = overrides.items;
    // Geometry changes affect exclusion zones only on the edited pages. New or
    // renamed targets can change citation matches anywhere in the document.
    const changedPages = new Set<number>();
    let fullScan = previous.length !== items.length;
    for (const [i, item] of items.entries()) {
      const prior = previous[i];
      if (prior === item) continue;
      if (prior?.id !== item.id || prior.label !== item.label || prior.kind !== item.kind) {
        fullScan = true;
        break;
      }
      item.mentions = prior.mentions;
      changedPages.add(item.pageIndex);
    }
    if (fullScan || changedPages.size) startIndex(fullScan ? undefined : changedPages);
    renderVisuals(true);
  }

  function changeView(next: 'reader' | 'gallery') {
    closeInspector();
    if (editing) closeEditor();
    mode = next;
    if (native) root.dataset.mode = next;
    reader.closePreview();
    reader.element.hidden = mode !== 'reader';
    reader.toolbar.hidden = mode !== 'reader';
    citationMode.hidden = mode !== 'reader';
    gallery.element.hidden = mode !== 'gallery';
    readControl.setAttribute('aria-pressed', String(mode === 'reader'));
    galleryControl.setAttribute('aria-pressed', String(mode === 'gallery'));
    if (mode === 'gallery') showGallery();
    else {
      gallery.suspend();
      output?.clear();
    }
    if (native && mode === 'gallery') root.focus({ preventScroll: true });
  }

  function pin(item: VisualItem) {
    select(item.id);
    dock.pin(item);
    if (inspector) closeInspector();
    showTools(true);
  }

  async function pinLocation(
    pin: PaperJumpPin,
    current: () => boolean,
    raster?: PaperPinRaster,
  ): Promise<boolean> {
    const available = () => !signal.aborted && !editing && !shortcutsDialog.open && current();
    if (!available()) return false;
    const page = pin.detachedPage ?? (await pdf.info(pin.pageIndex));
    if (!available() || !dock.pinLocation(pin, page, raster)) return false;
    closeInspector(false);
    showTools(true, false);
    return true;
  }

  function jump(pageIndex: number, boxes: Box[], target?: string) {
    changeView('reader');
    if (native)
      native.jump(pageIndex, target, boxes.length === 1 ? boxes[0] : undefined, () =>
        reader.show(pageIndex, boxes),
      );
    else reader.show(pageIndex, boxes);
  }
  function original(item: VisualItem) {
    select(item.id);
    const box = cropOf(item);
    jump(item.pageIndex, box ? [box] : [], label(item) || item.id);
  }

  function inspect(item: VisualItem, mention?: Mention) {
    showTools(true);
    if (editing) closeEditor();
    reader.closePreview();
    select(item.id);
    inspector?.destroy();
    inspector = new Inspector(
      pdf,
      item,
      galleryActions,
      mode === 'gallery' ? gallery.query : '',
      root.dataset.indexed === 'true',
      !detecting && hasIndex,
      output,
    );
    inspection.replaceChildren(inspector.element);
    inspection.hidden = false;
    toolbar.inert = app.inert = true;
    inspector.element.tabIndex = -1;
    inspector.element.focus({ preventScroll: true });
    if (mention) inspector.focusDiscussion(mention);
  }
  function closeInspector(focus = true) {
    if (!inspector) return;
    inspector.destroy();
    inspector = undefined;
    inspection.hidden = true;
    toolbar.inert = app.inert = false;
    if (focus) root.focus({ preventScroll: true });
  }

  function step(direction: number) {
    const kind = nav.hidden ? 'all' : directoryFilter.value;
    const list =
      mode === 'gallery'
        ? gallery.visible
        : kind === 'all'
          ? items
          : items.filter((item) => item.kind === kind);
    if (!list.length) return;
    const from = list.findIndex((item) => item.id === selected);
    let nextIndex = (from + direction + list.length) % list.length;
    if (from < 0) nextIndex = direction < 0 ? list.length - 1 : 0;
    const next = list[nextIndex];
    select(next.id);
    if (inspector) inspect(next);
    else if (mode === 'gallery') gallery.select(next.id, true);
    else original(next);
  }

  function edit(item?: VisualItem) {
    if (detecting || !hasIndex) return;
    const index = item?.pageIndex ?? reader.pageIndex;
    changeView('reader');
    if (item) select(item.id);
    else if (current()?.pageIndex !== index)
      select(items.find((row) => row.pageIndex === index)?.id ?? '');
    editing = true;
    syncOutput();
    reader.setEditing(true);
    root.classList.add('editing');
    if (native) root.focus({ preventScroll: true });
    editControl.textContent = 'Done editing';
    reader.show(index, [], false);
  }

  function closeEditor() {
    editing = false;
    syncOutput();
    releaseEditor?.();
    releaseEditor = undefined;
    editorRoot.replaceChildren();
    reader.setEditing(false);
    reader.refresh(items);
    root.classList.remove('editing');
    editControl.textContent = 'Edit boxes';
  }

  function exportPage(pageIndex: number) {
    void pending
      .then(async () => {
        if (signal.aborted) return;
        const fixture = regressionFixture(paper, index, items, pageIndex);
        const filename = `regression.${index.docHash.slice(0, 12)}.p${pageIndex + 1}.json`;
        if (host.exportFixture) {
          if (await host.exportFixture(filename, fixture)) notify('Regression case exported');
          return;
        }
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(fixture, null, 2) + '\n'], { type: 'application/json' }),
        );
        const download = el('a');
        download.href = url;
        download.download = filename;
        download.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      })
      .catch(report);
  }

  function attachEditor(page: PageInfo, image: HTMLElement) {
    releaseEditor?.();
    editorRoot.replaceChildren();
    const local = items.filter((item) => item.pageIndex === page.pageIndex);
    const first = local.find((item) => item.id === selected) ?? local[0];
    if (first) select(first.id);
    releaseEditor = mountEditor({
      deleted: overrides
        .changedIds(page.pageIndex)
        .filter((id) => !local.some((item) => item.id === id))
        .map((id) => {
          const source = index.items.find((item) => item.id === id);
          return { id, label: source ? label(source) : 'deleted visual' };
        }),
      root: editorRoot,
      image,
      page,
      items: local,
      selectedId: first?.id ?? null,
      project: (box) => (reader.coordinates ?? pdf).project(page.pageIndex, box),
      unproject: (box) => (reader.coordinates ?? pdf).unproject(page.pageIndex, box),
      onSelect: select,
      onError: report,
      onClose: closeEditor,
      onCommit: (changes) => {
        void commit(
          changes,
          changes.some((change) => !change.item),
        );
      },
      onUndo: (id) => update(() => overrides.undo([id]), true),
      onReset: () => update(() => overrides.reset(), true),
      onExport: () => exportPage(page.pageIndex),
    });
  }

  function update(action: () => Promise<void>, remount: boolean) {
    if (detecting || !hasIndex) return Promise.reject(new Error('Finish indexing before editing.'));
    outputEdits++;
    syncOutput();
    storageStatus.textContent = 'Saving…';
    const operation = pending.then(async () => {
      signal.throwIfAborted();
      await action();
      if (signal.aborted) return;
      storageStatus.textContent = 'Saved locally';
      if (!detecting) {
        refreshVisuals();
        if (editing && remount && reader.canvas)
          attachEditor(index.pages[reader.pageIndex], reader.canvas);
      }
    });
    pending = operation
      .catch((error) => {
        if (signal.aborted) return;
        storageStatus.textContent = 'Save failed';
        report(error);
        if (!detecting) {
          refreshVisuals();
          if (editing && reader.canvas) attachEditor(index.pages[reader.pageIndex], reader.canvas);
        }
      })
      .finally(() => {
        outputEdits--;
        if (!signal.aborted) syncOutput();
      });
    return operation;
  }

  function commit(changes: Change[], remount: boolean) {
    return update(async () => {
      const committed = overrides.items;
      for (const { id, item } of changes) {
        if (!item) continue;
        const old = committed.find((row) => row.id === id);
        if (item.captionBox && !sameBox(item.captionBox, old?.captionBox)) {
          item.caption =
            (await extractBoxText(pdf, item.pageIndex, item.captionBox)) || item.caption;
        } else if (old && item.captionBox) item.caption = old.caption;
        if (!item.captionBox) item.caption = '';
        item.footnotes = await Promise.all(
          item.footnoteBoxes.map(async (box, i) => {
            const previous = old?.footnoteBoxes.findIndex((prior) => sameBox(prior, box));
            if (old && previous !== undefined && previous >= 0)
              return old.footnotes[previous] ?? '';
            return (await extractBoxText(pdf, item.pageIndex, box)) || item.footnotes[i] || '';
          }),
        );
        item.flags = item.flags.filter(
          (flag) => flag !== 'missing-subject' && flag !== 'missing-caption',
        );
        if (!item.subjectBox) item.flags.push('missing-subject');
        if (!item.captionBox && item.kind !== 'equation') item.flags.push('missing-caption');
        item.mentions =
          old && old.label === item.label && old.kind === item.kind ? old.mentions : [];
      }
      await overrides.apply(changes);
    }, remount);
  }

  function startIndex(changedPages?: Set<number>) {
    if (root.dataset.indexed !== 'true') changedPages = undefined;
    root.dataset.indexed = 'false';
    indexingReferences = true;
    const generation = ++scanGeneration;
    syncOutput();
    void indexReferences(generation, changedPages)
      .catch((error) => {
        if (signal.aborted || generation !== scanGeneration) return;
        scanStatus.textContent = 'Reference indexing failed';
        report(error);
      })
      .finally(() => {
        if (signal.aborted || generation !== scanGeneration) return;
        indexingReferences = false;
        syncOutput();
      });
  }

  async function indexReferences(generation: number, changedPages?: Set<number>) {
    const order = changedPages
      ? [...changedPages]
      : [
          reader.pageIndex,
          ...index.pages.map((page) => page.pageIndex).filter((i) => i !== reader.pageIndex),
        ];
    const targets = items.filter((item) => {
      const original = originals.get(item.id);
      return (
        missingMentions.has(item.id) ||
        !original ||
        item.label !== original.label ||
        item.kind !== original.kind
      );
    });
    for (const item of targets) {
      item.mentions = changedPages
        ? item.mentions.filter((m) => !changedPages.has(m.pageIndex))
        : [];
    }
    if (targets.length) {
      for (const [n, pageIndex] of order.entries()) {
        signal.throwIfAborted();
        if (generation !== scanGeneration) return;
        scanStatus.textContent = `Indexing references · ${n + 1}/${order.length}`;
        const matches = await scanMentions(pdf, items, pageIndex);
        if (signal.aborted || generation !== scanGeneration) return;
        for (const item of targets) {
          const result = matches.get(item.id);
          if (result) item.mentions.push(...result);
        }
        if (reader.pageIndex === pageIndex) reader.refresh(items);
      }
      for (const item of targets) item.mentions.sort((a, b) => a.pageIndex - b.pageIndex);
    }
    if (signal.aborted || generation !== scanGeneration) return;
    root.dataset.indexed = native || reader.canvas || mode === 'gallery' ? 'true' : 'pending-paint';
    const references = items.reduce((count, item) => count + item.mentions.length, 0);
    scanStatus.textContent = `${references} reference${references === 1 ? '' : 's'}`;
    reader.refresh(items);
    if (mode === 'gallery') showGallery();
    inspector?.refreshDiscussion(true);
    native?.onIndexed();
  }

  function shortcut(event: KeyboardEvent) {
    if (
      (event.defaultPrevented && !(native && event.key === 'Escape')) ||
      event.isComposing ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      shortcutsDialog.open
    )
      return;
    const target = event.target as HTMLElement;
    if (native && (!target?.closest || !root.contains(target) || root.dataset.tools !== 'open'))
      return;
    if (target.closest('dialog')) return;
    const key = event.key.toLowerCase();
    // Leave Space to focused controls in the Zotero window and on output surfaces.
    if (
      key === ' ' &&
      (target.closest('summary') || ((native || output) && target.closest('button, a')))
    )
      return;
    if (
      target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox]',
      )
    ) {
      if (key === 'escape') {
        event.preventDefault();
        event.stopPropagation();
        target.blur();
        root.focus({ preventScroll: true });
      }
      return;
    }
    if (editing) {
      if (key === 'escape' && !editorRoot.querySelector('.pvi-editor-drawing')) closeEditor();
      else if (key === 'e') closeEditor();
      else return;
    } else if (key === '?') shortcutsDialog.showModal();
    else if (key === '/') {
      changeView('gallery');
      gallery.search.focus();
      gallery.search.select();
    } else if (key === 'escape') {
      if (inspector) closeInspector();
      else if (mode === 'gallery') {
        if (!gallery.closeMenu(true)) changeView('reader');
      } else if (native && root.dataset.tools === 'open') showTools(false);
      else reader.closePreview();
    } else if (key === 'j' || key === 'k') step(key === 'j' ? 1 : -1);
    else if (key === 'e' && !detecting && hasIndex)
      edit(inspector || mode === 'gallery' ? current() : undefined);
    else if (key === ' ' && inspector) closeInspector();
    else if (key === ' ' || key === 'p' || key === 'g') {
      const item = current();
      if (!item || (mode === 'gallery' && !gallery.visible.length)) return;
      if (key === ' ') inspect(item);
      else if (key === 'p') pin(item);
      else original(item);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  // Zotero's PDF view stops J/K/P during window capture. Never dispatch keys
  // for document text, the outer Reader chrome, an IME, or a native note.
  if (native) window.addEventListener('keydown', shortcut, { capture: true, signal });
  else root.addEventListener('keydown', shortcut, { signal });

  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(toastTimer);
      thumbScope.abort();
      thumbObserver?.disconnect();
      releaseEditor?.();
      inspector?.destroy();
      gallery.suspend();
      dock.destroy();
      reader.destroy();
      byok.destroy();
      root.classList.remove('editing');
    },
    { once: true },
  );
  if (native && hasIndex) restoreIndexMentions();
  changeView('reader');
  renderDirectory();
  const opening = Math.max(0, Math.min(index.pages.length - 1, paper.startPage ?? 0));
  reader.refresh(items);
  if (!native) {
    reader.show(opening, [], false);
    root.focus({ preventScroll: true });
  }
  updateIndexControls();
  if (hasIndex) startIndex();
  else syncOutput();
  return {
    beginDetection,
    showDetected,
    refreshDetectedMentions,
    endDetection,
    showTools,
    pinLocation,
    get settled() {
      return pending;
    },
  };
}
