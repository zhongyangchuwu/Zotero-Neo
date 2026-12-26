import { visualLabel } from '../../src/core/visual-label.ts';
import type { Box, Mention, VisualItem } from './model.ts';
import type { PdfSource } from './pdf.ts';
import { equationAction, reviewFlags } from './reader-equation.ts';
import type { ReaderOutput } from './reader-output.ts';
import { button, cropOf, el, FigureView, thumbnail } from './view.ts';

interface GalleryActions {
  select(id: string): void;
  inspect(item: VisualItem): void;
  pin(item: VisualItem): void;
  jump(pageIndex: number, boxes: Box[]): void;
  original(item: VisualItem): void;
  edit(item: VisualItem): void;
  read(item: VisualItem): void;
  latex?(item: VisualItem): void;
  refine(pageIndex: number): void;
  closeInspector(): void;
  step(direction: number): void;
}

type Filter = 'all' | VisualItem['kind'] | 'review';

type CardMenu = { container: HTMLElement; toggle: HTMLButtonElement; list: HTMLElement };

function highlight(node: HTMLElement, value: string, query: string) {
  if (!query) {
    node.textContent = value;
    return;
  }
  const folded = value.toLowerCase();
  let start = 0;
  let hit = folded.indexOf(query);
  while (hit >= 0) {
    node.append(value.slice(start, hit), el('mark', '', value.slice(hit, hit + query.length)));
    start = hit + query.length;
    hit = folded.indexOf(query, start);
  }
  node.append(value.slice(start));
}

export function footnoteDetails(item: VisualItem, query = '') {
  if (!item.footnotes.some(Boolean)) return;
  const notes = el('details', 'notes');
  notes.dataset.footnotes = item.id;
  const summary = el('summary');
  summary.setAttribute('aria-label', `Footnotes for ${visualLabel(item)}`);
  notes.append(summary);
  let count = 0;
  for (const value of item.footnotes) {
    if (!value) continue;
    const paragraph = el('p');
    highlight(paragraph, value, query);
    notes.append(paragraph);
    count++;
  }
  summary.textContent = `Footnotes · ${count}`;
  return notes;
}

function excerpt(text: string, query: string) {
  if (text.length <= 160) return text;
  const center = query ? Math.max(0, text.toLowerCase().indexOf(query)) : 0;
  const left = Math.max(0, center - 45);
  const right = Math.min(text.length, Math.max(160 + left, center + query.length + 45));
  return `${left ? '…' : ''}${text.slice(left, right)}${right < text.length ? '…' : ''}`;
}

