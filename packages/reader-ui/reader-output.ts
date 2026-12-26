import type { VisualOutput, VisualSelection } from '../../src/core/visual-library.ts';
import type { VisualItem } from './model.ts';
import { cropOf, el, errorText } from './view.ts';

type OutputTarget =
  | { kind: 'main'; item: string }
  | { kind: 'annotation'; item: string }
  | { kind: 'panel'; item: string; panel: string }
  | { kind: 'selected' }
  | { kind: 'paper' };

const english = {
  attachDiscussion: 'Attach discussion',
  includeFootnotes: 'Include footnotes',
  paper: 'Create whole-paper summary',
  selected: 'Create note from selection',
  clear: 'Clear selection',
  selectedCount: (count: number) => `${count} selected`,
  select: (name: string) => `Select ${name} for note`,
  cardNote: 'Create note',
  mainNote: (name: string) => `Create note for ${name}`,
  panelNote: (name: string) => `Create panel note for ${name}`,
  mainVisual: 'Main visual',
  more: (name: string) => `More actions for ${name}`,
  annotation: 'Create Zotero image annotation',
  waiting: 'Indexing discussion…',
  creating: 'Creating Zotero output…',
  missingPanel: 'A unique panel label is required to create a panel note.',
  omitted: (count: number) => `${count} without a crop omitted`,
  createdNote: 'Zotero note created',
  createdAnnotation: 'Zotero image annotation created',
  failed: (message: string) => `Could not create output: ${message}`,
};
const chinese: typeof english = {
  attachDiscussion: '附上正文讨论',
  includeFootnotes: '包含脚注',
  paper: '创建全文图表与公式摘要',
  selected: '为所选内容创建笔记',
  clear: '清除选择',
  selectedCount: (count) => `已选 ${count} 项`,
  select: (name) => `选择 ${name} 以创建笔记`,
  cardNote: '创建笔记',
  mainNote: (name) => `为 ${name} 创建笔记`,
  panelNote: (name) => `为子图 ${name} 创建笔记`,
  mainVisual: '完整图表',
  creating: '正在创建 Zotero 内容…',
  missingPanel: '创建子图笔记需要唯一的子图标签。',
  more: (name) => `${name} 的更多操作`,
  annotation: '创建 Zotero 图片批注',
  waiting: '正在索引正文讨论…',
  omitted: (count) => `省略 ${count} 项没有截图区域的内容`,
  createdNote: '已创建 Zotero 笔记',
  createdAnnotation: '已创建 Zotero 图片批注',
  failed: (message) => `无法创建：${message}`,
};

/** One attachment's output options, selection and in-flight write. Entries always use the live index. */
export class ReaderOutput {
  readonly copy = /^zh\b/i.test(navigator.language) ? chinese : english;
  readonly #events = new EventTarget();
  #index = new Map<string, VisualItem>();
  #items: readonly VisualItem[] = [];
  readonly #selected = new Set<string>();
  #omitted = 0;
  #blocked = true;
  #pending = false;
  #indexing = false;
  #discussion = true;
  #footnotes = true;

  constructor(
    readonly write: (request: VisualOutput) => Promise<void>,
    readonly notify: (message: string) => void,
    readonly signal: AbortSignal,
  ) {}

  get locked() {
    return this.#blocked || this.#pending || this.signal.aborted;
  }

  get waitingForDiscussion() {
    return this.#discussion && this.#indexing;
  }

