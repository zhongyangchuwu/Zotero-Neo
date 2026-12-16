import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACTIONS_BY_CONTEXT, isActionId, type ActionId } from '../../src/core/actions';
import {
  compileBindings,
  DEFAULT_BINDING_SNAPSHOT,
  resolveBindings,
} from '../../src/input/bindings';
import type { CommandPaletteContext, MainWindow } from '../../src/core/contracts';
import type { MainWindowSession } from '../../src/main/session';
import { FuzzyPicker, fuzzyMatchScore } from '../../src/main/picker';
import { itemRowCells } from '../../src/main/picker/item-row';
import { MainNavigation } from '../../src/main/navigation';
import type { PickerOpenOptions, PickerProvider } from '../../src/main/picker/types';
import type { PickerItem } from '../../src/main/picker/model';
import { createTagCandidateProvider } from '../../src/main/picker/providers/tags';
import { createCommandsProvider } from '../../src/main/picker/providers/commands';
import { createCaptionsProvider } from '../../src/main/picker/providers/captions';
import { createNotesProvider } from '../../src/modules/notes/provider';
import { createItemsProvider, isFuzzyPickerItem } from '../../src/modules/library/items-provider';
import { createTabsProvider } from '../../src/modules/workspace/tabs-provider';
import { citationKey } from '../../src/platform/better-bibtex';
import { createPickerHarness, pickerKey } from './feature-panel-harness';
import { actionGroup, groupLabel } from '../../src/input/shortcut-catalog';
import { deferNextPickerReady, pickerModel } from './native-picker-host';

vi.mock('../../src/platform/native-ui', async () => import('./native-picker-host'));

const originalZotero = Reflect.get(globalThis, 'Zotero');
const originalServices = Reflect.get(globalThis, 'Services');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
  if (originalServices === undefined) Reflect.deleteProperty(globalThis, 'Services');
  else Reflect.set(globalThis, 'Services', originalServices);
  vi.useRealTimers();
});

function commandPickerOptions(context: CommandPaletteContext): PickerOpenOptions {
  return {
    source: createCommandsProvider(context),
    closeBeforeConfirm: true,
    confirm: (item) => {
      if (isActionId(item.id) && item.id !== 'openCommandPalette') context.execute(item.id, 0);
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function candidateSource(items: PickerItem[], title = 'Candidates'): PickerProvider {
  return {
    title,
    placeholder: 'Search candidates',
    load: async () => items,
    rowText: (item) => item.title,
    preview: (item) => ({ title: item.title, body: item.title }),
  };
}

function createPickerHarnessWithFocusStub() {
  vi.stubGlobal('Services', { focus: { focusedWindow: null } });
  return createPickerHarness();
}

type PickerConstructorArgs = ConstructorParameters<typeof FuzzyPicker>;

function createFuzzyPicker({
  diagnostic = () => {},
  mouseEnabled,
  bindings,
  isSessionCurrent = () => true,
  language,
}: {
  diagnostic?: PickerConstructorArgs[0]['diagnostic'];
  mouseEnabled?: PickerConstructorArgs[2];
  bindings?: PickerConstructorArgs[3];
  isSessionCurrent?: PickerConstructorArgs[4];
  language?: PickerConstructorArgs[5];
} = {}): FuzzyPicker {
  const logger = { debug() {}, diagnostic };
  const navigation = new MainNavigation({ debug() {}, diagnostic() {} }, () => {});
  return new FuzzyPicker(logger, navigation, mouseEnabled, bindings, isSessionCurrent, language);
}

type EmittingElement = HTMLElement & { emit(type: string, event?: Partial<Event>): void };

function activateSourceButton(
  picker: FuzzyPicker,
  window: MainWindow,
  session: MainWindowSession,
): void {
  const button = session.picker.sourceButton as HTMLButtonElement & EmittingElement;
  expect(button).not.toBeNull();
  session.picker.input!.focus();
  const tab = pickerKey('Tab', session.picker.input, { shift: true });
  picker.onKeyDown(tab, window, session);
  expect(tab.preventDefault).toHaveBeenCalled();
  expect(window.document.activeElement).toBe(button);
  const enter = pickerKey('Enter', button);
  picker.onKeyDown(enter, window, session);
  expect(enter.preventDefault).not.toHaveBeenCalled();
  // The browser's native Enter default dispatches a keyboard-origin click on the real button.
  button.emit('click', { detail: 0 } as unknown as Partial<Event>);
}

describe('fuzzy picker bibliographic items', () => {
  it('keeps regular parent items and excludes notes, attachments, and annotations', () => {
    const item = (regular: boolean): Zotero.Item =>
      ({ isRegularItem: () => regular }) as Zotero.Item;

    expect(isFuzzyPickerItem(item(true))).toBe(true);
    expect(isFuzzyPickerItem(item(false))).toBe(false);
  });

  it('falls back to all personal-library items when collection scope has no collection', async () => {
    const getAll = vi.fn(async () => []);
    vi.stubGlobal('Zotero', {
      Items: { getAll },
      Libraries: { userLibraryID: 7 },
    });
    const { window } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [] } });

    const provider = createItemsProvider(window, 'collection');
    await provider.load();

    expect(getAll).toHaveBeenCalledWith(7, true, false);
    expect(provider.title).toBe('My Library');
    expect(provider.placeholder).toContain('first author');
    expect(provider.emptyText?.('')).toContain('standalone PDFs');
  });

  it('distinguishes an empty collection, an empty selection and a failed collection lookup', async () => {
    const getAll = vi.fn(async () => []);
    vi.stubGlobal('Zotero', { Items: { getAll }, Libraries: { userLibraryID: 7 } });
    const { window } = createPickerHarness();
    const collection = { getChildItems: () => [] };
    let result: unknown = [collection];
    const pane = {
      getSelectedCollection() {
        throw new Error('removed');
      },
      getSelectedCollections: () => result,
      collectionsView: { selection: { count: 1 }, getSelectedCollections: () => [collection] },
    };
    Object.assign(window, { ZoteroPane: pane });
    const provider = createItemsProvider(window, 'collection');
    await expect(provider.load()).resolves.toEqual([]);
    expect(provider.title).not.toBe('My Library');
    for (result of [undefined, null, false, {}, [null]]) {
      await expect(provider.load()).rejects.toThrow('collection selection');
    }
    expect(getAll).not.toHaveBeenCalled();
    result = [];
    await provider.load();
    expect(provider.title).toBe('My Library');
    expect(getAll).toHaveBeenCalledWith(7, true, false);
    Object.assign(pane, { libraryView: null });
    await expect(provider.load()).rejects.toThrow('view is unavailable');
    expect(getAll).toHaveBeenCalledOnce();
  });

  it('keeps a long citation key out of the highlighted title cell', () => {
    const title = 'Memory-Augmented Agents';
    const citekey = 'VeryLongCitationKeyThatMustNotDisplaceTheTitle2026';
    expect(itemRowCells({ id: 1, title, citekey, search: '' }, 'maa', 'Untitled')).toMatchObject({
      title,
      citekey,
      matches: [0, 7, 17],
    });
    const noKey = itemRowCells({ id: 2, title, search: '' }, '', 'Untitled');
    expect(noKey.title).toBe(title);
    expect(noKey.citekey).toBeUndefined();
  });
});

describe('shared fuzzy ranking', () => {
  it('prefers contiguous and boundary matches while rejecting missing subsequences', () => {
    expect(fuzzyMatchScore('alpha beta', 'ab')).toBeGreaterThan(
      fuzzyMatchScore('a very long gap before b', 'ab') ?? Number.NEGATIVE_INFINITY,
    );
    expect(fuzzyMatchScore('alpha', 'az')).toBeNull();
  });

  it('keeps the earliest equal-score candidates at the cap when a later best match arrives', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const items = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      title: `Candidate ${index + 1}`,
      search: 'memory',
    }));
    const best = { id: 999, title: 'Exact match', search: 'm' };
    const confirm = vi.fn();
    await picker.open(window, session, 'all', {
      source: candidateSource([...items, best]),
      confirm,
    });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = ' m ';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toEqual([
      best.id,
      ...items.slice(0, 99).map((item) => item.id),
    ]);
    expect(pickerModel(session).previewTitle).toBe(items[0]!.title);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    expect(pickerModel(session).previewTitle).toBe(items[1]!.title);
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledWith(items[1], false);
  });

  it('preserves source order when a query is cleared to whitespace', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const items = Array.from({ length: 121 }, (_, index) => ({
      id: (index * 37) % 121,
      title: `Source row ${index}`,
      search: `source row ${index}`,
    }));
    await picker.open(window, session, 'all', { source: candidateSource(items) });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'row 120';
    input.emit('input');
    input.value = ' \t ';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toEqual(
      items.slice(0, 100).map((item) => item.id),
    );
    expect(session.picker.selected).toBe(0);
    expect(pickerModel(session).previewTitle).toBe(items[0]!.title);
    picker.close(session);
  });

  it('matches a full stable fuzzy sort across queries, aliases and the result cap', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const items: PickerItem[] = Array.from({ length: 180 }, (_, index) => ({
      id: index,
      title: `Result ${index}`,
      search: index % 3 === 0 ? 'memory example' : index % 3 === 1 ? 'maximum' : 'memory',
      searchAliases: index % 4 === 0 ? ['memory index', 'mx'] : undefined,
    }));
    await picker.open(window, session, 'all', { source: candidateSource(items) });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    for (const query of ['', 'mx', 'memory', '   ', 'nomatch', 'mm']) {
      input.value = query;
      input.emit('input');
      const needle = query.trim();
      const expected = needle
        ? items
            .map((item, index) => {
              let score = fuzzyMatchScore(item.search, needle);
              for (const alias of item.searchAliases ?? []) {
                if (!alias.includes(needle.toLowerCase())) continue;
                const aliasScore = fuzzyMatchScore(alias, needle);
                if (aliasScore !== null && (score === null || aliasScore > score))
                  score = aliasScore;
              }
              return { item, index, score };
            })
            .filter((match): match is typeof match & { score: number } => match.score !== null)
            .sort((a, b) => b.score - a.score || a.index - b.index)
            .slice(0, 100)
            .map(({ item }) => item.id)
        : items.slice(0, 100).map((item) => item.id);
      expect(session.picker.filtered.map((item) => item.id)).toEqual(expected);
    }
    picker.close(session);
  });
});

describe('picker repeated input and navigation', () => {
  it('retains selection without filtering or repainting for identical input and boundary moves', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const items = [
      { id: 1, title: 'Alpha', search: 'alpha' },
      { id: 2, title: 'Alpine', search: 'alpine' },
    ];
    const filterItems = vi.fn((rows: readonly PickerItem[], query: string) =>
      rows.filter((row) => row.search.includes(query)),
    );
    const source = { ...candidateSource(items), filterItems };
    await picker.open(window, session, 'all', { source });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'al';
    input.emit('input');
    picker.onKeyDown(pickerKey('ArrowDown', input), window, session);
    expect(session.picker.selected).toBe(1);
    const updates = vi.spyOn(session.picker.view!, 'update');
    const calls = filterItems.mock.calls.length;
    input.emit('input');
    picker.onKeyDown(pickerKey('ArrowDown', input), window, session);
    expect(filterItems).toHaveBeenCalledTimes(calls);
    expect(updates).not.toHaveBeenCalled();
    expect(session.picker.filtered.map((item) => item.id)).toEqual([1, 2]);
    expect(session.picker.selected).toBe(1);
    expect(pickerModel(session).previewTitle).toBe('Alpine');

    input.value = '';
    input.emit('input');
    expect(filterItems).toHaveBeenCalledTimes(calls + 1);
    expect(session.picker.selected).toBe(1);
    picker.close(session);
    input.value = 'al';
    input.emit('input');
    expect(filterItems).toHaveBeenCalledTimes(calls + 1);

    const replacementFilter = vi.fn((rows: readonly PickerItem[]) => [...rows]);
    await picker.open(window, session, 'all', {
      source: { ...candidateSource([items[0]!]), filterItems: replacementFilter },
    });
    const replacement = session.picker.input as HTMLInputElement & EmittingElement;
    replacement.value = 'al';
    replacement.emit('input');
    expect(replacementFilter).toHaveBeenCalledWith([items[0]], 'al');
    expect(session.picker.filtered.map((item) => item.id)).toEqual([1]);
    picker.close(session);
  });

  it('coalesces identical pending native queries while rejecting superseded results', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const old = deferred<PickerItem[]>();
    const latest = deferred<PickerItem[]>();
    const query = vi.fn((text: string) =>
      text === 'old' ? old.promise : text === 'new' ? latest.promise : Promise.resolve([]),
    );
    await picker.open(window, session, 'all', { source: { ...candidateSource([]), query } });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.emit('input');
    expect(query).toHaveBeenCalledTimes(1);
    input.value = 'old';
    input.emit('input');
    input.emit('input');
    expect(query).toHaveBeenCalledTimes(2);
    input.value = 'new';
    input.emit('input');
    input.emit('input');
    expect(query).toHaveBeenCalledTimes(3);
    old.resolve([{ id: 1, title: 'Old', search: 'old' }]);
    await old.promise;
    expect(pickerModel(session).loading).toBe(true);
    latest.resolve([{ id: 2, title: 'New', search: 'new' }]);
    await latest.promise;
    expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
    picker.close(session);
    input.emit('input');
    expect(query).toHaveBeenCalledTimes(3);
  });
});

describe('bibliographic picker previews', () => {
  it('shows metadata, attachment filenames, and bounded child-note titles', async () => {
    const attachment = {
      id: 2,
      attachmentFilename: 'paper.pdf',
      getDisplayTitle: () => 'Paper PDF',
      getField: () => '',
    } as unknown as Zotero.Item;
    const note = {
      id: 3,
      getNoteTitle: () => 'Methods note',
      getDisplayTitle: () => 'Methods note',
      getField: () => '',
    } as unknown as Zotero.Item;
    const citekey = 'Author2026ABibliographicCitationKeyTooLongForTheResultsColumn';
    const item = {
      id: 1,
      isRegularItem: () => true,
      getField: (field: string) =>
        ({ title: 'Preview item', year: '2026', citationKey: citekey })[field] ?? '',
      getItemTypeIconName: () => 'journalArticle',
      getCreators: () => [{ lastName: 'Author' }],
      getAttachments: () => [attachment.id],
      getNotes: () => [note.id, 4, 5, 6, 7, 8, 9],
    } as unknown as Zotero.Item;
    const byID = new Map([
      [item.id, item],
      [attachment.id, attachment],
      [note.id, note],
      ...[4, 5, 6, 7, 8, 9].map((id): [number, Zotero.Item] => [
        id,
        { id, getDisplayTitle: () => `Note ${id}`, getField: () => '' } as unknown as Zotero.Item,
      ]),
    ]);
    const excludedItem = { isRegularItem: () => false } as unknown as Zotero.Item;
    const getAll = vi.fn(async () => [item, excludedItem]);
    const get = vi.fn((id: number) => byID.get(id) ?? false);
    const icon = 'chrome://zotero/skin/item-type/journalArticle.svg';
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { get, getAll },
      ItemTypes: { getImageSrc: () => icon },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [] } });
    const picker = createFuzzyPicker();

    await picker.open(window, session, 'all', { source: createItemsProvider(window, 'all') });
    expect(getAll).toHaveBeenCalledWith(1, true, false);
    expect(session.picker.items.map((candidate) => candidate.id)).toEqual([item.id]);

    expect(pickerModel(session)).toMatchObject({
      shortcutHelp: expect.stringContaining('Enter Show in library'),
      rows: [{ cells: { title: 'Preview item', author: 'Author', year: '2026', icon } }],
      previewTitle: 'Preview item',
      previewMeta: 'Author · 2026',
      previewCitekey: citekey,
      previewBody: '',
      previewSections: [
        { title: 'Attachments', count: 1, names: ['paper.pdf'] },
        {
          title: 'Child notes',
          count: 7,
          names: ['Methods note', 'Note 4', 'Note 5', 'Note 6', 'Note 7', 'Note 8'],
          more: '+1 more',
        },
      ],
    });
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    expect(get).toHaveBeenCalledTimes(7);
    expect(get).not.toHaveBeenCalledWith(9);
  });

  it('loads only metadata until a row is previewed, and bounds and caches its child reads', async () => {
    const parents = Array.from({ length: 150 }, (_, index) => {
      const first = 10000 + index * 20;
      return {
        id: index + 1,
        isRegularItem: () => true,
        getField: (field: string) => (field === 'title' ? `Paper ${index}` : ''),
        getCreators: () => [],
        getAttachments: vi.fn(() => Array.from({ length: 8 }, (_, i) => first + i)),
        getNotes: vi.fn(() => Array.from({ length: 8 }, (_, i) => first + 10 + i)),
      };
    });
    const get = vi.fn((id: number) => ({
      id,
      attachmentFilename: `Attachment ${id}`,
      getDisplayTitle: () => `Child ${id}`,
      getField: () => '',
    }));
    vi.stubGlobal('Zotero', {
      Items: { getAll: async () => parents, get },
      Libraries: { userLibraryID: 1 },
    });
    const { window } = createPickerHarness();
    const provider = createItemsProvider(window, 'all');
    const candidates = await provider.load();
    expect(candidates).toHaveLength(150);
    expect(get).not.toHaveBeenCalled();
    for (const parent of parents) {
      expect(parent.getAttachments).not.toHaveBeenCalled();
      expect(parent.getNotes).not.toHaveBeenCalled();
    }

    for (const candidate of candidates.slice(0, 5)) {
      const preview = provider.preview(candidate);
      expect(preview.sections?.map((section) => [section.count, section.names.length])).toEqual([
        [8, 6],
        [8, 6],
      ]);
      expect(candidate.bibliography?.sections).toBe(preview.sections);
      provider.preview(candidate);
    }
    expect(get).toHaveBeenCalledTimes(60);
    for (const [index, parent] of parents.entries()) {
      expect(parent.getAttachments).toHaveBeenCalledTimes(index < 5 ? 1 : 0);
      expect(parent.getNotes).toHaveBeenCalledTimes(index < 5 ? 1 : 0);
    }

    const reloaded = await provider.load();
    expect(get).toHaveBeenCalledTimes(60);
    provider.preview(reloaded[0]!);
    expect(get).toHaveBeenCalledTimes(72);
    const localized = createItemsProvider(window, 'all', 'zh-CN');
    const localizedRows = await localized.load();
    expect(get).toHaveBeenCalledTimes(72);
    expect(localized.preview(localizedRows[0]!).sections?.[0]?.title).not.toBe(
      provider.preview(reloaded[0]!).sections?.[0]?.title,
    );
    expect(get).toHaveBeenCalledTimes(84);
  });
});

