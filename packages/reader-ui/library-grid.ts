import { visualLabel } from '../../src/core/visual-label.ts';
import type { LibraryHost, VisualRef } from '../../src/core/visual-library.ts';
import {
  adjacentLibraryTile,
  layoutLibrary,
  PAPER_HEADER,
  visibleLibraryTiles,
  type LibraryLayout,
  type LibraryLayoutMode,
  type LibraryTile,
} from './library-layout.ts';
import { LibraryPreviews } from './library-previews.ts';
import {
  libraryExcerpts,
  paperDetails,
  paperTitle,
  type LibraryMatch,
  type LibraryQuery,
} from './library-search.ts';
import { text } from './library-text.ts';
import type { VisualItem } from './model.ts';
import { button, el } from './view.ts';

interface GridActions {
  jump(ref: VisualRef): void;
  compare(ref: VisualRef, anchor: HTMLElement): void;
  recognize(ref: VisualRef, item: VisualItem): void;
  restoreFocus(): void;
}

interface Card {
  node: HTMLElement;
  preview: HTMLElement;
}

interface CardFocus extends VisualRef {
  action: 'jump' | 'compare' | 'latex';
}

export class LibraryGrid {
  readonly element = el('div', 'neo-library-results');
  readonly #canvas = el('div', 'neo-library-canvas');
  readonly #tileLayer = el('div', 'neo-library-tiles');
  readonly #headingLayer = el('div', 'neo-library-headings');
  readonly #previews: LibraryPreviews;
  readonly #resize: ResizeObserver;
  readonly #events = new AbortController();
  readonly #cards = new Map<LibraryTile, Card>();
  readonly #tileByCard = new WeakMap<Element, LibraryTile>();
  readonly #headings = new Map<number, HTMLElement>();
  #matches: readonly LibraryMatch[] = [];
  #query: LibraryQuery | null = null;
  #mode: LibraryLayoutMode = 'waterfall';
  #layout?: LibraryLayout;
  #width = 0;
  #frame = 0;
  #visible = false;
  #focus?: CardFocus;

