// @vitest-environment jsdom
import type { Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveBindings } from '../../src/input/bindings';
import { contextLabel, shortcutCatalog } from '../../src/input/shortcut-catalog';
import type {
  KeybindingsPageCommand,
  KeybindingsPageModel,
} from '../../src/main/settings-keybindings-model';
import { createRoot, flushSync, React } from '../../src/ui/react/runtime';
import { KeybindingsPage } from '../../src/ui/react/surfaces/settings-keybindings';

const entry = {
  context: 'main-normal',
  action: 'mainNavDown',
  group: 'navigation',
  label: 'Next item',
  keys: ['j'],
  defaultKeys: ['j'],
  source: 'default',
} as const;
const model: KeybindingsPageModel = {
  labels: {},
  contexts: [{ value: entry.context, label: 'Library · Normal' }],
  groups: [{ value: entry.group, label: 'Navigation' }],
  catalog: [entry],
  native: [],
  unavailable: [],
  edit: null,
  notice: null,
  leader: { value: '<Space>', error: '' },
  guide: { enabled: true, delayMs: 300, fontSizePx: 14, error: '' },
};
const draft = {
  action: entry.action,
  context: entry.context,
  previous: null,
  tokens: [],
  canSave: false,
  exact: undefined,
  error: '',
  warning: '',
} satisfies NonNullable<KeybindingsPageModel['edit']>;

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const view = (root = createRoot(host));
  const dispatch = vi.fn<(command: KeybindingsPageCommand) => void>();
  const render = (edit: KeybindingsPageModel['edit']) =>
    flushSync(() =>
      view.render(React.createElement(KeybindingsPage, { model: { ...model, edit }, dispatch })),
    );
  render(null);
  host.querySelector<HTMLDetailsElement>('details.kb-action')!.open = true;
  render(draft);
  const target = host.querySelector<HTMLDivElement>('.kb-recorder-target')!;
  const button = (label: string) =>
    Array.from(host.querySelectorAll('button')).find(
      (node): node is HTMLButtonElement =>
        node instanceof HTMLButtonElement && node.textContent === label,
    )!;
  return { button, dispatch, render, target };
}

function keydown(target: HTMLElement, key: string, options?: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

const marker = 'data-neo-ui-record-next';

it('finds Reader intents and shows current keys within the chosen context', () => {
  const language = 'zh-CN';
  const contexts = ['reader-normal', 'reader-outline', 'main-normal'] as const;
  const catalog = shortcutCatalog(
    resolveBindings(
      JSON.stringify({
        'reader-normal:]f': null,
        'reader-normal:zx': 'nextFigure',
        'reader-normal:]t': null,
      }),
    ),
    language,
  );
  const host = document.createElement('div');
  document.body.append(host);
  const view = (root = createRoot(host));
  flushSync(() =>
    view.render(
      React.createElement(KeybindingsPage, {
        model: {
          ...model,
          groups: [{ value: 'reader', label: '阅读器' }],
          contexts: contexts.map((value) => ({ value, label: contextLabel(value, language) })),
          catalog: catalog.filter((entry) => contexts.some((value) => value === entry.context)),
        },
        dispatch: vi.fn(),
      }),
    ),
  );
  const input = host.querySelector<HTMLInputElement>('input[type=search]')!;
  const context = host.querySelector<HTMLSelectElement>('select[aria-label="All contexts"]')!;
  const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  const search = (query: string) => {
    setInputValue.call(input, query);
    flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })));
  };
  const selectContext = (value: (typeof contexts)[number]) => {
    context.value = value;
    flushSync(() => context.dispatchEvent(new Event('change', { bubbles: true })));
  };
  const actionRow = (id: string) =>
    Array.from(host.querySelectorAll('details.kb-action')).find(
      (row): row is HTMLDetailsElement =>
        row instanceof HTMLDetailsElement && row.querySelector('summary code')?.textContent === id,
    );

  selectContext('reader-normal');
  search('下一张图');
  expect(actionRow('nextFigure')?.querySelector('.kb-row kbd')?.textContent).toBe('zx');
  expect(actionRow('nextFigure')?.textContent).not.toContain('下一张图');
  expect(actionRow('prevFigure')).toBeUndefined();

  search('图表');
  expect(actionRow('nextFigure')).toBeDefined();
  expect(actionRow('focusReaderOutline')?.querySelector('.kb-row kbd')?.textContent).toBe(
    '<Space>ro',
  );

  search('下一张表');
  expect(actionRow('nextTable')?.textContent).toContain('No shortcut is assigned in this context.');
  expect(actionRow('nextTable')?.querySelector('.kb-row kbd')).toBeNull();
  search('Previous table');
  expect(actionRow('nextTable')).toBeUndefined();
  expect(actionRow('prevTable')?.querySelector('.kb-row kbd')?.textContent).toBe('[t');

  search('图表目录');
  selectContext('reader-outline');
  expect(actionRow('focusReaderOutline')?.querySelector('.kb-row kbd')?.textContent).toBe(
    '<Space>ro',
  );
  search('下一张图');
  expect(actionRow('nextFigure')).toBeUndefined();
  search('图表目录');
  selectContext('main-normal');
  expect(actionRow('focusReaderOutline')).toBeUndefined();
});