describe('item picker target resolution', () => {
  it('navigates and confirms the highlighted target while leaving domain keys unclaimed', async () => {
    const first = {
      id: 1,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) =>
        ({ title: 'First item', year: '2025', citationKey: 'first-key' })[field] ?? '',
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const second = {
      id: 2,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) =>
        ({ title: 'Second item', year: '2026', citationKey: 'second-key' })[field] ?? '',
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const getChildItems = vi.fn(() => [first, second]);
    const collection = { getChildItems } as unknown as Zotero.Collection;
    let nativeSelection: Zotero.Item[] = [];
    const selectItem = vi.fn(async (id: number) => {
      nativeSelection = [id === first.id ? first : second];
    });
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const getAll = vi.fn(async () => [first, second]);
    vi.stubGlobal('Zotero', {
      Items: { getAll },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, {
      ZoteroPane: {
        getSelectedItems: () => nativeSelection,
        selectItem,
        collectionsView: { getSelectedCollections: () => [collection] },
      },
    });
    const picker = createFuzzyPicker();
    const options: PickerOpenOptions = {
      source: createItemsProvider(window, 'all'),
      confirm: async (item) => {
        await selectItem(Number(item.id));
      },
    };

    await picker.open(window, session, 'all', options);
    expect(getAll).toHaveBeenCalledWith(1, true, false);
    const row = session.picker.results?.children[1] as HTMLElement & { emit(type: string): void };
    row.emit('click');
    row.emit('dblclick');
    row.emit('mouseenter');
    expect(session.picker.selected).toBe(0);
    expect(selectItem).not.toHaveBeenCalled();

    const input = session.picker.input;
    const arrowDown = pickerKey('ArrowDown', input);
    picker.onKeyDown(arrowDown, window, session);
    expect(session.picker.selected).toBe(1);
    const arrowUp = pickerKey('ArrowUp', input);
    picker.onKeyDown(arrowUp, window, session);
    expect(session.picker.selected).toBe(0);
    expect(arrowDown.preventDefault).toHaveBeenCalledOnce();
    expect(arrowUp.preventDefault).toHaveBeenCalledOnce();

    const literalJ = pickerKey('j', input);
    picker.onKeyDown(literalJ, window, session);
    expect(session.picker.selected).toBe(0);
    expect(literalJ.preventDefault).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('j', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);

    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledWith(second.id));
    expect(session.picker.open).toBe(false);

    await picker.open(window, session, 'all', options);
    for (const event of [
      pickerKey('o', session.picker.results, { ctrl: true }),
      pickerKey('y', session.picker.results),
    ]) {
      picker.onKeyDown(event, window, session);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(selectItem).toHaveBeenCalledTimes(1);
    picker.close(session);

    await picker.open(window, session, 'collection', {
      ...options,
      source: createItemsProvider(window, 'collection'),
    });
    expect(getChildItems).toHaveBeenCalledWith(false, false);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.input), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('ArrowUp', session.picker.input), window, session);
    expect(session.picker.selected).toBe(0);
    picker.close(session);
  });
});

describe('configurable picker', () => {
  const alpha = { id: 'a', title: 'Alpha', search: 'Alpha' };
  const beta = { id: 'b', title: 'Beta', search: 'Beta' };
  const action = {
    id: 'create',
    title: 'New collection',
    search: 'New collection',
    kind: 'action',
    selectable: false,
  };

  function setup() {
    const harness = createPickerHarnessWithFocusStub();
    return {
      ...harness,
      picker: createFuzzyPicker({ mouseEnabled: () => true }),
    };
  }

  it('projects configured columns without evaluating preview for a single pane', async () => {
    const { picker, window, session, bodyChildren } = setup();
    const preview = vi.fn(() => ({ title: 'Alpha', body: 'Preview' }));
    const source = {
      title: 'Collections',
      placeholder: 'Search collections',
      async load() {
        return [
          {
            ...alpha,
            columns: [
              { text: 'Alpha', role: 'primary', weight: 2 },
              { text: '2/2', role: 'badge', align: 'end' },
            ],
            icon: 'folder',
          },
        ];
      },
      rowText: (item) => item.title,
      preview,
    } satisfies PickerProvider;
    await picker.open(window, session, 'collections', { source, layout: { panes: 1 } });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'Alp';
    input.emit('input');
    expect(bodyChildren[0]?.children[0]).toHaveProperty('dataset.pickerPanes', '1');
    expect(preview).not.toHaveBeenCalled();
    expect(pickerModel(session).rows[0]).toMatchObject({
      columns: [
        { text: 'Alpha', role: 'primary', weight: 2, matches: [0, 1, 2] },
        { text: '2/2', role: 'badge', align: 'end' },
      ],
      icon: 'folder',
    });
    expect(pickerModel(session).shortcutHelp).not.toContain('Tab');
    picker.close(session);

    await picker.open(window, session, 'collections', { source });
    expect(bodyChildren[1]?.children[0]).toHaveProperty('dataset.pickerPanes', '2');
    expect(pickerModel(session).previewBody).toBe('Preview');
    expect(pickerModel(session).shortcutHelp).toContain('Tab Focus');
    picker.close(session);
  });

  it('cycles available focus targets, but keeps Tab on search when results are empty', async () => {
    const { picker, window, session } = setup();
    await picker.open(window, session, 'all', { source: candidateSource([alpha]) });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    const { results, preview } = session.picker;
    input.focus();
    picker.onKeyDown(pickerKey('Tab', input), window, session);
    expect(window.document.activeElement).toBe(results);
    picker.onKeyDown(pickerKey('Tab', results), window, session);
    expect(window.document.activeElement).toBe(preview);
    picker.onKeyDown(pickerKey('Tab', preview), window, session);
    expect(window.document.activeElement).toBe(input);
    input.value = 'no match';
    input.emit('input');
    const event = pickerKey('Tab', input);
    picker.onKeyDown(event, window, session);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(window.document.activeElement).toBe(input);
  });

  it('marks in both directions, skips action rows and submits marks hidden by filtering', async () => {
    const { picker, window, session } = setup();
    const confirm = vi.fn();
    const confirmMany = vi.fn();
    await picker.open(window, session, 'collections', {
      source: candidateSource([alpha, beta, action]),
      layout: { panes: 1 },
      multiSelect: true,
      confirm,
      confirmMany,
    });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    const press = (key: string, shift = false) => {
      const event = pickerKey(key, input, { shift });
      picker.onKeyDown(event, window, session);
      return event;
    };
    expect(press('Tab').preventDefault).toHaveBeenCalled();
    expect(pickerModel(session)).toMatchObject({
      selected: 1,
      marked: [0],
      count: '1 marked · 3/3',
    });
    press('Tab', true);
    expect(pickerModel(session)).toMatchObject({ selected: 0, marked: [0, 1] });
    press('ArrowDown');
    press('ArrowDown');
    press('Tab', true);
    expect(pickerModel(session)).toMatchObject({ selected: 1, marked: [0, 1] });
    input.value = 'New collection';
    input.emit('input');
    expect(pickerModel(session)).toMatchObject({ marked: [], count: '2 marked · 1/3' });
    press('Enter');
    await session.picker.queue;
    expect(confirmMany).toHaveBeenCalledExactlyOnceWith([alpha, beta], false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('treats one mouse mark as a batch and an unmarked action as a direct confirmation', async () => {
    const { picker, window, session } = setup();
    const confirm = vi.fn();
    const confirmMany = vi.fn();
    const options = {
      source: candidateSource([alpha, beta, action]),
      multiSelect: true,
      confirm,
      confirmMany,
    };
    await picker.open(window, session, 'collections', options);
    const check = session.picker.results?.children[1]?.children[0] as HTMLElement & EmittingElement;
    check.className = 'picker-check';
    check.emit('click');
    expect(pickerModel(session)).toMatchObject({ selected: 0, marked: [1] });
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    await session.picker.queue;
    expect(confirmMany).toHaveBeenCalledExactlyOnceWith([beta], false);

    await picker.open(window, session, 'collections', options);
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'New collection';
    input.emit('input');
    picker.onKeyDown(pickerKey('Tab', input), window, session);
    expect(pickerModel(session).marked).toEqual([]);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledExactlyOnceWith(action, false);
    expect(confirmMany).toHaveBeenCalledTimes(1);
  });

  it('drops marks removed by an authoritative refresh while keeping other marked rows', async () => {
    const { picker, window, session } = setup();
    let items = [alpha, beta];
    const confirmMany = vi.fn(() => {
      items = [beta];
      return { keepOpen: true as const, message: 'Some were unavailable' };
    });
    await picker.open(window, session, 'collections', {
      source: { ...candidateSource(items), load: async () => items },
      multiSelect: true,
      confirmMany,
    });
    for (const key of ['Tab', 'Tab', 'Enter']) {
      picker.onKeyDown(pickerKey(key, session.picker.input), window, session);
    }
    await vi.waitFor(() =>
      expect(pickerModel(session)).toMatchObject({
        marked: [0],
        count: '1 marked · 1/1',
        status: 'Some were unavailable',
      }),
    );
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    await session.picker.queue;
    expect(confirmMany.mock.calls).toEqual([
      [[alpha, beta], false],
      [[beta], false],
    ]);
    picker.close(session);
  });
});

describe('picker IME boundary', () => {
  it('defers filtering and command keys until composition commits', async () => {
    const first = {
      id: 1,
      isRegularItem: () => true,
      getField: (field: string) => (field === 'title' ? '机器人学习' : ''),
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const second = {
      id: 2,
      isRegularItem: () => true,
      getField: (field: string) => (field === 'title' ? 'Diffusion Models' : ''),
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const selectItem = vi.fn(async (_id: number) => undefined);
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { getAll: async () => [first, second] },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [], selectItem } });
    const picker = createFuzzyPicker();

    await picker.open(window, session, 'all', { source: createItemsProvider(window, 'all') });
    const input = session.picker.input as HTMLInputElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    input.emit('compositionstart');
    input.value = '机器人';
    input.emit('input', { isComposing: true } as unknown as Partial<Event>);
    expect(session.picker.filtered).toHaveLength(2);

    const enter = pickerKey('Enter', input, { isComposing: true, keyCode: 229 });
    picker.onKeyDown(enter, window, session);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    expect(selectItem).not.toHaveBeenCalled();
    expect(session.picker.open).toBe(true);

    const selectedBefore = session.picker.selected;
    picker.onKeyDown(
      pickerKey('ArrowDown', input, { isComposing: true, keyCode: 229 }),
      window,
      session,
    );
    expect(session.picker.selected).toBe(selectedBefore);

    input.emit('compositionend');
    input.emit('input', { isComposing: false } as unknown as Partial<Event>);
    expect(session.picker.filtered.map((item) => item.id)).toEqual([first.id]);
  });
});

describe('picker mouse activation', () => {
  it('reads mouse preference at event time and confirms an item row once', async () => {
    const first = {
      id: 1,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) =>
        ({ title: 'First item', year: '2025', citationKey: 'first-key' })[field] ?? '',
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const second = {
      id: 2,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) =>
        ({ title: 'Second item', year: '2026', citationKey: 'second-key' })[field] ?? '',
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const selectItem = vi.fn(async (_id: number) => undefined);
    let mouseEnabled = false;
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { getAll: async () => [first, second] },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [], selectItem } });
    const picker = createFuzzyPicker({ mouseEnabled: () => mouseEnabled });

    await picker.open(window, session, 'all', {
      source: createItemsProvider(window, 'all'),
      confirm: async (item) => {
        await selectItem(Number(item.id));
      },
    });
    const firstRow = session.picker.results?.children[0] as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    const secondRow = session.picker.results?.children[1] as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    secondRow.emit('mouseenter');
    secondRow.emit('click');
    expect(session.picker.selected).toBe(0);
    expect(pickerModel(session).previewTitle).toBe('First item');

    mouseEnabled = true;
    secondRow.emit('click', { button: 1 } as unknown as Partial<Event>);
    secondRow.emit('dblclick', { button: 1 } as unknown as Partial<Event>);
    expect(session.picker.selected).toBe(0);
    expect(selectItem).not.toHaveBeenCalled();
    secondRow.emit('click');
    expect(session.picker.selected).toBe(1);
    expect(pickerModel(session).previewTitle).toBe('Second item');

    session.picker.selected = 1;
    const input = session.picker.input as HTMLInputElement;
    input.focus();
    input.value = 'typed query';
    const firstLabel = firstRow.children[0] as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    firstLabel.emit('click');
    expect(session.picker.selected).toBe(0);
    expect(session.picker.focusPane).toBe('list');
    expect(window.document.activeElement).toBe(session.picker.results);
    picker.onKeyDown(pickerKey('j', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);
    expect(input.value).toBe('typed query');

    const currentSecondRow = session.picker.results?.children[1] as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    currentSecondRow.emit('dblclick');
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledWith(second.id));
    expect(selectItem).toHaveBeenCalledOnce();
    expect(session.picker.open).toBe(false);
  });
});