  constructor(
    host: LibraryHost,
    readonly actions: GridActions,
  ) {
    this.element.id = 'neo-library-results';
    this.element.setAttribute('role', 'region');
    this.element.setAttribute('aria-label', text.results);
    this.element.tabIndex = -1;
    this.#canvas.append(this.#tileLayer, this.#headingLayer);
    this.element.append(this.#canvas);
    this.#previews = new LibraryPreviews(this.element, host);
    this.#resize = new ResizeObserver(() => this.#schedule());
    this.#resize.observe(this.element);
    const { signal } = this.#events;
    this.element.addEventListener('scroll', () => this.#schedule(), { signal, passive: true });
    this.element.addEventListener('focusout', () => this.#schedule(), { signal });
    this.element.addEventListener('keydown', (event) => this.#onKey(event), { signal });
  }

  update(
    matches: LibraryMatch[],
    query: LibraryQuery | null,
    mode: LibraryLayoutMode,
    reset: boolean,
  ) {
    this.#matches = matches;
    this.#query = query;
    this.#mode = mode;
    this.#layout = undefined;
    if (reset) this.element.scrollTo(0, 0);
    this.#schedule();
  }

  setVisible(visible: boolean) {
    if (this.#visible === visible) return;
    this.#visible = visible;
    if (visible) this.#schedule();
    else {
      cancelAnimationFrame(this.#frame);
      this.#frame = 0;
      this.#clear();
    }
  }

  destroy() {
    this.setVisible(false);
    this.#events.abort();
    this.#resize.disconnect();
    this.#previews.destroy();
  }

  #saveFocus() {
    const active = document.activeElement;
    const card = active?.closest('.neo-library-card');
    const focused = card && this.#tileByCard.get(card);
    if (!focused) return;
    this.#focus = {
      paper: focused.paper.id,
      item: focused.hit.item.id,
      action: active?.classList.contains('neo-library-compare')
        ? 'compare'
        : active?.classList.contains('neo-library-latex')
          ? 'latex'
          : 'jump',
    };
  }

  #schedule() {
    if (!this.#visible || this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      const width = this.element.clientWidth;
      if (!width) return;
      if (!this.#layout || width !== this.#width) {
        this.#saveFocus();
        this.#clear();
        this.#width = width;
        this.#layout = layoutLibrary(this.#matches, this.#mode, width);
        this.#canvas.style.width = `${this.#layout.width}px`;
        this.#canvas.style.height = `${this.#layout.height}px`;
      }
      if (this.#restoreFocus(this.#layout)) return;
      this.#paint(this.#layout);
    });
  }

  #clear() {
    for (const { preview } of this.#cards.values()) this.#previews.remove(preview);
    this.#cards.clear();
    this.#headings.clear();
    this.#tileLayer.replaceChildren();
    this.#headingLayer.replaceChildren();
  }

  #restoreFocus(layout: LibraryLayout): boolean {
    const target = this.#focus;
    if (!target) return false;
    this.#focus = undefined;
    for (const lane of layout.lanes) {
      const tile = lane.tiles.find(
        ({ paper, hit }) => paper.id === target.paper && hit.item.id === target.item,
      );
      if (!tile) continue;
      this.#focusTile(layout, tile, target.action);
      return true;
    }
    this.actions.restoreFocus();
    return false;
  }

  #paint(layout: LibraryLayout) {
    const {
      scrollLeft: left,
      scrollTop: top,
      clientWidth: width,
      clientHeight: height,
    } = this.element;
    const { tiles, startColumn, lastColumn } = visibleLibraryTiles(
      layout,
      { left, top, width, height },
      176,
    );
    const focusedCard = document.activeElement?.closest('.neo-library-card');
    const focused = focusedCard && this.#tileByCard.get(focusedCard);
    const wanted = new Set(tiles);
    if (focused && !wanted.has(focused)) {
      wanted.add(focused);
      tiles.push(focused);
    }
    for (const [tile, card] of this.#cards) {
      if (wanted.has(tile)) continue;
      this.#previews.remove(card.preview);
      card.node.remove();
      this.#cards.delete(tile);
    }
    tiles.sort((a, b) => a.top - b.top || a.column - b.column);
    let next = this.#tileLayer.firstElementChild;
    for (const tile of tiles) {
      const previous = this.#cards.get(tile);
      if (previous) {
        next = previous.node.nextElementSibling;
        continue;
      }
      const card = this.#createCard(tile, layout);
      this.#tileLayer.insertBefore(card.node, next);
      this.#cards.set(tile, card);
      this.#tileByCard.set(card.node, tile);
      const { item } = tile.hit;
      this.#previews.add(
        card.preview,
        { paper: tile.paper.id, item: item.id },
        !!(item.subjectBox ?? item.captionBox),
      );
    }
    if (layout.mode !== 'papers') return;
    for (const [index, node] of this.#headings) {
      if (index >= startColumn && index <= lastColumn) continue;
      node.remove();
      this.#headings.delete(index);
    }
    let nextHeading = this.#headingLayer.firstElementChild;
    for (let index = startColumn; index <= lastColumn; index++) {
      let heading = this.#headings.get(index);
      if (!heading) {
        const lane = layout.lanes[index];
        const paper = lane.tiles[0].paper;
        const title = paperTitle(paper, text.unknownTitle);
        heading = el('header', 'neo-library-paper-heading');
        heading.dataset.paper = paper.id;
        heading.style.left = `${lane.left}px`;
        heading.style.width = `${layout.columnWidth}px`;
        const titleNode = el('h2', '', title);
        titleNode.title = title;
        const details = paperDetails(paper);
        const detailsNode = el('p', 'neo-library-paper-meta', details);
        detailsNode.title = details;
        heading.append(
          titleNode,
          detailsNode,
          el('span', 'neo-library-paper-count', text.visualCount(lane.tiles.length)),
        );
        this.#headings.set(index, heading);
        this.#headingLayer.insertBefore(heading, nextHeading);
      }
      nextHeading = heading.nextElementSibling;
      heading.style.top = `${top}px`;
    }
  }

