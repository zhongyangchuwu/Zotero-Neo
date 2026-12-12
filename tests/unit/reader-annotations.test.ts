// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { textAdmissionFixture } from '../fixtures/reader-text-admission';
import {
  beginReaderTextSelection,
  leaseReaderTextAdmission,
} from '../../src/toolkit/reader/text-admission';
import { bodyTextAdmission } from '../../src/modules/reader-selection/body-text';
import {
  flushReaderAnnotations,
  readerAnnotationSource,
} from '../../src/toolkit/reader/annotations';

afterEach(() => vi.unstubAllGlobals());
import { ModuleHost } from '../../src/core/module-host';
import {
  createReaderAnnotationsModule,
  type ReaderAnnotationsModulePorts,
} from '../../src/modules/reader-annotations';
import { COLORS, type PdfWindow, type ReaderRuntime } from '../../src/reader/types';
import type { KeyGuideLanguage } from '../../src/core/key-guide';

it('finishes a busy comment after iframe death only on the unchanged writable original', async () => {
  for (const change of [
    'none',
    'readonly',
    'external',
    'moved',
    'competing',
    'dirty',
    'deleted',
    'replaced',
    'other attachment',
    'native readonly',
    'reader readonly',
    'queue key mismatch',
    'deleted parent',
    'wrong key',
    'wrong library',
    'save refused',
    'failed with competing edit',
    'tombstone',
  ]) {
    const gate = Promise.withResolvers<void>();
    const parent = { id: 9, libraryID: 7, deleted: false, isAttachment: () => true };
    let persisted = 'c';
    const item = {
      libraryID: change === 'wrong library' ? 8 : 7,
      key: change === 'wrong key' ? 'X' : 'K',
      annotationComment: persisted,
      parentID: 9,
      deleted: false,
      annotationIsExternal: false,
      isAnnotation: () => true,
      isEditable: () => change !== 'readonly',
      hasChanged: () => change === 'dirty',
      async save() {
        if (change === 'save refused') return false;
        if (change === 'failed with competing edit') {
          this.annotationComment = 'later edit';
          throw new Error('host rejected');
        }
        persisted = this.annotationComment;
        return true;
      },
    };
    let live = item;
    vi.stubGlobal('Zotero', {
      DB: {
        executeTransaction: async (save: () => Promise<void>) => {
          await gate.promise;
          await save();
        },
      },
      Items: {
        get: (id: number) => id === parent.id && parent,
        getByLibraryAndKey: (library: number, key: string) => library === 7 && key === 'K' && live,
      },
    });
    const edit = {
      id: change === 'queue key mismatch' ? 'X' : 'K',
      comment: 'check sample',
      readOnly: change === 'native readonly',
    };
    const pending = new Map([['K', change === 'tombstone' ? null : edit]]);
    const queue = {
      _lastSaveTime: 99,
      _savingInProgress: true,
      _unsavedAnnotations: pending,
      _triggerSaving: async () => {},
    };
    const reader = {
      itemID: change === 'other attachment' ? 10 : 9,
      _internalReader: {
        _annotationManager: queue,
        _state: { readOnly: change === 'reader readonly' },
      },
    };
    const receipt = flushReaderAnnotations(reader, 'pagehide');
    // No task owned by the native frame will run after this point.
    pending.clear();
    edit.comment = 'discarded';
    if (change === 'moved') item.parentID++;
    if (change === 'deleted') item.deleted = true;
    if (change === 'deleted parent') parent.deleted = true;
    if (change === 'external') item.annotationIsExternal = true;
    if (change === 'competing') item.annotationComment = persisted = 'newer';
    if (change === 'replaced') live = { ...item };
    gate.resolve();
    if (change === 'save refused' || change === 'failed with competing edit') {
      await expect(receipt).rejects.toThrow(/refused|rejected/);
      expect(item.annotationComment).toBe(change === 'save refused' ? 'c' : 'later edit');
    } else await receipt;
    expect(persisted, change).toBe(
      change === 'none' ? 'check sample' : change === 'competing' ? 'newer' : 'c',
    );
  }
});