describe('command palette provider', () => {
  it('offers live Actions & Tags commands without colliding with Neo action IDs', async () => {
    vi.stubGlobal('Zotero', {
      ActionsTags: {
        api: {
          actionManager: {
            getActions: () => ({
              nextTab: { enabled: true, name: 'Apply reading tag' },
              disabled: { enabled: false, name: 'Hidden action' },
            }),
            dispatchActionByKey: vi.fn(),
          },
        },
      },
    });
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['nextTab'],
      bindings: DEFAULT_BINDING_SNAPSHOT,
      language: 'en',
      execute: () => {},
      actionsTagsTarget: { itemIDs: [4], isCurrent: () => true },
    };
    const provider = createCommandsProvider(context);
    const rows = await provider.load();
    expect(rows.find((item) => item.id === 'nextTab')?.kind).toBe('command');
    const external = rows.find((item) => item.id === 'actions-tags:nextTab');
    expect(external?.title).toBe('Apply reading tag');
    expect(external?.kind).toBe('actions-tags');
    expect(external && provider.rowText(external, 0)).toContain('Actions & Tags');
    expect(rows.some((item) => item.title === 'Hidden action')).toBe(false);
  });

  it('projects exact resolved Action shortcuts while keeping unbound Actions available', async () => {
    const bindings = resolveBindings(
      JSON.stringify({
        'main-normal:<Space>ps': null,
        'main-normal:L': null,
        'main-normal:y': 'nextTab',
        'reader-normal:<Space>ff': null,
      }),
    );
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['nextTab', 'openNeoSettings', 'findAllItems'],
      bindings,
      language: 'en',
      execute: () => {},
    };
    const main = createCommandsProvider(context);
    expect(main.placeholder).toBe('Run command…');
    expect(createCommandsProvider({ ...context, language: 'zh-CN' }).placeholder).toBe('运行命令…');
    const mainItems = await main.load();
    expect(mainItems.map((item) => item.id).sort()).toEqual(
      ['nextTab', 'openNeoSettings', 'findAllItems'].sort(),
    );
    expect(mainItems.find((item) => item.id === 'nextTab')?.meta).toBe('y');
    const find = mainItems.find((item) => item.id === 'findAllItems');
    if (!find) throw new Error('Expected bound Find Action');
    expect(find.meta).toBe('<Space>ff');
    expect(find.columns?.[0]?.text).toBe(find.title);
    expect(find.columns?.[2]).toMatchObject({ text: 'SPC › f › f', align: 'end' });
    expect(main.title).toContain('Library');
    expect(mainItems.find((item) => item.id === 'openNeoSettings')?.meta).toBe('Unbound');

    const readerItems = await createCommandsProvider({
      ...context,
      mode: 'normal',
      bindingMode: 'reader-normal',
    }).load();
    expect(readerItems.find((item) => item.id === 'nextTab')?.meta).toBe('L');
    expect(readerItems.find((item) => item.id === 'openNeoSettings')?.meta).toBe('<Space>ps');
    expect(readerItems.find((item) => item.id === 'findAllItems')?.meta).toBe('Unbound');
  });

  it('deduplicates remapped actions and closes before keyboard or pointer execution', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const tabs = {
      _tabs: [{ id: 'library', title: 'Library', type: 'library' }],
      selectedID: 'library',
    };
    const actions: [ActionId, number][] = [];
    let picker: FuzzyPicker;
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['findAllItems', 'findAllItems', 'nextTab', 'mainOpenPDF', 'openCommandPalette'],
      language: 'en',
      bindings: compileBindings({
        'main-normal::': 'openCommandPalette',
        'main-normal:x': 'findAllItems',
        'main-normal:y': 'findAllItems',
        'main-normal:z': 'nextTab',
      }),
      execute: (action, count) => {
        actions.push([action, count]);
        if (action === 'findAllItems')
          void picker.open(window, session, 'tabs', { source: createTabsProvider(window) });
      },
    };
    const { window, session } = createPickerHarness();
    picker = createFuzzyPicker({ mouseEnabled: () => true });
    await picker.open(window, session, 'commands', commandPickerOptions(context));
    const all = session.picker.filtered.find((item) => item.id === 'findAllItems');
    expect(all?.meta).toBe('x, y');
    expect(all?.search).toContain('x, y');
    expect(session.picker.filtered.filter((item) => item.id === 'findAllItems')).toHaveLength(1);
    expect(session.picker.filtered.some((item) => item.id === 'openCommandPalette')).toBe(false);
    const openPDF = session.picker.filtered.find((item) => item.id === 'mainOpenPDF');
    const provider = session.picker.provider;
    if (!openPDF || !provider) throw new Error('Expected catalog unbound command');
    expect(openPDF.meta).toBe('Unbound');
    const commandInput = session.picker.input;
    picker.onKeyDown(pickerKey('ArrowDown', commandInput), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('ArrowUp', commandInput), window, session);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('ArrowUp', session.picker.results), window, session);
    expect(session.picker.selected).toBe(0);

    const keyboardIndex = session.picker.filtered.findIndex((item) => item.id === 'findAllItems');
    session.picker.selected = keyboardIndex;
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await vi.waitFor(() => expect(actions).toEqual([['findAllItems', 0]]));
    await vi.waitFor(() => expect(session.picker.scope).toBe('tabs'));
    expect(session.picker.open).toBe(true);

    picker.close(session);
    await picker.open(window, session, 'commands', commandPickerOptions(context));
    const pointerIndex = session.picker.filtered.findIndex((item) => item.id === 'findAllItems');
    const pointerRow = session.picker.results?.children[pointerIndex] as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    pointerRow.emit('dblclick');
    await vi.waitFor(() =>
      expect(actions).toEqual([
        ['findAllItems', 0],
        ['findAllItems', 0],
      ]),
    );
    await vi.waitFor(() => expect(session.picker.scope).toBe('tabs'));
  });
  it('keeps unbound catalog commands searchable and executable', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const execute = vi.fn<CommandPaletteContext['execute']>();
    const { window, session } = createPickerHarness();
    const picker = createFuzzyPicker();
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['findAllItems', 'mainOpenPDF'],
      language: 'en',
      bindings: compileBindings({ 'main-normal:x': 'findAllItems' }),
      execute,
    };

    await picker.open(window, session, 'commands', commandPickerOptions(context));
    const openPDF = session.picker.filtered.find((item) => item.id === 'mainOpenPDF');
    const provider = session.picker.provider;
    if (!openPDF || !provider) throw new Error('Expected catalog unbound command');
    const input = session.picker.input as (HTMLInputElement & { emit(type: string): void }) | null;
    if (!input) throw new Error('Expected mounted picker input');
    input.value = 'unbound';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toEqual(['mainOpenPDF']);
    input.value = groupLabel(actionGroup('mainOpenPDF'), context.language);
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toContain('mainOpenPDF');
    input.value = 'main-normal';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id).sort()).toEqual(
      ['findAllItems', 'mainOpenPDF'].sort(),
    );
    input.value = 'mainOpenPDF';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toEqual(['mainOpenPDF']);

    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith('mainOpenPDF', 0));
    expect(session.picker.open).toBe(false);
  });

  it('supports localized searches for unbound commands', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['mainOpenPDF'],
      language: 'zh-CN',
      bindings: compileBindings({}),
      execute: () => {},
    };

    await picker.open(window, session, 'commands', commandPickerOptions(context));
    const item = session.picker.filtered[0];
    const provider = session.picker.provider;
    if (!item || !provider) throw new Error('Expected mounted command provider');
    expect(item.meta).toBe('未绑定');
    const input = session.picker.input as (HTMLInputElement & { emit(type: string): void }) | null;
    if (!input) throw new Error('Expected mounted picker input');
    input.value = '未绑定';
    input.emit('input');
    expect(session.picker.filtered.map((candidate) => candidate.id)).toEqual(['mainOpenPDF']);
  });

  it.each(['zh-CN', 'en'] as const)(
    'reopens Tutor from either %s palette without a binding',
    async (language) => {
      for (const [mode, bindingMode, actions] of [
        ['main', 'main-normal', ACTIONS_BY_CONTEXT['main-normal']],
        ['normal', 'reader-normal', ACTIONS_BY_CONTEXT['reader-normal']],
      ] as const) {
        const { window, session } = createPickerHarnessWithFocusStub();
        const picker = createFuzzyPicker();
        await picker.open(
          window,
          session,
          'commands',
          commandPickerOptions({
            mode,
            bindingMode,
            actions,
            language,
            bindings: resolveBindings(''),
            execute: vi.fn(),
          }),
        );
        const input = session.picker.input as HTMLInputElement & EmittingElement;
        for (const query of ['教程', 'Tutor']) {
          input.value = query;
          input.emit('input');
          expect(session.picker.filtered[0]?.id).toBe('openTutor');
        }
        picker.close(session);
      }
    },
  );

  it('resolves caption numbers, keywords and pages without jumping until confirmation', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const confirm = vi.fn();
    const open = () =>
      picker.open(window, session, 'captions', {
        source: createCaptionsProvider(
          {
            isCurrent: () => true,
            load: async () => [
              { kind: 'figure', label: '4', title: 'Figure 4: Ablation with noise', page: 5 },
              { kind: 'figure', label: '40', title: 'Figure 40: Longer trial', page: 9 },
              { kind: 'table', label: '4', title: 'Table 4: Ablation by cohort', page: 9 },
            ],
          },
          'zh-CN',
        ),
        closeBeforeConfirm: true,
        layout: { panes: 1 },
        confirm: ({ id }) => confirm(id),
      });
    await open();
    const search = (query: string) => {
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      input.value = query;
      input.emit('input');
      return pickerModel(session).rows.map((row) => row.columns?.[0]?.text);
    };
    expect(search('Figure 4')).toEqual(['Figure 4: Ablation with noise']);
    expect(search('图４')).toEqual(['Figure 4: Ablation with noise']);
    expect(search('表 4')).toEqual(['Table 4: Ablation by cohort']);
    expect(search('ablation')).toEqual([
      'Figure 4: Ablation with noise',
      'Table 4: Ablation by cohort',
    ]);
    expect(search('第 9 页')).toEqual(['Figure 40: Longer trial', 'Table 4: Ablation by cohort']);
    expect(search('p.5')).toEqual(['Figure 4: Ablation with noise']);
    expect(pickerModel(session).rows[0]?.columns?.[1]?.text).toBe('第 5 页');
    expect(search('Figure 400')).toEqual([]);
    expect(pickerModel(session).empty).toBe('没有匹配的图表题注。');
    picker.onKeyDown(pickerKey('Escape', session.picker.input), window, session);
    expect(session.picker.open).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    await open();
    search('表 4');
    const runtime = session.picker;
    picker.onKeyDown(pickerKey('Enter', runtime.input), window, session);
    await runtime.queue;
    expect(session.picker.open).toBe(false);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(2);
  });

  it.each(['zh-CN', 'en'] as const)(
    'finds figure, table, and directory intents in the %s Reader palette',
    async (language) => {
      const { window, session } = createPickerHarnessWithFocusStub();
      const picker = createFuzzyPicker();
      const execute = vi.fn<CommandPaletteContext['execute']>();
      const context: CommandPaletteContext = {
        mode: 'normal',
        bindingMode: 'reader-normal',
        actions: ACTIONS_BY_CONTEXT['reader-normal'],
        language,
        bindings: resolveBindings(
          JSON.stringify({ 'reader-normal:]f': null, 'reader-normal:zx': 'nextFigure' }),
        ),
        execute,
      };
      await picker.open(window, session, 'commands', commandPickerOptions(context));
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      const search = (query: string) => {
        input.value = query;
        input.emit('input');
      };
      const intents =
        language === 'zh-CN'
          ? [
              ['查找本篇图表', 'findReaderCaptions', '未绑定'],
              ['图表', 'nextFigure', 'z › x'],
              ['图表', 'focusReaderOutline', 'SPC › r › o'],
              ['图表目录', 'focusReaderOutline', 'SPC › r › o'],
              ['图片', 'nextFigure', 'z › x'],
              ['上一张图', 'prevFigure', '[ › f'],
              ['表格', 'nextTable', '] › t'],
              ['下一张表', 'nextTable', '] › t'],
              ['上一张表', 'prevTable', '[ › t'],
            ]
          : [
              ['find captions', 'findReaderCaptions', 'Unbound'],
              ['figure', 'nextFigure', 'z › x'],
              ['figure directory', 'focusReaderOutline', 'SPC › r › o'],
              ['image', 'nextFigure', 'z › x'],
              ['previous picture', 'prevFigure', '[ › f'],
              ['Tables', 'nextTable', '] › t'],
              ['next table', 'nextTable', '] › t'],
              ['previous table', 'prevTable', '[ › t'],
            ];
      for (const [query, action, key] of intents) {
        search(query);
        const index = session.picker.filtered.findIndex((item) => item.id === action);
        expect(pickerModel(session).rows[index]?.columns?.[2]?.text, query).toContain(key);
      }

      const directionalIntent = language === 'zh-CN' ? '下一张图' : 'next picture';
      search(directionalIntent);
      expect(session.picker.filtered[0]?.id).toBe('nextFigure');
      const row = pickerModel(session).rows[0];
      expect(row?.columns?.[2]?.text).toBe('z › x');
      expect(row?.columns?.[0]?.text).not.toContain(directionalIntent);
      expect(pickerModel(session).previewBody).toContain('z › x');
      picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
      await session.picker.queue;
      expect(execute).toHaveBeenCalledWith('nextFigure', 0);
    },
  );

  it('keeps Reader and Main command catalogs context-specific', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const readerContext: CommandPaletteContext = {
      mode: 'normal',
      bindingMode: 'reader-normal',
      actions: ACTIONS_BY_CONTEXT['reader-normal'],
      language: 'en',
      bindings: compileBindings({
        'reader-normal:z': 'zoomIn',
        'reader-normal:m': 'findAllItems',
        'reader-normal:v': 'highlightYellow',
      }),
      execute: () => {},
    };

    await picker.open(window, session, 'commands', commandPickerOptions(readerContext));
    const readerIds = session.picker.filtered.map((item) => item.id);
    expect(readerIds).toContain('zoomIn');
    expect(readerIds).toContain('findAllItems');
    expect(readerIds).not.toContain('highlightYellow');
    expect(readerIds).not.toContain('cursorDown');
    picker.close(session);

    const mainContext: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: [
        ...ACTIONS_BY_CONTEXT['main-normal'],
        ...ACTIONS_BY_CONTEXT['main-select'],
        'nextFigure',
        'focusReaderOutline',
      ],
      language: 'en',
      bindings: compileBindings({
        'main-normal:x': 'findAllItems',
        'main-normal:y': 'zoomIn',
        'main-normal:z': 'toggleMarksExplorer',
      }),
      execute: () => {},
    };
    await picker.open(window, session, 'commands', commandPickerOptions(mainContext));
    const mainIds = session.picker.filtered.map((item) => item.id);
    expect(mainIds).toContain('findAllItems');
    expect(mainIds).toContain('switchTab');
    expect(mainIds).not.toContain('toggleMarksExplorer');
    expect(mainIds).not.toContain('highlightYellow');
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = '图表';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).not.toContain('nextFigure');
    expect(session.picker.filtered.map((item) => item.id)).not.toContain('focusReaderOutline');
  });

  it('closes on Escape and restores the prior focus target', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['nextTab'],
      language: 'en',
      bindings: compileBindings({ 'main-normal:x': 'nextTab' }),
      execute: () => {},
    };
    const restore = window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'button',
    ) as HTMLElement;
    restore.focus();
    vi.spyOn(restore, 'focus');
    const onClose = vi.fn();
    await picker.open(window, session, 'commands', {
      ...commandPickerOptions(context),
      onClose,
    });
    session.picker.input!.focus();
    picker.onKeyDown(pickerKey('Escape', session.picker.input), window, session);
    expect(session.picker.open).toBe(false);
    expect(restore.focus).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    picker.close(session);
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('never dispatches a queued confirmation into a rebuilt library with the same tab ID', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const pane = { libraryView: { tabID: 'secondary' } };
    Reflect.set(window, 'ZoteroPane', pane);
    const picker = createFuzzyPicker();
    const confirm = vi.fn();
    await picker.open(window, session, 'all', {
      source: candidateSource([{ id: 7, title: 'Original', search: 'Original' }]),
      confirm,
    });
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    const queued = session.picker.queue;
    pane.libraryView = { tabID: 'secondary' };
    await queued;
    expect(confirm).not.toHaveBeenCalled();
    picker.close(session);
    await picker.open(window, session, 'all', {
      source: candidateSource([{ id: 8, title: 'Replacement', search: 'Replacement' }]),
      confirm,
    });
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await session.picker.queue;
    expect(confirm.mock.calls.map(([item]) => item.id)).toEqual([8]);
  });

  it('discards a queued command after close and reopen', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const execute = vi.fn<CommandPaletteContext['execute']>();
    const context: CommandPaletteContext = {
      mode: 'main',
      bindingMode: 'main-normal',
      actions: ['nextTab'],
      language: 'en',
      bindings: compileBindings({ 'main-normal:x': 'nextTab' }),
      execute,
    };
    const picker = createFuzzyPicker();

    await picker.open(window, session, 'commands', commandPickerOptions(context));
    session.picker.selected = 0;
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    picker.close(session);
    await picker.open(window, session, 'commands', commandPickerOptions(context));
    await Promise.resolve();
    await Promise.resolve();
    expect(execute).not.toHaveBeenCalled();
    picker.close(session);
  });
});