  #createCard(tile: LibraryTile, layout: LibraryLayout): Card {
    const { paper, hit } = tile;
    const { item } = hit;
    const label = visualLabel(item);
    const title = paperTitle(paper, text.unknownTitle);
    const details = paperDetails(paper);
    const page = text.page(item.pageIndex + 1);
    const ref = { paper: paper.id, item: item.id };
    const node = el('article', 'neo-library-card');
    node.dataset.paper = paper.id;
    node.dataset.item = item.id;
    node.dataset.kind = item.kind;
    node.dataset.page = String(item.pageIndex + 1);
    node.style.left = `${layout.lanes[tile.column].left}px`;
    node.style.top = `${tile.top}px`;
    node.style.width = `${layout.columnWidth}px`;
    node.style.height = `${tile.height}px`;
    const jumpText = text.jump(label, title, page);
    const jump = button('', () => this.actions.jump(ref), jumpText, 'neo-library-jump');
    jump.title = details ? `${jumpText}\n${details}` : jumpText;
    const preview = el('div', 'neo-library-preview');
    preview.style.height = `${tile.previewHeight}px`;
    const body = el('div', 'neo-library-card-body');
    const headline = el('div', 'neo-library-card-headline');
    headline.append(
      el('h3', 'neo-library-card-label', label),
      el('span', 'neo-library-card-page', page),
    );
    body.append(headline);
    if (layout.mode === 'waterfall') {
      body.append(
        el('p', 'neo-library-card-title', title),
        el('p', 'neo-library-paper-meta', details),
      );
    }
    if (item.kind !== 'equation') body.append(el('p', 'neo-library-card-caption', item.caption));
    node.append(jump, preview, body);
    if (this.#query && hit.fields) {
      const excerpts = el('div', 'neo-library-excerpts');
      for (const excerpt of libraryExcerpts(paper, hit, this.#query)) {
        const line = el('p', 'neo-library-excerpt');
        line.dataset.field = excerpt.field;
        line.append(el('span', 'neo-library-excerpt-field', `${text.evidence[excerpt.field]}: `));
        for (const part of excerpt.parts)
          line.append(part.marked ? el('mark', '', part.text) : document.createTextNode(part.text));
        excerpts.append(line);
      }
      node.append(excerpts);
    }
    const footer = el('div', 'neo-library-card-footer');
    const compare = button(
      text.compare,
      () => this.actions.compare(ref, compare),
      text.compareLabel(label, title),
      'neo-library-compare',
    );
    if (item.kind === 'equation') {
      const latex = button(
        text.recognizeLatex,
        () => this.actions.recognize(ref, item),
        text.recognizeLatexLabel(label, title),
        'neo-library-latex',
      );
      footer.append(latex);
    }
    footer.append(compare);
    node.append(footer);
    return { node, preview };
  }

  #focusTile(layout: LibraryLayout, tile: LibraryTile, action: CardFocus['action']) {
    const { left } = layout.lanes[tile.column];
    const scroll = this.element;
    const header = layout.mode === 'papers' ? PAPER_HEADER : 0;
    if (tile.top < scroll.scrollTop + header || tile.height > scroll.clientHeight - header)
      scroll.scrollTop = tile.top - header - 8;
    else if (tile.top + tile.height > scroll.scrollTop + scroll.clientHeight)
      scroll.scrollTop = tile.top + tile.height - scroll.clientHeight + 8;
    if (left < scroll.scrollLeft) scroll.scrollLeft = left - 8;
    else if (left + layout.columnWidth > scroll.scrollLeft + scroll.clientWidth)
      scroll.scrollLeft = left + layout.columnWidth - scroll.clientWidth + 8;
    this.#paint(layout);
    const card = this.#cards.get(tile)?.node;
    const selector =
      action === 'compare'
        ? '.neo-library-compare'
        : action === 'latex'
          ? '.neo-library-latex'
          : '.neo-library-jump';
    (
      card?.querySelector<HTMLButtonElement>(selector) ??
      card?.querySelector<HTMLButtonElement>('.neo-library-jump')
    )?.focus({ preventScroll: true });
  }

  #onKey(event: KeyboardEvent) {
    if (!this.#layout || event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return;
    if (!(event.target instanceof HTMLButtonElement)) return;
    const card = event.target.closest('.neo-library-card');
    const tile = card && this.#tileByCard.get(card);
    if (!tile) return;
    const next = adjacentLibraryTile(this.#layout, tile, event.key);
    if (!next || next === tile) return;
    event.preventDefault();
    const action = event.target.classList.contains('neo-library-compare')
      ? 'compare'
      : event.target.classList.contains('neo-library-latex')
        ? 'latex'
        : 'jump';
    this.#focusTile(this.#layout, next, action);
  }
}
