import { strict as assert } from 'node:assert';
import { COMMAND_GROUPS, type ActionId } from '../../src/core/actions';
import {
  BINDING_CONTEXTS,
  type BindingContext,
  type BindingSnapshot,
} from '../../src/core/binding-types';
import { CleanupScope } from '../../src/core/cleanup';
import type { BuiltinModuleScope } from '../../src/core/module-runtime';
import { modulePreferenceKey, type ModuleHostKind } from '../../src/core/module-catalog';
import type { PreferenceReader } from '../../src/core/preferences';
import { resolveBindings } from '../../src/input/bindings';
import type { ResolvedInputDecision } from '../../src/input/engine';
import { guideEntries, isGuidePrefix } from '../../src/input/key-guide';
import { keyGuideTimeout } from '../../src/input/key-guide-config';
import { keyString } from '../../src/input/keys';
import { InputRuntime } from '../../src/input/runtime';
import { MainNavigation } from '../../src/main/navigation';
import { FuzzyPicker } from '../../src/main/picker';
import type { PickerItem } from '../../src/main/picker/model';
import { PickerRuntime } from '../../src/main/picker/runtime';
import type { MainWindowSession } from '../../src/main/session';
import { BUILTIN_MODULES } from '../../src/core/module-catalog';
import { createItemsProvider } from '../../src/modules/library/items-provider';
import { BuiltinModuleRuntime } from '../../src/core/module-runtime';
import { moduleStartupFlags } from '../../src/platform/module-startup';
import type { NativeReactLibrary, NativeUIRuntime } from '../../src/platform/native-ui-contracts';
import { registerNativeUIResources } from '../../src/platform/native-ui';
import type { Measure } from './measure';

const LOG = { debug() {}, diagnostic() {} };
const MAIN = 'main-normal';
const READER = 'reader-normal';
const PERSONAL_BINDINGS = JSON.stringify({
  'main-normal:<Space>f': 'openSearch',
  'main-normal:<Space>fd': 'findNotes',
  'main-normal:R': null,
  'reader-normal:<Space>fd': 'findNotes',
});
const ROOM_BINDINGS = JSON.stringify({
  'main-normal:<Space>fd': 'findNotes',
  'main-normal:<Space>fs': 'mainQuickSearch',
  'reader-normal:<Space>fs': 'openSearch',
});

function mix(accumulator: number, part: number): number {
  return (Math.imul(31, accumulator) + part) >>> 0;
}

function installGlobal(name: string, value: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  return () => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  };
}

type CommandMode = typeof MAIN | typeof READER;
interface InteractionApp {
  bindings(mode: CommandMode): BindingSnapshot;
  dispatch(mode: CommandMode, action: ActionId, count: number): number;
  dispose(): void;
}

function compose(raw: string, extensions: boolean): InteractionApp {
  // A new Zotero app identity reads initial flags, rather than a hot-reload snapshot.
  const restore = installGlobal('Zotero', {});
  const preferences: PreferenceReader = {
    get<T extends boolean | number | string>(key: string, fallback: T): T {
      return (
        key === 'bindings' ? raw : key === modulePreferenceKey('extensions') ? extensions : fallback
      ) as T;
    },
  };
  try {
    const runtime = new BuiltinModuleRuntime(preferences, LOG, moduleStartupFlags(preferences));
    const owner = {};
    const main = runtime.createScope({ kind: 'main', identity: owner, isCurrent: () => true });
    const reader = runtime.createScope({
      kind: 'reader',
      identity: {},
      isCurrent: () => true,
      mainOwner: () => owner,
      mainOpener: () => owner,
    });
    const invokers = new Map<BindingContext, Map<ActionId, (count: number) => boolean>>();
    let handled = 0;
    const scopes: readonly BuiltinModuleScope<ModuleHostKind>[] = [main, reader];
    for (const scope of scopes) {
      for (const module of Object.values(BUILTIN_MODULES)) {
        if (!module.hosts.includes(scope.kind)) continue;
        const lifetime = scope.activate(module.id, (owner) => owner);
        if (!lifetime) continue;
        // Same invocations as production; native action bodies stop at the host boundary.
        for (const context of BINDING_CONTEXTS) {
          for (const { owner, actions } of COMMAND_GROUPS[context]) {
            if (owner?.module !== module.id || owner.host !== scope.kind) continue;
            let contextInvokers = invokers.get(context);
            if (!contextInvokers) invokers.set(context, (contextInvokers = new Map()));
            for (const [action] of actions) {
              const invoke = lifetime.guard((count: number) => {
                handled += action.length + count + 1;
              });
              contextInvokers.set(action, invoke);
            }
          }
        }
      }
    }
    return {
      bindings(mode: typeof MAIN | typeof READER) {
        const source = resolveBindings(preferences.get('bindings', ''));
        return (mode === MAIN ? main : reader).filterBindings(source);
      },
      dispatch(mode: BindingContext, action: ActionId, count: number): number {
        handled = 0;
        const invoke = invokers.get(mode)?.get(action);
        if (invoke) invoke(count);
        else handled = action.length + count; // Surface-owned actions do not use a module invoker.
        return handled;
      },
      dispose() {
        reader.dispose();
        main.dispose();
      },
    };
  } finally {
    restore();
  }
}