describe('tab picker activation', () => {
  it('keeps tab selection and activation keyboard-only', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const selected: string[] = [];
    const tabs = {
      _tabs: [
        { id: 'zotero-pane', title: 'Library', type: 'library' },
        { id: 'reader-tab', title: 'Reader', type: 'reader' },
      ],
      selectedID: 'zotero-pane',
      select: vi.fn(function (this: typeof tabs, id: string) {
        expect(this).toBe(tabs);
        selected.push(id);
      }),
    };
    const { window, session } = createPickerHarness();
    Object.assign(window, { Zotero_Tabs: tabs });
    const picker = createFuzzyPicker();
    const options: PickerOpenOptions = {
      source: createTabsProvider(window),
      confirm: (item) => {
        tabs.select(String(item.id));
      },
    };

    await picker.open(window, session, 'tabs', options);
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    await vi.waitFor(() => expect(selected).toEqual(['zotero-pane']));
    expect(session.picker.open).toBe(false);

    await picker.open(window, session, 'tabs', options);
    const row = session.picker.results?.children[1] as HTMLElement & { emit(type: string): void };
    row.emit('click');
    row.emit('dblclick');
    row.emit('mouseenter');
    expect(session.picker.selected).toBe(0);
    expect(selected).toEqual(['zotero-pane']);
    expect(session.picker.open).toBe(true);
    picker.close(session);
  });
  it('supports keyboard navigation outside the query input', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const tabs = {
      _tabs: [
        { id: 'first-tab', title: 'First', type: 'reader' },
        { id: 'second-tab', title: 'Second', type: 'reader' },
      ],
      selectedID: 'first-tab',
    };
    const { window, session } = createPickerHarness();
    Object.assign(window, { Zotero_Tabs: tabs });
    const picker = createFuzzyPicker();

    await picker.open(window, session, 'tabs', { source: createTabsProvider(window) });
    const input = session.picker.input;
    picker.onKeyDown(pickerKey('j', input), window, session);
    picker.onKeyDown(pickerKey('k', input), window, session);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('ArrowDown', input), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('ArrowUp', input), window, session);
    expect(session.picker.selected).toBe(0);

    picker.onKeyDown(pickerKey('j', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('ArrowUp', session.picker.results), window, session);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('k', session.picker.results), window, session);
    expect(session.picker.selected).toBe(0);

    picker.onKeyDown(pickerKey('j', session.picker.results, { ctrl: true }), window, session);
    expect(session.picker.selected).toBe(1);
    const firstRow = session.picker.results?.children[0] as HTMLElement & {
      emit(type: string): void;
    };
    firstRow.emit('mouseenter');
    expect(session.picker.selected).toBe(1);

    picker.onKeyDown(pickerKey('k', session.picker.results, { ctrl: true }), window, session);
    expect(session.picker.selected).toBe(0);
    const secondRow = session.picker.results?.children[1] as HTMLElement & {
      emit(type: string): void;
    };
    secondRow.emit('mouseenter');
    expect(session.picker.selected).toBe(0);
  });
  it('selects and confirms a tab row with enabled mouse', async () => {
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    const selected: string[] = [];
    const tabs = {
      _tabs: [
        { id: 'zotero-pane', title: 'Library', type: 'library' },
        { id: 'reader-tab', title: 'Reader', type: 'reader' },
      ],
      selectedID: 'zotero-pane',
      select: vi.fn(function (this: typeof tabs, id: string) {
        expect(this).toBe(tabs);
        selected.push(id);
      }),
    };
    const { window, session } = createPickerHarness();
    Object.assign(window, { Zotero_Tabs: tabs });
    const picker = createFuzzyPicker({ mouseEnabled: () => true });

    await picker.open(window, session, 'tabs', {
      source: createTabsProvider(window),
      confirm: (item) => {
        tabs.select(String(item.id));
      },
    });
    const row = session.picker.results?.children[1] as HTMLElement & { emit(type: string): void };
    row.emit('mouseenter');
    expect(session.picker.selected).toBe(0);
    row.emit('click');
    expect(session.picker.selected).toBe(1);
    expect(pickerModel(session).previewTitle).toBe(tabs._tabs[1]!.title);
    expect(selected).toEqual([]);
    row.emit('dblclick');
    await vi.waitFor(() => expect(selected).toEqual(['reader-tab']));
    expect(selected).toHaveLength(1);
    expect(session.picker.open).toBe(false);
  });
});

describe('unified Notes picker', () => {
  it('searches and previews notes while leaving domain mutation keys unclaimed', async () => {
    vi.useFakeTimers();
    const current = {
      id: 1,
      libraryID: 3,
      parentItemID: 10,
      deleted: false,
      dateModified: '2026-09-11 08:00:00',
      isNote: () => true,
      getNote: () => '<p>Current preview body</p>',
      getDisplayTitle: () => 'Current note',
    } as unknown as Zotero.Item;
    const other = {
      id: 2,
      libraryID: 3,
      deleted: false,
      dateModified: '2026-09-10 00:00:00',
      isNote: () => true,
      getNote: () => '<p>Body-only searchable phrase</p>',
      getDisplayTitle: () => 'Other note',
    } as unknown as Zotero.Item;
    const parent = {
      id: 10,
      libraryID: 3,
      isNote: () => false,
      isAttachment: () => false,
      getNotes: () => [current.id],
      getDisplayTitle: () => 'Parent item',
    } as unknown as Zotero.Item;
    const attachment = {
      id: 11,
      libraryID: parent.libraryID,
      parentItemID: parent.id,
      isNote: () => false,
      isAttachment: () => true,
    } as unknown as Zotero.Item;
    const byID = new Map([
      [current.id, current],
      [other.id, other],
      [parent.id, parent],
      [attachment.id, attachment],
    ]);
    class Search {
      addCondition() {}
      async search(): Promise<number[]> {
        return [current.id, other.id];
      }
    }
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: {
        get: (id: number | number[]) =>
          Array.isArray(id)
            ? id.flatMap((value) => byID.get(value) ?? [])
            : (byID.get(id) ?? false),
        getAll: vi.fn(),
      },
      Reader: { getByTabID: () => ({ itemID: attachment.id }) },
      Libraries: { userLibraryID: 1 },
      Schema: { schemaUpdatePromise: Promise.resolve() },
      Search,
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, {
      Zotero_Tabs: { selectedID: 'reader-tab' },
      ZoteroPane: { getSelectedItems: () => [] },
    });
    const picker = createFuzzyPicker();

    await picker.open(window, session, 'notes', {
      source: createNotesProvider(window, { debug: vi.fn() } as never),
    });
    vi.advanceTimersByTime(30);
    expect(pickerModel(session).previewBody).toContain('Current preview body');
    expect(session.picker.filtered.map((item) => item.id)).toEqual([current.id]);
    activateSourceButton(picker, window, session);
    await vi.waitFor(() => expect(session.picker.filtered).toHaveLength(2));
    const input = session.picker.input as HTMLInputElement & { emit(type: string): void };
    input.value = 'other';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toEqual([other.id]);
    input.value = 'body-only searchable phrase';
    input.emit('input');
    expect(session.picker.filtered.map((item) => item.id)).toEqual([other.id]);
    input.value = '';
    input.emit('input');

    picker.onKeyDown(pickerKey('ArrowDown', input), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('ArrowUp', input), window, session);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('j', input, { ctrl: true }), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('k', input, { ctrl: true }), window, session);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('d', input, { ctrl: true }), window, session);
    expect(session.picker.preview?.scrollBy).toHaveBeenCalledWith({ top: 200 });
    picker.onKeyDown(pickerKey('u', input, { ctrl: true }), window, session);
    expect(session.picker.preview?.scrollBy).toHaveBeenCalledWith({ top: -200 });

    session.picker.focusPane = 'list';
    for (const key of ['n', 'x', 'u']) {
      const event = pickerKey(key, session.picker.results);
      picker.onKeyDown(event, window, session);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    const slash = pickerKey('/', session.picker.results);
    picker.onKeyDown(slash, window, session);
    expect(slash.preventDefault).toHaveBeenCalledOnce();
    expect(session.picker.focusPane).toBe('search');
  });

  it('selects and confirms a note row with enabled mouse', async () => {
    const note = {
      id: 7,
      libraryID: 1,
      deleted: false,
      dateModified: '2026-09-12 08:00:00',
      isNote: () => true,
      getNote: () => '<p>Mouse note body</p>',
      getDisplayTitle: () => 'Mouse note',
    } as unknown as Zotero.Item;
    class Search {
      addCondition() {}
      async search(): Promise<number[]> {
        return [note.id];
      }
    }
    const selectItem = vi.fn(async (_id: number) => undefined);
    const openNote = vi.fn(async (_id: number, _options: { openInWindow: boolean }) => undefined);
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: {
        get: (id: number | number[]) => (Array.isArray(id) ? [note] : note),
      },
      Libraries: { userLibraryID: 1 },
      Schema: { schemaUpdatePromise: Promise.resolve() },
      Search,
      Notes: { open: vi.fn() },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [], selectItem, openNote } });
    const picker = createFuzzyPicker({ mouseEnabled: () => true });

    await picker.open(window, session, 'notes', {
      source: createNotesProvider(window, { debug: vi.fn() } as never),
      confirm: async (item, openInWindow) => {
        const id = Number(item.id);
        await selectItem(id);
        await openNote(id, { openInWindow });
      },
    });
    expect(session.picker.filtered).toEqual([]);
    activateSourceButton(picker, window, session);
    await vi.waitFor(() =>
      expect(session.picker.filtered.map((item) => item.id)).toEqual([note.id]),
    );
    const row = session.picker.results?.children[0] as HTMLElement & { emit(type: string): void };
    row.emit('mouseenter');
    expect(session.picker.selected).toBe(0);
    row.emit('click');
    expect(pickerModel(session).previewBody).toContain('Mouse note body');
    expect(selectItem).not.toHaveBeenCalled();
    row.emit('dblclick');
    await vi.waitFor(() => expect(openNote).toHaveBeenCalledWith(note.id, { openInWindow: false }));
    expect(openNote).toHaveBeenCalledOnce();
    expect(session.picker.open).toBe(false);
  });
});

describe('picker async lifecycle', () => {
  it('does not load or bind a view that becomes ready after close', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const ready = deferNextPickerReady();
    const source = candidateSource([]);
    const load = vi.spyOn(source, 'load');
    const opening = picker.open(window, session, 'notes', { source });
    picker.close(session);
    ready.resolve();
    await opening;
    expect(load).not.toHaveBeenCalled();
    expect(session.picker.open).toBe(false);
    expect(session.picker.input).toBeNull();
  });

  it('discards a scope load that finishes after the picker closes', async () => {
    let resolveItems: ((items: Zotero.Item[]) => void) | undefined;
    const pendingItems = new Promise<Zotero.Item[]>((resolve) => {
      resolveItems = resolve;
    });
    const diagnostic = vi.fn();
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { getAll: () => pendingItems },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [] } });
    const picker = createFuzzyPicker({ diagnostic });

    const opening = picker.open(window, session, 'all', {
      source: createItemsProvider(window, 'all'),
    });
    await Promise.resolve(); // Native view is ready; the provider load is now pending.
    picker.close(session);
    resolveItems?.([
      {
        id: 1,
        isRegularItem: () => true,
        getField: (field: string) => (field === 'title' ? 'Late item' : ''),
      } as unknown as Zotero.Item,
    ]);
    await opening;

    expect(session.picker.open).toBe(false);
    expect(session.picker.items).toEqual([]);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('picker load discarded'));
  });
});

describe('Picker owner lifetime', () => {
  it('does not overwrite a successor opened from synchronous theme registration', async () => {
    const { window, session, bodyChildren } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const first = candidateSource([]);
    const load = vi.spyOn(first, 'load');
    const second = candidateSource([{ id: 2, title: 'New owner', search: 'new' }]);
    const release = vi.fn();
    const onClose = vi.fn();
    let reopened: Promise<void> | undefined;
    vi.spyOn(session.theme, 'add').mockImplementationOnce(() => {
      picker.close(session);
      reopened = picker.open(window, session, 'all', { source: second });
      return release;
    });
    await picker.open(window, session, 'all', { source: first, onClose });
    await reopened;
    expect(load).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledExactlyOnceWith('retire');
    expect(bodyChildren.filter((node) => node.isConnected)).toEqual([session.picker.overlay]);
    expect(pickerModel(session).previewTitle).toBe('New owner');
    picker.close(session);
  });

  it('does not publish a synchronous provider result into a reopened picker', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const old = { id: 1, title: 'Old', search: 'old' };
    const next = { id: 2, title: 'New', search: 'new' };
    const pending = deferred<PickerItem[]>();
    let opened: Promise<void> | undefined;
    await picker.open(window, session, 'notes', {
      source: {
        ...candidateSource([old]),
        filterItems: (_items, query) => {
          if (query) {
            picker.close(session);
            opened = picker.open(window, session, 'notes', {
              source: { ...candidateSource([]), load: () => pending.promise },
            });
          }
          return [old];
        },
      },
    });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'old';
    input.emit('input');
    expect(session.picker.filtered).toEqual([]);
    pending.resolve([next]);
    await opened;
    expect(pickerModel(session).previewTitle).toBe('New');
    picker.close(session);
  });

  it('keeps the newest results when a provider synchronously revisits the same query', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const older = { id: 1, title: 'Uncommitted result', search: 'alpha' };
    const newer = { id: 2, title: 'Latest result', search: 'alpha' };
    let first = true;
    const confirm = vi.fn();
    await picker.open(window, session, 'notes', {
      source: {
        ...candidateSource([]),
        filterItems: (_, query) => {
          if (query !== 'alpha') return [];
          if (!first) return [newer];
          first = false;
          const input = session.picker.input as HTMLInputElement & EmittingElement;
          input.value = 'beta';
          input.emit('input');
          input.value = 'alpha';
          input.emit('input');
          return [older];
        },
      },
      confirm,
    });

    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'alpha';
    input.emit('input');
    expect(pickerModel(session).previewTitle).toBe(newer.title);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledExactlyOnceWith(newer, false);
  });

  it('does not confirm when a provider replaces the active result while refining it', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const old = { id: 7, title: 'Old', search: 'old' };
    const next = { id: 7, title: 'Next', search: 'next' };
    const confirm = vi.fn();
    await picker.open(window, session, 'notes', {
      source: {
        ...candidateSource([old, next]),
        filterItems: (_, query) => [query ? next : old],
        refineQuery: (item) => {
          if (item === old) {
            const input = session.picker.input as HTMLInputElement & EmittingElement;
            input.value = 'next';
            input.emit('input');
          }
          return null;
        },
      },
      confirm,
    });

    const input = session.picker.input!;
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).not.toHaveBeenCalled();
    expect(pickerModel(session).previewTitle).toBe(next.title);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledExactlyOnceWith(next, false);
  });

  it('never swaps in a lookalike returned by a projection between Enter and commit', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const original = { id: 7, title: 'Original', search: 'old' };
    const substitute = { id: 7, title: 'Replacement', search: 'new' };
    const confirm = vi.fn();
    await picker.open(window, session, 'notes', {
      source: {
        ...candidateSource([original]),
        filterItems: (_, q) => [q ? substitute : original],
      },
      confirm,
    });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    input.value = 'new';
    input.emit('input');
    await session.picker.queue;
    expect(confirm).not.toHaveBeenCalled();
    expect(pickerModel(session).previewTitle).toBe('Replacement');
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledExactlyOnceWith(substitute, false);
  });

  it('blocks late focus and source results after the owning session retires', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const previousElement = window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'button',
    ) as HTMLElement & { focus(): void };
    previousElement.focus();
    const restoreFocus = vi.spyOn(previousElement, 'focus');
    const diagnostic = vi.fn();
    let ownerCurrent = true;
    const isSessionCurrent = vi.fn(() => ownerCurrent);
    const picker = createFuzzyPicker({ diagnostic, isSessionCurrent });
    const pending = deferred<PickerItem[]>();
    const opening = picker.open(window, session, 'notes', {
      source: { ...candidateSource([]), load: () => pending.promise },
    });
    await Promise.resolve(); // Bind native parts before retiring the owner.
    const input = session.picker.input;
    ownerCurrent = false;
    const escape = pickerKey('Escape', input);
    picker.onKeyDown(escape, window, session);
    expect(session.picker.open).toBe(true);
    expect(escape.preventDefault).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30);
    expect(window.document.activeElement).not.toBe(input);

    pending.resolve([{ id: 1, title: 'Late result', search: 'late result' }]);
    await opening;

    expect(session.picker.open).toBe(true);
    expect(session.picker.items).toEqual([]);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('picker load discarded'));
    picker.close(session);
    expect(restoreFocus).not.toHaveBeenCalled();
  });

  it('does not let a stale opening failure close a replacement picker', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const diagnostic = vi.fn();
    const picker = createFuzzyPicker({ diagnostic });
    const failure = new Error('old opening failed');
    const ready = deferNextPickerReady();
    const staleOpening = picker.open(window, session, 'notes', { source: candidateSource([]) });
    picker.close(session);
    const replacementSource = candidateSource([
      { id: 'replacement', title: 'Replacement', search: 'replacement' },
    ]);
    const replacementOpening = picker.open(window, session, 'notes', {
      source: replacementSource,
    });
    ready.reject(failure);
    await Promise.all([staleOpening, replacementOpening]);

    expect(session.picker.open).toBe(true);
    expect(session.picker.provider).toBe(replacementSource);
    expect(session.picker.filtered.map((item) => item.id)).toEqual(['replacement']);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(failure.message));
    picker.close(session);
  });

  it('retires and clears before draining cleanup failures and suppresses reentrant focus', async () => {
    vi.useFakeTimers();
    const previousWindow = { focus: vi.fn() } as unknown as Window;
    vi.stubGlobal('Services', { focus: { focusedWindow: previousWindow } });
    const { window, session, bodyChildren } = createPickerHarness();
    const diagnostic = vi.fn();
    const picker = createFuzzyPicker({ diagnostic });
    const previousElement = window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'button',
    ) as HTMLElement & { focus(): void };
    previousElement.focus();
    const restoreFocus = vi.spyOn(previousElement, 'focus');
    const inputFailure = new Error('input cleanup failed');
    const themeFailure = new Error('theme cleanup failed');
    const themeLeases = new Map<Element, () => void>();
    session.theme.add = (root) => {
      const fail = themeLeases.size === 1;
      const release = vi.fn(() => {
        if (fail) throw themeFailure;
      });
      themeLeases.set(root, release);
      return release;
    };
    let replacementOpening: Promise<void> | undefined;
    const onClose = vi.fn(() => {
      replacementOpening = picker.open(window, session, 'notes', {
        source: candidateSource([
          { id: 'replacement', title: 'Replacement', search: 'replacement' },
        ]),
      });
      picker.close(session, 'confirm');
    });
    await picker.open(window, session, 'notes', {
      source: candidateSource([{ id: 'first', title: 'First', search: 'first' }]),
      onClose,
    });
    expect(session.picker.origin?.element).toBe(previousElement);
    expect(session.picker.origin?.window).toBe(previousWindow);
    const overlay = session.picker.overlay!;
    const original = session.picker;
    const cleanupInput = vi
      .spyOn(original.input!, 'removeEventListener')
      .mockImplementationOnce(() => {
        throw inputFailure;
      });

    picker.close(session, 'cancel');
    await replacementOpening;

    expect(onClose).toHaveBeenCalledWith('cancel');
    expect(onClose).toHaveBeenCalledOnce();
    expect(cleanupInput.mock.calls.map(([type]) => type).sort()).toEqual([
      'click',
      'compositionend',
      'compositionstart',
      'focus',
      'input',
    ]);
    expect(themeLeases.size).toBe(4); // Both the first and the reentrant Picker own a backdrop and panel.
    for (const release of themeLeases.values()) expect(release).toHaveBeenCalledOnce();
    expect(overlay.isConnected).toBe(false);
    expect(bodyChildren.every((child) => !child.isConnected)).toBe(true);
    expect(restoreFocus).not.toHaveBeenCalled();
    expect(previousWindow.focus).not.toHaveBeenCalled();
    expect(session.picker.open).toBe(false);
    expect(session.picker.overlay).toBeNull();
    expect(session.picker.origin).toBeNull();
    expect(session.picker).not.toBe(original);
    expect(session.picker.localBindings).toBeNull();
    expect(original.cleanup.disposed).toBe(true);
    expect(original.open).toBe(false);
    expect(session.picker.provider).toBeNull();
    expect(session.picker.options).toBeNull();
    expect(original.options).toBeNull();
    expect(session.picker.items).toEqual([]);
    expect(session.picker.filtered).toEqual([]);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(inputFailure.message));
  });
});

