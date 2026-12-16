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

  it('leaves discovery to the disclosure and offers retry only after a failed read', () => {
    const root = document.createElement('section');
    document.body.append(root);
    const dispatch = vi.fn();
    const model: ReaderSidebarViewModel = {
      kind: 'captions',
      label: '图表目录',
      retryLabel: null,
      status: '',
      open: false,
      groups: [],
    };
    const view = mountReaderSidebarReactView(root, model, dispatch);
    const disclosure = root.querySelector('summary')!;
    expect(disclosure.textContent).toContain('图表目录');
    disclosure.click();
    expect(dispatch).not.toHaveBeenCalled();
    expect(root.querySelector('button')).toBeNull();
    view.update({ ...model, open: true, status: '正在生成图表目录…' });
    expect(root.querySelector('button')).toBeNull();
    expect(root.querySelector('[role=status]')?.textContent).toBe('正在生成图表目录…');
    view.update({ ...model, open: true, status: '暂时无法读取图表。', retryLabel: '重试' });
    const retry = root.querySelector('button')!;
    expect(retry.textContent).toBe('重试');
    retry.click();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'scan-captions' });
    view.dispose();
  });

  it('renders caption entries with their original indexes and preserves open groups', () => {
    const root = document.createElement('section');
    document.body.append(root);
    const dispatch = vi.fn();
    const model: ReaderSidebarViewModel = {
      kind: 'captions',
      label: 'Captions',
      retryLabel: null,
      status: '',
      open: true,
      groups: [
        {
          kind: 'figure',
          label: 'Figures',
          open: true,
          entries: [
            { index: 3, title: 'Figure 4: A long caption that might overflow', page: 'Page iv' },
          ],
        },
      ],
    };
    const view = mountReaderSidebarReactView(root, model, dispatch);
    const group = root.querySelector<HTMLDetailsElement>('[data-zv-caption-kind="figure"]')!;
    expect(group.querySelector('summary')?.textContent).toContain('Figures');
    const button = root.querySelector<HTMLButtonElement>('[data-zv-caption]')!;
    button.focus();
    expect(button.textContent).toContain('Figure 4: A long caption that might overflow');
    expect(button.textContent).toContain('Page iv');
    expect(button.title).toBe('Figure 4: A long caption that might overflow · Page iv');
    view.update({
      ...model,
      label: 'Updated',
      status: 'Detection failed; bookmarks are still available.',
    });
    expect(group.open).toBe(true);
    expect(document.activeElement).toBe(button);
    button.click();
    expect(dispatch).toHaveBeenCalledWith({ type: 'caption', index: 3 });
    view.dispose();
  });
});