function startupProfile(raw: string, plugins: boolean): number {
  const app = compose(raw, plugins);
  try {
    // Exercise each real lazy root. The checksum still counts only the two measured modes.
    const size = (mode: CommandMode) => {
      const bindings = app.bindings(mode);
      assert.ok(bindings.node(mode, [])?.children);
      return bindings.entries.reduce((total, entry) => total + Number(entry.mode === mode), 0);
    };
    return size(MAIN) * 1_000 + size(READER);
  } finally {
    app.dispose();
  }
}

const GESTURES: readonly [CommandMode, readonly string[], readonly string[]][] = [
  [MAIN, ['j', 'j', 'j', 'k'], ['mainNavDown:0', 'mainNavDown:0', 'mainNavDown:0', 'mainNavUp:0']],
  [MAIN, ['3', 'j'], ['mainNavDown:3']],
  [MAIN, ['g', 'g'], ['mainNavFirst:0']],
  [MAIN, [' ', '@guide', 'f', 'f'], ['findAllItems:0']],
  [MAIN, [' ', 'f', 'c'], ['findCollectionItems:0']],
  [MAIN, [' ', 'f', '@timeout'], ['openSearch:0']],
  [MAIN, [' ', 'f', 'Escape'], []],
  [MAIN, ['g', 'j'], ['mainNavDown:0']],
  [MAIN, ['F12'], []],
  [MAIN, [':'], ['openCommandPalette:0']],
  [READER, ['j', 'j', 'k'], ['scrollDown:0', 'scrollDown:0', 'scrollUp:0']],
  [READER, [' ', '@guide', 'f', 'f'], ['findAllItems:0']],
];

function commandBurst(
  app: InteractionApp,
  trace?: { actions: string[]; guides: string[] },
): number {
  let task: (() => void) | undefined;
  const input = new InputRuntime({
    setTimeout(callback) {
      task = callback;
      return 1;
    },
    clearTimeout() {
      task = undefined;
    },
  });
  let checksum = 0;
  for (const [mode, keys] of GESTURES) {
    let guideVisible = false;
    const receive = (decision: ResolvedInputDecision) => {
      guideVisible = false;
      if (decision.kind !== 'execute') return;
      const { action, count } = decision;
      trace?.actions.push(`${action}:${count}`);
      checksum = mix(checksum, app.dispatch(mode, action, count));
    };
    const showGuide = (bindings = app.bindings(mode)) => {
      const entries = guideEntries(bindings, mode, input.keyBuffer, 'en');
      guideVisible = entries.length > 0;
      for (const entry of entries) {
        trace?.guides.push(`${mode}:${input.keyBuffer.join('')}:${entry.key}:${entry.isGroup}`);
        checksum = mix(checksum, entry.key.charCodeAt(0) + entry.label.length);
      }
    };
    for (const key of keys) {
      if (key === '@guide') {
        showGuide();
        continue;
      }
      if (key === '@timeout') {
        task?.();
        task = undefined;
        continue;
      }
      if (key === 'Escape' && input.cancel(mode)) continue;
      const token = keyString({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      });
      if (!token) continue;
      const bindings = app.bindings(mode);
      const decision = input.advance(mode, bindings, token, true);
      if (decision.kind === 'pending') {
        if (isGuidePrefix(bindings, mode, input.keyBuffer) && guideVisible) showGuide(bindings);
        input.schedule(decision, keyGuideTimeout(decision), receive);
      } else if (decision.kind !== 'count') receive(decision);
    }
  }
  return checksum;
}