describe('pointer activation lifecycle', () => {
  it('leaves the picker open when pointer activation fails', async () => {
    const item = {
      id: 3,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) => (field === 'title' ? 'Failed item' : ''),
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const selectItem = vi.fn(async (_id: number) => {
      throw new Error('selection failed');
    });
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { getAll: async () => [item] },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [], selectItem } });
    const picker = createFuzzyPicker({ mouseEnabled: () => true });

    await picker.open(window, session, 'all', {
      source: createItemsProvider(window, 'all'),
      confirm: async (target) => {
        await selectItem(Number(target.id));
      },
    });
    const row = session.picker.results?.children[0] as HTMLElement & { emit(type: string): void };
    row.emit('dblclick');
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledOnce());
    expect(session.picker.open).toBe(true);
  });

  it('discards pointer activation that finishes after the picker closes', async () => {
    let releaseSelection: (() => void) | undefined;
    const item = {
      id: 4,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) => (field === 'title' ? 'Stale item' : ''),
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const selectItem = vi.fn(
      (_id: number) =>
        new Promise<void>((resolve) => {
          releaseSelection = resolve;
        }),
    );
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { getAll: async () => [item] },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [], selectItem } });
    const picker = createFuzzyPicker({ mouseEnabled: () => true });

    await picker.open(window, session, 'all', {
      source: createItemsProvider(window, 'all'),
      confirm: async (target) => {
        await selectItem(Number(target.id));
      },
    });
    const row = session.picker.results?.children[0] as HTMLElement & { emit(type: string): void };
    row.emit('dblclick');
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledOnce());
    picker.close(session);
    releaseSelection?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(session.picker.open).toBe(false);
  });
  it('revalidates the clicked item when filtering reorders rows before activation', async () => {
    const first = {
      id: 11,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) => (field === 'title' ? 'First stable item' : ''),
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const second = {
      id: 12,
      isRegularItem: () => true,
      isAttachment: () => false,
      isNote: () => false,
      getField: (field: string) => (field === 'title' ? 'Second stable item' : ''),
      getCreators: () => [],
      getAttachments: () => [],
      getNotes: () => [],
    } as unknown as Zotero.Item;
    const selectItem = vi.fn(async (_id: number) => undefined);
    vi.stubGlobal('Services', { focus: { focusedWindow: null } });
    vi.stubGlobal('Zotero', {
      Items: { getAll: async () => [first, second] },
      Libraries: { userLibraryID: 1 },
    });
    const { window, session } = createPickerHarness();
    Object.assign(window, { ZoteroPane: { getSelectedItems: () => [], selectItem } });
    const picker = createFuzzyPicker({ mouseEnabled: () => true });

    await picker.open(window, session, 'all', {
      source: createItemsProvider(window, 'all'),
      confirm: async (target) => {
        await selectItem(Number(target.id));
      },
    });
    const row = session.picker.results?.children[0] as HTMLElement & { emit(type: string): void };
    const [firstItem, secondItem] = session.picker.filtered;
    row.emit('dblclick');
    session.picker.filtered = [secondItem!, firstItem!];
    await vi.waitFor(() => expect(selectItem).toHaveBeenCalledWith(first.id));
    expect(selectItem).not.toHaveBeenCalledWith(second.id);
    expect(session.picker.open).toBe(false);
  });
});
describe('tag candidate chooser', () => {
  it('offers the first tag as one result even when there are no stored tags', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const source = createTagCandidateProvider({
      title: 'Add Tag',
      placeholder: 'Tag',
      separator: '/',
      allowCreate: true,
      loadTags: async () => [],
    });
    await picker.open(window, session, 'tags', { source });
    expect(pickerModel(session).empty).toContain('+ Create');
    const input = session.picker.input as HTMLInputElement & { emit(type: string): void };
    input.value = 'replicate';
    input.emit('input');
    expect(pickerModel(session)).toMatchObject({ count: '1 result', previewBody: 'New tag' });
    picker.close(session);
  });

  it('refines virtual namespaces and confirms a create candidate without a tag mini-grammar', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const confirm = vi.fn();
    const source = createTagCandidateProvider({
      title: 'Add Tag',
      placeholder: '> Search or create a tag…',
      separator: '/',
      allowCreate: true,
      loadTags: async () => [{ tag: 'robot/vision' }, { tag: 'robot/control' }, { tag: 'ml' }],
    });

    await picker.open(window, session, 'tags', { source, confirm });
    expect(session.picker.filtered.map((item) => item.tagCandidate)).toEqual(['namespace', 'tag']);
    expect(session.picker.filtered[0]?.tagName).toBe('robot/');

    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await vi.waitFor(() => expect(session.picker.input?.value).toBe('robot/'));
    expect(session.picker.open).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(session.picker.filtered.map((item) => item.tagName)).toEqual([
      'robot/control',
      'robot/vision',
    ]);

    const input = session.picker.input as HTMLInputElement & { emit(type: string): void };
    input.value = 'robot/new';
    input.emit('input');
    expect(session.picker.filtered[0]?.tagCandidate).toBe('create');
    expect(session.picker.filtered[0]?.tagName).toBe('robot/new');

    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      tagCandidate: 'create',
      tagName: 'robot/new',
    });
    expect(session.picker.open).toBe(false);
  });

  it('treats an existing chapter-note identity as an ordinary searchable tag', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const identity = 'urn:zotero-neo:chapter-note:v1:0123456789abcdef0123456789abcdef';
    const source = createTagCandidateProvider({
      title: 'Add Tag',
      placeholder: '> Search or create a tag…',
      separator: ':',
      allowCreate: true,
      loadTags: async () => [{ tag: identity, type: 1 }, { tag: 'ordinary' }],
    });

    await picker.open(window, session, 'tags', { source });
    expect(session.picker.filtered.map((item) => item.tagName)).toContain('urn:');

    const input = session.picker.input as HTMLInputElement & { emit(type: string): void };
    input.value = identity;
    input.emit('input');
    expect(session.picker.filtered.map((item) => [item.tagCandidate, item.tagName])).toEqual([
      ['tag', identity],
    ]);
  });

  it('leaves domain mutation keys unclaimed and uses the ordinary pointer policy', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const confirm = vi.fn();
    const picker = createFuzzyPicker({ mouseEnabled: () => true });
    const source = createTagCandidateProvider({
      title: 'Remove Tag',
      placeholder: '> Search assigned tags…',
      separator: '/',
      loadTags: async () => [{ tag: 'alpha' }, { tag: 'beta' }],
    });

    await picker.open(window, session, 'tags', { source, confirm });
    session.picker.focusPane = 'list';
    for (const key of ['x', 'C', 'a', ' ']) {
      const event = pickerKey(key, session.picker.results);
      picker.onKeyDown(event, window, session);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }

    const second = session.picker.results?.children[1] as HTMLElement & {
      emit(type: string): void;
    };
    second.emit('click');
    expect(session.picker.selected).toBe(1);
    second.emit('dblclick');
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ tagName: 'beta' });
    expect(session.picker.open).toBe(false);
  });
});

describe('citation-key lookup', () => {
  it('prefers the native citationKey field populated by current Better BibTeX', () => {
    const item = {
      id: 1,
      getField: (field: string) => (field === 'citationKey' ? 'Smith2026' : ''),
    } as Zotero.Item;

    expect(citationKey(item)).toBe('Smith2026');
  });

  it('falls back to the Better BibTeX cache for read-only items', () => {
    Reflect.set(globalThis, 'Zotero', {
      BetterBibTeX: {
        KeyManager: {
          get: (itemID: number) =>
            itemID === 2 ? { itemID, citationKey: 'Cached2026' } : undefined,
        },
      },
    });
    const item = { id: 2, getField: () => '' } as unknown as Zotero.Item;

    expect(citationKey(item)).toBe('Cached2026');
  });
});

describe('configurable picker contexts', () => {
  it('shows only active post-cancel workset bindings while filtering a tag choice', async () => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const bindings = resolveBindings(
      JSON.stringify({
        'main-normal:<Space>ss': null,
        'main-normal:<Space>sc': null,
        'main-normal:zx': 'manageSelection',
      }),
    );
    const picker = createFuzzyPicker({ bindings: () => bindings });
    const source = createTagCandidateProvider({
      title: 'Add tag',
      placeholder: 'Tag',
      separator: '/',
      loadTags: async () => [],
      target: { summary: 'Neo work set', names: 'Hidden paper', workset: true },
    });
    await picker.open(window, session, 'tags', { source });
    const hint = pickerModel(session).worksetHint;
    expect(hint).toContain('zx');
    expect(hint).not.toContain('<Space>');
    expect(hint).not.toContain('Clear');
    picker.close(session);
  });

  it('rebinds execution and discovery while leaving query letters, editing and unrelated events native', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    let bindings = resolveBindings(
      JSON.stringify({
        'picker-input:<Down>': null,
        'picker-input:<C-j>': null,
        'picker-input:<C-n>': null,
        'picker-input:<C-l>': 'uiNext',
        'picker-list:j': null,
        'picker-list:n': 'uiNext',
        'picker-list:<Enter>': null,
        'picker-list:<S-Enter>': null,
        'picker-list:<C-Enter>': 'uiConfirm',
      }),
    );
    const confirm = vi.fn();
    const picker = createFuzzyPicker({ bindings: () => bindings });
    const source = createTagCandidateProvider({
      title: 'Choose tag',
      placeholder: 'Search tags',
      separator: '/',
      loadTags: async () => [{ tag: 'alpha' }, { tag: 'beta' }],
    });
    await picker.open(window, session, 'tags', { source, confirm });
    vi.advanceTimersByTime(30);
    const input = session.picker.input!;
    const oldDown = pickerKey('ArrowDown', input);
    picker.onKeyDown(oldDown, window, session);
    expect(oldDown.preventDefault).not.toHaveBeenCalled();
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('l', input, { ctrl: true }), window, session);
    expect(session.picker.selected).toBe(1);
    expect(pickerModel(session).shortcutHelp).toContain('<C-l>');
    expect(pickerModel(session).shortcutHelp).not.toContain('<C-j>');
    bindings = compileBindings({
      ...bindings.bindings,
      'picker-input:j': 'uiNext',
      'picker-input:<BS>': 'uiCancel',
      'picker-input:<C-M-l>': 'uiNext',
      'picker-input:<C-Insert>': 'uiCancel',
      'picker-input:<S-Insert>': 'uiFocusList',
    });
    const altGraph = Object.assign(pickerKey('l', input, { ctrl: true }), {
      altKey: true,
      getModifierState: (modifier: string) => modifier === 'AltGraph',
    });
    picker.onKeyDown(altGraph, window, session);
    expect(altGraph.preventDefault).not.toHaveBeenCalled();
    for (const key of ['j', 'Backspace']) {
      const native = pickerKey(key, input);
      picker.onKeyDown(native, window, session);
      expect(native.preventDefault).not.toHaveBeenCalled();
    }
    for (const modifiers of [{ ctrl: true }, { shift: true }]) {
      const native = pickerKey('Insert', input, modifiers);
      picker.onKeyDown(native, window, session);
      expect(native.preventDefault).not.toHaveBeenCalled();
      expect(window.document.activeElement).toBe(input);
    }
    expect(session.picker.open).toBe(true);
    expect(session.picker.selected).toBe(1);
    const unrelated = pickerKey(
      'n',
      window.document.createElementNS('http://www.w3.org/1999/xhtml', 'div'),
    );
    picker.onKeyDown(unrelated, window, session);
    expect(unrelated.preventDefault).not.toHaveBeenCalled();
    session.picker.results!.focus();
    const oldList = pickerKey('j', session.picker.results);
    picker.onKeyDown(oldList, window, session);
    expect(oldList.preventDefault).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('k', session.picker.results), window, session);
    picker.onKeyDown(pickerKey('n', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);
    expect(pickerModel(session).shortcutHelp).toContain('<C-Enter>');
    const oldConfirm = pickerKey('Enter', session.picker.results);
    picker.onKeyDown(oldConfirm, window, session);
    expect(oldConfirm.preventDefault).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('Enter', session.picker.results, { ctrl: true }), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ tagName: 'beta' }), false);
    expect(session.picker.open).toBe(false);
  });

  it('executes a short search binding immediately when its saved continuation is native text', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const bindings = resolveBindings(
      '{"picker-input:<F1>":"uiNext","picker-input:<F1>j":"uiPrevious"}',
    );
    const picker = createFuzzyPicker({ bindings: () => bindings });
    await picker.open(window, session, 'notes', {
      source: candidateSource([
        { id: 'first', title: 'First', search: 'first' },
        { id: 'second', title: 'Second', search: 'second' },
      ]),
    });
    vi.advanceTimersByTime(30);
    const short = pickerKey('F1', session.picker.input);
    picker.onKeyDown(short, window, session);
    expect(short.preventDefault).toHaveBeenCalledOnce();
    expect(session.picker.selected).toBe(1);

    const native = pickerKey('j', session.picker.input);
    picker.onKeyDown(native, window, session);
    expect(native.preventDefault).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(session.picker.selected).toBe(1);
    picker.close(session);
  });

  it('cancels exact-prefix waits on focus, IME, close and disposal and rejects retired input events', async () => {
    vi.useFakeTimers();
    const { window, session, cleanups } = createPickerHarnessWithFocusStub();
    const bindings = resolveBindings(
      JSON.stringify({
        'picker-list:a': 'uiNext',
        'picker-list:ab': 'uiConfirm',
        'picker-input:<C-n><C-n>': 'uiConfirm',
      }),
    );
    const confirm = vi.fn();
    const picker = createFuzzyPicker({ bindings: () => bindings });
    const source = createTagCandidateProvider({
      title: 'Tags',
      placeholder: 'Search tags',
      separator: '/',
      loadTags: async () => [{ tag: 'alpha' }, { tag: 'beta' }],
    });
    const open = async (): Promise<void> => {
      await picker.open(window, session, 'tags', { source, confirm });
      vi.advanceTimersByTime(30);
    };
    await open();
    session.picker.results!.focus();
    picker.onKeyDown(pickerKey('a', session.picker.results), window, session);
    session.picker.input!.focus();
    vi.advanceTimersByTime(2000);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('n', session.picker.input, { ctrl: true }), window, session);
    const oldInput = session.picker.input as HTMLInputElement & { emit(type: string): void };
    oldInput.emit('compositionstart');
    vi.advanceTimersByTime(2000);
    expect(session.picker.selected).toBe(0);
    oldInput.emit('compositionend');
    session.picker.results!.focus();
    picker.onKeyDown(pickerKey('a', session.picker.results), window, session);
    picker.close(session);
    await open();
    oldInput.value = 'stale';
    oldInput.emit('input');
    oldInput.emit('focus');
    picker.onKeyDown(pickerKey('Enter', oldInput), window, session);
    vi.advanceTimersByTime(2000);
    expect(session.picker.selected).toBe(0);
    expect(session.picker.filtered).toHaveLength(2);
    expect(confirm).not.toHaveBeenCalled();
    expect(cleanups).toHaveLength(1);
    session.picker.results!.focus();
    picker.onKeyDown(pickerKey('a', session.picker.results), window, session);
    cleanups.forEach((cleanup) => cleanup());
    vi.advanceTimersByTime(2000);
    expect(session.picker.open).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('cancels delayed confirmation when a pointer selects a different candidate', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const bindings = resolveBindings(JSON.stringify({ 'picker-list:<Enter>x': 'uiNext' }));
    const confirm = vi.fn();
    const picker = createFuzzyPicker({ mouseEnabled: () => true, bindings: () => bindings });
    const source = createTagCandidateProvider({
      title: 'Tags',
      placeholder: 'Search tags',
      separator: '/',
      loadTags: async () => [{ tag: 'alpha' }, { tag: 'beta' }],
    });
    await picker.open(window, session, 'tags', { source, confirm, closeBeforeConfirm: true });
    vi.advanceTimersByTime(30);
    session.picker.results!.focus();
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    const row = session.picker.results!.children[1] as HTMLElement & {
      emit(type: string, event?: Partial<Event>): void;
    };
    row.emit('click');
    expect(session.picker.selected).toBe(1);
    vi.advanceTimersByTime(2000);
    await session.picker.queue;
    expect(confirm).not.toHaveBeenCalled();
    expect(session.picker.selected).toBe(1);
    expect(session.picker.open).toBe(true);
    picker.close(session);
  });

  it.each(['local', 'native'] as const)(
    'drops a delayed confirmation across a %s result replacement without a focus event',
    async (kind) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const bindings = resolveBindings(JSON.stringify({ 'picker-list:<Enter>x': 'uiNext' }));
      const picker = createFuzzyPicker({ bindings: () => bindings });
      const alpha = { id: 1, title: 'Alpha', search: 'alpha' };
      const beta = { id: 2, title: 'Beta', search: 'beta' };
      const source = candidateSource([alpha, beta]);
      if (kind === 'native') source.query = async (text) => (text ? [beta] : [alpha, beta]);
      const confirm = vi.fn();
      await picker.open(window, session, 'notes', { source, confirm });
      vi.advanceTimersByTime(30);
      session.picker.results!.focus();
      const enter = () =>
        picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
      enter();
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      input.value = 'beta';
      input.emit('input');
      await Promise.resolve();
      expect(pickerModel(session).previewTitle).toBe('Beta');
      vi.advanceTimersByTime(800);
      await session.picker.queue;
      expect(confirm).not.toHaveBeenCalled();
      enter();
      vi.advanceTimersByTime(800);
      await session.picker.queue;
      expect(confirm).toHaveBeenCalledExactlyOnceWith(beta, false);
    },
  );

  it('preserves shifted confirmation across an exact-prefix wait and leaves failed semantic confirmation open', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const bindings = resolveBindings(JSON.stringify({ 'picker-list:<S-Enter>x': 'uiNext' }));
    const confirm = vi.fn(async () => {
      throw new Error('domain confirmation failed');
    });
    const picker = createFuzzyPicker({ bindings: () => bindings });
    const source = createTagCandidateProvider({
      title: 'Tags',
      placeholder: 'Search tags',
      separator: '/',
      loadTags: async () => [{ tag: 'alpha' }],
    });
    await picker.open(window, session, 'tags', { source, confirm });
    vi.advanceTimersByTime(30);
    session.picker.results!.focus();
    picker.onKeyDown(pickerKey('Enter', session.picker.results, { shift: true }), window, session);
    expect(confirm).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ tagName: 'alpha' }), true);
    expect(session.picker.open).toBe(true);
    picker.close(session);
  });
});

