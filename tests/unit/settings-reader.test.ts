// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { PreferenceStore } from '../../src/core/preference-store';
import {
  READER_DEFAULT_HIGHLIGHT_COLOR_PREFERENCE_KEY as COLOR,
  READER_MARKS_PERSIST_PREFERENCE_KEY as MARKS,
  READER_SCROLL_MODE_PREFERENCE_KEY as MODE,
  READER_VISUAL_MODE_ENABLED_PREFERENCE_KEY as VISUAL,
} from '../../src/core/preferences';
import { SettingsReader } from '../../src/main/settings-reader';
import type { SettingsReactModel } from '../../src/main/settings-react-model';
import { mountSettingsReactView } from '../../src/ui/react/surfaces/settings';
import { flushSync } from '../../src/ui/react/runtime';

class Preferences implements PreferenceStore {
  readonly values = new Map<string, boolean | number | string>();
  readonly observers = new Map<string, Set<() => void>>();
  readonly writes: Array<[string, boolean | number | string]> = [];
  failKey: string | null = null;
  failObserveKey: string | null = null;
  has(key: string): boolean {
    return this.values.has(key);
  }
  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: number): number;
  get(key: string, fallback: string): string;
  get(key: string, fallback: boolean | number | string): boolean | number | string {
    return this.values.get(key) ?? fallback;
  }
  set(key: string, value: boolean | number | string): void {
    if (key === this.failKey) throw new Error('Write failed');
    this.values.set(key, value);
    this.writes.push([key, value]);
    for (const listener of this.observers.get(key) ?? []) listener();
  }
  clear(key: string): void {
    this.values.delete(key);
    for (const listener of this.observers.get(key) ?? []) listener();
  }
  observe(key: string, listener: () => void): () => void {
    if (key === this.failObserveKey) throw new Error('Observation failed');
    const group = this.observers.get(key) ?? new Set();
    group.add(listener);
    this.observers.set(key, group);
    return () => group.delete(listener);
  }
}

function mount() {
  const preferences = new Preferences();
  const changed = vi.fn();
  const page = new SettingsReader(preferences, 'en', changed);
  const set = (id: string, value: boolean | string) => page.dispatch({ type: 'value', id, value });
  const field = (id: string) =>
    page
      .model()
      .groups.flatMap(({ fields }) => fields)
      .find((entry) => entry.id === id);
  return { page, preferences, changed, set, field };
}

