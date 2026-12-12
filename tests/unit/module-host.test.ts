import { describe, expect, it, vi } from 'vitest';
import { ModuleHost, type ModuleScope } from '../../src/core/module-host';

function logger() {
  return { debug: vi.fn(), diagnostic: vi.fn() };
}

describe('module contribution lifetimes', () => {
  it('publishes callbacks only when the entire factory has returned', () => {
    const host = new ModuleHost(logger(), () => true);
    const writes: string[] = [];
    const apply = host.activate('tags', (scope) => {
      const invoke = scope.guard((name: string) => writes.push(name));
      expect(invoke('partial')).toBe(false);
      return invoke;
    });
    expect(apply('complete')).toBe(true);
    expect(writes).toEqual(['complete']);
    host.dispose();
  });

  it('keeps one action independent across binding contexts', () => {
    const host = new ModuleHost(logger(), () => true);
    const selected = { main: '', reader: '' };
    const { main, reader } = host.activate('library', (scope) => ({
      main: scope.guard((query: string) => {
        selected.main = query;
      }),
      reader: scope.guard((query: string) => {
        selected.reader = query;
      }),
    }));
    main('library query');
    reader('PDF query');
    expect(selected).toEqual({ main: 'library query', reader: 'PDF query' });
  });

  it('cannot orphan a live contribution by attaching its module twice or after disposal', () => {
    const host = new ModuleHost(logger(), () => true);
    const lease = new Set(['observer']);
    const attach = () =>
      host.activate('tags', (scope) => {
        scope.add(() => lease.delete('observer'));
        return scope.guard((_name: string) => {});
      });
    const invoke = attach();
    expect(attach).toThrow();
    expect(invoke('active')).toBe(true);
    host.dispose();
    expect(lease.size).toBe(0);
    expect(invoke('late')).toBe(false);
    expect(attach).toThrow();
  });

  it('rolls back failed activation and fences its callbacks after the same ID is reused', () => {
    const host = new ModuleHost(logger(), () => true);
    const original = new Error('activation failed');
    let stale!: (value: string) => boolean;
    let oldScope!: ModuleScope;
    const selection = { value: '' };
    const resources = new Set(['old overlay']);
    expect(() =>
      host.activate('tags', (scope) => {
        oldScope = scope;
        scope.add(() => resources.delete('old overlay'));
        stale = scope.guard((value: string) => {
          selection.value = value;
        });
        throw original;
      }),
    ).toThrow(original);
    const active = host.activate('tags', (scope) =>
      scope.guard((value: string) => {
        selection.value = value;
      }),
    );
    expect(resources.size).toBe(0);
    expect(stale('stale target')).toBe(false);
    expect(active('current target')).toBe(true);
    expect(selection.value).toBe('current target');
    expect(() => oldScope.guard(() => undefined)).toThrow();
  });

  it('does not roll back a replacement if a retired factory throws on its way out', () => {
    const host = new ModuleHost(logger(), () => true);
    const writes: string[] = [];
    let invoke!: (name: string) => boolean;
    const close = vi.fn();
    expect(() =>
      host.activate('tags', () => {
        host.release('tags');
        invoke = host.activate('tags', (scope) => {
          scope.add(close);
          return scope.guard((name: string) => writes.push(name));
        });
        throw new Error('old activation');
      }),
    ).toThrow('old activation');
    expect(invoke('kept')).toBe(true);
    expect(writes).toEqual(['kept']);
    host.dispose();
    expect(close).toHaveBeenCalledOnce();
    expect(invoke('late')).toBe(false);
  });

  it('rejects a retired family after partial rollback and reattachment under the same ID', () => {
    const host = new ModuleHost(logger(), () => true);
    const writes: string[] = [];
    const attach = () =>
      host.activate('reader-selection', (scope) =>
        scope.guard((action: 'enterVisual' | 'copySelection', value: string) =>
          writes.push(`${action}:${value}`),
        ),
      );
    const previous = attach();
    previous('enterVisual', 'first');
    host.release('reader-selection');
    const live = attach();
    expect(previous('copySelection', 'retired')).toBe(false);
    live('copySelection', 'current');
    host.dispose();
    expect(live('enterVisual', 'late')).toBe(false);
    expect(writes).toEqual(['enterVisual:first', 'copySelection:current']);
  });

  it('preserves the activation error while releasing every partially acquired resource', () => {
    const log = logger();
    const host = new ModuleHost(log, () => true);
    const original = new Error('cannot attach');
    const releaseError = new Error('cannot restore patch');
    const resources = new Set(['listener', 'overlay']);
    expect(() =>
      host.activate('library', (scope) => {
        scope.add(() => resources.delete('listener'));
        scope.add(() => {
          throw releaseError;
        });
        scope.add(() => resources.delete('overlay'));
        throw original;
      }),
    ).toThrow(original);
    expect(resources.size).toBe(0);
    expect(log.diagnostic.mock.calls.flat().join('\n')).toContain('cannot restore patch');
  });

  it('retires all modules before cleanup re-enters another module and still finishes releases', () => {
    const host = new ModuleHost(logger(), () => true);
    let invokeOther!: (value: string) => boolean;
    const state = { filter: 'original' };
    const resources = new Set(['first', 'second']);
    const original = new Error('cleanup failed');
    host.activate('library', (scope) => {
      scope.add(() => resources.delete('first'));
      scope.add(() => {
        invokeOther('retired write');
        throw original;
      });
    });
    host.activate('tags', (scope) => {
      scope.add(() => resources.delete('second'));
      invokeOther = scope.guard((value: string) => {
        state.filter = value;
      });
    });
    expect(() => host.dispose()).toThrow(original);
    expect(state.filter).toBe('original');
    expect(resources.size).toBe(0);
    expect(invokeOther('later write')).toBe(false);
    host.dispose();
  });

  it('keeps identical contributions isolated between physical host lifetimes', () => {
    let firstCurrent = true;
    const first = new ModuleHost(logger(), () => firstCurrent);
    const second = new ModuleHost(logger(), () => true);
    const values = { first: '', second: '' };
    const setFirst = first.activate('tags', (scope) =>
      scope.guard((value: string) => {
        values.first = value;
      }),
    );
    const setSecond = second.activate('tags', (scope) =>
      scope.guard((value: string) => {
        values.second = value;
      }),
    );
    firstCurrent = false;
    expect(setFirst('closed window')).toBe(false);
    first.dispose();
    expect(setSecond('live window')).toBe(true);
    expect(values).toEqual({ first: '', second: 'live window' });
  });

  it('rejects an invocation retired by the native owner check itself', () => {
    let retire = false;
    const host = new ModuleHost(logger(), () => {
      if (retire) host.release('tags');
      return true;
    });
    const writes: string[] = [];
    const add = host.activate('tags', (scope) => scope.guard((tag: string) => writes.push(tag)));
    add('live');
    retire = true;
    expect(add('old')).toBe(false);
    expect(writes).toEqual(['live']);
  });

  it('releases acquisitions once, including resources acquired after retirement', () => {
    const host = new ModuleHost(logger(), () => true);
    const resources = new Set(['owned']);
    let scope!: ModuleScope;
    let releases = 0;
    const release = host.activate('tags', (attached) => {
      scope = attached;
      return attached.add(() => {
        releases += 1;
        resources.delete('owned');
      });
    });
    release();
    host.dispose();
    release();
    resources.add('late');
    scope.add(() => resources.delete('late'));
    expect(resources.size).toBe(0);
    expect(releases).toBe(1);
  });
});
