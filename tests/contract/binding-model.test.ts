import { strict as assert } from 'node:assert';
import { it } from 'vitest';
import type { ActionId } from '../../src/core/actions';
import {
  BINDING_CONTEXTS,
  type BindingContext,
  type BindingEntry,
  type BindingKey,
  type BindingSnapshot,
  type KeyToken,
} from '../../src/core/binding-types';
import type { ModuleFlags, ModuleHostKind } from '../../src/core/module-catalog';
import type { BuiltinModuleScope } from '../../src/core/module-runtime';
import { ACTION_LABELS } from '../../src/input/action-labels';
import {
  DEFAULT_BINDINGS,
  DEFAULT_BINDING_SNAPSHOT,
  bindingsForMode,
  compileBindings,
  migrateBindingOverrides,
  resolveBindings,
} from '../../src/input/bindings';
import {
  advanceInput,
  resolveInputTimeout,
  type InputDecision,
  type InputState,
} from '../../src/input/engine';
import { guideEntries, isGuidePrefix } from '../../src/input/key-guide';
import { keyGuideTimeout } from '../../src/input/key-guide-config';
import { serializeBindingTokens } from '../../src/input/key-sequence';
import { keyString } from '../../src/input/keys';
import { BUILTIN_MODULES } from '../../src/modules';
import { createBuiltinModuleRuntime } from '../../src/modules/runtime';

const current = {
  'main-normal:<Space>f': 'openSearch',
  'main-normal:<Space>fd': 'findNotes',
  'main-normal:<Space>ff': null,
  'main-normal:<F2>gg': 'managePlugins',
  'main-normal:0': 'mainNavLast',
  'main-select:<Space>xy': 'mainSelectFinish',
  'reader-normal:<F3>l': 'followLink',
  'picker-list:3': 'uiNext',
} as const;

const legacy = {
  'main: ff': null,
  'main:ctrl+o': 'historyForward',
  'normal:ctrl++g': 'nextPage',
  'visual:l': null,
};
const migrated = {
  'main-normal:<Space>ff': null,
  'main-normal:<C-o>': 'navigateForward',
  'reader-normal:<C-+>g': 'nextPage',
  'reader-select:l': null,
  'reader-select:L': null,
} as const;

type Overrides = Partial<Record<BindingKey, ActionId | null>>;

function expectedBindings(overrides: Overrides): BindingSnapshot {
  const map: Record<string, ActionId> = { ...DEFAULT_BINDINGS };
  for (const [key, action] of Object.entries(overrides)) {
    if (action === null) delete map[key];
    else if (action !== undefined) map[key] = action;
  }
  return compileBindings(map);
}

function activate(scope: BuiltinModuleScope<ModuleHostKind>): void {
  for (const module of Object.values(BUILTIN_MODULES)) {
    if (!module.hosts.includes(scope.kind)) continue;
    scope.activate(module.id, () =>
      scope.host.activate(module.id, (lifetime) => {
        for (const { host, context, actions } of module.contributions) {
          if (host !== scope.kind) continue;
          for (const action of actions) lifetime.bind(context, action, () => {});
        }
      }),
    );
  }
}

// The oracle scans effective command rows, without consulting the matcher or guide's prefix index.
function continuations(rows: readonly BindingEntry[], prefix: readonly KeyToken[]) {
  return rows.filter(({ tokens }) => prefix.every((key, index) => key === tokens[index]));
}

function modelStep(
  rows: readonly BindingEntry[],
  state: InputState,
  key: KeyToken,
  allowCount: boolean,
): InputDecision {
  const { mode } = state;
  let { countBuffer } = state;
  if (
    !state.keyBuffer.length &&
    allowCount &&
    '0123456789'.includes(key) &&
    key.length === 1 &&
    (key !== '0' || countBuffer)
  ) {
    return { kind: 'count', state: { ...state, countBuffer: countBuffer + key } };
  }
  let sequence = [...state.keyBuffer, key];
  let candidates = continuations(rows, sequence);
  if (!candidates.length && state.keyBuffer.length) {
    sequence = [key];
    countBuffer = '';
    candidates = continuations(rows, sequence);
  }
  const exact = candidates.find(({ tokens }) => tokens.length === sequence.length);
  if (candidates.some(({ tokens }) => tokens.length > sequence.length)) {
    return {
      kind: 'pending',
      state: { mode, keyBuffer: sequence, countBuffer },
      timeoutMs: exact ? 800 : 1200,
      timeoutAction: exact?.action ?? null,
    };
  }
  const empty = { mode, keyBuffer: [], countBuffer: '' };
  return exact
    ? { kind: 'execute', state: empty, action: exact.action, count: Number(countBuffer) }
    : { kind: 'pass', state: empty };
}