describe('picker configurable pane controls', () => {
  it('runs preview, pane, list, search and boundary selection only from the current owned context', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const bindings = resolveBindings(
      JSON.stringify({
        'picker-input:<F1>': 'uiFocusList',
        'picker-list:<F2>': 'uiLast',
        'picker-list:<F3>': 'uiFirst',
        'picker-list:<F4>': 'uiNextPane',
        'picker-list:<F5>': 'uiPreviousPane',
        'picker-input:<F6>': 'uiNextPane',
        'picker-list:/': null,
        'picker-list:<F7>': 'uiSearch',
        'picker-list:<C-d>': null,
        'picker-list:<C-u>': null,
        'picker-list:<F8>': 'uiPreviewDown',
        'picker-list:<F9>': 'uiPreviewUp',
      }),
    );
    const picker = createFuzzyPicker({ bindings: () => bindings });
    const source = createTagCandidateProvider({
      title: 'Tags',
      placeholder: 'Search tags',
      separator: '/',
      loadTags: async () => [{ tag: 'alpha' }, { tag: 'beta' }],
    });
    await picker.open(window, session, 'tags', { source });
    vi.advanceTimersByTime(30);
    picker.onKeyDown(pickerKey('F1', session.picker.input), window, session);
    expect(window.document.activeElement).toBe(session.picker.results);
    picker.onKeyDown(pickerKey('F2', session.picker.results), window, session);
    expect(session.picker.selected).toBe(1);
    picker.onKeyDown(pickerKey('F3', session.picker.results), window, session);
    expect(session.picker.selected).toBe(0);
    picker.onKeyDown(pickerKey('F4', session.picker.results), window, session);
    expect(window.document.activeElement).toBe(session.picker.preview);
    picker.onKeyDown(pickerKey('F8', session.picker.preview), window, session);
    picker.onKeyDown(pickerKey('F9', session.picker.preview), window, session);
    expect(session.picker.preview!.scrollBy).toHaveBeenNthCalledWith(1, { top: 200 });
    expect(session.picker.preview!.scrollBy).toHaveBeenNthCalledWith(2, { top: -200 });
    const retiredPreview = pickerKey('d', session.picker.preview, { ctrl: true });
    picker.onKeyDown(retiredPreview, window, session);
    expect(retiredPreview.preventDefault).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('F5', session.picker.preview), window, session);
    expect(window.document.activeElement).toBe(session.picker.results);
    picker.onKeyDown(pickerKey('F7', session.picker.results), window, session);
    expect(window.document.activeElement).toBe(session.picker.input);
    const wrongContext = pickerKey('F2', session.picker.input);
    picker.onKeyDown(wrongContext, window, session);
    expect(wrongContext.preventDefault).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('F6', session.picker.input), window, session);
    expect(window.document.activeElement).toBe(session.picker.results);
    picker.close(session);
  });
});

describe('picker admitted confirmation safety', () => {
  const candidates: PickerItem[] = [
    { id: 'A', title: 'Alpha', search: 'alpha' },
    { id: 'B', title: 'Beta', search: 'beta' },
    { id: 'C', title: 'Gamma', search: 'gamma' },
  ];

  it.each(['keyboard', 'pointer'] as const)(
    'locks %s admission through a held failure, ignores duplicates and permits an intentional retry',
    async (activation) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const diagnostic = vi.fn();
      const picker = createFuzzyPicker({ diagnostic, mouseEnabled: () => true });
      const save = deferred<void>();
      const started = deferred<void>();
      const mutations: Array<string | number> = [];
      let firstConfirmation = true;
      const confirm = vi.fn(async (item: PickerItem) => {
        if (firstConfirmation) {
          firstConfirmation = false;
          started.resolve();
          await save.promise;
        }
        mutations.push(item.id);
      });
      await picker.open(window, session, 'notes', {
        source: candidateSource(candidates),
        confirm,
      });
      if (activation === 'keyboard')
        picker.onKeyDown(
          pickerKey('Enter', session.picker.results, { shift: true }),
          window,
          session,
        );
      else
        (session.picker.results!.children[0] as EmittingElement).emit('dblclick', {
          shiftKey: true,
        } as unknown as Partial<Event>);
      const admitted = session.picker.queue;
      picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
      picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
      (session.picker.results!.children[1] as EmittingElement).emit('dblclick');
      await started.promise;
      expect(confirm).toHaveBeenCalledOnce();
      expect(confirm).toHaveBeenCalledWith(candidates[0], true);
      picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
      expect(pickerModel(session).previewTitle).toBe('Gamma');
      picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
      (session.picker.results!.children[2] as EmittingElement).emit('dblclick');
      expect(pickerModel(session).status).toContain('Alpha');
      save.reject(new Error('native save failed'));
      await admitted;
      expect(confirm).toHaveBeenCalledOnce();
      expect(mutations).toEqual([]);
      expect(session.picker.open).toBe(true);
      expect(!pickerModel(session).status).toBe(false);
      expect(pickerModel(session).status).toBe('Could not complete the action for “Alpha”');
      expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('native save failed'));
      picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
      await session.picker.queue;
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(mutations).toEqual(['C']);
      expect(session.picker.open).toBe(false);
    },
  );

  it('re-resolves a keyboard target by ID and does not confirm a removed candidate', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const confirm = vi.fn();
    await picker.open(window, session, 'notes', { source: candidateSource(candidates), confirm });
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    const admitted = session.picker.queue;
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'beta';
    input.emit('input');
    await admitted;
    expect(confirm).not.toHaveBeenCalled();
    expect(session.picker.open).toBe(true);
    expect(!pickerModel(session).status).toBe(false);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(candidates[1], false);
  });

  it('does not treat Escape or backdrop as rollback but public close releases pending resources', async () => {
    vi.useFakeTimers();
    const { window, session, cleanups } = createPickerHarnessWithFocusStub();
    const themeLeases = new Map<Element, () => void>();
    session.theme.add = (root) => {
      const release = vi.fn();
      themeLeases.set(root, release);
      return release;
    };
    const picker = createFuzzyPicker();
    const save = deferred<void>();
    const started = deferred<void>();
    const onClose = vi.fn();
    const confirm = vi.fn(() => {
      started.resolve();
      return save.promise;
    });
    await picker.open(window, session, 'notes', {
      source: candidateSource(candidates),
      confirm,
      onClose,
    });
    const retiredInput = session.picker.input as HTMLInputElement & EmittingElement;
    const overlay = session.picker.overlay as EmittingElement;
    picker.onKeyDown(pickerKey('Enter', retiredInput), window, session);
    const admitted = session.picker.queue;
    await started.promise;
    picker.onKeyDown(pickerKey('Escape', retiredInput), window, session);
    overlay.emit('mousedown');
    expect(session.picker.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(themeLeases.size).toBe(2);
    for (const release of themeLeases.values()) expect(release).not.toHaveBeenCalled();
    // Session teardown uses the public force-close path, even while the host owns an admitted save.
    cleanups[0]!();
    expect(session.picker.open).toBe(false);
    expect(overlay.isConnected).toBe(false);
    for (const release of themeLeases.values()) expect(release).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    picker.close(session);
    retiredInput.value = 'beta';
    retiredInput.emit('input');
    save.resolve();
    await admitted;
    expect(session.picker.items).toEqual([]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it.each(['resolve', 'reject'] as const)(
    'cannot let an old %s completion close or overwrite a reopened operation',
    async (outcome) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const picker = createFuzzyPicker();
      const oldSave = deferred<void>();
      const oldStarted = deferred<void>();
      await picker.open(window, session, 'notes', {
        source: candidateSource(candidates),
        confirm: () => {
          oldStarted.resolve();
          return oldSave.promise;
        },
      });
      picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
      const oldOperation = session.picker.queue;
      await oldStarted.promise;
      picker.close(session);
      const newSave = deferred<void>();
      const newStarted = deferred<void>();
      const newConfirm = vi.fn(() => {
        newStarted.resolve();
        return newSave.promise;
      });
      await picker.open(window, session, 'notes', {
        source: candidateSource([candidates[1]!]),
        confirm: newConfirm,
      });
      picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
      const newOperation = session.picker.queue;
      await newStarted.promise;
      const message = pickerModel(session).status;
      if (outcome === 'resolve') oldSave.resolve();
      else oldSave.reject(new Error('old failed save'));
      await oldOperation;
      expect(session.picker.open).toBe(true);
      expect(pickerModel(session).status).toBe(message);
      expect(pickerModel(session).status).toContain('Beta');
      picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
      expect(newConfirm).toHaveBeenCalledOnce();
      newSave.resolve();
      await newOperation;
      expect(session.picker.open).toBe(false);
    },
  );
});

describe('picker committed query and explicit sources', () => {
  it.each([false, true])('cancels from the source button after switching=%s', async (switched) => {
    const { window, session } = createPickerHarnessWithFocusStub();
    const confirm = vi.fn();
    const onClose = vi.fn();
    const target: PickerItem = { id: 'note-a', title: 'Note A', search: 'note a' };
    const current: PickerProvider = {
      ...candidateSource([target]),
      alternateSource: { label: 'Browse library', provider: () => library },
    };
    const library: PickerProvider = {
      ...candidateSource([target]),
      alternateSource: { label: 'Current item', provider: () => current },
    };
    const picker = createFuzzyPicker();
    await picker.open(window, session, 'notes', { source: current, confirm, onClose });
    if (switched) activateSourceButton(picker, window, session);
    const button = session.picker.sourceButton;
    if (!button) throw new Error('Expected source button');
    button.focus();
    const cancel = pickerKey('Escape', button);
    picker.onKeyDown(cancel, window, session);
    expect(cancel.preventDefault).toHaveBeenCalledOnce();
    expect(session.picker.open).toBe(false);
    expect(onClose).toHaveBeenCalledWith('cancel');
    expect(onClose).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('uses the latest committed query when initial data arrives during IME composition', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const items: PickerItem[] = [
      { id: 1, title: 'Alpha', search: 'alpha' },
      { id: 2, title: 'Beta', search: 'beta' },
    ];
    const data = deferred<PickerItem[]>();
    const source: PickerProvider = {
      ...candidateSource(items),
      load: () => data.promise,
    };
    const opening = picker.open(window, session, 'notes', { source });
    await Promise.resolve();
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'beta';
    input.emit('input');
    input.emit('compositionstart');
    input.value = 'alpha';
    input.emit('input', { isComposing: true } as unknown as Partial<Event>);
    data.resolve(items);
    await opening;
    expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
    expect(input.value).toBe('alpha');
    input.emit('compositionend');
    expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
    input.emit('input', { isComposing: false } as unknown as Partial<Event>);
    expect(session.picker.filtered.map((item) => item.id)).toEqual([1]);
    picker.close(session);
  });

  it('preserves query and invocation callbacks, fences superseded loads even after switching back', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const diagnostic = vi.fn();
    const picker = createFuzzyPicker({ diagnostic, mouseEnabled: () => false });
    const initial = deferred<PickerItem[]>();
    const broader = deferred<PickerItem[]>();
    const refreshed = deferred<PickerItem[]>();
    const target: PickerItem = { id: 'current', title: 'Match Beta', search: 'match beta' };
    const itemLoad = vi
      .fn()
      .mockImplementationOnce(() => initial.promise)
      .mockImplementationOnce(() => refreshed.promise);
    const libraryLoad = vi.fn(() => broader.promise);
    const itemSource: PickerProvider = {
      ...candidateSource([], 'Item notes'),
      load: itemLoad,
      alternateSource: { label: 'Browse library', provider: () => librarySource },
    };
    const librarySource: PickerProvider = {
      ...candidateSource([], 'Library notes'),
      load: libraryLoad,
      alternateSource: { label: 'Current item', provider: () => itemSource },
    };
    const confirm = vi.fn();
    const onClose = vi.fn();
    const opening = picker.open(window, session, 'notes', { source: itemSource, confirm, onClose });
    await Promise.resolve();
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'match';
    input.emit('input');
    const button = session.picker.sourceButton as HTMLButtonElement & EmittingElement;
    button.emit('click', { detail: 1 } as unknown as Partial<Event>);
    expect(libraryLoad).not.toHaveBeenCalled();
    activateSourceButton(picker, window, session);
    expect(libraryLoad).toHaveBeenCalledOnce();
    expect(session.picker.provider).toBe(librarySource);
    expect(onClose).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(input.value).toBe('match');
    input.value = 'match beta';
    input.emit('input');
    input.emit('compositionstart');
    input.value = 'uncommitted';
    input.emit('input', { isComposing: true } as unknown as Partial<Event>);
    expect(pickerModel(session).sourceDisabled).toBe(true);
    button.emit('click', { detail: 0 } as unknown as Partial<Event>);
    expect(itemLoad).toHaveBeenCalledOnce();
    input.emit('compositionend');
    expect(pickerModel(session).sourceDisabled).toBe(false);
    activateSourceButton(picker, window, session);
    expect(itemLoad).toHaveBeenCalledTimes(2);
    expect(session.picker.provider).toBe(itemSource);
    refreshed.resolve([target, { id: 'other', title: 'Other', search: 'other' }]);
    await refreshed.promise;
    expect(session.picker.filtered.map((item) => item.id)).toEqual(['current']);
    initial.resolve([{ id: 'stale', title: 'Stale Match Beta', search: 'match beta' }]);
    await opening;
    broader.reject(new Error('superseded library failure'));
    await broader.promise.catch(() => undefined);
    expect(session.picker.filtered.map((item) => item.id)).toEqual(['current']);
    expect(!pickerModel(session).status).toBe(true);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('picker load discarded'));
    expect(diagnostic).toHaveBeenCalledWith(
      expect.stringContaining('picker load failure discarded'),
    );
    expect(onClose).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('Enter', session.picker.results), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(target, false);
    expect(onClose).toHaveBeenCalledOnce();
    button.emit('click', { detail: 0 } as unknown as Partial<Event>);
    expect(libraryLoad).toHaveBeenCalledOnce();
  });

  it('confirms a broader-source candidate with the original callback and blocks switching during save', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    let mouseEnabled = true;
    const picker = createFuzzyPicker({ mouseEnabled: () => mouseEnabled });
    const data = deferred<PickerItem[]>();
    const target: PickerItem = {
      id: 'library-note',
      title: 'Broader note',
      search: 'broader note',
    };
    const itemSource: PickerProvider = {
      ...candidateSource([]),
      alternateSource: { label: 'Browse library', provider: () => librarySource },
    };
    const librarySource: PickerProvider = {
      ...candidateSource([]),
      load: () => data.promise,
      alternateSource: { label: 'Current item', provider: () => itemSource },
    };
    const save = deferred<void>();
    const started = deferred<void>();
    const confirm = vi.fn((item: PickerItem, inWindow: boolean) => {
      expect(item).toBe(target);
      expect(inWindow).toBe(true);
      started.resolve();
      return save.promise;
    });
    const onClose = vi.fn();
    await picker.open(window, session, 'notes', { source: itemSource, confirm, onClose });
    const button = session.picker.sourceButton as HTMLButtonElement & EmittingElement;
    button.emit('click', { detail: 1, button: 0 } as unknown as Partial<Event>);
    expect(session.picker.provider).toBe(librarySource);
    data.resolve([target]);
    await data.promise;
    picker.onKeyDown(pickerKey('Enter', session.picker.results, { shift: true }), window, session);
    const operation = session.picker.queue;
    await started.promise;
    expect(pickerModel(session).sourceDisabled).toBe(true);
    mouseEnabled = false;
    button.emit('click', { detail: 0 } as unknown as Partial<Event>);
    expect(session.picker.provider).toBe(librarySource);
    expect(onClose).not.toHaveBeenCalled();
    save.reject(new Error('write failed'));
    await operation;
    expect(session.picker.open).toBe(true);
    expect(pickerModel(session).sourceDisabled).toBe(false);
    expect(pickerModel(session).status).toBe('Could not complete the action for “Broader note”');
    expect(confirm).toHaveBeenCalledOnce();
    picker.close(session);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('reports a current load failure accessibly without retrying or closing the invocation', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const diagnostic = vi.fn();
    const picker = createFuzzyPicker({ diagnostic });
    const data = deferred<PickerItem[]>();
    const load = vi.fn(() => data.promise);
    const source = { ...candidateSource([]), loadingText: 'Loading notes…', load };
    const onClose = vi.fn();
    const opening = picker.open(window, session, 'notes', { source, onClose });
    await Promise.resolve();
    data.reject(new Error('library unavailable'));
    await opening;
    expect(session.picker.open).toBe(true);
    expect(!pickerModel(session).status).toBe(false);
    expect(pickerModel(session).status).toBe('Could not load results');
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('library unavailable'));
    expect(load).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    picker.close(session);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps ordinary ranking and the 100-candidate cap after an explicit switch', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const items = Array.from({ length: 120 }, (_, index) => ({
      id: index,
      title: `A long beta ${index}`,
      search: `a long beta ${index}`,
    }));
    const data = deferred<PickerItem[]>();
    const library = { ...candidateSource(items), load: () => data.promise };
    const source = {
      ...candidateSource([]),
      alternateSource: { label: 'Browse library', provider: () => library },
    };
    await picker.open(window, session, 'notes', { source });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'beta';
    input.emit('input');
    activateSourceButton(picker, window, session);
    data.resolve([...items, { id: 999, title: 'Beta', search: 'beta' }]);
    await data.promise;
    expect(session.picker.filtered).toHaveLength(100);
    expect(session.picker.filtered[0]?.id).toBe(999);
    expect(session.picker.results?.children).toHaveLength(100);
    expect(pickerModel(session).sourceLabel === null).toBe(true);
    picker.close(session);
  });
});