interface TestRecord {
  key: string;
  parentID?: number;
  libraryID?: number;
  annotationColor?: string;
  annotationText?: string;
  annotationComment?: string;
  annotationIsExternal?: boolean;
  deleted?: boolean;
  isEditable?(operation?: string): boolean;
  hasChanged?(): boolean;
  save(): Promise<unknown>;
  eraseTx?(): Promise<unknown>;
}

function annotationFixture(language: KeyGuideLanguage = 'en') {
  let revision = 0;
  let selected = 'first';
  let finishSave!: () => void;
  let finishErase!: () => void;
  let savedColor: string | undefined;
  let erased = false;
  const first: TestRecord = {
    key: 'first',
    annotationColor: COLORS.yellow,
    save: () =>
      new Promise<boolean>((resolve) => {
        finishSave = () => {
          savedColor = first.annotationColor;
          resolve(true);
        };
      }),
    eraseTx: () =>
      new Promise<void>((resolve) => {
        finishErase = () => {
          erased = true;
          resolve();
        };
      }),
  };
  const second: TestRecord = { key: 'second', save: vi.fn(async () => true) };
  const parent = {
    id: 7,
    libraryID: 1,
    deleted: false,
    isAttachment: () => true,
    isEditable: () => true,
  };
  const annotations: TestRecord[] = [first, second];
  const records = {
    get: (id: number) => id === parent.id && parent,
    getByLibraryAndKey: (_libraryID: number, key: string) => {
      const record = annotations.find((item) => item.key === key);
      if (!record) return false;
      return Object.assign(record, {
        libraryID: record.libraryID ?? 1,
        parentID: record.parentID ?? 7,
        isEditable: record.isEditable ?? (() => true),
        hasChanged: record.hasChanged ?? (() => false),
        isAnnotation: () => true,
      });
    },
  };
  vi.stubGlobal('Zotero', {
    Items: records,
    DB: { executeTransaction: (run: () => Promise<unknown>) => run() },
  });
  const window = {} as PdfWindow;
  const confirm = vi.fn(() => true);
  const state = {
    selectedAnnotationIDs: [] as string[],
    annotations: [] as { id: string; readOnly?: boolean }[],
    readOnly: false,
  };
  const reader = {
    itemID: 7,
    _window: { confirm },
    _internalReader: { _state: state },
  } as unknown as ReaderRuntime;
  const status = vi.fn();
  const clearAnnotation = vi.fn();
  const host = new ModuleHost({ debug: vi.fn(), diagnostic: vi.fn() }, () => true);
  const ports: ReaderAnnotationsModulePorts = {
    reader,
    capturePresentation: () => {
      const captured = revision;
      return () => captured === revision;
    },
    captureView: () => () => true,
    target: { selectionParams: () => null },
    selectedAnnotationKey: () => state.selectedAnnotationIDs[0] ?? selected,
    rememberAnnotation: vi.fn(),
    clearAnnotation,
    clearNativeSelection: vi.fn(),
    setModeNormal: vi.fn(),
    defaultHighlightColor: () => COLORS.yellow,
    language: () => language,
    copyText: vi.fn(),
    beginSelectionAction: vi.fn(),
    showStatus: status,
    debug: vi.fn(),
  };
  return {
    host,
    window,
    first,
    second,
    annotations,
    records,
    parent,
    state,
    confirm,
    status,
    clearAnnotation,
    module: host.activate('reader-annotations', (scope) =>
      createReaderAnnotationsModule(scope, ports),
    ),
    ports,
    selectNewer: () => {
      selected = 'second';
      if (state.selectedAnnotationIDs.length) state.selectedAnnotationIDs = [selected];
      revision += 1;
    },
    selected: ports.selectedAnnotationKey,
    finishSave: () => finishSave(),
    finishErase: () => finishErase(),
    savedColor: () => savedColor,
    erased: () => erased,
  };
}

