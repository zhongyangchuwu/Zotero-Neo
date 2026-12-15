// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PickerReactModel, PickerReactUpdate } from '../../src/main/picker/react-model';
import { mountPickerReactView } from '../../src/ui/react/surfaces/picker';
import type { ReactView } from '../../src/platform/native-ui-contracts';
import { mountNativeReactView, registerNativeUIResources } from '../../src/platform/native-ui';

const model: PickerReactModel = {
  title: 'Find items',
  placeholder: 'Search',
  sourceLabel: null,
  sourceDisabled: false,
  count: '2/2',
  rows: [
    {
      text: 'Plain result',
      boundary: false,
    },
    {
      text: 'Reading notes',
      boundary: true,
      cells: {
        title: 'Reading notes',
        matches: [0, 1, 2],
        icon: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
        author: 'Ada',
        year: '2026',
        detail: 'Journal article',
        citekey: 'ada2026',
      },
    },
  ],
  selected: 1,
  panes: 2,
  multiSelect: false,
  marked: [],
  empty: 'No matches',
  loading: false,
  previewTitle: 'Reading notes',
  previewBody: 'An item preview',
  shortcutHelp: 'Enter: Open',
  status: '',
  focusPane: 'list',
  mouseEnabled: true,
};

let view: ReactView<PickerReactUpdate> | undefined;