export class Gallery {
  readonly element = el('section', 'gallery');
  readonly search = el('input', 'gallery-search');
  readonly #bar = el('div', 'gallery-toolbar');
  readonly #results = el('div', 'gallery-results');
  readonly #count = el('span', 'gallery-count');
  readonly #filters = new Map<Filter, HTMLButtonElement>();
  readonly #mode = button(
    'List',
    () => {
      this.#list = !this.#list;
      this.#mode.textContent = this.#list ? 'Grid' : 'List';
      this.#mode.setAttribute('aria-label', this.#list ? 'Grid view' : 'List view');
      this.#results.classList.toggle('is-list', this.#list);
    },
    'List view',
  );
  #items: VisualItem[] = [];
  #selected = '';
  #filter: Filter = 'all';
  #collecting = false;
  #list = false;
  #render = new AbortController();
  #menu?: CardMenu;
  readonly #cardOutputRefresh: (() => void)[] = [];
  #intersection?: IntersectionObserver;
  visible: VisualItem[] = [];

  constructor(
    readonly pdf: PdfSource,
    readonly actions: GalleryActions,
    readonly output?: ReaderOutput,
  ) {
    this.element.setAttribute('aria-label', 'Visual gallery');
    this.search.type = 'search';
    this.search.placeholder = 'Search labels, captions, notes and discussion…';
    this.search.setAttribute('aria-label', 'Search visuals');
    this.search.addEventListener('input', () => this.#update());
    const filterGroup = el('div', 'segmented');
    for (const [type, text] of Object.entries({
      all: 'All',
      figure: 'Figure',
      table: 'Table',
      equation: 'Equation',
      review: 'Needs review',
    })) {
      const key = type as Filter;
      const filter = button(text, () => {
        this.#filter = key;
        this.#update();
      });
      this.#filters.set(key, filter);
      filter.dataset.galleryKind = key;
      filterGroup.append(filter);
    }
    this.#bar.append(this.search, filterGroup, this.#count, this.#mode);
    this.element.append(this.#bar);
    if (output) this.element.append(this.#outputBar(output));
    this.element.append(this.#results);
    output?.watch(() => {
      if (output.locked) this.closeMenu();
      for (const refresh of this.#cardOutputRefresh) refresh();
    });
  }

  show(items: VisualItem[], selected: string, collecting = false) {
    this.#items = items;
    this.#selected = selected;
    this.#collecting = collecting;
    this.#update();
  }

  select(id: string, scroll = false) {
    this.#selected = id;
    for (const node of this.#results.querySelectorAll('[data-card]')) {
      const card = node as HTMLElement;
      const active = card.dataset.card === id;
      card.setAttribute('aria-current', String(active));
      if (active && scroll) card.scrollIntoView({ block: 'nearest' });
    }
  }

  suspend() {
    this.closeMenu();
    this.#cardOutputRefresh.length = 0;
    this.#render.abort();
    this.#intersection?.disconnect();
    this.#results.replaceChildren();
  }

  get query() {
    return this.search.value.trim().toLowerCase();
  }

  closeMenu(restoreFocus = false) {
    const menu = this.#menu;
    if (!menu) return false;
    this.#menu = undefined;
    menu.toggle.setAttribute('aria-expanded', 'false');
    menu.list.hidden = true;
    if (restoreFocus) menu.toggle.focus({ preventScroll: true });
    return true;
  }

  #outputBar(output: ReaderOutput) {
    const bar = el('div', 'reader-output-bar');
    const actions = el('div', 'reader-output-actions');
    const selected = { kind: 'selected' } as const;
    const paper = { kind: 'paper' } as const;
    const selectionNote = button(output.copy.selected, () => void output.send(selected));
    selectionNote.dataset.outputSelected = '';
    const paperNote = button(output.copy.paper, () => void output.send(paper));
    paperNote.dataset.outputPaper = '';
    const clear = button(output.copy.clear, () => output.clear());
    clear.dataset.outputClear = '';
    const status = el('span', 'dim reader-output-status');
    status.setAttribute('role', 'status');
    actions.append(paperNote, selectionNote, clear, status);
    bar.append(output.options(), actions);
    output.watch(() => {
      paperNote.disabled = !output.canSend(paper);
      selectionNote.disabled = !output.canSend(selected);
      clear.disabled = output.locked || !output.selectedCount;
      status.textContent = [
        output.copy.selectedCount(output.selectedCount),
        output.omittedCount ? output.copy.omitted(output.omittedCount) : '',
        output.progress,
      ]
        .filter(Boolean)
        .join(' · ');
    });
    return bar;
  }

  #cardActions(
    card: HTMLButtonElement,
    item: VisualItem,
    name: string,
    notes: HTMLDetailsElement | undefined,
    output?: ReaderOutput,
  ) {
    const recognize =
      item.kind === 'equation' && this.actions.latex
        ? equationAction(item, this.actions.latex, !this.#collecting)
        : undefined;
    if (!recognize && !output && !notes) return card;
    const shell = el('article', 'gallery-card-shell');
    shell.dataset.kind = item.kind;
    shell.append(card);
    if (notes) shell.append(notes);
    if (!recognize && !output) return shell;
    const actions = el('div', 'reader-output-card');
    shell.append(actions);
    if (recognize) actions.append(recognize);
    if (!output) return shell;
    const check = el('input');
    check.type = 'checkbox';
    check.dataset.outputSelect = item.id;
    check.setAttribute('aria-label', output.copy.select(name));
    check.addEventListener('change', () => output.toggle(item.id, check.checked));
    const main = { kind: 'main', item: item.id } as const;
    const note = button(
      output.copy.cardNote,
      () => void output.send(main),
      output.copy.mainNote(name),
    );
    note.dataset.outputMain = item.id;
    const annotation = { kind: 'annotation', item: item.id } as const;
    const list = el('div', 'reader-output-menu');
    list.hidden = true;
    const annotate = button(output.copy.annotation, () => {
      if (this.#menu?.list !== list) return;
      this.closeMenu(true);
      void output.send(annotation);
    });
    annotate.dataset.outputAnnotation = item.id;
    list.append(annotate);
    const menu = button(
      '…',
      () => {
        const open = this.#menu?.toggle === menu;
        this.closeMenu();
        if (open) return;
        this.#menu = { container: actions, toggle: menu, list };
        menu.setAttribute('aria-expanded', 'true');
        list.hidden = false;
        annotate.focus();
      },
      output.copy.more(name),
      'icon-button',
    );
    menu.dataset.outputMenu = item.id;
    menu.setAttribute('aria-expanded', 'false');
    actions.prepend(check);
    actions.append(note, menu, list);
    const refresh = () => {
      check.checked = output.selected(item.id);
      check.disabled = output.locked || !cropOf(item);
      note.disabled = !output.canSend(main);
      menu.disabled = annotate.disabled = !output.canSend(annotation);
    };
    this.#cardOutputRefresh.push(refresh);
    refresh();
    return shell;
  }

  #update() {
    const query = this.query;
    const active = document.activeElement;
    const focused = active?.closest<HTMLElement>('[data-card], .gallery-card-shell');
    const focusedId =
      focused?.dataset.card ?? focused?.querySelector<HTMLElement>('[data-card]')?.dataset.card;
    let nextFocus: HTMLButtonElement | undefined;
    this.suspend();
    const { signal } = (this.#render = new AbortController());
    if (this.output) {
      const closeOutside = (target: EventTarget | null) => {
        if (this.#menu && target instanceof Node && !this.#menu.container.contains(target))
          this.closeMenu();
      };
      document.addEventListener('pointerdown', (event) => closeOutside(event.target), { signal });
      this.#results.addEventListener('focusout', (event) => closeOutside(event.relatedTarget), {
        signal,
      });
    }
    for (const [key, node] of this.#filters)
      node.setAttribute('aria-pressed', String(this.#filter === key));
    const matches = new Map<string, { source: string; value: string }>();
    this.visible = this.#items.filter((item) => {
      if (
        this.#filter === 'review'
          ? !reviewFlags(item).length
          : this.#filter !== 'all' && this.#filter !== item.kind
      )
        return false;
      if (
        !query ||
        visualLabel(item).toLowerCase().includes(query) ||
        item.caption.toLowerCase().includes(query)
      )
        return true;
      const note = item.footnotes.find((value) => value.toLowerCase().includes(query));
      if (note) {
        matches.set(item.id, { source: 'Footnote', value: note });
        return true;
      }
      const mention = item.mentions.find(
        (m) =>
          m.sentence?.toLowerCase().includes(query) ||
          m.context.toLowerCase().includes(query) ||
          m.text.toLowerCase().includes(query),
      );
      if (mention) {
        matches.set(item.id, {
          source: `Discussion · p. ${mention.pageIndex + 1}`,
          value: mention.sentence?.toLowerCase().includes(query)
            ? mention.sentence
            : mention.context.toLowerCase().includes(query)
              ? mention.context
              : mention.text,
        });
        return true;
      }
      return false;
    });
    this.#count.textContent = `${this.visible.length} / ${this.#items.length}`;
    if (!this.visible.length) {
      this.#results.append(
        el(
          'div',
          'empty-state',
          this.#items.length
            ? 'No matching visuals.'
            : this.#collecting
              ? 'No visuals yet.'
              : 'No visuals indexed. Use Edit boxes on the page to draw one.',
        ),
      );
      return;
    }
    if (!this.visible.some((item) => item.id === this.#selected)) {
      this.#selected = this.visible[0].id;
      this.actions.select(this.#selected);
    }
    const pending = new Map<Element, VisualItem>();
    this.#intersection = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting || signal.aborted) continue;
          const item = pending.get(entry.target);
          if (!item) continue;
          this.#intersection?.unobserve(entry.target);
          pending.delete(entry.target);
          const image = entry.target as HTMLElement;
          if (item.kind === 'equation') {
            void thumbnail(
              this.pdf,
              item,
              image,
              image.clientWidth - 20,
              image.clientHeight - 20,
              signal,
            );
          } else void thumbnail(this.pdf, item, image, 420, 220, signal);
        }
      },
      { root: this.#results, rootMargin: '250px' },
    );
    const rows = document.createDocumentFragment();
    for (const item of this.visible) {
      const displayName = visualLabel(item);
      const card = button(
        '',
        () => {
          this.actions.select(item.id);
          this.actions.inspect(item);
        },
        `Inspect ${displayName}`,
        'gallery-card',
      );
      card.dataset.card = item.id;
      card.dataset.kind = item.kind;
      if (item.id === focusedId) nextFocus = card;
      card.setAttribute('aria-current', String(item.id === this.#selected));
      const image = el('span', 'gallery-thumbnail');
      pending.set(image, item);
      this.#intersection.observe(image);
      const body = el('span', 'gallery-body');
      const heading = el('span', 'card-heading');
      const name = el('strong');
      highlight(name, displayName, query);
      heading.append(name, el('span', 'dim', `p. ${item.pageIndex + 1}`));
      if (reviewFlags(item).length) heading.append(el('span', 'review-flag', 'Review'));
      const match = matches.get(item.id);
      body.append(heading);
      if (match) body.append(el('span', 'match-source', match.source));
      const caption = match?.value ?? item.caption;
      if (caption || item.kind !== 'equation') {
        const copy = el('span', 'card-caption');
        highlight(copy, excerpt(caption, query), query);
        body.append(copy);
      }
      const refs = item.mentions.length;
      const panels = item.kind === 'equation' ? 0 : item.subpanels.length;
      if (refs || panels || item.kind !== 'equation')
        body.append(
          el(
            'span',
            'dim',
            `${refs} reference${refs === 1 ? '' : 's'}${panels ? ` · ${panels} panel${panels === 1 ? '' : 's'}` : ''}`,
          ),
        );
      card.append(image, body);
      const notes = footnoteDetails(item, query);
      rows.append(this.#cardActions(card, item, displayName, notes, this.output));
    }
    this.#results.append(rows);
    nextFocus?.focus({ preventScroll: true });
  }
}

/** Owns a single crop viewport and its matching semantic context. */
export class Inspector {
  readonly element = el('section', 'inspector');
  readonly view: FigureView;
  readonly #discussion = el('section', 'discussion');
  readonly #read?: HTMLButtonElement;
  readonly #events = new AbortController();

  constructor(
    readonly pdf: PdfSource,
    readonly item: VisualItem,
    readonly actions: GalleryActions,
    readonly query: string,
    indexed: boolean,
    editable = true,
    output?: ReaderOutput,
  ) {
    this.element.dataset.lightbox = item.id;
    this.element.dataset.kind = item.kind;
    this.element.setAttribute('role', 'dialog');
    const name = visualLabel(item);
    this.element.setAttribute('aria-label', `Inspect ${name}`);
    const title = el('div', 'inspect-title');
    title.append(
      button('‹', () => actions.step(-1), 'Previous visual'),
      button('›', () => actions.step(1), 'Next visual'),
      el('strong', '', name),
      el('span', 'dim', `Page ${item.pageIndex + 1}`),
      el('span', 'spacer'),
      button('Pin', () => actions.pin(item)),
      button('Go to page', () => actions.original(item)),
    );
    const edit = button('Edit boxes', () => actions.edit(item));
    edit.disabled = !editable;
    title.append(edit, button('×', actions.closeInspector, 'Close inspector', 'close-button'));
    const canvas = el('div', 'inspect-canvas');
    let selectedPanel: VisualItem['subpanels'][number] | undefined;
    let refreshOutput = () => {};
    const panelControls = new Map<VisualItem['subpanels'][number] | undefined, HTMLButtonElement>();
    const selectPanel = (panel?: VisualItem['subpanels'][number]) => {
      selectedPanel = panel;
      for (const [value, control] of panelControls)
        control.setAttribute('aria-pressed', String(value === panel));
      refreshOutput();
    };
    this.view = new FigureView(pdf, item, false, () => selectPanel());
    canvas.append(this.view.element);
    if (item.kind !== 'equation' && item.subpanels.length) {
      const panels = el('div', 'inspect-panels');
      panels.append(el('span', 'dim', 'Panels'));
      if (output) {
        const reset = button(output.copy.mainVisual, () => this.view.resetPanel());
        reset.setAttribute('aria-pressed', 'true');
        panelControls.set(undefined, reset);
        panels.append(reset);
      }
      for (const panel of item.subpanels) {
        const key = panel.label.replace(/^[（(]\s*(.+?)\s*[)）]$/, '$1');
        const control = button(
          `(${key})`,
          () => {
            selectPanel(panel);
            this.view.focusPanel(panel.box, key);
          },
          `Focus panel ${key}`,
        );
        control.setAttribute('aria-pressed', 'false');
        panelControls.set(panel, control);
        if (panel.caption) control.title = panel.caption;
        panels.append(control);
      }
      canvas.append(panels);
    }
    const context = el('aside', 'inspect-context');
    if (output) {
      const group = el('div', 'reader-output-inspector');
      const actions = el('div', 'reader-output-actions');
      const main = { kind: 'main', item: item.id } as const;
      const note = button(output.copy.mainNote(name), () => void output.send(main));
      note.dataset.outputMain = item.id;
      const panelNote = button('', () => {
        if (selectedPanel)
          void output.send({ kind: 'panel', item: item.id, panel: selectedPanel.label });
      });
      const status = el('span', 'dim reader-output-status');
      status.setAttribute('role', 'status');
      actions.append(note, panelNote, status);
      const { signal } = this.#events;
      group.append(output.options(signal), actions);
      refreshOutput = () => {
        note.disabled = !output.canSend(main);
        panelNote.hidden = !selectedPanel;
        let panelUnavailable = false;
        if (selectedPanel) {
          panelNote.dataset.outputPanel = selectedPanel.label;
          panelNote.textContent = output.copy.panelNote(visualLabel(item, selectedPanel.label));
          panelNote.disabled = !output.canSend({
            kind: 'panel',
            item: item.id,
            panel: selectedPanel.label,
          });
          panelUnavailable = panelNote.disabled && !output.locked && !output.waitingForDiscussion;
        } else delete panelNote.dataset.outputPanel;
        status.textContent = output.progress || (panelUnavailable ? output.copy.missingPanel : '');
      };
      output.watch(refreshOutput, signal);
      context.append(group);
    }
    if (item.caption || item.kind !== 'equation') {
      const text = el('p', 'full-caption');
      highlight(text, item.caption || 'No caption detected.', query);
      context.append(el('h3', '', 'Caption'), text);
    }
    const flags = reviewFlags(item);
    if (flags.length) context.append(el('p', 'review-flag', flags.join(' · ')));
    const notes = footnoteDetails(item, query);
    if (notes) {
      if (query && notes.querySelector('mark')) notes.open = true;
      context.append(notes);
    }
    const tasks = el('div', 'context-tasks');
    if (item.kind === 'equation') {
      if (actions.latex) tasks.append(equationAction(item, actions.latex, editable));
    } else {
      this.#read = button(
        `Read ${item.kind} with context`,
        () => actions.read(item),
        undefined,
        'primary',
      );
      tasks.append(this.#read);
    }
    const refine = button('VLM refine page', () => actions.refine(item.pageIndex));
    refine.disabled = !editable;
    tasks.append(refine);
    context.append(tasks, this.#discussion);
    this.refreshDiscussion(indexed);
    const content = el('div', 'inspect-content');
    content.append(canvas, context);
    this.element.append(title, content);
  }

  refreshDiscussion(indexed: boolean) {
    if (this.#read) {
      this.#read.disabled = !indexed || !this.item.subjectBox;
      this.#read.title = indexed
        ? this.item.subjectBox
          ? 'Send only after confirmation'
          : 'Draw a subject box first'
        : 'Indexing references…';
    }
    this.#discussion.replaceChildren(el('h3', '', `Discussion · ${this.item.mentions.length}`));
    if (!indexed) this.#discussion.append(el('p', 'dim', 'Finding references…'));
    else if (!this.item.mentions.length)
      this.#discussion.append(el('p', 'dim', 'No body references found.'));
    for (const mention of this.item.mentions) this.#discussion.append(this.#reference(mention));
  }

  focusDiscussion(mention: Mention) {
    const card =
      this.#discussion.querySelectorAll<HTMLButtonElement>('[data-discussion]')[
        this.item.mentions.indexOf(mention)
      ];
    if (!card) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  }

  #reference(mention: Mention) {
    const card = button(
      '',
      () => this.actions.jump(mention.pageIndex, mention.boxes),
      undefined,
      'mention-card',
    );
    card.dataset.discussion = String(mention.pageIndex);
    const sentence = el('span');
    const value = mention.sentence || mention.context || mention.text;
    highlight(
      sentence,
      this.query && !value.toLowerCase().includes(this.query) ? mention.context : value,
      this.query,
    );
    card.append(el('strong', '', `p. ${mention.pageIndex + 1}`));
    if (this.item.kind === 'equation' && mention.text)
      card.append(el('span', 'reference-match', mention.text));
    card.append(sentence);
    return card;
  }

  destroy() {
    this.#events.abort();
    this.view.destroy();
    this.element.remove();
  }
}
