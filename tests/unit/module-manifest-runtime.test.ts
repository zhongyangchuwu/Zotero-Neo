import { describe, expect, it, vi } from 'vitest';
import { createBuiltinModuleRuntime } from '../../src/modules/runtime';
import {
  isOptionalModule,
  modulePreferenceKey,
  OPTIONAL_MODULE_DEFAULTS,
} from '../../src/core/module-catalog';
import type { PreferenceReader } from '../../src/core/preferences';
import { actionContribution, BUILTIN_MODULES } from '../../src/modules';
import { DEFAULT_BINDING_SNAPSHOT } from '../../src/input/bindings';

function setup(initial: Record<string, boolean> = {}) {
  const values = new Map(Object.entries(initial));
  const preferences = {
    get: (key: string, fallback: boolean | number | string) => values.get(key) ?? fallback,
  } as PreferenceReader;
  const logger = { debug: vi.fn(), diagnostic: vi.fn() };
  const applied = Object.freeze({
    'reader-hints': preferences.get(
      modulePreferenceKey('reader-hints'),
      OPTIONAL_MODULE_DEFAULTS['reader-hints'],
    ),
    extensions: preferences.get(
      modulePreferenceKey('extensions'),
      OPTIONAL_MODULE_DEFAULTS.extensions,
    ),
  });
  return { values, runtime: createBuiltinModuleRuntime(preferences, logger, applied) };
}

describe('static module ownership', () => {
  it('looks up the same action in distinct declared contexts', () => {
    const owner = { module: 'library', host: 'main' };
    expect(actionContribution('main-normal', 'mainTrashItems')).toEqual(owner);
    expect(actionContribution('main-select', 'mainTrashItems')).toEqual(owner);
    expect(actionContribution('reader-normal', 'mainTrashItems')).toBeNull();
  });
});

describe('module runtime lifecycle', () => {
  it('does not call disabled optional factories, even after a preference edit', () => {
    const { runtime, values } = setup({ [modulePreferenceKey('extensions')]: false });
    const owner = {};
    const main = runtime.createScope({ kind: 'main', identity: owner, isCurrent: () => true });
    const factory = vi.fn();
    expect(main.activate('extensions', factory)).toBeNull();
    expect(main.state('extensions').status).toBe('disabled');
    expect(main.available('main-normal', 'managePlugins')).toBe(false);
    values.set(modulePreferenceKey('extensions'), true);
    expect(runtime.requested().extensions).toBe(true);
    expect(runtime.applied.extensions).toBe(false);
    expect(main.activate('extensions', factory)).toBeNull();
    expect(main.available('main-normal', 'managePlugins')).toBe(false);
    expect(factory).not.toHaveBeenCalled();
    expect(runtime.inspect(owner).find((state) => state.id === 'extensions')?.pendingRestart).toBe(
      true,
    );
    main.dispose();
  });

  it('reports core modules as applied despite legacy disabled preferences', () => {
    const core = Object.values(BUILTIN_MODULES).filter(({ id }) => !isOptionalModule(id));
    const { runtime } = setup(
      Object.fromEntries(core.map(({ id }) => [`modules.${id}.enabled`, false])),
    );
    const owner = {};
    const main = runtime.createScope({ kind: 'main', identity: owner, isCurrent: () => true });
    expect(main.state('library').status).toBe('pending');
    main.activate('library', () =>
      main.host.activate('library', (scope) => scope.bind('main-normal', 'openSearch', () => {})),
    );
    expect(main.available('main-normal', 'openSearch')).toBe(true);
    for (const state of runtime.inspect(owner).filter(({ id }) => !isOptionalModule(id))) {
      expect(state).toMatchObject({
        applied: true,
        requested: true,
        pendingRestart: false,
        status: state.id === 'library' ? 'enabled' : 'pending',
      });
    }
    main.dispose();
  });

  it('isolates failures, rolls back real host resources and never retries a failed factory', () => {
    const { runtime } = setup();
    const first = runtime.createScope({ kind: 'main', identity: {}, isCurrent: () => true });
    const second = runtime.createScope({ kind: 'main', identity: {}, isCurrent: () => true });
    const cleanup = vi.fn();
    const failed = vi.fn(() =>
      first.host.activate('tags', (scope) => {
        scope.add(cleanup);
        scope.bind('main-normal', 'addTag', () => {});
        throw new Error('broken tags');
      }),
    );
    expect(first.activate('tags', failed)).toBeNull();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(first.host.actionOwner('main-normal', 'addTag')).toBeUndefined();
    expect(first.state('tags').status).toBe('failed');
    expect(first.activate('tags', failed)).toBeNull();
    expect(failed).toHaveBeenCalledOnce();
    expect(
      second.activate('tags', () =>
        second.host.activate('tags', (scope) => scope.bind('main-normal', 'addTag', () => {})),
      ),
    ).not.toBeNull();
    expect(second.available('main-normal', 'addTag')).toBe(true);
    expect(first.available('main-normal', 'addTag')).toBe(false);
    first.dispose();
    expect(second.available('main-normal', 'addTag')).toBe(true);
    second.dispose();
  });

  it('routes exact contexts to the Reader owner or the separate opener for identifier lookup', () => {
    const { runtime } = setup();
    const owner = {};
    const opener = {};
    let receiver: object | null = opener;
    const other = runtime.createScope({ kind: 'main', identity: opener, isCurrent: () => true });
    const reader = runtime.createScope({
      kind: 'reader',
      identity: {},
      isCurrent: () => true,
      mainOwner: () => owner,
      mainOpener: () => receiver,
    });
    other.activate('library', () =>
      other.host.activate('library', (scope) => {
        scope.bind('reader-normal', 'findAllItems', () => {});
        return scope.bind('reader-normal', 'mainAddByIdentifier', () => {});
      }),
    );
    expect(reader.available('reader-normal', 'findAllItems')).toBe(false);
    expect(reader.available('reader-normal', 'mainAddByIdentifier')).toBe(true);
    const projected = () =>
      reader
        .filterBindings(DEFAULT_BINDING_SNAPSHOT)
        .entries.filter(
          ({ mode, action }) => mode === 'reader-normal' && action === 'mainAddByIdentifier',
        );
    expect(projected().length).toBeGreaterThan(0);
    receiver = null;
    expect(projected()).toEqual([]);
    receiver = opener;
    expect(projected().length).toBeGreaterThan(0);
    const main = runtime.createScope({ kind: 'main', identity: owner, isCurrent: () => true });
    main.activate('library', () =>
      main.host.activate('library', (scope) =>
        scope.bind('reader-normal', 'findAllItems', () => {}),
      ),
    );
    expect(reader.available('reader-normal', 'findAllItems')).toBe(true);
    expect(reader.available('reader-normal', 'mainYankCitekey')).toBe(false);
    main.dispose();
    expect(reader.available('reader-normal', 'findAllItems')).toBe(false);
    expect(reader.available('reader-normal', 'mainAddByIdentifier')).toBe(true);
    reader.dispose();
    expect(projected()).toEqual([]);
    expect(reader.available('reader-normal', 'mainAddByIdentifier')).toBe(false);
    other.dispose();
  });
});