describe('Reader Settings', () => {
  it('switches models and applies canonical numeric normalization, including dependent maximum speed', () => {
    const { page, preferences, set, field } = mount();
    set('mode', 'step');
    set('scrollStep', '9999');
    expect(preferences.writes).toContainEqual([MODE, 'step']);
    expect(field('scrollStep')).toMatchObject({ value: 500 });
    expect(field('followSpeed')).toBeUndefined();
    set('mode', 'trapezoid');
    expect(field('scrollStep')).toBeUndefined();
    set('initialSpeed', '-20');
    expect(field('initialSpeed')).toMatchObject({ value: 50 });
    set('initialSpeed', '1800');
    set('maxSpeed', '100');
    expect(field('maxSpeed')).toMatchObject({ value: 1800 });
    set('mode', 'step');
    set('scrollStep', '');
    expect(field('scrollStep')).toMatchObject({ value: 60 });
    page.dispose();
  });

  it('rejects delayed edits from controls retired by a change of scrolling mode', () => {
    const { page, preferences, set, field } = mount();
    set('mode', 'trapezoid');
    set('initialSpeed', '500');
    set('stop', true);
    preferences.set(MODE, 'follow');
    preferences.writes.length = 0;
    set('initialSpeed', '900');
    set('stop', false);
    expect(preferences.writes).toEqual([]);
    preferences.set(MODE, 'trapezoid');
    expect(field('initialSpeed')).toMatchObject({ value: 500 });
    expect(field('stop')).toMatchObject({ value: true });
    page.dispose();
  });

  it('writes preferences immediately, reports failures, observes external writes and releases observers', () => {
    const { page, preferences, changed, set, field } = mount();
    set('visual', false);
    set('marks', true);
    set('color', 'purple');
    expect(preferences.writes).toEqual([
      [VISUAL, false],
      [MARKS, true],
      [COLOR, 'purple'],
    ]);
    preferences.failKey = MODE;
    set('mode', 'trapezoid');
    expect(field('mode')).toMatchObject({ value: 'follow' });
    expect(page.model().status?.error).toBe(true);
    preferences.failKey = null;
    preferences.set(MODE, 'step');
    expect(field('mode')).toMatchObject({ value: 'step' });
    expect(page.model().status).toBeUndefined();
    page.dispose();
    changed.mockClear();
    preferences.set(MARKS, false);
    set('marks', true);
    expect(changed).not.toHaveBeenCalled();
    expect([...preferences.observers.values()].every((listeners) => listeners.size === 0)).toBe(
      true,
    );
  });

  it('releases previously installed observers when a later Reader subscription fails', () => {
    const preferences = new Preferences();
    const changed = vi.fn();
    preferences.failObserveKey = COLOR;
    expect(() => new SettingsReader(preferences, 'en', changed)).toThrow('Observation failed');
    preferences.set(VISUAL, false);
    preferences.set(MODE, 'step');
    expect(changed).not.toHaveBeenCalled();
  });

  it('commits the focused number draft once, even after an external preference update', async () => {
    const { page, preferences } = mount();
    const root = document.createElement('div');
    document.body.append(root);
    const model: SettingsReactModel = {
      generation: 1,
      language: 'en',
      title: 'Settings',
      closeLabel: 'Close',
      navigationLabel: 'Settings',
      helpLabel: 'Help',
      transfer: { exportLabel: 'Export JSON', importLabel: 'Import JSON', busy: false, status: '' },
      section: 'Reader',
      sections: [{ id: 'Reader', label: 'Reader' }],
      page: { kind: 'form', model: page.model() },
    };
    const view = mountSettingsReactView(root, model, (command) => {
      if (command.type === 'form') page.dispatch(command.command);
    });
    try {
      const field = root.querySelector<HTMLInputElement>(
        'input[aria-label="Scroll speed (px/s)"]',
      )!;
      flushSync(() => field.focus());
      const preference = 'smoothScroll.followSpeed';
      let generation = model.generation;
      const refresh = () =>
        view.update({
          ...model,
          generation: ++generation,
          page: { kind: 'form', model: page.model() },
        });
      preferences.set(preference, 2600);
      refresh();
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe('2600');
      flushSync(() => field.blur());
      expect(preferences.writes).toEqual([[preference, 2600]]);
      preferences.writes.length = 0;
      flushSync(() => field.focus());
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        field,
        '2501',
      );
      flushSync(() => field.dispatchEvent(new Event('input', { bubbles: true })));
      const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      Object.defineProperty(imeEnter, 'keyCode', { value: 229 });
      field.dispatchEvent(imeEnter);
      expect(document.activeElement).toBe(field);
      expect(preferences.writes).toEqual([]);
      preferences.set(preference, 1850);
      refresh();
      // Include passive effects scheduled by an observer update, not just its initial paint.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(field.value).toBe('2501');
      expect(document.activeElement).toBe(field);
      flushSync(() =>
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
      );
      expect(document.activeElement).not.toBe(field);
      expect(preferences.writes).toEqual([
        [preference, 1850],
        [preference, 2501],
      ]);
      refresh();
      expect(field.value).toBe('2501');

      const step = Array.from(root.querySelectorAll('button')).find(
        (button): button is HTMLButtonElement => button?.textContent === 'Step',
      )!;
      flushSync(() => step.click());
      expect(preferences.get(MODE, '')).toBe('step');
    } finally {
      view.dispose();
      page.dispose();
      root.remove();
    }
  });
});
