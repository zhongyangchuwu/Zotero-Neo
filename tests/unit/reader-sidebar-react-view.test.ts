// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountReaderSidebarReactView } from '../../src/ui/react/surfaces/reader-sidebar';
import type { ReaderSidebarViewModel } from '../../src/modules/reader-navigation/react-model';

afterEach(() => document.body.replaceChildren());

describe('Reader sidebar React surfaces', () => {
  it('retains focused marks and disclosure state during updates, then dispatches deletion', () => {
    const root = document.createElement('section');
    document.body.append(root);
    const dispatch = vi.fn();
    const model: ReaderSidebarViewModel = {
      kind: 'marks',
      label: 'Marks',
      empty: 'Empty',
      open: true,
      entries: [{ char: 'a', label: 'a · 1', deleteLabel: 'Delete a' }],
    };
    const view = mountReaderSidebarReactView(root, model, dispatch);
    const details = root.querySelector('details')!;
    const button = root.querySelector<HTMLButtonElement>('[data-zv-mark]')!;
    button.focus();
    view.update({ ...model, entries: [{ ...model.entries[0]!, label: 'a · 2' }] });
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('a · 2');
    root.querySelector<HTMLButtonElement>('[data-zv-delete-mark]')!.click();
    expect(dispatch).toHaveBeenCalledWith({ type: 'delete-mark', char: 'a' });
    details.open = false;
    view.update({ ...model, open: false });
    expect(details.open).toBe(false);
    view.dispose();
  });

  it('offers a visible, explicit scan without scanning on disclosure or allowing a second scan while loading', () => {
    const root = document.createElement('section');
    document.body.append(root);
    const dispatch = vi.fn();
    const model: ReaderSidebarViewModel = {
      kind: 'captions',
      label: '图表目录',
      cost: '在本机查找',
      scanLabel: '查找本篇图表',
      status: '点击正文可继续使用阅读快捷键。',
      open: false,
      groups: [],
    };
    const view = mountReaderSidebarReactView(root, model, dispatch);
    const disclosure = root.querySelector('summary')!;
    expect(disclosure.textContent).toContain('图表目录');
    disclosure.click();
    expect(dispatch).not.toHaveBeenCalled();
    const scan = root.querySelector('button')!;
    expect(scan.textContent).toContain('查找本篇图表');
    scan.click();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'scan-captions' });
    view.update({ ...model, open: true, status: '正在查找…', scanLabel: null });
    expect(root.querySelector('button')).toBeNull();
    expect(root.querySelector('[role=status]')?.textContent).toBe('正在查找…');
    view.dispose();
  });

  it('renders caption entries with their original indexes and preserves open groups', () => {
    const root = document.createElement('section');
    document.body.append(root);
    const dispatch = vi.fn();
    const model: ReaderSidebarViewModel = {
      kind: 'captions',
      label: 'Captions',
      cost: 'On demand',
      scanLabel: null,
      status: '',
      open: true,
      groups: [
        {
          kind: 'figure',
          label: 'Figures',
          open: true,
          entries: [{ index: 3, label: 'Figure 4', title: 'Figure 4: Example' }],
        },
      ],
    };
    const view = mountReaderSidebarReactView(root, model, dispatch);
    const group = root.querySelector<HTMLDetailsElement>('[data-zv-caption-kind="figure"]')!;
    expect(group.querySelector('summary')?.textContent).toContain('Figures');
    const button = root.querySelector<HTMLButtonElement>('[data-zv-caption]')!;
    button.focus();
    view.update({ ...model, label: 'Updated' });
    expect(group.open).toBe(true);
    expect(document.activeElement).toBe(button);
    button.click();
    expect(dispatch).toHaveBeenCalledWith({ type: 'caption', index: 3 });
    view.dispose();
  });
});