const probes = ['0', '3', 'j', 'F24', 'constructor'].map((key) => {
  const token = keyString({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  assert(token);
  return token;
});

function checkContext(
  label: string,
  mode: BindingContext,
  actual: BindingSnapshot,
  rows: readonly BindingEntry[],
  authored: readonly BindingEntry[],
): void {
  // Include default and current authored paths even when a tombstone or host filter denies them.
  const paths = new Map<string, { prefix: readonly KeyToken[]; keys: Set<KeyToken> }>();
  for (const { tokens } of authored) {
    for (let index = 0; index <= tokens.length; index++) {
      const prefix = tokens.slice(0, index);
      const notation = serializeBindingTokens(prefix);
      let path = paths.get(notation);
      if (!path) paths.set(notation, (path = { prefix, keys: new Set(probes) }));
      if (index < tokens.length) path.keys.add(tokens[index]);
    }
  }
  const allowCount = mode === 'main-normal' || mode === 'main-select' || mode === 'reader-normal';
  for (const [notation, { prefix, keys }] of paths) {
    const location = `${label} ${mode}:${notation}`;
    const children = prefix.length
      ? continuations(rows, prefix).filter(({ tokens }) => tokens.length > prefix.length)
      : [];
    const visible = Array.from(new Set(children.map(({ tokens }) => tokens[prefix.length])))
      .sort((left, right) => left.localeCompare(right))
      .map((key) => {
        const branches = children.filter(({ tokens }) => tokens[prefix.length] === key);
        const isGroup = branches.some(({ tokens }) => tokens.length > prefix.length + 1);
        return { key, isGroup, actionLabel: isGroup ? null : ACTION_LABELS[branches[0].action].en };
      });
    assert.equal(isGuidePrefix(actual, mode, prefix), visible.length !== 0, location);
    assert.deepEqual(
      guideEntries(actual, mode, prefix, 'en').map(({ key, isGroup, label }) => ({
        key,
        isGroup,
        actionLabel: isGroup ? null : label,
      })),
      visible,
      location,
    );
    for (const key of keys) {
      for (const countBuffer of allowCount ? ['', '30'] : ['']) {
        const state = { mode, keyBuffer: prefix, countBuffer };
        const msg = `${location} + ${key} (count ${countBuffer || 'none'})`;
        const expected = modelStep(rows, state, key, allowCount);
        const decision = advanceInput(
          { ...state, bindings: actual, allowCountPrefix: allowCount },
          key,
        );
        assert.deepEqual(decision, expected, msg);
        if (expected.kind !== 'pending' || decision.kind !== 'pending') continue;
        const action = expected.timeoutAction;
        const empty = { mode, keyBuffer: [], countBuffer: '' };
        assert.equal(keyGuideTimeout(decision), action ? 800 : 5000, msg);
        assert.deepEqual(
          resolveInputTimeout(decision),
          action
            ? { kind: 'execute', state: empty, action, count: Number(expected.state.countBuffer) }
            : { kind: 'pass', state: empty },
          msg,
        );
      }
    }
  }
}

it('routes and displays the effective commands of default, current and migrated profiles', () => {
  const profiles = [
    { label: 'defaults', raw: '', overrides: {}, enabled: true },
    { label: 'current', raw: JSON.stringify(current), overrides: current, enabled: true },
    {
      label: 'current without optional modules',
      raw: JSON.stringify(current),
      overrides: current,
      enabled: false,
    },
    {
      label: 'schema 11',
      raw: migrateBindingOverrides(11, JSON.stringify(legacy)),
      overrides: migrated,
      enabled: true,
    },
  ];
  for (const { label, raw, overrides, enabled } of profiles) {
    const flags: ModuleFlags = { extensions: enabled, 'reader-hints': enabled };
    const runtime = createBuiltinModuleRuntime(
      { get: <T extends string | number | boolean>(_key: string, fallback: T): T => fallback },
      { debug() {}, diagnostic() {} },
      flags,
    );
    const owner = {};
    const main = runtime.createScope({ kind: 'main', identity: owner, isCurrent: () => true });
    const reader = runtime.createScope({
      kind: 'reader',
      identity: {},
      isCurrent: () => true,
      mainOwner: () => owner,
      mainOpener: () => owner,
    });
    try {
      activate(main);
      activate(reader);
      const source = resolveBindings(raw);
      const expected = expectedBindings(overrides);
      const fullMain = main.filterBindings(source);
      const fullReader = reader.filterBindings(source);
      assert.equal(
        fullMain.bindings['main-normal:<Space>pp'],
        enabled ? 'managePlugins' : undefined,
      );
      assert.equal(fullReader.bindings['reader-normal:f'], enabled ? 'followLink' : undefined);
      for (const mode of BINDING_CONTEXTS) {
        // A disabled Plugin Manager has no local input/list owner at all.
        if (mode.startsWith('plugins-') && !enabled) continue;
        const readerMode = mode.startsWith('reader-');
        const scope = readerMode ? reader : main;
        const snapshot = readerMode ? fullReader : fullMain;
        const rows = expected.entries.filter(
          (entry) => entry.mode === mode && scope.available(mode, entry.action),
        );
        const paths = [
          ...DEFAULT_BINDING_SNAPSHOT.entries,
          ...expected.entries,
          ...snapshot.entries,
        ].filter((entry) => entry.mode === mode);
        // Main supplies a mode-only snapshot; Reader supplies its effective cross-mode snapshot.
        checkContext(
          label,
          mode,
          readerMode ? snapshot : bindingsForMode(snapshot, mode),
          rows,
          paths,
        );
      }
    } finally {
      reader.dispose();
      main.dispose();
    }
  }
});