async function moduleAndCommandLoads(measure: Measure): Promise<void> {
  const enabled = compose(PERSONAL_BINDINGS, true);
  try {
    assert.equal(enabled.bindings(MAIN).bindings['main-normal:<Space>pp'], 'managePlugins');
    assert.equal(enabled.bindings(READER).bindings['reader-normal:<Space>fd'], 'findNotes');
  } finally {
    enabled.dispose();
  }
  const app = compose(PERSONAL_BINDINGS, false);
  try {
    assert.equal(app.bindings(MAIN).bindings['main-normal:<Space>pp'], undefined);
    const trace = { actions: [] as string[], guides: [] as string[] };
    assert.notEqual(commandBurst(app, trace), 0);
    assert.deepEqual(
      trace.actions,
      GESTURES.flatMap(([, , expected]) => expected),
    );
    assert.ok(trace.guides.includes('main-normal: :f:true'));
    assert.ok(trace.guides.includes('main-normal: f:f:false'));
    assert.ok(trace.guides.includes('reader-normal: f:c:false'));
    // End each sample at the second profile so both configurations miss the single-value cache.
    resolveBindings(ROOM_BINDINGS);
    await measure('startup/module-binding-composition', () =>
      mix(startupProfile(PERSONAL_BINDINGS, true), startupProfile(ROOM_BINDINGS, false)),
    );
    // Seed the preference/projection caches once; every measured burst follows the same gesture mix.
    commandBurst(app);
    await measure('commands/match-prefix-guide', () => {
      let checksum = 0;
      for (let i = 0; i < 128; i++) checksum = mix(checksum, commandBurst(app));
      return checksum;
    });
  } finally {
    app.dispose();
  }
}

const LIBRARY_SIZE = 12_000;
const RARE_TITLE = 'Quetzalcóatl benchmarks for sparse retrieval';
const TOPICS = [
  'Graph representation',
  'Sparse retrieval',
  'Protein folding',
  'Memory consolidation',
  'Language acquisition',
  'Document retrieval',
  'Coastal adaptation',
  'Robust control',
];
const APPROACHES = [
  'a multi-site study',
  'evidence from historical data',
  'a comparative benchmark',
  'adaptive learning methods',
  'a longitudinal analysis',
];
const AUTHORS = ['Chen', 'Nguyen', 'Kaur', 'Alvarez', 'Okafor', 'Taylor', 'Silva'];
const TYPING = ['r', 're', 'retr', 'retrieval', 'retrieval', 'quetzalcóatl', '☃☃', ' '];