  get progress() {
    if (this.#pending) return this.copy.creating;
    return this.waitingForDiscussion ? this.copy.waiting : '';
  }

  get omittedCount() {
    return this.#omitted;
  }

  get selectedCount() {
    return this.#selected.size;
  }

  selected(item: string) {
    return this.#selected.has(item);
  }

  watch(refresh: () => void, signal?: AbortSignal) {
    this.#events.addEventListener('change', refresh, { signal });
    refresh();
  }

  update(items: readonly VisualItem[], blocked: boolean, indexing: boolean) {
    if (this.#items === items && this.#blocked === blocked && this.#indexing === indexing) return;
    if (this.#items !== items) {
      this.#items = items;
      this.#index.clear();
      this.#omitted = 0;
      for (const item of items) {
        this.#index.set(item.id, item);
        if (!cropOf(item)) this.#omitted++;
      }
      for (const id of this.#selected) {
        const item = this.#index.get(id);
        if (!item || !cropOf(item)) this.#selected.delete(id);
      }
    }
    this.#blocked = blocked;
    this.#indexing = indexing;
    this.#changed();
  }

  toggle(itemId: string, selected: boolean) {
    const item = this.#index.get(itemId);
    if (this.locked || !item || !cropOf(item)) return;
    if (selected) this.#selected.add(itemId);
    else this.#selected.delete(itemId);
    this.#changed();
  }

  clear() {
    if (!this.#selected.size) return;
    this.#selected.clear();
    this.#changed();
  }

  canSend(target: OutputTarget) {
    if (this.locked) return false;
    if (target.kind !== 'annotation' && this.waitingForDiscussion) return false;
    if (target.kind === 'selected') return this.#selected.size > 0;
    if (target.kind === 'paper') return this.#items.length > this.#omitted;
    const item = this.#index.get(target.item);
    if (!item) return false;
    if (target.kind === 'annotation') return item.subjectBox !== null;
    if (target.kind === 'panel') {
      if (item.kind === 'equation' || !target.panel.trim()) return false;
      const matches = (panel: VisualItem['subpanels'][number]) => panel.label === target.panel;
      const first = item.subpanels.findIndex(matches);
      return first !== -1 && first === item.subpanels.findLastIndex(matches);
    }
    return Boolean(cropOf(item));
  }

  async send(target: OutputTarget) {
    if (!this.canSend(target)) return;
    const entries: VisualSelection[] = [];
    if ('item' in target) {
      entries.push(
        target.kind === 'panel'
          ? { item: target.item, panel: target.panel }
          : { item: target.item },
      );
    } else {
      for (const item of this.#items)
        if (cropOf(item) && (target.kind === 'paper' || this.#selected.has(item.id)))
          entries.push({ item: item.id });
    }
    const annotation = target.kind === 'annotation';
    const omitted = target.kind === 'paper' ? this.#omitted : 0;
    this.#pending = true;
    this.#changed();
    try {
      await this.write({
        mode: annotation ? 'annotation' : 'note',
        entries,
        discussion: !annotation && this.#discussion,
        footnotes: !annotation && this.#footnotes,
      });
      if (this.signal.aborted) return;
      if (target.kind === 'selected') this.#selected.clear();
      this.notify(
        annotation
          ? this.copy.createdAnnotation
          : `${this.copy.createdNote}${omitted ? ` · ${this.copy.omitted(omitted)}` : ''}`,
      );
    } catch (error) {
      if (!this.signal.aborted) this.notify(this.copy.failed(errorText(error)));
    } finally {
      this.#pending = false;
      if (!this.signal.aborted) this.#changed();
    }
  }

  options(signal?: AbortSignal) {
    const options = el('div', 'reader-output-options');
    const discussion = el('input');
    discussion.type = 'checkbox';
    discussion.dataset.outputDiscussion = '';
    const footnotes = el('input');
    footnotes.type = 'checkbox';
    footnotes.dataset.outputFootnotes = '';
    const discussionLabel = el('label');
    discussionLabel.append(discussion, this.copy.attachDiscussion);
    const footnotesLabel = el('label');
    footnotesLabel.append(footnotes, this.copy.includeFootnotes);
    options.append(discussionLabel, footnotesLabel);
    discussion.addEventListener('change', () => {
      this.#discussion = discussion.checked;
      this.#changed();
    });
    footnotes.addEventListener('change', () => {
      this.#footnotes = footnotes.checked;
      this.#changed();
    });
    this.watch(() => {
      discussion.checked = this.#discussion;
      footnotes.checked = this.#footnotes;
      discussion.disabled = footnotes.disabled = this.locked;
    }, signal);
    return options;
  }

  #changed() {
    this.#events.dispatchEvent(new Event('change'));
  }
}