describe('picker owner boundaries', () => {
  it('decorates only real rows and preserves boundaries through navigation and pointer selection', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker({ mouseEnabled: () => true });
    const items: PickerItem[] = [
      { id: 1, title: 'One', search: 'one', group: '1:10' },
      { id: 2, title: 'Two', search: 'two', group: '1:10' },
      { id: 3, title: 'Three', search: 'three', group: '1:20' },
      { id: 4, title: 'Four', search: 'four' },
      { id: 5, title: 'Five', search: 'five', group: '1:30' },
      { id: 6, title: 'Six', search: 'six', group: '2:30' },
    ];
    const confirm = vi.fn();
    await picker.open(window, session, 'notes', { source: candidateSource(items), confirm });
    expect(pickerModel(session).rows.map((row) => row.boundary)).toEqual([
      false,
      false,
      true,
      false,
      false,
      true,
    ]);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    expect(session.picker.selected).toBe(2);
    expect(pickerModel(session).previewTitle).toBe('Three');
    const boundaries = pickerModel(session).rows.map((row) => row.boundary);
    (session.picker.results!.children[4] as EmittingElement).emit('click');
    expect(session.picker.selected).toBe(4);
    expect(pickerModel(session).rows.map((row) => row.boundary)).toEqual(boundaries);
    expect(session.picker.results?.children).toHaveLength(items.length);
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    expect(session.picker.selected).toBe(5);
    expect(pickerModel(session).previewTitle).toBe('Six');
    (session.picker.results!.children[5] as EmittingElement).emit('dblclick');
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(items[5], false);
  });
});

describe('bounded query and continuous confirmation', () => {
  it('retires out-of-order native queries and never confirms the old query while loading', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const older = deferred<PickerItem[]>();
    const newer = deferred<PickerItem[]>();
    const source = candidateSource([]);
    const load = vi.spyOn(source, 'load');
    const query = vi.fn(async (text: string) =>
      text === 'old' ? older.promise : text === 'new' ? newer.promise : [],
    );
    source.query = query;
    const confirm = vi.fn();
    await picker.open(window, session, 'all', { source, confirm });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.emit('compositionstart');
    input.value = 'uncommitted';
    input.emit('input', { isComposing: true } as unknown as Partial<Event>);
    expect(query).toHaveBeenCalledTimes(1);
    input.emit('compositionend');
    input.value = 'old';
    input.emit('input');
    input.value = 'new';
    input.emit('input');
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    expect(confirm).not.toHaveBeenCalled();
    newer.resolve([{ id: 2, title: 'Native ranked result', search: 'not a fuzzy match' }]);
    await query.mock.results[2]!.value;
    expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
    older.resolve([{ id: 1, title: 'Old result', search: 'old' }]);
    await query.mock.results[1]!.value;
    expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
    expect(load).not.toHaveBeenCalled();
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }), false);
  });

  it('keeps successful commits open, fences duplicate and IME admission, and retains failed candidates for retry', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const first = deferred<void>();
    const items = [{ id: 1, title: 'Paper', search: 'paper' }];
    const source = candidateSource(items);
    const confirm = vi.fn(async () => {
      if (confirm.mock.calls.length === 1) await first.promise;
      return { keepOpen: true as const, message: 'Added; Esc ends' };
    });
    await picker.open(window, session, 'all', { source, confirm });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'paper';
    input.emit('input');
    input.emit('compositionstart');
    picker.onKeyDown(pickerKey('Enter', input, { isComposing: true }), window, session);
    expect(confirm).not.toHaveBeenCalled();
    input.emit('compositionend');
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await Promise.resolve();
    await Promise.resolve();
    expect(confirm).toHaveBeenCalledTimes(1);
    first.reject(new Error('save failed'));
    await session.picker.queue;
    expect(session.picker.open).toBe(true);
    expect(input.value).toBe('paper');
    expect(session.picker.filtered).toEqual(items);
    expect(pickerModel(session).status).toBe('Could not complete the action for “Paper”');
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(session.picker.open).toBe(true);
    expect(input.value).toBe('paper');
    expect(pickerModel(session).status).toBe('Added; Esc ends');
    const repeated = pickerKey('Enter', input);
    Reflect.set(repeated, 'repeat', true);
    picker.onKeyDown(repeated, window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledTimes(2);
    picker.onKeyDown(pickerKey('Escape', input), window, session);
    expect(session.picker.open).toBe(false);
  });

  it('never refreshes or reopens a continuous picker retired during an admitted save', async () => {
    vi.useFakeTimers();
    const { window, session, cleanups } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const saving = deferred<void>();
    const source = candidateSource([{ id: 1, title: 'Paper', search: 'paper' }]);
    const load = vi.spyOn(source, 'load');
    const started = deferred<void>();
    await picker.open(window, session, 'all', {
      source,
      confirm: async () => {
        started.resolve();
        await saving.promise;
        return { keepOpen: true, message: 'Saved' };
      },
    });
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    const admitted = session.picker.queue;
    await started.promise;
    for (const cleanup of cleanups) cleanup();
    saving.resolve();
    await admitted;
    expect(load).toHaveBeenCalledTimes(1);
    expect(session.picker.open).toBe(false);
    expect(session.picker.filtered).toEqual([]);
    expect(session.picker.overlay?.isConnected).not.toBe(true);
  });
});

describe('picker semantic handoff and completed mutation refresh', () => {
  it.each(['cancel', 'membership'] as const)(
    'restores tree focus after picker-owned %s closure',
    async (closure) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const tree = window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'div',
      ) as HTMLElement;
      tree.id = 'collection-tree';
      tree.focus();
      const picker = createFuzzyPicker();
      const confirm = vi.fn();
      await picker.open(window, session, 'collections', {
        source: candidateSource([{ id: 1, title: 'Collection', search: 'collection' }]),
        confirm,
      });
      session.picker.input!.focus();
      picker.onKeyDown(
        pickerKey(closure === 'cancel' ? 'Escape' : 'Enter', session.picker.input),
        window,
        session,
      );
      await session.picker.queue;
      expect(session.picker.open).toBe(false);
      expect(window.document.activeElement).toBe(tree);
      expect(confirm).toHaveBeenCalledTimes(closure === 'cancel' ? 0 : 1);
    },
  );

  it.each(['Enter', 'Escape'] as const)(
    'publishes saved feedback and permits %s after a newer query supersedes an unresolved post-save refresh',
    async (activation) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const picker = createFuzzyPicker();
      const refresh = deferred<PickerItem[]>();
      const refreshStarted = deferred<void>();
      const newer = deferred<PickerItem[]>();
      const first = { id: 1, title: 'First paper', search: 'first' };
      const second = { id: 2, title: 'Next paper', search: 'next' };
      let initial = true;
      const query = vi.fn((text: string): Promise<PickerItem[]> => {
        if (text === 'next') return newer.promise;
        if (initial) {
          initial = false;
          return Promise.resolve([first]);
        }
        refreshStarted.resolve();
        return refresh.promise;
      });
      const source = { ...candidateSource([]), query };
      let commits = 0;
      const confirm = vi.fn(async () => {
        commits += 1;
        return { keepOpen: true as const, message: `Saved addition ${commits}` };
      });
      await picker.open(window, session, 'all', { source, confirm });
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      input.focus();
      picker.onKeyDown(pickerKey('Enter', input), window, session);
      await refreshStarted.promise;
      input.value = 'next';
      input.emit('input');
      newer.resolve([second]);
      await newer.promise;
      await vi.waitFor(() => {
        expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
        expect(session.picker.confirming).toBe(false);
      });
      expect(pickerModel(session).status).toBe('Saved addition 1');
      picker.onKeyDown(pickerKey(activation, input), window, session);
      await session.picker.queue;
      expect(confirm).toHaveBeenCalledTimes(activation === 'Enter' ? 2 : 1);
      expect(session.picker.open).toBe(activation === 'Enter');
      if (activation === 'Enter') expect(pickerModel(session).status).toBe('Saved addition 2');
      refresh.resolve([{ id: 99, title: 'Obsolete refresh', search: 'obsolete' }]);
      await refresh.promise;
      expect(session.picker.open).toBe(activation === 'Enter');
      if (activation === 'Enter') {
        expect(session.picker.filtered.map((item) => item.id)).toEqual([2]);
        expect(pickerModel(session).status).toBe('Saved addition 2');
      }
    },
  );

  it('retires parent candidates before releasing admission while the restored membership source is still loading', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const restored = deferred<PickerItem[]>();
    const loading = deferred<void>();
    const membership = candidateSource([], 'Membership choices');
    membership.load = () => {
      loading.resolve();
      return restored.promise;
    };
    let phase = 'parent';
    const admitted: Array<{ phase: string; id: string | number }> = [];
    const confirm = vi.fn((item: PickerItem) => {
      admitted.push({ phase, id: item.id });
      if (phase === 'parent') {
        phase = 'membership';
        return { keepOpen: true as const, source: membership, query: 'original' };
      }
    });
    await picker.open(window, session, 'collections', {
      source: candidateSource(
        [{ id: 10, title: 'Old parent', search: 'parent' }],
        'Parent choices',
      ),
      confirm,
    });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.focus();
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await loading.promise;
    await vi.waitFor(() => expect(session.picker.confirming).toBe(false));
    expect(session.picker.items).toEqual([]);
    expect(session.picker.filtered).toEqual([]);
    expect(input.value).toBe('original');
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(admitted).toEqual([{ phase: 'parent', id: 10 }]);
    restored.resolve([{ id: 20, title: 'Original collection', search: 'original' }]);
    await restored.promise;
    expect(session.picker.filtered.map((item) => item.id)).toEqual([20]);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(admitted).toEqual([
      { phase: 'parent', id: 10 },
      { phase: 'membership', id: 20 },
    ]);
    expect(session.picker.open).toBe(false);
  });
});

describe('picker context continuity', () => {
  const candidates: PickerItem[] = [
    { id: 'alpha', title: 'Alpha', search: 'alpha' },
    { id: 'beta', title: 'Beta', search: 'beta' },
    { id: 'gamma', title: 'Gamma', search: 'gamma' },
  ];

  it.each(['fuzzy', 'projection', 'native'] as const)(
    'preserves a still-valid selected identity through a %s query',
    async (kind) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const picker = createFuzzyPicker({ mouseEnabled: () => true });
      const results = deferred<PickerItem[]>();
      const source = candidateSource(candidates);
      if (kind === 'projection')
        source.filterItems = (items, query) => items.filter((item) => item.search.includes(query));
      if (kind === 'native')
        source.query = (query) => (query ? results.promise : Promise.resolve(candidates));
      const confirm = vi.fn();
      await picker.open(window, session, 'all', { source, confirm });
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      input.focus();
      picker.onKeyDown(pickerKey('ArrowDown', input), window, session);
      expect(pickerModel(session).previewTitle).toBe('Beta');
      const oldRow = session.picker.results!.children[1] as EmittingElement;
      input.value = 'a';
      input.emit('input');
      if (kind === 'native') {
        expect(pickerModel(session).loading).toBe(true);
        expect(pickerModel(session).previewTitle).toBe('Beta');
        picker.onKeyDown(pickerKey('Enter', input), window, session);
        oldRow.emit('dblclick');
        expect(confirm).not.toHaveBeenCalled();
        results.resolve([candidates[2]!, candidates[0]!, candidates[1]!]);
        await results.promise;
        await Promise.resolve();
      }
      expect(session.picker.filtered[session.picker.selected]?.id).toBe('beta');
      expect(pickerModel(session).previewTitle).toBe('Beta');
      if (kind !== 'native') {
        input.value = 'gamma';
        input.emit('input');
        expect(session.picker.selected).toBe(0);
        expect(pickerModel(session).previewTitle).toBe('Gamma');
      }
      picker.close(session);
    },
  );

  it('preserves a shared candidate and the source-button focus after switching sources', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const loaded = deferred<PickerItem[]>();
    const alternate: PickerProvider = {
      ...candidateSource([]),
      load: () => loaded.promise,
      alternateSource: { label: 'Current item', provider: () => source },
    };
    const source: PickerProvider = {
      ...candidateSource(candidates),
      alternateSource: { label: 'Browse library', provider: () => alternate },
    };
    await picker.open(window, session, 'notes', { source });
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.input), window, session);
    activateSourceButton(picker, window, session);
    const button = session.picker.sourceButton;
    expect(pickerModel(session).loading).toBe(true);
    expect(pickerModel(session).empty).toBe('Loading…');
    expect(pickerModel(session).count).toBe('');
    loaded.resolve([candidates[2]!, candidates[0]!, candidates[1]!]);
    await loaded.promise;
    expect(session.picker.filtered[session.picker.selected]?.id).toBe('beta');
    expect(window.document.activeElement).toBe(button);
    vi.advanceTimersByTime(30);
    expect(window.document.activeElement).toBe(button);
    picker.close(session);
  });

  it('does not let delayed initial focus replace a pane the user already focused', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const loaded = deferred<PickerItem[]>();
    const opening = picker.open(window, session, 'all', {
      source: { ...candidateSource([]), load: () => loaded.promise },
    });
    await Promise.resolve();
    session.picker.preview!.focus();
    vi.advanceTimersByTime(30);
    loaded.resolve(candidates);
    await opening;
    expect(window.document.activeElement).toBe(session.picker.preview);
    expect(session.picker.focusPane).toBe('preview');
    picker.close(session);
  });

  it('keeps the current pane and selected result when a completed save refreshes candidates', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const saving = deferred<void>();
    const started = deferred<void>();
    await picker.open(window, session, 'all', {
      source: candidateSource(candidates),
      confirm: async () => {
        started.resolve();
        await saving.promise;
        return { keepOpen: true, message: 'Saved' };
      },
    });
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    const admitted = session.picker.queue;
    await started.promise;
    picker.onKeyDown(pickerKey('ArrowDown', session.picker.results), window, session);
    session.picker.preview!.focus();
    saving.resolve();
    await admitted;
    expect(window.document.activeElement).toBe(session.picker.preview);
    expect(session.picker.focusPane).toBe('preview');
    expect(pickerModel(session).previewTitle).toBe('Beta');
    expect(pickerModel(session).status).toBe('Saved');
    picker.close(session);
  });
});

