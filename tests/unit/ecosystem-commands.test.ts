import { describe, expect, it, vi } from 'vitest';
import type { KeyToken } from '../../src/core/binding-types';
import type { PreferenceStore } from '../../src/core/preference-store';
import { COMMAND_BINDINGS_PREFERENCE_KEY, LEADER_PREFERENCE_KEY } from '../../src/core/preferences';
import { compileBindings } from '../../src/input/bindings';
import { bindingSequenceTokens } from '../../src/input/key-sequence';
import { createEcosystemCommands } from '../../src/platform/ecosystem-commands';

function owner(): Window {
  return Object.assign(new EventTarget(), {
    closed: false,
    document: { activeElement: null },
    setTimeout,
    clearTimeout,
  }) as unknown as Window;
}

function key(key: string, options: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return Object.assign(new Event('keydown', { cancelable: true }), {
    key,
    ...options,
  }) as KeyboardEvent;
}

function preferences(): PreferenceStore {
  const values = new Map<string, string | number | boolean>();
  const observers = new Map<string, Set<() => void>>();
  return {
    get: <T extends string | number | boolean>(key: string, fallback: T): T =>
      (values.get(key) ?? fallback) as T,
    set: (key, value) => {
      values.set(key, value);
      for (const listener of observers.get(key) ?? []) listener();
    },
    clear: (key) => {
      values.delete(key);
      for (const listener of observers.get(key) ?? []) listener();
    },
    observe: (key, listener) => {
      const group = observers.get(key) ?? new Set<() => void>();
      observers.set(key, group);
      group.add(listener);
      return () => group.delete(listener);
    },
  };
}

const workspace = 'bases.workspace';

function commandsDefinition(run = vi.fn()) {
  return {
    id: 'bases.commands',
    title: 'Bases Commands',
    surfaces: [workspace],
    defaultBinding: '<C-k>',
    run,
  };
}