it('commits a color filter only through a live host capability in its own realm', () => {
  const f = annotationFixture();
  const cloneInto = vi.fn((value: object) => structuredClone(value));
  const setFilter = vi.fn();
  let dead: object | undefined;
  vi.stubGlobal('Components', {
    utils: { cloneInto, isDeadWrapper: (value: object) => value === dead },
  });
  const native = { setFilter };
  const reader = f.ports.reader;
  try {
    Reflect.set(reader, '_internalReader', native);
    f.module.executeAction('filterRed', f.window);
    expect(f.module.filterColor()).toBeNull();
    expect(f.status.mock.lastCall?.[0]).toBe('Annotation filter unavailable');
    Reflect.set(reader, '_iframeWindow', window);
    f.module.executeAction('filterBlue', f.window);
    expect(f.module.filterColor()).toBe(COLORS.blue);
    expect(cloneInto).toHaveBeenCalledExactlyOnceWith({ colors: [COLORS.blue] }, window);
    expect(setFilter.mock.calls[0]![0]).toBe(cloneInto.mock.results[0]!.value);
    for (const missing of [undefined, {}, { setFilter: true }, native, window]) {
      dead = missing === native || missing === window ? missing : undefined;
      Reflect.set(reader, '_internalReader', dead ? native : missing);
      f.module.executeAction('filterClear', f.window);
      expect(f.module.filterColor()).toBe(COLORS.blue);
      expect(f.status.mock.lastCall?.[0]).toBe('Annotation filter unavailable');
    }
    expect(setFilter).toHaveBeenCalledOnce();
    dead = undefined;
    f.module.executeAction('filterClear', f.window);
    expect(f.module.filterColor()).toBeNull();
    expect(setFilter).toHaveBeenLastCalledWith({ colors: [] });
  } finally {
    f.host.dispose();
  }
});