afterEach(() => {
  view?.dispose();
  view = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(initialModel: PickerReactModel) {
  const root = document.createElement('div');
  document.body.append(root);
  view = mountPickerReactView(root, initialModel, () => {});
  return view;
}

it('reserves the preview for a result and gives the empty state the only visible content pane', () => {
  const picker = mount(model);
  const preview = document.querySelector<HTMLElement>('.picker-preview-panel')!;
  expect(preview.hidden).toBe(false);
  picker.update({
    ...model,
    rows: [],
    count: '0/2',
    previewTitle: '',
    previewBody: '',
    shortcutHelp: 'Esc Close',
  });
  expect(preview.hidden).toBe(true);
  expect(document.querySelector('.picker-empty')?.textContent).toBe('No matches');
  expect(document.querySelector('.picker-shortcut-help')?.textContent).toBe('Esc Close');
  picker.update(model);
  expect(preview.hidden).toBe(false);
  expect(preview.querySelector('h2')?.textContent).toBe('Reading notes');
});

function registerRenderer(
  publish: (script: string, target: Window) => void,
  cloneInto: (value: object) => object = (value) => value,
) {
  vi.stubGlobal('Components', {
    classes: {
      '@mozilla.org/addons/addon-manager-startup;1': {
        getService: () => ({ registerChrome: () => ({ destruct() {} }) }),
      },
    },
    interfaces: { amIAddonManagerStartup: {} },
    utils: {
      cloneInto,
      waiveXrays: (value: unknown) => value,
      exportFunction: (fn: unknown) => fn,
    },
  });
  vi.stubGlobal('Services', {
    io: { newURI: (uri: string) => uri },
    scriptloader: { loadSubScript: publish },
  });
  return registerNativeUIResources('file:///picker-test/');
}

function nativePicker() {
  const root = document.createElement('div');
  document.body.append(root);
  const dispatch = vi.fn();
  const onError = vi.fn();
  const picker = mountNativeReactView<PickerReactModel, string>({
    surface: 'picker',
    root,
    model,
    dispatch,
    onError,
    isCurrent: () => true,
    loadingText: 'Loading',
    errorText: 'Failed',
  });
  return { root, picker, dispatch, onError };
}

describe('shared picker React presentation', () => {
  it('keeps the batch target readable with no tag matches and blocks inspection during submission', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const target = {
      summary: 'Neo work set · Outside current list: 1',
      names: 'Paper A <notes>',
      workset: true,
    };
    const pending = {
      ...model,
      rows: [],
      target,
      inspectLabel: 'Cancel and inspect',
      sourceDisabled: true,
    };
    const actions: string[] = [];
    view = mountPickerReactView(root, pending, (action) => actions.push(action));
    const input = root.querySelector('input')!;
    const description = document.getElementById(input.getAttribute('aria-describedby')!)!;
    expect(description.textContent).toContain('Paper A <notes>');
    expect(description.textContent).toContain('Outside current list: 1');
    description.querySelector('button')!.click();
    expect(actions).toEqual([]);
    view.update({ ...pending, sourceDisabled: false });
    description.querySelector('button')!.click();
    expect(actions).toEqual(['inspect-workset']);
    view.update(model);
    expect(root.textContent).not.toContain('Paper A');
  });

  it('preserves direct plain and bibliographic rows and the two-pane preview', () => {
    const picker = mount(model);
    const results = picker.getElement('results')!;
    const plain = results.children[0]!;
    const bibliography = results.children[1]!;

    expect(plain.querySelector('.picker-row-text')?.getAttribute('title')).toBe('Plain result');
    expect(plain.getAttribute('data-zv-picker-row')).toBe('1');
    expect(plain.getAttribute('data-zv-picker-index')).toBe('0');
    expect(bibliography.matches('.picker-row.picker-row-bibliographic.boundary[selected]')).toBe(
      true,
    );
    expect(bibliography.getAttribute('aria-selected')).toBe('true');
    expect(results.getAttribute('aria-activedescendant')).toBe(bibliography.id);
    expect(bibliography.querySelector('.picker-item-icon')?.tagName).toBe('IMG');
    expect(bibliography.querySelector('.picker-cell-title-text .picker-match')?.textContent).toBe(
      'Rea',
    );
    expect(bibliography.querySelector('.picker-cell-meta .picker-cell-author')?.textContent).toBe(
      'Ada',
    );
    expect(bibliography.querySelector('.picker-cell-year')?.textContent).toBe('2026');
    expect(bibliography.querySelector('.picker-cell-detail')?.textContent).toBe('Journal article');
    expect(bibliography.querySelector('.picker-cell-citekey')?.textContent).toBe('@ada2026');
    expect(results.hasAttribute('aria-multiselectable')).toBe(false);
    expect(results.querySelector('.picker-check')).toBeNull();
    expect(picker.getElement('preview-title')?.textContent).toBe('Reading notes');
    expect(picker.getElement('preview')?.textContent).toContain('An item preview');

    picker.update({ ...model, panes: 1 });
    expect(picker.getElement('preview')).toBeNull();
    expect(picker.getElement('preview-title')).toBeNull();
    expect(picker.getElement('results')).toBe(results);
  });

  it('retains immutable rows on partial updates and replaces them for a new result set', () => {
    const picker = mount(model);
    const results = picker.getElement('results')!;
    const first = results.children[0]!;
    const second = results.children[1]!;
    picker.update({ ...model, rows: undefined, selected: 0, previewTitle: 'Plain result' });
    expect(results.children[0]).toBe(first);
    expect(results.children[1]).toBe(second);
    expect(first.hasAttribute('selected')).toBe(true);
    expect(second.hasAttribute('selected')).toBe(false);
    expect(results.getAttribute('aria-activedescendant')).toBe(first.id);
    expect(picker.getElement('preview-title')?.textContent).toBe('Plain result');

    const replacement = [{ text: 'Replacement', boundary: false }];
    picker.update({ ...model, rows: replacement, selected: 0 });
    expect(results.children).toHaveLength(1);
    expect(results.children[0]?.textContent).toBe('Replacement');
    picker.update({ ...model, rows: undefined, selected: 0, loading: true });
    expect(results.querySelector('.picker-row')).toBeNull();
    picker.update({ ...model, rows: undefined, selected: 0 });
    expect(results.children[0]?.textContent).toBe('Replacement');
  });

  it('does not render unrelated rows when only the cursor moves', () => {
    const untouchedText = vi.fn(() => 'Third');
    const rows = [
      { text: 'First', boundary: false },
      { text: 'Second', boundary: false },
      {
        get text() {
          return untouchedText();
        },
        boundary: false,
      },
    ];
    const initial = { ...model, rows, selected: 0 };
    const picker = mount(initial);
    const before = untouchedText.mock.calls.length;
    picker.update({ ...initial, rows: undefined, selected: 1 });
    expect(untouchedText).toHaveBeenCalledTimes(before);
    expect(picker.getElement('results')?.children[1]?.hasAttribute('selected')).toBe(true);
  });

  it.each(['react-runtime.js', 'native-ui.js'])(
    'reclaims a %s publication returned after synchronous shutdown',
    async (target) => {
      const runtime = { mount: vi.fn(), dispose: vi.fn() };
      const unregister = registerRenderer((script, owner) => {
        if (script.endsWith(target)) unregister();
        if (script.endsWith('react-runtime.js')) Reflect.set(owner, 'NeoReactRuntime', {});
        else Reflect.set(owner, 'NeoNativeUI', runtime);
      });
      try {
        const { root, picker, onError } = nativePicker();
        await expect(picker.ready).rejects.toThrow();
        expect(root.childElementCount).toBe(0);
        expect(runtime.mount).not.toHaveBeenCalled();
        expect(runtime.dispose).toHaveBeenCalledTimes(target === 'native-ui.js' ? 1 : 0);
        expect(Reflect.get(window, 'NeoReactRuntime')).toBeUndefined();
        expect(Reflect.get(window, 'NeoNativeUI')).toBeUndefined();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    },
  );

  it('rolls back both scripts for all waiting views and permits an explicit new mount', async () => {
    const error = new Error('native script interrupted');
    const runtime = {
      mount: vi.fn(() => ({ dispose: vi.fn(), getElement: () => null, update: vi.fn() })),
      dispose: vi.fn(),
    };
    let attempts = 0;
    const unregister = registerRenderer((script, owner) => {
      if (script.endsWith('react-runtime.js')) Reflect.set(owner, 'NeoReactRuntime', {});
      else {
        Reflect.set(owner, 'NeoNativeUI', runtime);
        if (++attempts === 1) throw error;
      }
    });
    try {
      const first = nativePicker();
      const second = nativePicker();
      await expect(first.picker.ready).rejects.toBe(error);
      await expect(second.picker.ready).rejects.toBe(error);
      expect(first.root.textContent).toBe('Failed');
      expect(second.root.textContent).toBe('Failed');
      expect(runtime.dispose).toHaveBeenCalledOnce();
      expect(Reflect.get(window, 'NeoNativeUI')).toBeUndefined();
      expect(Reflect.get(window, 'NeoReactRuntime')).toBeUndefined();
      const replacement = nativePicker();
      await replacement.picker.ready;
      expect(runtime.mount).toHaveBeenCalledExactlyOnceWith(
        'picker',
        replacement.root,
        model,
        expect.any(Function),
      );
    } finally {
      unregister();
    }
    expect(runtime.dispose).toHaveBeenCalledTimes(2);
  });

  it('accepts only commands from a mounted renderer, including reentry during failed updates', async () => {
    const failure = new Error('renderer failed');
    let send!: (command: string) => void;
    const release = vi.fn(() => send('during unmount'));
    const runtime = {
      mount(_surface: string, _root: HTMLElement, _model: unknown, dispatch: typeof send) {
        send = dispatch;
        send('during mount');
        return {
          dispose: release,
          getElement: () => null,
          update() {
            throw failure;
          },
        };
      },
      dispose: vi.fn(),
    };
    const unregister = registerRenderer((script, owner) => {
      if (script.endsWith('react-runtime.js')) Reflect.set(owner, 'NeoReactRuntime', {});
      else Reflect.set(owner, 'NeoNativeUI', runtime);
    });
    try {
      const { root, picker, onError, dispatch } = nativePicker();
      await picker.ready;
      send('confirmed');
      picker.update({ ...model, selected: 0 });
      send('after failure');
      expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(root.textContent).toBe('Failed');
      expect(dispatch).toHaveBeenCalledExactlyOnceWith('confirmed');
      picker.dispose();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it('clones new result sets across the native boundary and retains rows only in their own view', async () => {
    const clone = vi.fn((value: object) => JSON.parse(JSON.stringify(value)) as object);
    const runtime = {
      mount: (_surface: string, root: HTMLElement, initial: PickerReactModel) =>
        mountPickerReactView(root, initial, () => {}),
      dispose: () => {},
    };
    const unregister = registerRenderer((uri, owner) => {
      const library = uri.endsWith('react-runtime.js');
      Reflect.set(owner, library ? 'NeoReactRuntime' : 'NeoNativeUI', library ? {} : runtime);
    }, clone);
    try {
      const root = document.createElement('div');
      document.body.append(root);
      const native = mountNativeReactView<PickerReactModel, never>({
        surface: 'picker',
        root,
        model,
        dispatch: () => {},
        isCurrent: () => true,
        loadingText: 'Loading',
        errorText: 'Failed',
        onError: (error) => {
          throw error;
        },
      });
      native.update({ ...model, selected: 0 });
      await native.ready;
      expect(root.querySelectorAll('.picker-row')).toHaveLength(2);
      native.update({ ...model, selected: 1 });
      expect(clone.mock.lastCall?.[0]).toMatchObject({ rows: undefined, selected: 1 });
      expect(root.querySelectorAll('.picker-row')).toHaveLength(2);
      const rows = [{ text: 'New result', boundary: false }];
      native.update({ ...model, rows, selected: 0 });
      expect(clone.mock.lastCall?.[0]).toMatchObject({ rows });
      expect(root.querySelector('.picker-row')?.textContent).toBe('New result');
      native.dispose();
      const count = clone.mock.calls.length;
      native.update({ ...model, selected: 1 });
      expect(clone).toHaveBeenCalledTimes(count);

      const replacement = mountNativeReactView<PickerReactModel, never>({
        surface: 'picker',
        root,
        model,
        dispatch: () => {},
        isCurrent: () => true,
        loadingText: 'Loading',
        errorText: 'Failed',
        onError: (error) => {
          throw error;
        },
      });
      await replacement.ready;
      expect(root.querySelectorAll('.picker-row')).toHaveLength(2);
      expect(root.textContent).not.toContain('New result');
      replacement.dispose();
    } finally {
      unregister();
    }
  });

  it('renders structured columns and keeps marked selection separate from the active row', () => {
    const compact: PickerReactModel = {
      ...model,
      panes: 1,
      multiSelect: true,
      marked: [0],
      selected: 1,
      rows: [
        {
          text: 'Project 😀',
          boundary: false,
          icon: 'folder',
          columns: [
            { text: 'Project 😀', role: 'primary', weight: 4, matches: [9] },
            { text: 'Library / Work', role: 'muted', align: 'start', weight: 2 },
            { text: 'ZK123', role: 'mono' },
            { text: '12', role: 'badge', align: 'end' },
          ],
        },
        {
          text: 'Create collection',
          boundary: false,
          icon: 'plus',
          kind: 'action',
          selectable: false,
        },
        { text: 'Another collection', boundary: false },
      ],
    };
    const picker = mount(compact);
    const results = picker.getElement('results')!;
    const collection = results.children[0]!;
    const create = results.children[1]!;
    const unmarked = results.children[2]!;
    const columns = collection.querySelectorAll<HTMLElement>('.picker-column');

    expect(picker.getElement('preview')).toBeNull();
    expect(Array.from(columns, (column) => column?.textContent)).toEqual([
      'Project 😀',
      'Library / Work',
      'ZK123',
      '12',
    ]);
    expect(columns[0]?.title).toBe('Project 😀');
    expect(columns[0]?.dataset.columnRole).toBe('primary');
    expect(columns[0]?.style.flexGrow).toBe('4');
    expect(columns[0]?.querySelector('.picker-match')?.textContent).toBe('😀');
    expect(columns[1]?.dataset.columnRole).toBe('muted');
    expect(columns[2]?.dataset.columnRole).toBe('mono');
    expect(columns[3]?.dataset.columnAlign).toBe('end');
    expect(columns[3]?.querySelector('.picker-column-badge')?.textContent).toBe('12');
    expect(collection.querySelector('svg[data-picker-icon="folder"]')).not.toBeNull();
    expect(create.querySelector('svg[data-picker-icon="plus"]')).not.toBeNull();

    expect(results.getAttribute('aria-multiselectable')).toBe('true');
    expect(results.getAttribute('aria-activedescendant')).toBe(create.id);
    expect(collection.matches('.picker-row[data-row-kind="item"][data-marked="true"]')).toBe(true);
    expect(collection.hasAttribute('selected')).toBe(false);
    expect(collection.getAttribute('aria-selected')).toBe('true');
    expect(collection.querySelector('.picker-check')).not.toBeNull();
    expect(create.matches('.picker-row[data-row-kind="action"][selected]')).toBe(true);
    expect(create.hasAttribute('aria-selected')).toBe(false);
    expect(create.querySelector('.picker-check')).toBeNull();
    expect(unmarked.getAttribute('aria-selected')).toBe('false');
    expect(unmarked.querySelector('.picker-check')).not.toBeNull();

    picker.update({ ...compact, selected: 2, marked: [2], mouseEnabled: false });
    expect(results.getAttribute('aria-activedescendant')).toBe(unmarked.id);
    expect(unmarked.matches('[selected][data-marked="true"]')).toBe(true);
    expect(unmarked.hasAttribute('data-picker-clickable')).toBe(false);
    expect(unmarked.querySelector('.picker-check')).not.toBeNull();
    expect(collection.hasAttribute('data-marked')).toBe(false);
  });
});