describe('ecosystem command handover', () => {
  it('rejects invalid command definitions without displacing a working lease', () => {
    const commands = createEcosystemCommands();
    const window = owner();
    const definition = commandsDefinition();
    commands.attachCommandSurface(workspace, window);
    commands.registerCommand(definition);
    expect(() => commands.registerCommand({ ...definition, id: 'unqualified' })).toThrow();
    expect(() => commands.registerCommand({ ...definition, surfaces: [''] })).toThrow();
    expect(() =>
      commands.registerCommand({ ...definition, defaultBinding: '<misspelled>' }),
    ).toThrow();
    expect(commands.dispatchKey(key('k', { ctrlKey: true }), { window, surface: workspace })).toBe(
      true,
    );
    expect(definition.run).toHaveBeenCalledOnce();
    commands.dispose();
  });

  it('claims only opted-in owners, never listens for their keys, and restores the lease on unload', () => {
    const commands = createEcosystemCommands();
    const initial = commandsDefinition();
    const first = owner();
    const second = owner();
    const changes: boolean[] = [];
    commands.onHandoverChange(() => changes.push(commands.isBindingClaimed(initial.id, first)));
    commands.registerCommand(initial);
    const releaseFirst = commands.attachCommandSurface(workspace, first);
    commands.attachCommandSurface(workspace, first);
    expect(commands.isBindingClaimed(initial.id, second)).toBe(false);

    const native = key('k', { ctrlKey: true });
    first.dispatchEvent(native);
    expect(native.defaultPrevented).toBe(false);
    expect(initial.run).not.toHaveBeenCalled();
    const optedIn = key('k', { metaKey: true });
    expect(commands.dispatchKey(optedIn, { window: first, surface: workspace })).toBe(true);
    expect(optedIn.defaultPrevented).toBe(true);
    expect(initial.run).toHaveBeenCalledExactlyOnceWith({
      window: first,
      surface: workspace,
      count: 0,
    });
    expect(
      commands.dispatchKey(key('k', { ctrlKey: true }), { window: second, surface: workspace }),
    ).toBe(false);

    releaseFirst();
    expect(commands.isBindingClaimed(initial.id, first)).toBe(true);
    first.dispatchEvent(new Event('unload'));
    expect(changes.at(-1)).toBe(false);
    expect(commands.isBindingClaimed(initial.id)).toBe(false);
    commands.attachCommandSurface(workspace, second);
    expect(commands.isBindingClaimed(initial.id, second)).toBe(true);
    commands.dispose();
    expect(
      commands.dispatchKey(key('k', { ctrlKey: true }), { window: second, surface: workspace }),
    ).toBe(false);
  });

  it('routes unclaimed tab history only while the workspace explicitly delegates it', () => {
    const window = owner();
    const context = { window, surface: workspace };
    const traverse = vi.fn(() => true);
    const commands = createEcosystemCommands(undefined, undefined, traverse);
    const forward = () => key('i', { ctrlKey: true });
    commands.registerCommand(commandsDefinition());
    expect(commands.dispatchKey(forward(), context)).toBe(false);
    const release = commands.attachCommandSurface(workspace, window);
    expect(commands.dispatchKey(key('k', { ctrlKey: true }), context)).toBe(true);
    expect(commands.dispatchKey(key('i', { ctrlKey: true, isComposing: true }), context)).toBe(
      false,
    );
    expect(traverse).not.toHaveBeenCalled();
    expect(commands.dispatchKey(forward(), context)).toBe(true);
    release();
    expect(commands.dispatchKey(forward(), context)).toBe(false);
    expect(traverse).toHaveBeenCalledOnce();
    commands.dispose();
  });

  it('does not take local edits, native selects, Escape or IME, and never claims an unavailable command', () => {
    const commands = createEcosystemCommands();
    const window = owner();
    const context = { window, surface: workspace };
    const command = commandsDefinition();
    let available = false;
    commands.attachCommandSurface(workspace, window);
    commands.registerCommand({ ...command, isAvailable: () => available });
    commands.registerCommand({
      ...commandsDefinition(),
      id: 'bases.close',
      defaultBinding: '<Esc>',
    });
    expect(commands.isBindingClaimed('bases.close', window)).toBe(false);
    expect(commands.isBindingClaimed(command.id, window)).toBe(false);
    expect(commands.dispatchKey(key('k', { ctrlKey: true }), context)).toBe(false);

    available = true;
    expect(commands.isBindingClaimed(command.id, window)).toBe(true);
    const editable = { localName: 'input' };
    const select = { localName: 'select', closest: () => select };
    for (const element of [editable, select]) {
      Reflect.set(window.document, 'activeElement', element);
      const event = key('k', { ctrlKey: true });
      expect(commands.dispatchKey(event, context)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
    }
    Reflect.set(window.document, 'activeElement', null);
    for (const event of [key('k', { ctrlKey: true, isComposing: true }), key('Escape')]) {
      expect(commands.dispatchKey(event, context)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(command.run).not.toHaveBeenCalled();
    commands.dispose();
  });

  it('releases shadowed and replaced bindings without letting stale palette rows change handlers', () => {
    const commands = createEcosystemCommands();
    const window = owner();
    const context = { window, surface: workspace, count: 0 };
    const first = { ...commandsDefinition(), defaultBinding: 'gg' };
    const second = { ...commandsDefinition(), id: 'refs.open', defaultBinding: 'g' };
    commands.attachCommandSurface(workspace, window);
    commands.registerCommand(first);
    const paletteRow = commands.paletteCommands(context)[0]!;
    const releaseSecond = commands.registerCommand(second);
    expect(commands.isBindingClaimed(first.id, window)).toBe(false);
    expect(commands.isBindingClaimed(second.id, window)).toBe(true);
    expect(commands.dispatchKey(key('g'), context)).toBe(true);
    expect(second.run).toHaveBeenCalledExactlyOnceWith(context);

    releaseSecond();
    const replacement = { ...first, run: vi.fn(), defaultBinding: 'zz' };
    const releaseReplacement = commands.registerCommand(replacement);
    expect(paletteRow.run()).toBe(false);
    expect(commands.dispatchKey(key('g'), context)).toBe(false);
    releaseReplacement();
    expect(commands.dispatchKey(key('g'), context, 3)).toBe(true);
    window.dispatchEvent(new Event('blur'));
    expect(commands.dispatchKey(key('g'), context, 5)).toBe(true);
    expect(first.run).not.toHaveBeenCalled();
    expect(commands.dispatchKey(key('g'), context)).toBe(true);
    expect(first.run).toHaveBeenCalledExactlyOnceWith({ ...context, count: 5 });
    expect(replacement.run).not.toHaveBeenCalled();
    commands.dispose();
  });

  it('uses explicit overrides, including unbinding, before registered defaults and resolves leader changes', () => {
    const prefs = preferences();
    const commands = createEcosystemCommands(prefs);
    const window = owner();
    const context = { window, surface: workspace };
    const first = { ...commandsDefinition(), defaultBinding: '<leader>x' };
    commands.attachCommandSurface(workspace, window);
    commands.registerCommand(first);
    expect(commands.dispatchKey(key(' '), context)).toBe(true);
    prefs.set(LEADER_PREFERENCE_KEY, ';');
    expect(commands.dispatchKey(key('x'), context)).toBe(false);
    expect(commands.dispatchKey(key(';'), context)).toBe(true);
    expect(commands.dispatchKey(key('x'), context)).toBe(true);
    expect(first.run).toHaveBeenCalledOnce();

    const later = { ...commandsDefinition(), id: 'refs.open' };
    commands.registerCommand(later);
    prefs.set(COMMAND_BINDINGS_PREFERENCE_KEY, '{"bases.commands":"<C-k>"}');
    expect(commands.isBindingClaimed(later.id, window)).toBe(false);
    expect(commands.dispatchKey(key('k', { ctrlKey: true }), context)).toBe(true);
    expect(first.run).toHaveBeenCalledTimes(2);
    prefs.set(COMMAND_BINDINGS_PREFERENCE_KEY, '{"bases.commands":null}');
    expect(commands.isBindingClaimed(first.id, window)).toBe(false);
    expect(commands.dispatchKey(key('k', { ctrlKey: true }), context)).toBe(true);
    expect(later.run).toHaveBeenCalledOnce();
    commands.dispose();
  });

  it('does not steal a pending builtin chord and lets sibling chords share a prefix', () => {
    const commands = createEcosystemCommands();
    const window = owner();
    const context = { window, surface: 'main' };
    const bindings = compileBindings({ 'main-normal:gj': 'mainNavDown' });
    let prefix: readonly KeyToken[] = [];
    commands.attachOwnedSurface('main', window, () => ({ bindings, mode: 'main-normal', prefix }));
    const runRoot = vi.fn();
    const runChord = vi.fn();
    commands.registerCommand({
      id: 'refs.root',
      title: 'Open',
      surfaces: ['main'],
      defaultBinding: 'j',
      run: runRoot,
    });
    commands.registerCommand({
      id: 'refs.chord',
      title: 'Find',
      surfaces: ['main'],
      defaultBinding: 'gx',
      run: runChord,
    });
    commands.registerCommand({
      id: 'refs.conflict',
      title: 'Go',
      surfaces: ['main'],
      defaultBinding: 'g',
      run: vi.fn(),
    });
    expect(commands.isBindingClaimed('refs.conflict', window)).toBe(false);
    expect(commands.dispatchKey(key('g'), context)).toBe(false);
    prefix = bindingSequenceTokens('g')!;
    expect(commands.dispatchKey(key('j'), context)).toBe(false);
    expect(runRoot).not.toHaveBeenCalled();
    expect(commands.dispatchKey(key('x'), context)).toBe(true);
    expect(runChord).toHaveBeenCalledOnce();
    commands.dispose();
  });

  it('keeps a previously unbound Bases default unbound after installing the provider', () => {
    const prefs = preferences();
    const commands = createEcosystemCommands(prefs);
    const window = owner();
    const context = { window, surface: 'main', count: 0 };
    const bindings = compileBindings({ 'main-normal:<Space>oi': 'openTutor' });
    commands.attachOwnedSurface('main', window, () => ({ bindings, mode: 'main-normal' }));
    commands.registerCommand({
      id: 'bases.open',
      title: 'Open Zotero Bases',
      surfaces: ['main'],
      defaultBinding: '<leader>ob',
      run: vi.fn(),
    });
    expect(commands.isBindingClaimed('bases.open', window)).toBe(false);
    expect(commands.paletteCommands(context)[0]?.binding).toBeNull();
    prefs.set(COMMAND_BINDINGS_PREFERENCE_KEY, '{"bases.open":"<leader>ob"}');
    expect(commands.isBindingClaimed('bases.open', window)).toBe(true);
    commands.dispose();
  });
});