function sampleLibrary() {
  let childReads = 0;
  const libraryID = 1;
  const children = new Map<number, object>();
  const fallbackKeys = new Map<number, { citationKey: string }>();
  const items = Array.from({ length: LIBRARY_SIZE }, (_, index) => {
    const id = index + 1;
    const lastName = AUTHORS[index % AUTHORS.length]!;
    const creators = [{ lastName }];
    const year = String(1998 + (index % 29));
    const title =
      id === LIBRARY_SIZE
        ? RARE_TITLE
        : `${TOPICS[index % TOPICS.length]}: ${APPROACHES[Math.floor(index / 8) % 5]} (${id})`;
    const key = `${lastName}${year}Study${id}`;
    if (index % 4 === 1) fallbackKeys.set(id, { citationKey: key });
    const attachments: number[] = [];
    const notes: number[] = [];
    const childID = LIBRARY_SIZE + 2 * id;
    if (index % 2 === 0) {
      children.set(childID, { id: childID, attachmentFilename: `${key}.pdf` });
      attachments.push(childID);
    }
    if (index % 5 === 0) {
      children.set(childID + 1, { id: childID + 1, getDisplayTitle: () => 'Reading notes' });
      notes.push(childID + 1);
    }
    const fields: Record<string, string> = { title, year, citationKey: index % 4 === 0 ? key : '' };
    return {
      id,
      isRegularItem: () => true,
      getCreators: () => creators,
      getField: (field: string) => fields[field] ?? '',
      getItemTypeIconName: () => (index % 3 ? 'journalArticle' : 'book'),
      getAttachments() {
        childReads++;
        return attachments;
      },
      getNotes() {
        childReads++;
        return notes;
      },
    };
  });
  const topLevel = [
    ...items,
    ...Array.from({ length: 400 }, (_, id) => ({ id: -(id + 1), isRegularItem: () => false })),
  ];
  return {
    childReads: () => childReads,
    Libraries: { userLibraryID: libraryID },
    Items: {
      async getAll(id: number, top: boolean, deleted: boolean) {
        if (id !== libraryID || !top || deleted)
          throw new Error('Expected top-level library items');
        return topLevel;
      },
      get: (id: number) => children.get(id) ?? false,
    },
    ItemTypes: { getImageSrc: (type: string) => `chrome://zotero/skin/item-type/${type}.svg` },
    BetterBibTeX: { KeyManager: { get: (id: number) => fallbackKeys.get(id) } },
  };
}

function selectedChecksum(items: readonly PickerItem[], selected: number): number {
  const id = items[selected]?.id;
  if (typeof id === 'string') throw new Error('Literature rows must use numeric item IDs');
  return mix(items.length, id ?? 0);
}

