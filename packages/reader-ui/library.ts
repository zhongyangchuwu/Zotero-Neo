import type { LibraryPaper, LibraryWindow, VisualRef } from '../../src/core/visual-library.ts';
import { createComparison } from './comparison.ts';
import { openLibraryLatex } from './equation-latex.ts';
import { LibraryGrid } from './library-grid.ts';
import type { LibraryLayoutMode } from './library-layout.ts';
import { filterLibrary, libraryFacets, libraryQuery, publicationYear } from './library-search.ts';
import { text } from './library-text.ts';
import type { Kind, VisualItem } from './model.ts';
import { button, el } from './view.ts';
import libraryStyle from './library.css?inline';
import byokStyle from './byok.css?inline';

type Tab = 'library' | 'compare';

function filterSelect(id: string, label: string) {
  const field = el('label', 'neo-library-field');
  const select = el('select');
  select.id = id;
  field.append(el('span', 'neo-library-field-label', label), select);
  return { field, select };
}

function fillSelect(
  select: HTMLSelectElement,
  all: string,
  items: readonly (readonly [string, string])[],
) {
  const selected = select.value;
  const savedLabel = select.selectedOptions[0]?.text;
  select.replaceChildren(new Option(all, ''));
  for (const [value, label] of items) select.add(new Option(label, value));
  if (selected && !items.some(([value]) => value === selected)) {
    const previous = new Option(savedLabel ?? selected, selected);
    previous.dataset.stale = 'true';
    select.add(previous);
  }
  select.value = selected;
}

