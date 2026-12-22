import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { transform } from 'esbuild';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(new URL('../../src/bootstrap.ts', import.meta.url), 'utf8');

async function bootstrap(deferCreation = false) {
  const database = Promise.withResolvers<void>();
  const migration = Promise.withResolvers<void>();
  const creation = Promise.withResolvers<void>();
  const windowAttached = Promise.withResolvers<void>();
  const attached = new Set<object>();
  const refreshed: object[] = [];
  const window = {};
  let active = false;
  const sandbox: Record<string, unknown> = {
    APP_STARTUP: 1,
    Zotero: {
      version: '11.0',
      initializationPromise: database.promise,
      getMainWindows: () => [window],
      debug: () => {},
    },
    Services: {
      dirsvc: { get: () => ({ clone: () => ({ append: () => {} }) }) },
      scriptloader: {
        loadSubScriptWithOptions: (url: string, options: { allowUnsafeURL?: boolean }) => {
          // Gecko 153 rejects loading the XPI's own file: and jar:file: scripts without opt-in.
          if (!url.startsWith('file:') || !options.allowUnsafeURL)
            throw new Error('Gecko rejected the local runtime bundle');
          const controller = {
            init: async () => {
              active = true;
              await migration.promise;
            },
            addToWindow: (window: object) => {
              if (active) {
                attached.add(window);
                windowAttached.resolve();
              }
            },
            syncLibrary: (owner: object) => {
              if (attached.has(owner)) refreshed.push(owner);
            },
            removeFromWindow: (owner: object) => attached.delete(owner),
            shutdown: () => {
              active = false;
              attached.clear();
            },
          };
          sandbox.ZoteroNeo = deferCreation
            ? creation.promise.then(() => controller)
            : Promise.resolve(controller);
        },
      },
    },
    Components: {
      classes: {
        '@mozilla.org/network/file-output-stream;1': {
          createInstance: () => ({ init: () => {}, write: () => {}, close: () => {} }),
        },
      },
      interfaces: { nsIFile: {}, nsIFileOutputStream: {} },
    },
  };
  const source = await transform(SOURCE, { loader: 'ts', format: 'esm' });
  runInNewContext(source.code, sandbox);
  const hostContext = { id: 'neo', version: '0.1.0', rootURI: 'file:///addon/' };
  const startup = (
    sandbox.startup as (context: typeof hostContext, reason: number) => Promise<void>
  )(hostContext, 1);
  return {
    database,
    migration,
    creation,
    attached,
    window,
    windowAttached: windowAttached.promise,
    startup,
    refreshed,
    notify: (name: string) => (sandbox[name] as (event: { window: object }) => void)({ window }),
    shutdown: sandbox.shutdown as () => void,
  };
}

describe('Bootstrap with asynchronous data migration', () => {
  it('ignores late view notifications after retirement and reconciles only the current window', async () => {
    const h = await bootstrap();
    await h.windowAttached;
    h.notify('onLibraryViewUnload');
    h.notify('onLibraryViewLoad');
    h.notify('onMainWindowUnload');
    h.notify('onLibraryViewLoad');
    await Promise.resolve();
    expect(h.refreshed).toEqual([h.window]);
    expect(h.attached.size).toBe(0);
    h.notify('onMainWindowLoad');
    h.notify('onLibraryViewUnload');
    h.shutdown();
    h.database.resolve();
    h.migration.resolve();
    await h.startup;
    expect(h.refreshed).toEqual([h.window]);
    expect(h.attached.size).toBe(0);
  });

  it('attaches the early Main window before database readiness without finishing startup before migration', async () => {
    const h = await bootstrap();
    await h.windowAttached;
    expect(h.attached.has(h.window)).toBe(true);
    let ready = false;
    void h.startup.then(() => {
      ready = true;
    });
    h.database.resolve();
    await Promise.resolve();
    expect(ready).toBe(false);
    h.migration.resolve();
    await h.startup;
    expect(ready).toBe(true);
    expect(h.attached.has(h.window)).toBe(true);
  });

  it('does not revive a shut-down controller when its migration finishes late', async () => {
    const h = await bootstrap();
    await h.windowAttached;
    h.database.resolve();
    h.shutdown();
    h.migration.resolve();
    await h.startup;
    expect(h.attached.has(h.window)).toBe(false);
  });

  it('waits for provider discovery before attaching the controller', async () => {
    const h = await bootstrap(true);
    expect(h.attached.has(h.window)).toBe(false);
    h.creation.resolve();
    await h.windowAttached;
    expect(h.attached.has(h.window)).toBe(true);
    h.database.resolve();
    h.migration.resolve();
    await h.startup;
    expect(h.attached.has(h.window)).toBe(true);
  });

  it('does not revive a controller created after shutdown', async () => {
    const h = await bootstrap(true);
    h.shutdown();
    h.creation.resolve();
    h.database.resolve();
    h.migration.resolve();
    await h.startup;
    expect(h.attached.has(h.window)).toBe(false);
  });
});