async function pickerLoads(measure: Measure): Promise<void> {
  // Only Node/Zotero/Gecko boundaries are simulated. The browser-targeted JSX renders to this DOM.
  const { JSDOM } = require('jsdom') as {
    JSDOM: new (html: string) => { window: Window & typeof globalThis };
  };
  const { window } = new JSDOM('<!doctype html><html><body></body></html>');
  window.HTMLElement.prototype.scrollIntoView = () => {}; // JSDOM has no layout.
  const restore = new CleanupScope();
  const session = {
    picker: new PickerRuntime(),
    activePanel: 'items',
    cleanup: new CleanupScope(),
    theme: { add: () => () => {} },
  } as unknown as MainWindowSession;
  const picker = new FuzzyPicker(
    LOG,
    new MainNavigation(LOG, () => {}),
    undefined,
    undefined,
    () => true,
  );
  try {
    restore.add(installGlobal('window', window));
    restore.add(installGlobal('document', window.document));
    const host = sampleLibrary();
    restore.add(installGlobal('Zotero', host));
    restore.add(installGlobal('NeoReactRuntime', undefined));
    restore.add(installGlobal('NeoNativeUI', undefined));
    // Import only after the document exists: the vendored renderer probes the DOM at module load.
    await import('../../src/ui/react/library');
    await import('../../src/ui/react/index');
    const library = globalThis.NeoReactRuntime;
    const ui = globalThis.NeoNativeUI;
    assert.ok(library && ui);
    restore.add(
      installGlobal('Services', {
        focus: { focusedWindow: null },
        io: { newURI: (uri: string) => uri },
        scriptloader: {
          loadSubScript(
            uri: string,
            owner: Window & { NeoReactRuntime?: NativeReactLibrary; NeoNativeUI?: NativeUIRuntime },
          ) {
            if (uri.endsWith('/react-runtime.js')) owner.NeoReactRuntime = library;
            else if (uri.endsWith('/native-ui.js')) owner.NeoNativeUI = ui;
            else throw new Error(`Unexpected native UI script: ${uri}`);
          },
        },
      }),
    );
    restore.add(
      installGlobal('Components', {
        classes: {
          '@mozilla.org/addons/addon-manager-startup;1': {
            getService: () => ({ registerChrome: () => ({ destruct() {} }) }),
          },
        },
        interfaces: { amIAddonManagerStartup: {} },
        utils: {
          waiveXrays: (value: unknown) => value,
          cloneInto: (value: unknown) => value,
          exportFunction: (value: unknown) => value,
        },
      }),
    );
    restore.add(registerNativeUIResources('file:///neo-performance/'));
    const provider = createItemsProvider(window, 'all');
    {
      const sample = await provider.load();
      assert.equal(sample.length, LIBRARY_SIZE);
      assert.equal(sample[0]?.author, 'Chen');
      assert.equal(sample[1]?.citekey, 'Nguyen1999Study2');
      assert.equal(provider.preview(sample[0]!).sections?.[0]?.names[0], 'Chen1998Study1.pdf');
      assert.equal(sample.at(-1)?.title, RARE_TITLE);
    }
    const initialChildReads = host.childReads();
    const candidates = await provider.load();
    assert.equal(host.childReads(), initialChildReads, 'loading results must not read child lists');
    for (const item of candidates.slice(0, 5)) provider.preview(item);
    assert.equal(
      host.childReads() - initialChildReads,
      10,
      'one attachment and note list per preview',
    );
    console.error(
      `library/open-and-preview-five child reads: ${host.childReads() - initialChildReads}`,
    );
    await measure('library/provider-metadata-12000', async () => {
      const rows = await provider.load();
      return mix(selectedChecksum(rows, rows.length - 1), rows[1]?.search.length ?? 0);
    });

    await picker.open(window, session, 'all', { source: provider });
    const { input, results, view } = session.picker;
    assert.ok(input && results && view);
    const preview = view.getElement('preview-title');
    assert.ok(preview);
    assert.equal(results.children.length, 100);
    input.focus();
    const enter = (query: string): void => {
      input.value = query;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    enter('quetzalcóatl');
    assert.equal(session.picker.filtered.length, 1);
    assert.equal(preview.textContent, RARE_TITLE);
    assert.equal(results.querySelector('.picker-match')?.textContent, 'Quetzalcóatl');
    enter('☃☃');
    assert.equal(session.picker.filtered.length, 0);
    enter(' ');
    assert.equal(session.picker.filtered[0]?.id, 1);

    const current = () => selectedChecksum(session.picker.filtered, session.picker.selected);
    await measure('library/typing-12000', () => {
      let checksum = 0;
      for (const query of TYPING) {
        enter(query);
        checksum = mix(checksum, current());
      }
      return checksum;
    });

    enter('retrieval');
    assert.equal(session.picker.filtered.length, 100);
    const selection = session.picker.selected;
    await measure('library/duplicate-input-12000', () => {
      enter('retrieval');
      return current();
    });
    const onKey = (event: KeyboardEvent) => picker.onKeyDown(event, window, session);
    window.addEventListener('keydown', onKey, true);
    restore.add(() => window.removeEventListener('keydown', onKey, true));
    const keyDown = (key: string, repeat: boolean): void => {
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }),
      );
    };
    keyDown('ArrowDown', false);
    assert.equal(session.picker.selected, selection + 1);
    assert.equal(preview.textContent, session.picker.filtered[selection + 1]?.title);
    keyDown('ArrowUp', false);
    assert.equal(session.picker.selected, selection);
    await measure('picker/keyboard-preview-100', () => {
      let checksum = 0;
      for (const key of ['ArrowDown', 'ArrowUp']) {
        for (let i = 0; i < 4; i++) {
          keyDown(key, i > 0);
          checksum = mix(checksum, mix(current(), preview.textContent?.length ?? 0));
        }
      }
      return checksum;
    });
  } finally {
    try {
      session.cleanup.dispose();
    } finally {
      try {
        restore.dispose();
      } finally {
        window.close();
      }
    }
  }
}

export async function interactions(measure: Measure): Promise<void> {
  await moduleAndCommandLoads(measure);
  await pickerLoads(measure);
}