describe('Reader native comment surfaces', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('waits for the selected native comment in the requesting split, not another editable field', () => {
    vi.useFakeTimers();
    const f = annotationFixture();
    Reflect.set(f.ports.reader, '_iframeWindow', window);
    const state = {
      ...f.state,
      selectedAnnotationIDs: ['first'],
      annotations: [{ id: 'first', type: 'highlight' }],
      primaryViewAnnotationPopup: { annotation: { id: 'first' } },
      secondaryViewAnnotationPopup: { annotation: { id: 'other' } },
    };
    Reflect.set(f.ports.reader, '_internalReader', {
      _state: state,
      _primaryView: { _iframeWindow: {} },
      _secondaryView: {
        _iframeWindow: f.window,
        _openAnnotationPopup: () => {
          state.secondaryViewAnnotationPopup = { annotation: { id: 'first' } };
        },
      },
    });
    document.body.innerHTML = `
      <section class="primary-view">
        <div class="annotation-popup"><div class="comment">
          <div id="first" class="content" role="textbox" tabindex="-1"
            contenteditable="true" aria-readonly="false"></div>
        </div></div>
      </section>
      <section class="secondary-view">
        <div class="annotation-popup"><div class="comment">
          <div id="other" class="content" role="textbox" tabindex="-1"
            contenteditable="true" aria-readonly="false"></div>
        </div></div>
      </section>`;
    f.module.executeAction('editAnnotation', f.window);
    vi.advanceTimersByTime(25);
    expect(document.activeElement).toBe(document.body);

    const comment = document.querySelector('.secondary-view .comment')!;
    comment.innerHTML = `
      <div id="first" class="content" role="textbox" tabindex="-1"
        contenteditable="false" aria-readonly="true"><span>Read-only preview</span></div>`;
    vi.advanceTimersByTime(25);
    expect(document.activeElement).toBe(document.body);

    const input = comment.firstElementChild!;
    const pane = comment.closest<HTMLElement>('.secondary-view')!;
    pane.style.display = 'none';
    vi.advanceTimersByTime(25);
    expect(document.activeElement).toBe(document.body);

    // Zotero 10.0.8 reports an empty aria-readonly value in writable popups.
    input.setAttribute('contenteditable', 'true');
    input.setAttribute('aria-readonly', '');
    vi.advanceTimersByTime(25);
    expect(document.activeElement).toBe(document.body);

    pane.style.display = '';
    vi.advanceTimersByTime(25);
    expect(document.activeElement).toBe(input);
    expect(f.status).not.toHaveBeenCalled();
    input.remove();
    vi.advanceTimersByTime(2500);
    expect(document.activeElement).toBe(document.body);
    expect(f.status).not.toHaveBeenCalled();
    f.host.dispose();
  });

  it('releases the focus waiter immediately when the annotations module is disabled', () => {
    vi.useFakeTimers();
    const f = annotationFixture();
    Reflect.set(f.ports.reader, '_iframeWindow', window);
    Reflect.set(f.ports.reader, '_internalReader', {
      _state: {
        ...f.state,
        annotations: [{ id: 'first', type: 'highlight' }],
        selectedAnnotationIDs: ['first'],
        sidebarOpen: true,
        sidebarView: 'annotations',
      },
      _primaryView: { _iframeWindow: f.window },
    });
    f.module.executeAction('editAnnotation', f.window);
    expect(vi.getTimerCount()).toBe(1);

    f.host.release('reader-annotations');
    expect(vi.getTimerCount()).toBe(0);
    document.body.innerHTML = `
      <section id="annotations"><div data-sidebar-annotation-id="first"><div class="comment">
        <div id="first" class="content" role="textbox" tabindex="-1"
          contenteditable="true" aria-readonly="false"></div>
      </div></div></section>`;
    vi.advanceTimersByTime(2500);
    expect(document.activeElement).toBe(document.body);
    expect(f.status).not.toHaveBeenCalled();
    f.host.dispose();
  });
});