it('records editor command keys one at a time and retains the focused button across draft updates', () => {
  const { button, dispatch, render, target } = mount();
  const record = button('Record next key');
  expect(document.activeElement).toBe(target);
  record.focus();
  expect(keydown(record, 'Enter').defaultPrevented).toBe(false);
  expect(target.hasAttribute(marker)).toBe(false);
  const tokens: NonNullable<KeybindingsPageModel['edit']>['tokens'][number][] = [];
  const labels: string[] = [];
  for (const [key, token, label] of [
    ['Tab', 'tab', '<Tab>'],
    ['Enter', 'enter', '<Enter>'],
    ['Escape', 'escape', '<Esc>'],
    ['Backspace', 'backspace', '<BS>'],
    [' ', ' ', '<Space>'],
  ] as const) {
    flushSync(() => record.click());
    expect(document.activeElement).toBe(target);
    expect(target.hasAttribute(marker)).toBe(true);
    expect(keydown(target, key).defaultPrevented).toBe(true);
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'record-key', token });
    expect(target.hasAttribute(marker)).toBe(false);
    expect(document.activeElement).toBe(record);
    const command = dispatch.mock.lastCall?.[0];
    if (command?.type === 'record-key') tokens.push(command.token);
    labels.push(label);
    render({ ...draft, canSave: true, tokens: [...tokens] });
    expect(document.activeElement).toBe(record);
    expect(Array.from(target.querySelectorAll('kbd'), (chip) => chip?.textContent)).toEqual(labels);
  }
  expect(dispatch).toHaveBeenCalledTimes(5);
  expect(keydown(record, ' ', { repeat: true }).defaultPrevented).toBe(true);
  expect(target.hasAttribute(marker)).toBe(false);
});

it('leaves navigation unarmed, ignores ineffective keystrokes while armed, and drops the arm on blur or row replacement', () => {
  const { button, dispatch, render, target } = mount();
  const record = button('Record next key');
  const cancel = button('Cancel');
  expect(keydown(target, 'Tab', { shiftKey: true }).defaultPrevented).toBe(false);
  flushSync(() => record.click());
  expect(keydown(target, 'Shift', { shiftKey: true }).defaultPrevented).toBe(false);
  expect(keydown(target, 'MediaPlayPause').defaultPrevented).toBe(false);
  expect(keydown(target, 'a', { isComposing: true }).defaultPrevented).toBe(false);
  const altGraph = new KeyboardEvent('keydown', {
    key: 'a',
    ctrlKey: true,
    altKey: true,
    bubbles: true,
    cancelable: true,
  });
  vi.spyOn(altGraph, 'getModifierState').mockImplementation((key) => key === 'AltGraph');
  flushSync(() => target.dispatchEvent(altGraph));
  expect(altGraph.defaultPrevented).toBe(false);
  expect(keydown(target, 'Tab', { repeat: true }).defaultPrevented).toBe(true);
  expect(keydown(target, 'Escape', { repeat: true }).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(target);
  expect(target.hasAttribute(marker)).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();

  flushSync(() => cancel.focus());
  expect(target.hasAttribute(marker)).toBe(false);
  expect(keydown(cancel, 'Escape').defaultPrevented).toBe(true);
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'cancel-edit' });
  flushSync(() => record.click());
  render({ ...draft, previous: 'j' });
  expect(target.hasAttribute(marker)).toBe(false);
  const replacement = document.activeElement as HTMLElement;
  expect(replacement).not.toBe(target);
  expect(keydown(replacement, 'Backspace', { repeat: true }).defaultPrevented).toBe(true);
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'pop-key' });

  button('Remove last key').click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'pop-key' });
  button('Clear shortcut draft').click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: 'clear-keys' });
});
