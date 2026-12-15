// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelectionPanelReactModel } from '../../src/modules/worksets/react-model';
import { mountSelectionPanelReactView } from '../../src/ui/react/surfaces/selection-panel';

const model: SelectionPanelReactModel = {
  language: 'en',
  entries: [
    { title: 'Visible paper', state: 'visible', libraryID: 7, itemID: 101 },
    { title: 'Hidden paper', state: 'hidden', libraryID: 7, itemID: 102 },
    { title: '(untitled)', state: 'unavailable', libraryID: 7, itemID: 103 },
  ],
  selected: 0,
  footer: 'Shortcuts',
};

afterEach(() => document.body.replaceChildren());

describe('Selection Panel React presentation', () => {
  it('shows compact rows, exceptional state and actionable controls', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const dispatch = vi.fn();
    const view = mountSelectionPanelReactView(root, model, dispatch);
    const rows = root.querySelectorAll<HTMLButtonElement>('.selection-row');
    expect(rows[0].textContent).toBe('Visible paper');
    expect(rows[0].tabIndex).toBe(0);
    expect(rows[1].tabIndex).toBe(-1);
    expect(rows[1].textContent).toContain('Hidden');
    expect(rows[2].textContent).toContain('Unavailable');
    expect(root.textContent).not.toContain('Library 7');
    expect(root.textContent).not.toContain('Item 101');
    expect(root.textContent?.match(/Visible paper/g)).toHaveLength(1);
    expect(root.textContent).not.toContain('Tags and collections use');

    rows[1].click();
    expect(dispatch).toHaveBeenCalledWith({ select: 1 });
    view.update({ ...model, selected: 1 });
    expect(rows[0].tabIndex).toBe(-1);
    expect(rows[1].tabIndex).toBe(0);
    expect(root.textContent).toContain('may change the current collection');
    const buttons = root.querySelectorAll<HTMLButtonElement>('header button');
    const actions = [
      ['Reveal', 'reveal'],
      ['Remove from set', 'remove'],
      ['Refresh', 'refresh'],
      ['Clear work set', 'clear'],
      ['Close', 'close'],
    ] as const;
    for (let i = 0; i < actions.length; i++) {
      const [label, command] = actions[i]!;
      const button = buttons[i]!;
      expect(button.textContent).toBe(label);
      expect(button.tabIndex).toBe(0);
      button.click();
      expect(dispatch).toHaveBeenLastCalledWith(command);
    }

    view.update({ ...model, selected: 2 });
    expect(root.textContent).toContain('Remove it from the work set or refresh');
    expect(buttons[0].disabled).toBe(true);
    view.update({ ...model, entries: [] });
    expect(root.textContent).toContain('The work set is empty');
    expect(root.textContent).toContain('select items in the library');
    expect(buttons[1].disabled).toBe(true);
    view.dispose();
  });
});