describe('Reader annotation batches', () => {
  it.each(['yankAnnotation', 'yankAnnotationComment'] as const)(
    'copies only available %s fields once and in native selection order',
    (action) => {
      const f = annotationFixture();
      f.first.annotationText = '  First\nexcerpt  ';
      f.first.annotationComment = ' First\ncomment ';
      f.second.annotationText = 'Ｓecond\nexcerpt';
      f.second.annotationComment = 'Ｓecond\ncomment';
      f.annotations.push(
        { key: 'empty', annotationText: ' ', annotationComment: '\n', save: async () => {} },
        {
          key: 'unreadable',
          get annotationText(): string {
            throw new Error('native field access failed');
          },
          get annotationComment(): string {
            throw new Error('native field access failed');
          },
          save: async () => {},
        },
      );
      const keys = ['second', 'missing', 'empty', 'unreadable', 'first', 'second'];
      Object.freeze(keys);
      f.state.selectedAnnotationIDs = keys;

      f.module.executeAction(action, f.window);

      const field = action === 'yankAnnotation' ? 'excerpt' : 'comment';
      expect(f.ports.copyText).toHaveBeenCalledExactlyOnceWith(`Second ${field}\n\nFirst ${field}`);
      expect(f.status.mock.lastCall?.[0]).toContain('Annotations copied: 2');
      expect(f.status.mock.lastCall?.[0]).toContain('Skipped 3');
      expect(f.ports.debug).toHaveBeenCalledWith(
        expect.stringContaining('native field access failed'),
      );
      expect(f.state.selectedAnnotationIDs).toEqual(keys);
      expect(f.ports.rememberAnnotation).not.toHaveBeenCalled();
      expect(f.ports.clearNativeSelection).not.toHaveBeenCalled();
      f.host.dispose();
    },
  );

  it('reports a partial annotation copy in the Reader language', () => {
    const f = annotationFixture('zh-CN');
    f.first.annotationText = 'Excerpt';
    f.state.selectedAnnotationIDs = ['first', 'second'];

    f.module.executeAction('yankAnnotation', f.window);

    expect(f.ports.copyText).toHaveBeenCalledExactlyOnceWith('Excerpt');
    expect(f.status.mock.lastCall?.[0]).toContain('已复制 1 条批注');
    expect(f.status.mock.lastCall?.[0]).toContain('1 条缺少要复制的文本');
    f.host.dispose();
  });

  it('does not use the remembered annotation when explicit native targets are unavailable', () => {
    const f = annotationFixture();
    f.first.annotationText = 'remembered';
    f.state.selectedAnnotationIDs = ['missing'];
    f.module.executeAction('yankAnnotation', f.window);
    expect(f.ports.copyText).not.toHaveBeenCalled();
    expect(f.status.mock.lastCall?.[0]).toContain('No annotations copied');

    f.state.selectedAnnotationIDs = [];
    f.module.executeAction('yankAnnotation', f.window);
    expect(f.ports.copyText).toHaveBeenCalledExactlyOnceWith('remembered');
    f.host.dispose();
  });

  it('does not claim a copy succeeded when the clipboard write throws', () => {
    const f = annotationFixture();
    f.first.annotationText = 'first';
    f.second.annotationText = 'second';
    f.state.selectedAnnotationIDs = ['first', 'second'];
    vi.mocked(f.ports.copyText).mockImplementation(() => {
      throw new Error('clipboard unavailable from host');
    });

    f.module.executeAction('yankAnnotation', f.window);

    expect(f.status.mock.lastCall?.[0]).toContain('No annotations copied');
    expect(f.status.mock.lastCall?.[0]).toContain('2 failed');
    expect(f.status.mock.lastCall?.[0]).not.toContain('clipboard unavailable from host');
    expect(f.ports.debug).toHaveBeenCalledWith(
      expect.stringContaining('clipboard unavailable from host'),
    );
    f.host.dispose();
  });

  it('recolors after failures and skips read-only, unchanged, and stale targets', async () => {
    const f = annotationFixture();
    const failed = vi.fn(async () => {
      throw new Error('native save rejected');
    });
    const skipped = vi.fn(async () => undefined);
    const locked = { key: 'locked', annotationColor: COLORS.yellow, save: skipped };
    const unwritable = {
      key: 'unwritable',
      isEditable: () => false,
      annotationColor: COLORS.yellow,
      save: skipped,
    };
    const external = {
      key: 'external',
      annotationIsExternal: true,
      annotationColor: COLORS.yellow,
      save: skipped,
    };
    f.annotations.push(
      { key: 'failed', save: failed },
      locked,
      unwritable,
      external,
      { key: 'same', annotationColor: COLORS.red, save: skipped },
      { key: 'deleted', deleted: true, save: skipped },
    );
    f.state.annotations = [{ id: locked.key, readOnly: true }];
    const keys = [
      'failed',
      'locked',
      'unwritable',
      'external',
      'same',
      'missing',
      'deleted',
      'second',
      'second',
    ];
    Object.freeze(keys);
    f.state.selectedAnnotationIDs = keys;

    await f.module.recolor(f.window, COLORS.red);

    expect(failed).toHaveBeenCalledOnce();
    expect(f.second.annotationColor).toBe(COLORS.red);
    expect(f.second.save).toHaveBeenCalledExactlyOnceWith({ skipSelect: true });
    expect(skipped).not.toHaveBeenCalled();
    expect(locked.annotationColor).toBe(COLORS.yellow);
    expect(unwritable.annotationColor).toBe(COLORS.yellow);
    expect(external.annotationColor).toBe(COLORS.yellow);
    expect(f.status.mock.lastCall?.[0]).toContain('Annotations recolored: 1');
    expect(f.status.mock.lastCall?.[0]).toContain('Skipped 7');
    expect(f.status.mock.lastCall?.[0]).toContain('1 already up to date');
    expect(f.status.mock.lastCall?.[0]).toContain('1 failed');
    expect(f.ports.debug).toHaveBeenCalledWith(expect.stringContaining('native save rejected'));
    expect(f.state.selectedAnnotationIDs).toEqual(keys);
    expect(f.ports.rememberAnnotation).not.toHaveBeenCalled();
    f.host.dispose();
  });

  it('does not recolor when the native Reader is read-only', async () => {
    const f = annotationFixture();
    f.state.selectedAnnotationIDs = ['second'];
    f.state.readOnly = true;

    await f.module.recolor(f.window, COLORS.red);

    expect(f.second.save).not.toHaveBeenCalled();
    expect(f.second.annotationColor).toBeUndefined();
    expect(f.status.mock.lastCall?.[0]).toContain('1 unavailable or read-only');
    f.host.dispose();
  });

  it.each(['denied', 'missing receipt', 'foreign receipt', 'rejected', 'later edit'])(
    'restores only its own rejected color on %s and lets a subsequent command commit',
    async (reason) => {
      const f = annotationFixture();
      f.state.selectedAnnotationIDs = ['second'];
      f.second.annotationColor = COLORS.yellow;
      const save = vi
        .fn(async (): Promise<unknown> => true)
        .mockImplementationOnce(async () => {
          if (reason === 'denied') return false;
          if (reason === 'missing receipt') return;
          if (reason === 'foreign receipt') return 22;
          if (reason === 'later edit') f.second.annotationColor = COLORS.green;
          throw new Error('failed');
        });
      f.second.save = save;
      await f.module.recolor(f.window, COLORS.red);
      expect(f.second.annotationColor).toBe(reason === 'later edit' ? COLORS.green : COLORS.yellow);
      expect(f.status.mock.lastCall?.[0]).toContain('1 failed');
      await f.module.recolor(f.window, COLORS.red);
      expect(save).toHaveBeenCalledTimes(2);
      expect(f.second.annotationColor).toBe(COLORS.red);
      expect(f.status.mock.lastCall?.[0]).toContain('Annotations recolored: 1');
      f.host.dispose();
    },
  );

  it('does not leave a staged color in the shared item after transaction commit fails', async () => {
    const f = annotationFixture();
    f.state.selectedAnnotationIDs = ['second'];
    f.second.annotationColor = COLORS.yellow;
    Reflect.set(Zotero.DB, 'executeTransaction', async (run: () => Promise<unknown>) => {
      await run();
      throw new Error('commit rejected');
    });
    await f.module.recolor(f.window, COLORS.red);
    expect(f.second.save).toHaveBeenCalledOnce();
    expect(f.second.annotationColor).toBe(COLORS.yellow);
    expect(f.status.mock.lastCall?.[0]).toContain('1 failed');
    f.host.dispose();
  });

  it.each(['commit', 'refuse second', 'parent replaced', 'late presentation'])(
    'commits an admitted multi-part PDF selection as a unit: %s',
    async (change) => {
      const f = annotationFixture();
      const saved: string[] = [];
      const staged: string[] = [];
      Reflect.set(Zotero.DB, 'executeTransaction', async (run: () => Promise<unknown>) => {
        const result = await run();
        saved.push(...staged.splice(0));
        return result;
      });
      Reflect.set(
        Zotero,
        'Item',
        class {
          id = staged.length + 1;
          key = 'K' + this.id;
          annotationText = '';
          async save() {
            if (this.id === 2 && change === 'refuse second') return false;
            staged.push(this.annotationText);
            if (change === 'parent replaced') f.records.get = () => ({ ...f.parent });
            if (change === 'late presentation') f.host.dispose();
            return this.id;
          }
        },
      );
      const source = readerAnnotationSource(f.ports.reader)!;
      const receipt = source.create(
        ['one', 'three'].map((text, index) => ({
          text,
          color: COLORS.yellow,
          type: 'highlight',
          position: { pageIndex: index * 2, rects: [[1, 2, 3, 4]] },
        })),
      );
      if (change === 'commit' || change === 'late presentation') {
        await expect(receipt).resolves.toBe('K1');
        expect(saved).toEqual(['one', 'three']);
      } else {
        await expect(receipt).rejects.toThrow(/Attachment|annotation/);
        expect(staged).toEqual(['one']);
        expect(saved).toEqual([]);
      }
      f.host.dispose();
    },
  );

  it.each([
    'reader',
    'catalog',
    'locked entry',
    'slot replacement',
    'replacement',
    'moved',
    'newer color',
    'dirty',
    'wrong library',
    'parent replacement',
    'API failure',
  ])('checks the original target again before a second color write: %s', async (change) => {
    const f = annotationFixture();
    f.state.selectedAnnotationIDs = ['first', 'second'];
    f.second.annotationColor = COLORS.yellow;
    const entry = { id: 'second', readOnly: false };
    f.state.annotations = [entry];
    const pending = f.module.recolor(f.window, COLORS.red);
    if (change === 'reader') f.state.readOnly = true;
    if (change === 'catalog') f.state.annotations = [{ ...entry, readOnly: true }];
    if (change === 'locked entry') entry.readOnly = true;
    if (change === 'slot replacement') f.state.annotations[0] = { ...entry, readOnly: true };
    if (change === 'replacement') f.annotations[1] = { ...f.second };
    if (change === 'moved') f.second.parentID = 99;
    if (change === 'newer color') f.second.annotationColor = COLORS.green;
    if (change === 'dirty') f.second.hasChanged = () => true;
    if (change === 'wrong library') f.second.libraryID = 99;
    if (change === 'parent replacement') f.records.get = () => ({ ...f.parent });
    if (change === 'API failure')
      f.records.getByLibraryAndKey = () => {
        throw new Error('offline');
      };
    f.finishSave();
    await pending;
    expect(f.savedColor()).toBe(COLORS.red);
    expect(f.second.annotationColor).toBe(change === 'newer color' ? COLORS.green : COLORS.yellow);
    expect(f.second.save).not.toHaveBeenCalled();
    expect(f.status.mock.lastCall?.[0]).toContain('Annotations recolored: 1');
    expect(f.status.mock.lastCall?.[0]).toContain('Skipped 1');
    f.host.dispose();
  });

  it.each([
    'replacement',
    'selection',
    'owner',
    'library',
    'readonly',
    'deleted',
    'privileges',
    'native lock',
    'unloaded',
    'refused erase',
  ])('does not treat confirmation as a transferable deletion receipt: %s', async (change) => {
    const f = annotationFixture();
    const erase = vi.fn(async () => false);
    f.first.eraseTx = erase;
    f.confirm.mockImplementation(() => {
      if (change === 'replacement') f.annotations[0] = { ...f.first };
      if (change === 'selection') f.state.selectedAnnotationIDs = ['second'];
      if (change === 'owner') Reflect.set(f.ports.reader, '_window', { confirm: f.confirm });
      if (change === 'library') f.parent.libraryID++;
      if (change === 'readonly') f.state.readOnly = true;
      if (change === 'deleted') f.parent.deleted = true;
      if (change === 'privileges') f.first.isEditable = (op) => op !== 'erase';
      if (change === 'native lock') f.state.annotations = [{ id: 'first', readOnly: true }];
      if (change === 'unloaded') f.annotations.shift();
      return true;
    });
    f.module.executeAction('deleteAnnotation', f.window);
    await Promise.resolve();
    await Promise.resolve();
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(erase).toHaveBeenCalledTimes(change === 'refused erase' ? 1 : 0);
    expect(f.clearAnnotation).not.toHaveBeenCalled();
    expect(f.status.mock.lastCall?.[0]).toContain('Unable to delete Reader annotation');
    f.host.dispose();
  });
});