const libraryWindow = window as LibraryWindow;
libraryWindow.NeoVisualLibrary = (host, initial, comparisonPending) => {
  const events = new AbortController();
  const { signal } = events;
  const style = el('style', '', `${libraryStyle}\n${byokStyle}`);
  document.head.append(style);

  const root = el('div');
  root.id = 'neo-visual-library';
  const header = el('header', 'neo-library-chrome');
  const title = el('h1', 'neo-library-name', text.title);
  const tabs = el('div', 'neo-library-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', text.tabs);
  const libraryTab = button(text.library, () => showTab('library'));
  libraryTab.id = 'neo-library-tab';
  const compareTab = button(text.compare, () => showTab('compare'));
  compareTab.id = 'neo-compare-tab';
  tabs.append(libraryTab, compareTab);
  header.append(title, tabs);

  const libraryPanel = el('section', 'neo-library-panel');
  libraryPanel.id = 'neo-library-panel';
  const comparePanel = el('section', 'neo-library-compare-panel');
  comparePanel.id = 'neo-compare-panel';
  comparePanel.hidden = true;
  const compareLoading = el('p', 'neo-library-compare-status', text.loading);
  compareLoading.hidden = !comparisonPending;
  compareLoading.setAttribute('role', 'status');
  comparePanel.append(compareLoading);
  for (const [tab, panel] of [
    [libraryTab, libraryPanel],
    [compareTab, comparePanel],
  ] as const) {
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
  }

  const status = el('div', 'neo-library-notification');
  status.setAttribute('role', 'status');
  const alert = el('div', 'neo-library-notification neo-library-notification-error');
  alert.setAttribute('role', 'alert');
  root.append(header, libraryPanel, comparePanel, status, alert);
  document.body.append(root);
  let closeLatex: (() => void) | undefined;
  function recognize(ref: VisualRef, item: VisualItem) {
    closeLatex?.();
    closeLatex = openLibraryLatex(root, host, ref, item, signal);
  }
  let notificationTimer = 0;
  function notify(message: string, error = false) {
    if (signal.aborted) return;
    clearTimeout(notificationTimer);
    status.textContent = error ? '' : message;
    alert.textContent = error ? message : '';
    notificationTimer = window.setTimeout(
      () => {
        status.textContent = '';
        alert.textContent = '';
      },
      error ? 8000 : 4500,
    );
  }

  const grid = new LibraryGrid(host, {
    async jump(ref: VisualRef) {
      try {
        await host.jump(ref);
      } catch {
        notify(text.jumpFailed, true);
      }
    },
    compare(ref, anchor) {
      comparison.add(ref, anchor);
    },
    recognize,
    restoreFocus() {
      search.focus({ preventScroll: true });
    },
  });
  const comparison = createComparison(
    host,
    initial,
    notify,
    () => showTab('compare', true),
    recognize,
  );
  comparePanel.append(comparison.element);

  const filters = el('div', 'neo-library-toolbar');
  const searchField = el('div', 'neo-library-search-field');
  const search = el('input');
  search.type = 'search';
  search.id = 'neo-library-search';
  search.placeholder = text.placeholder;
  search.maxLength = 320;
  search.setAttribute('aria-label', text.search);
  search.setAttribute('aria-keyshortcuts', 'Control+F Meta+F');
  searchField.append(search);
  const collection = filterSelect('neo-library-collection', text.collection);
  const tag = filterSelect('neo-library-tag', text.tag);
  const from = filterSelect('neo-library-year-from', text.from);
  const to = filterSelect('neo-library-year-to', text.to);
  from.field.classList.add('neo-library-year');
  to.field.classList.add('neo-library-year');
  const year = el('div', 'neo-library-year-range');
  year.setAttribute('role', 'group');
  year.setAttribute('aria-label', text.range);
  const dash = el('span', 'neo-library-year-dash', '–');
  dash.setAttribute('aria-hidden', 'true');
  year.append(
    el('span', 'neo-library-field-label neo-library-range-label', text.range),
    from.field,
    dash,
    to.field,
  );
  const kind = filterSelect('neo-library-kind', text.kind);
  fillSelect(kind.select, text.allKinds, [
    ['figure', text.figure],
    ['table', text.table],
    ['equation', text.equation],
  ]);
  fillSelect(collection.select, text.allCollections, []);
  fillSelect(tag.select, text.allTags, []);
  fillSelect(from.select, text.anyYear, []);
  fillSelect(to.select, text.anyYear, []);
  const layout = el('div', 'neo-library-layout');
  layout.setAttribute('role', 'group');
  layout.setAttribute('aria-label', text.layout);
  const waterfall = button(text.waterfall, () => setLayout('waterfall'));
  waterfall.id = 'neo-library-layout-waterfall';
  const papersButton = button(text.papers, () => setLayout('papers'));
  papersButton.id = 'neo-library-layout-papers';
  layout.append(waterfall, papersButton);
  filters.append(searchField, collection.field, tag.field, year, kind.field, layout);

  const summary = el('div', 'neo-library-summary');
  const count = el('span', 'neo-library-count');
  count.id = 'neo-library-count';
  count.setAttribute('role', 'status');
  const missing = el('span', 'neo-library-unavailable');
  summary.append(count, missing);
  const state = el('div', 'neo-library-state');
  const stateTitle = el('h2');
  const stateDetail = el('p');
  state.append(stateTitle, stateDetail);
  libraryPanel.append(filters, summary, grid.element, state);

  let mode: Tab = 'library';
  let layoutMode: LibraryLayoutMode = 'waterfall';
  let papers: LibraryPaper[] = [];
  let unavailable = 0;
  let loading = true;
  let hasResults = false;

  function syncVisibility() {
    grid.setVisible(mode === 'library' && hasResults && !document.hidden);
    comparison.setVisible(mode === 'compare' && !comparisonPending, !document.hidden);
  }

  function showTab(next: Tab, focus = false) {
    if (next !== mode) {
      closeLatex?.();
      closeLatex = undefined;
    }
    mode = next;
    const isLibrary = mode === 'library';
    libraryTab.setAttribute('aria-selected', String(isLibrary));
    compareTab.setAttribute('aria-selected', String(!isLibrary));
    libraryTab.tabIndex = isLibrary ? 0 : -1;
    compareTab.tabIndex = isLibrary ? -1 : 0;
    libraryPanel.hidden = !isLibrary;
    comparePanel.hidden = isLibrary;
    root.dataset.view = mode;
    if (focus) (isLibrary ? libraryTab : compareTab).focus();
    syncVisibility();
  }

  function updateLayoutButtons() {
    waterfall.setAttribute('aria-pressed', String(layoutMode === 'waterfall'));
    papersButton.setAttribute('aria-pressed', String(layoutMode === 'papers'));
    libraryPanel.dataset.layout = layoutMode;
  }

  function setLayout(next: LibraryLayoutMode) {
    if (next === layoutMode) return;
    layoutMode = next;
    updateLayoutButtons();
    render(true);
  }

  function render(reset = false) {
    const query = libraryQuery(search.value);
    const min = publicationYear(from.select.value);
    const max = publicationYear(to.select.value);
    const invalid = min !== null && max !== null && min > max;
    const matches = invalid
      ? []
      : filterLibrary(
          papers,
          {
            collection: collection.select.value,
            tag: tag.select.value,
            from: min,
            to: max,
            kind: kind.select.value as Kind | '',
          },
          query,
        );
    let total = 0;
    for (const { hits } of matches) total += hits.length;
    hasResults = total > 0;
    for (const input of [from.select, to.select]) {
      if (invalid) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
    const filterActive = !!(
      collection.select.value ||
      tag.select.value ||
      kind.select.value ||
      min !== null ||
      max !== null ||
      query
    );
    let statusText = '';
    let detail = '';
    let stateName = 'ready';
    if (loading) [stateName, statusText, detail] = ['loading', text.loading, text.loadingDetail];
    else if (invalid)
      [stateName, statusText, detail] = ['invalid', text.invalidRange, text.invalidRangeDetail];
    else if (!hasResults && !papers.length && unavailable)
      [stateName, statusText, detail] = ['unavailable', text.unavailable, text.unavailableDetail];
    else if (!hasResults && filterActive && papers.length)
      [stateName, statusText, detail] = ['filtered', text.noMatch, text.noMatchDetail];
    else if (!hasResults) [stateName, statusText, detail] = ['empty', text.none, text.noneDetail];
    libraryPanel.dataset.state = stateName;
    libraryPanel.setAttribute('aria-busy', String(loading));
    count.textContent = loading ? text.loading : text.counts(total, matches.length);
    missing.textContent = unavailable ? text.unavailableCount(unavailable) : '';
    stateTitle.textContent = statusText;
    stateDetail.textContent = detail;
    state.hidden = hasResults;
    if (!hasResults && grid.element.contains(document.activeElement))
      search.focus({ preventScroll: true });
    grid.element.hidden = !hasResults;
    grid.update(matches, query, layoutMode, reset);
    syncVisibility();
  }

  tabs.addEventListener(
    'keydown',
    (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        showTab(mode === 'library' ? 'compare' : 'library', true);
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        showTab(event.key === 'Home' ? 'library' : 'compare', true);
      }
    },
    { signal },
  );
  document.addEventListener('visibilitychange', syncVisibility, { signal });
  document.addEventListener(
    'keydown',
    (event) => {
      if (
        mode !== 'library' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey
      )
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.neo-comparison-dialog, [data-equation-latex]')) return;
      const editable = target?.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      );
      if (
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') ||
        (!event.ctrlKey && !event.metaKey && event.key === '/' && !editable)
      ) {
        event.preventDefault();
        search.focus();
        search.select();
      }
    },
    { signal },
  );
  search.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing) return;
      if (event.key === 'Escape' && search.value) {
        event.preventDefault();
        search.value = '';
        render(true);
      }
      if (
        event.key === 'ArrowDown' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        const first = grid.element.querySelector<HTMLButtonElement>('.neo-library-jump');
        if (!first) return;
        event.preventDefault();
        first.focus();
      }
    },
    { signal },
  );
  search.addEventListener(
    'input',
    (event) => {
      if (event instanceof InputEvent && event.isComposing) return;
      render(true);
    },
    { signal },
  );
  search.addEventListener('compositionend', () => render(true), { signal });
  for (const { select } of [collection, tag, from, to, kind]) {
    select.addEventListener(
      'change',
      () => {
        for (const option of select.querySelectorAll<HTMLOptionElement>('option[data-stale]')) {
          if (!option.selected) option.remove();
        }
        render(true);
      },
      { signal },
    );
  }

  showTab(comparisonPending ? 'compare' : 'library');
  updateLayoutButtons();
  render();
  return {
    update(updated, missingCount) {
      if (signal.aborted) return;
      papers = updated;
      unavailable = missingCount;
      loading = false;
      const facets = libraryFacets(papers);
      fillSelect(
        collection.select,
        text.allCollections,
        facets.collections.map(([id, name]) => [id, name || text.unknownCollection]),
      );
      fillSelect(
        tag.select,
        text.allTags,
        facets.tags.map((value) => [value, value]),
      );
      const years = facets.years.map((value) => [String(value), String(value)] as const);
      fillSelect(from.select, text.anyYear, years);
      fillSelect(to.select, text.anyYear, years);
      comparison.update(papers);
      render();
    },
    openComparison(paperIDs, groupName) {
      try {
        comparison.openComparison(paperIDs, groupName);
      } catch (error) {
        compareLoading.textContent = error instanceof Error ? error.message : String(error);
        throw error;
      }
      comparisonPending = false;
      compareLoading.hidden = true;
      showTab('compare');
    },
    destroy() {
      if (signal.aborted) return;
      // Don't leave Gecko focus on a matrix action restored by a closing dialog.
      if (root.contains(document.activeElement)) {
        document.body.tabIndex = -1;
        document.body.focus({ preventScroll: true });
        document.body.blur();
      }
      events.abort();
      closeLatex?.();
      closeLatex = undefined;
      clearTimeout(notificationTimer);
      grid.destroy();
      comparison.destroy();
      papers = [];
      root.replaceChildren();
      root.remove();
      style.remove();
    },
  };
};