describe('picker exact focus handoff', () => {
  it.each(['tree', 'editor', 'other tree', 'replaced view'] as const)(
    'settles a click immediately followed by a picker chord with late focus on the %s',
    async (destination) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const doc = window.document;
      const make = (tag: string) =>
        doc.createElementNS('http://www.w3.org/1999/xhtml', tag) as HTMLElement;
      const root = make('div');
      Reflect.set(doc, 'documentElement', root);
      const tree = make('div');
      const other = make('div');
      const editor = make('input');
      tree.append(editor);
      const pane = {
        collectionsView: { tree: { _topDiv: tree }, selection: { count: 1 } },
        itemsView: { tree: { _topDiv: other } },
      };
      Reflect.set(window, 'ZoteroPane', pane);
      root.focus();
      const picker = createFuzzyPicker();
      await picker.open(window, session, 'collection', { source: candidateSource([]) });
      if (destination === 'replaced view') pane.collectionsView = { ...pane.collectionsView };
      const target =
        destination === 'editor' ? editor : destination === 'other tree' ? other : tree;
      target.focus();
      vi.advanceTimersByTime(30);
      if (destination === 'tree') {
        expect(doc.activeElement).toBe(session.picker.input);
        picker.onKeyDown(pickerKey('Escape', session.picker.input), window, session);
        expect(doc.activeElement).toBe(tree);
      } else {
        expect(doc.activeElement).toBe(target);
        picker.close(session);
      }
    },
  );

  it.each([
    'connected',
    'element removed',
    'window closed',
    'document replaced',
    'element adopted',
    'document detached',
  ])('restores only the exact live nested origin when %s', async (lifetime) => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarness();
    const nested = createPickerHarness();
    const origin = nested.window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'textarea',
    ) as HTMLElement;
    origin.focus();
    const restore = vi.spyOn(origin, 'focus');
    const focusWindow = vi.fn();
    Object.assign(nested.window, { focus: focusWindow, closed: false });
    vi.stubGlobal('Services', { focus: { focusedWindow: nested.window } });
    const picker = createFuzzyPicker();
    await picker.open(window, session, 'notes', { source: candidateSource([]) });
    expect(session.picker.origin?.element).toBe(origin);
    expect(session.picker.origin?.document).toBe(nested.window.document);
    session.picker.input!.focus();
    if (lifetime === 'element removed') origin.remove();
    if (lifetime === 'window closed') Reflect.set(nested.window, 'closed', true);
    if (lifetime === 'document replaced')
      Reflect.set(nested.window, 'document', createPickerHarness().window.document);
    if (lifetime === 'element adopted') Reflect.set(origin, 'ownerDocument', window.document);
    if (lifetime === 'document detached') Reflect.set(nested.window.document, 'defaultView', null);
    picker.onKeyDown(pickerKey('Escape', session.picker.input), window, session);
    expect(session.picker.open).toBe(false);
    expect(restore).toHaveBeenCalledTimes(lifetime === 'connected' ? 1 : 0);
    expect(focusWindow).toHaveBeenCalledTimes(lifetime === 'connected' ? 1 : 0);
  });

  it.each(['during confirmation', 'on close'] as const)(
    'leaves destination focus established %s untouched',
    async (handoff) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const origin = window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'button',
      ) as HTMLElement;
      const destination = window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'input',
      ) as HTMLElement;
      origin.focus();
      const restore = vi.spyOn(origin, 'focus');
      const picker = createFuzzyPicker();
      await picker.open(window, session, 'notes', {
        source: candidateSource([{ id: 1, title: 'Note', search: 'note' }]),
        confirm: () => {
          if (handoff === 'during confirmation') destination.focus();
        },
        onClose: () => {
          if (handoff === 'on close') destination.focus();
        },
      });
      session.picker.input!.focus();
      picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
      await session.picker.queue;
      expect(session.picker.open).toBe(false);
      expect(window.document.activeElement).toBe(destination);
      expect(restore).not.toHaveBeenCalled();
    },
  );
});

describe('picker localized async feedback', () => {
  it.each([
    ['en', 'Loading…', 'Results could not be loaded.', 'Could not load results'],
    ['zh-CN', '正在加载…', '无法加载结果。', '无法加载结果'],
  ] as const)(
    'distinguishes pending, failed and confirmed work in %s without implicit retry',
    async (language, loading, unavailable, failure) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const picker = createFuzzyPicker({ mouseEnabled: () => true, language: () => language });
      const pending = deferred<PickerItem[]>();
      const query = vi.fn((text: string) =>
        text ? Promise.resolve([{ id: 1, title: 'Paper', search: 'paper' }]) : pending.promise,
      );
      const saving = deferred<void>();
      const started = deferred<void>();
      const confirm = vi.fn(() => {
        started.resolve();
        return saving.promise;
      });
      const opening = picker.open(window, session, 'all', {
        source: { ...candidateSource([]), query },
        confirm,
      });
      await Promise.resolve();
      expect(pickerModel(session).loading).toBe(true);
      expect(pickerModel(session).empty).toBe(loading);
      expect(pickerModel(session).count).toBe('');
      pending.reject(new Error('library unavailable'));
      await opening;
      expect(pickerModel(session).loading).toBe(false);
      expect(pickerModel(session).empty).toBe(unavailable);
      expect(pickerModel(session).status).toBe(failure);
      expect(pickerModel(session).count).toBe('—');
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      picker.onKeyDown(pickerKey('Enter', input), window, session);
      vi.advanceTimersByTime(1000);
      expect(query).toHaveBeenCalledTimes(1);
      expect(confirm).not.toHaveBeenCalled();
      input.value = 'paper';
      input.emit('input');
      await query.mock.results[1]!.value;
      expect(pickerModel(session).status).toBe('');
      expect(pickerModel(session).loading).toBe(false);
      picker.onKeyDown(pickerKey('Enter', input), window, session);
      const admitted = session.picker.queue;
      await started.promise;
      expect(pickerModel(session).status).toBe(
        language === 'zh-CN' ? '正在确认“Paper”…' : 'Confirming “Paper”…',
      );
      picker.onKeyDown(pickerKey('Escape', input), window, session);
      expect(session.picker.open).toBe(true);
      saving.reject(new Error('save unavailable'));
      await admitted;
      expect(pickerModel(session).status).toBe(
        language === 'zh-CN'
          ? '无法完成对“Paper”的操作'
          : 'Could not complete the action for “Paper”',
      );
      expect(confirm).toHaveBeenCalledOnce();
      picker.close(session);
    },
  );
});

describe('picker pending query admission and external destination', () => {
  it.each(['keyboard', 'pointer'] as const)(
    'revalidates a queued %s target when a new native query starts before execution',
    async (activation) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const picker = createFuzzyPicker({ mouseEnabled: () => true });
      const newer = deferred<PickerItem[]>();
      const old = { id: 1, title: 'Old', search: 'old' };
      const next = { id: 2, title: 'Next', search: 'next' };
      const confirm = vi.fn();
      await picker.open(window, session, 'all', {
        source: {
          ...candidateSource([]),
          query: (query) => (query ? newer.promise : Promise.resolve([old])),
        },
        confirm,
      });
      const input = session.picker.input as HTMLInputElement & EmittingElement;
      if (activation === 'keyboard') picker.onKeyDown(pickerKey('Enter', input), window, session);
      else (session.picker.results!.children[0] as EmittingElement).emit('dblclick');
      const admitted = session.picker.queue;
      input.value = 'next';
      input.emit('input');
      await admitted;
      expect(confirm).not.toHaveBeenCalled();
      expect(session.picker.open).toBe(true);
      newer.resolve([next]);
      await newer.promise;
      picker.onKeyDown(pickerKey('Enter', input), window, session);
      await session.picker.queue;
      expect(confirm).toHaveBeenCalledOnce();
      expect(confirm).toHaveBeenCalledWith(next, false);
    },
  );

  it('leaves a newly focused destination window active after confirmation', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarness();
    const destination = createPickerHarness().window;
    const focus = { focusedWindow: window };
    vi.stubGlobal('Services', { focus });
    const origin = window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'button',
    ) as HTMLElement;
    origin.focus();
    const restore = vi.spyOn(origin, 'focus');
    const focusWindow = vi.fn();
    Object.assign(window, { focus: focusWindow });
    const picker = createFuzzyPicker();
    await picker.open(window, session, 'notes', {
      source: candidateSource([{ id: 1, title: 'Note', search: 'note' }]),
      confirm: () => {
        focus.focusedWindow = destination;
      },
    });
    session.picker.input!.focus();
    picker.onKeyDown(pickerKey('Enter', session.picker.input, { shift: true }), window, session);
    await session.picker.queue;
    expect(session.picker.open).toBe(false);
    expect(focus.focusedWindow).toBe(destination);
    expect(restore).not.toHaveBeenCalled();
    expect(focusWindow).not.toHaveBeenCalled();
  });
});

describe('picker superseded context repairs', () => {
  it('keeps a newer query loading when an earlier result starts it during projection', async () => {
    vi.useFakeTimers();
    const { window, session } = createPickerHarnessWithFocusStub();
    const picker = createFuzzyPicker();
    const old = { id: 1, title: 'Older result', search: 'older' };
    const next = { id: 2, title: 'Newer result', search: 'newer' };
    const older = deferred<PickerItem[]>();
    const newer = deferred<PickerItem[]>();
    const confirm = vi.fn();
    const source: PickerProvider = {
      ...candidateSource([]),
      query: (query) =>
        query === 'older' ? older.promise : query === 'newer' ? newer.promise : Promise.resolve([]),
      rowText: (item) => {
        const input = session.picker.input as HTMLInputElement & EmittingElement;
        if (item === old && input.value === 'older') {
          input.value = 'newer';
          input.emit('input');
        }
        return item.title;
      },
    };
    await picker.open(window, session, 'notes', { source, confirm });
    const input = session.picker.input as HTMLInputElement & EmittingElement;
    input.value = 'older';
    input.emit('input');
    older.resolve([old]);
    await older.promise;

    expect(pickerModel(session).loading).toBe(true);
    expect(session.picker.results!.children).toHaveLength(0);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    newer.resolve([next]);
    await newer.promise;
    expect(confirm).not.toHaveBeenCalled();
    expect(pickerModel(session).previewTitle).toBe(next.title);
    picker.onKeyDown(pickerKey('Enter', input), window, session);
    await session.picker.queue;
    expect(confirm).toHaveBeenCalledExactlyOnceWith(next, false);
    expect(session.picker.open).toBe(false);
  });

  it.each([true, false])(
    'retains identity across unresolved source round-trips until the latest results retain it=%s',
    async (retained) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarnessWithFocusStub();
      const alpha = { id: 'A', title: 'Alpha', search: 'alpha' };
      const beta = { id: 'B', title: 'Beta', search: 'beta' };
      const stale = deferred<PickerItem[]>();
      const latest = deferred<PickerItem[]>();
      const load = vi
        .fn()
        .mockResolvedValueOnce([alpha, beta])
        .mockImplementation(() => latest.promise);
      const current: PickerProvider = {
        ...candidateSource([]),
        load,
        alternateSource: { label: 'Browse library', provider: () => library },
      };
      const library: PickerProvider = {
        ...candidateSource([]),
        load: () => stale.promise,
        alternateSource: { label: 'Current item', provider: () => current },
      };
      const picker = createFuzzyPicker();
      await picker.open(window, session, 'notes', { source: current });
      picker.onKeyDown(pickerKey('ArrowDown', session.picker.input), window, session);
      activateSourceButton(picker, window, session);
      activateSourceButton(picker, window, session);
      expect(session.picker.filtered).toEqual([]);
      expect(session.picker.load.selectedID).toBe('B');
      stale.resolve([alpha]);
      await stale.promise;
      expect(session.picker.load.selectedID).toBe('B');
      expect(pickerModel(session).loading).toBe(true);
      latest.resolve(retained ? [alpha, beta] : [alpha]);
      await latest.promise;
      expect(session.picker.filtered[session.picker.selected]?.id).toBe(retained ? 'B' : 'A');
      expect(session.picker.load.selectedID).toBeUndefined();
      picker.close(session);
    },
  );

  it.each(['element', 'document', 'window'] as const)(
    'does not claim delayed initial focus after the nested %s changes',
    async (changed) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarness();
      const nested = createPickerHarness().window;
      Object.assign(nested, { focus: vi.fn() });
      const replacement = createPickerHarness().window;
      const frame = window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'iframe',
      ) as HTMLElement;
      const origin = nested.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'textarea',
      ) as HTMLElement;
      const next = nested.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'input',
      ) as HTMLElement;
      frame.focus();
      origin.focus();
      const focus = { focusedWindow: nested };
      vi.stubGlobal('Services', { focus });
      const picker = createFuzzyPicker();
      await picker.open(window, session, 'notes', { source: candidateSource([]) });
      const claimFocus = vi.spyOn(session.picker.input!, 'focus');
      if (changed === 'element') next.focus();
      if (changed === 'document') Reflect.set(nested, 'document', replacement.document);
      if (changed === 'window') focus.focusedWindow = replacement;
      expect(window.document.activeElement).toBe(frame);
      vi.advanceTimersByTime(30);
      expect(claimFocus).not.toHaveBeenCalled();
      expect(window.document.activeElement).toBe(frame);
      if (changed === 'element') expect(nested.document.activeElement).toBe(next);
      picker.close(session);
    },
  );

  it.each(['unchanged', 'same window', 'other window'] as const)(
    'respects cancel onClose focus when the destination is %s',
    async (destinationKind) => {
      vi.useFakeTimers();
      const { window, session } = createPickerHarness();
      const destinationWindow =
        destinationKind === 'other window' ? createPickerHarness().window : window;
      const origin = window.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'button',
      ) as HTMLElement;
      const destination = destinationWindow.document.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'input',
      ) as HTMLElement;
      origin.focus();
      const restore = vi.spyOn(origin, 'focus');
      Object.assign(window, { focus: vi.fn() });
      const focus = { focusedWindow: window };
      vi.stubGlobal('Services', { focus });
      const onClose = vi.fn(() => {
        if (destinationKind === 'unchanged') return;
        destination.focus();
        focus.focusedWindow = destinationWindow;
      });
      const picker = createFuzzyPicker();
      await picker.open(window, session, 'notes', {
        source: candidateSource([]),
        onClose,
      });
      session.picker.input!.focus();
      picker.onKeyDown(pickerKey('Escape', session.picker.input), window, session);
      expect(onClose).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledWith('cancel');
      expect(session.picker.open).toBe(false);
      expect(restore).toHaveBeenCalledTimes(destinationKind === 'unchanged' ? 1 : 0);
      if (destinationKind === 'unchanged') expect(window.document.activeElement).toBe(origin);
      else {
        expect(destinationWindow.document.activeElement).toBe(destination);
        expect(focus.focusedWindow).toBe(destinationWindow);
      }
    },
  );
});