describe('Reader annotation operation retirement', () => {
  it.each(['valid', 'source-changed', 'view-retired'] as const)(
    'revalidates a filtered native text/geometry snapshot before save: %s',
    async (outcome) => {
      vi.stubGlobal('Components', { utils: { isDeadWrapper: () => false } });
      const t = textAdmissionFixture();
      const f = annotationFixture();
      Object.assign(f.window, t.window);
      Reflect.set(t.selection, 'removeAllRanges', vi.fn());
      const saves: { annotationText: string; annotationPosition: string }[] = [];
      Reflect.set(
        Zotero,
        'Item',
        class {
          key = 'saved';
          id = 111;
          async save() {
            saves.push(this as unknown as (typeof saves)[number]);
            return this.id;
          }
        },
      );
      const pending = Promise.withResolvers<boolean>();
      let savingStarted = false;
      const release = leaseReaderTextAdmission(
        f.window,
        bodyTextAdmission([
          {
            id: 'chart',
            kind: 'image',
            pageIndex: 0,
            rect: [95, 765, 155, 785],
            text: '',
            format: 'text',
            flow: 'auxiliary',
            anchorPrecision: 'region',
          },
        ]),
        () => true,
        () => (savingStarted ? pending.promise : true),
      );
      const end = beginReaderTextSelection(f.window, t.nodes[0]!);
      savingStarted = true;
      const saving = f.module.highlight(f.window, COLORS.yellow);
      expect(saves).toEqual([]);
      if (outcome === 'view-retired') f.selectNewer();
      pending.resolve(outcome !== 'source-changed');
      await saving;
      if (outcome === 'valid') {
        expect(saves).toHaveLength(1);
        expect(saves[0]!.annotationText).toBe('alpha omega');
        expect(JSON.parse(saves[0]!.annotationPosition).rects).toEqual([
          [10, 780, 50, 790],
          [10, 760, 50, 770],
        ]);
      } else expect(saves).toEqual([]);
      end?.();
      release();
      f.host.dispose();
    },
  );
  it('saves the original recolor without replacing a newer interaction status', async () => {
    const f = annotationFixture();
    const saving = f.module.recolor(f.window, COLORS.red);
    f.selectNewer();
    f.status('newer interaction');
    f.finishSave();
    await saving;

    expect(f.savedColor()).toBe(COLORS.red);
    expect(f.selected()).toBe('second');
    expect(f.status).toHaveBeenCalledTimes(1);
    expect(f.status).toHaveBeenLastCalledWith('newer interaction');
    f.host.dispose();
  });

  it('does not start a later recolor after the Reader invocation retires', async () => {
    const f = annotationFixture();
    f.state.selectedAnnotationIDs = ['first', 'second'];
    const saving = f.module.recolor(f.window, COLORS.red);
    f.selectNewer();
    f.finishSave();
    await saving;

    expect(f.savedColor()).toBe(COLORS.red);
    expect(f.second.save).not.toHaveBeenCalled();
    expect(f.status).not.toHaveBeenCalled();
    expect(f.state.selectedAnnotationIDs).toEqual(['second']);
    f.host.dispose();
  });

  it('finishes an admitted deletion after module disposal without changing presentation', async () => {
    const f = annotationFixture();
    const eraseSecond = vi.fn(async () => undefined);
    f.state.selectedAnnotationIDs = ['first', 'second'];
    Reflect.set(f.second, 'eraseTx', eraseSecond);
    f.module.executeAction('deleteAnnotation', f.window);
    expect(f.confirm).toHaveBeenCalledOnce();
    f.host.dispose();
    f.finishErase();
    await Promise.resolve();
    await Promise.resolve();

    expect(f.erased()).toBe(true);
    expect(eraseSecond).not.toHaveBeenCalled();
    expect(f.clearAnnotation).not.toHaveBeenCalled();
    expect(f.status).not.toHaveBeenCalled();
  });
});
