import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// One plausible production fault at a time. The oracle is the unmodified consumer suite,
// not a snapshot of the implementation. A missing mutation site is an invalid experiment.
const navigation = ['unit/navigation-core', 'contract/state-machines', 'unit/jump-history'];
const worksets = ['unit/selection-store', 'contract/state-machines'];
const comments = ['unit/reader-annotations'];
const probes = [
  [
    'reader/session',
    ['unit/reader-controller'],
    [
      [
        'unowned-page-retry',
        'if (!presentation) return null;',
        'if (!presentation) { perform(); return null; }',
      ],
      [
        'transferred-page-count',
        'reader.itemID === itemID &&\n          canFilterReaderBody(reader)',
        'canFilterReaderBody(reader)',
      ],
    ],
  ],
  [
    'toolkit/reader/navigation',
    ['unit/reader-controller'],
    [
      [
        'retired-page-count',
        'index < Math.abs(direction) && navigation.isCurrent()',
        'index < Math.abs(direction)',
      ],
    ],
  ],
  [
    'core/actions',
    ['unit/shortcut-catalog', 'unit/keymap-freeze', 'unit/module-manifest-runtime'],
    [
      ['unbound-figure', "['nextFigure', ']f']", "['nextFigure']"],
      ['hidden-member-key', "['addToCollection', '<Space>ca']", "['addToCollection']"],
      [
        'no-opener-identifier',
        "main('library', [ADD_IDENTIFIER], true)",
        "main('library', [ADD_IDENTIFIER])",
      ],
    ],
  ],
  [
    'modules/reader-navigation/marks',
    ['unit/reader-marks'],
    [['replay-stale-extra', 'readExtra(item) === next &&', '']],
  ],
  [
    'ui/reader-overlay',
    ['unit/flash', 'unit/reader-hints-module'],
    [['late-overlay', 'if (!attached) removeOverlayNode(node);', '']],
  ],
  [
    'node_modules/@zotero-neo/pdf-figures/src/local-rules/ruled-tables.ts',
    ['unit/local-rule-behavior'],
    [['one-baseline-table', 'cellCount < 2', 'levels.size < 2']],
  ],
  [
    'main/picker/runtime',
    ['unit/fuzzy-picker'],
    [
      [
        'superseded-projection',
        'revision !== this.#projection || !this.isCurrent()',
        '!this.isCurrent()',
      ],
    ],
  ],
  [
    'ui/react/surfaces/settings.tsx',
    ['unit/settings-reader'],
    [
      [
        'erased-number-draft',
        'const commit = () => {',
        'React.useEffect(() => setDraft(null), [value]); const commit = () => {',
      ],
      [
        'focus-as-edit',
        'value={draft ?? value}',
        'value={draft ?? value} onFocus={(event) => setDraft(event.currentTarget.value)}',
      ],
    ],
  ],
  [
    'core/module-host',
    ['unit/module-host'],
    [
      ['unfinished-module', '!this.ready || !this.isCurrent()', '!this.isCurrent()'],
      [
        'reentered-owner',
        'this.#ownerIsCurrent() && !this.#cleanup.disposed',
        'this.#ownerIsCurrent()',
      ],
      ['resurrected-module', 'this.#modules.get(id) === scope', 'true'],
    ],
  ],
  [
    'core/module-runtime',
    ['unit/module-manifest-runtime', 'unit/reader-navigation-module'],
    [
      ['foreign-context-command', 'return contribution === null;', 'return true;'],
      ['published-failed-module', "this.#host.status(id) === 'enabled'", '!!this.#host.status(id)'],
      [
        'wrong-command-window',
        'receivers.opener : receivers.owner',
        'receivers.owner : receivers.opener',
      ],
    ],
  ],
  [
    'navigation/history',
    navigation,
    [
      ['history-cap', 'MAX_NAVIGATION_LOCATIONS = 100', 'MAX_NAVIGATION_LOCATIONS = 101'],
      ['wrong-remap', 'sameReaderAttachment(entry, location)', 'true'],
      ['wrong-refresh', 'current.tabID !== location.tabID', 'false'],
      ['wrong-library', 'left.cursor?.libraryID === right.cursor?.libraryID', 'true'],
      ['wrong-pane', 'left.position?.primary === right.position?.primary', 'true'],
      ['wrong-panel', 'left.panel === right.panel', 'true'],
      ['wrong-filter', 'sameStrings(left.tags, right.tags)', 'true'],
      ['duplicate-filter', 'remaining.delete(value)', 'remaining.has(value)'],
    ],
  ],
  [
    'navigation/coordinator',
    navigation,
    [
      ['expired-jump', 'this.#history.revision === epoch', 'true'],
      ['lost-owner', 'ownerIsCurrent()', 'true'],
      ['stale-receipt', '() => receipt.isCurrent()', 'alwaysCurrent'],
      ['reentrant-admission', 'ownerIsCurrent() && this.#live(epoch)', 'ownerIsCurrent()'],
      [
        'lost-inline-barrier',
        'this.#inline?.resolve();\n    this.#inline = undefined;',
        'this.#inline = undefined;',
      ],
      ['failed-traversal', "if (outcome.kind === 'completed')", 'if (true)'],
    ],
  ],
  [
    'modules/worksets/selection-store',
    worksets,
    [
      ['removed-readded', 'this.#items.get(key) === ref', 'this.#items.has(key)'],
      [
        'aliased-input',
        'this.#items.set(key, { libraryID: ref.libraryID, itemID: ref.itemID })',
        'this.#items.set(key, ref)',
      ],
      ['fractional-library', 'Number.isInteger(ref.libraryID)', 'true'],
      ['lost-observer', 'listener();', 'listener(); break;'],
      ['partial-toggle', '!refs.some(', '!refs.every('],
    ],
  ],
  [
    'toolkit/reader/annotations',
    comments,
    [
      ['wrong-record', 'edit?.id !== key', '!edit'],
      ['readonly-queue', 'edit.readOnly ||', ''],
      ['readonly-reader', '|| internal._state?.readOnly', ''],
      ['deleted-parent', '!parent.deleted &&', ''],
      ['moved-comment', 'item.parentID === id &&', ''],
      ['external-comment', '!item.annotationIsExternal &&', ''],
      ['dirty-comment', '!item.hasChanged()', 'true'],
      ['competing-comment', "(item[field] ?? '') !== previous", 'false'],
      ['replacement-annotation', 'get(key) === item &&', ''],
      ['same-catalog-privilege', 'return entry?.id === key && !entry.readOnly;', 'return true;'],
      ['unauthorized-erase', "!store.writable(key, item, 'erase')", 'false'],
      ['refused-erase', '(await item.eraseTx()) !== undefined', '(await item.eraseTx(), false)'],
      [
        'lost-color-rollback',
        'staged && item[field] === value',
        "staged && field === 'annotationComment' && item[field] === value",
      ],
      ['undo-newer-color', 'staged && item[field] === value', 'staged'],
      ['retargeted-selection-part', '!store.live() ||', ''],
    ],
  ],
  [
    'toolkit/reader/annotations',
    ['unit/reader-controller'],
    [
      ['foreign-creation-receipt', 'saved !== item.id ||', ''],
      [
        'clear-newer-native-selection',
        'internal._state?.selectedAnnotationIDs !== selected ||',
        '',
      ],
      ['clear-replacement-record', 'if (replacement && replacement !== item) return;', ''],
    ],
  ],
  [
    'modules/reader-annotations/index',
    comments,
    [
      ['transferred-deletion', 'readerOwnerWindow(ports.reader) === owner &&', ''],
      ['retargeted-deletion', 'ports.selectedAnnotationKey() === key;', 'true;'],
    ],
  ],
  [
    'modules/reader-annotations/index',
    ['unit/reader-controller'],
    [['leave-deleted-id', 'if (!attached()) return;', 'if (!current()) return;']],
  ],
  [
    'toolkit/reader/text-admission',
    ['unit/reader-selection-module'],
    [
      ['clipboard-range-replaced', 'selection.getRangeAt(index) === range &&', ''],
      ['clipboard-range-moved', 'range.endOffset === endOffset', 'true'],
      ['clipboard-selection-replaced', 'window.getSelection() === selection &&', ''],
    ],
  ],
  [
    'modules/reader-selection/index',
    ['unit/reader-selection-module'],
    [
      [
        'consume-failed-copy',
        '!ports.copyText(text, current)',
        '(ports.copyText(text, current), false)',
      ],
      [
        'reentrant-find-leak',
        'if (!write || !current() || request.disposed)',
        'if (!write || !current())',
      ],
      ['retired-by-cleanup', 'if (!current() || request.disposed) return request.dispose();', ''],
    ],
  ],
  [
    'toolkit/reader/navigation',
    ['unit/reader-selection-search'],
    [
      ['silent-find-close', '!expected.popupOpen ||', ''],
      ['silent-find-change', "(expected.query ?? '') !== query ||", ''],
      ['silent-pane-replacement', 'view._iframeWindow !== window ||', ''],
      ['find-new-attachment', 'reader.itemID !== itemID ||', ''],
    ],
  ],
  [
    'modules/reader-selection/selection-range',
    ['unit/reader-selection-range'],
    [
      [
        'overwritten-motion',
        'captureReaderSelection(view.window, selection)',
        '() => view.window.getSelection() === selection',
      ],
    ],
  ],
  [
    'toolkit/reader/sidebar',
    ['unit/reader-native-sidebar'],
    [
      [
        'outline-editor-enter',
        '!sameNativeNode(target, asElement(window.document.activeElement))',
        'false',
      ],
    ],
  ],
  [
    'toolkit/reader/history-bridge',
    ['unit/reader-jump-history-bridge'],
    [
      ['pre-reflow-position', 'viewer.update?.();', 'return;'],
      ['unpainted-page', 'viewer._getVisiblePages?.()?.views?.[0]?.id === page &&', ''],
      ['replaced-page-viewer', 'patch.window?.PDFViewerApplication?.pdfViewer === viewer &&', ''],
      [
        'shared-producer',
        '(terminal && promise && this.#producers.get(promise) !== producer.order) ||',
        '',
      ],
      ['pre-dispatch-save', 'save.boundary < order ||', ''],
      ['replayed-save', '!save.fresh ||', ''],
      [
        'orphaned-history',
        '(save.patch.view !== view && (!history || save.patch.history !== history))',
        'save.patch.view !== view',
      ],
      [
        'foreign-baseline',
        '      if (save.patch !== patch && save.patch.baseline === save.location)\n        save.patch.baseline = undefined;\n',
        '',
      ],
      [
        'in-dispatch-flush',
        '!producer && outsideDispatch && boundary !== 0',
        '!producer && boundary !== 0',
      ],
      [
        'cleanup-reentry',
        'this.#retiring = previous ? (target) => previous(target) || matches(target) : matches;',
        'this.#retiring = previous;',
      ],
      ['inherited-setter', 'else Reflect.set(target, key, original);', ''],
      ['shared-history', 'this.#sharedHistories.add(identity);', ''],
      ['reused-request', 'previous === undefined || previous === scope ? scope : null', 'scope'],
    ],
  ],
  [
    'toolkit/reader/jump-host',
    ['unit/reader-jump-host'],
    [['retired-pdf', 'window.closed !== true &&', '']],
  ],
  [
    'toolkit/reader/native-body-selection',
    ['unit/native-body-selection'],
    [
      ['repeated-proposal', 'if (selection.saved !== undefined)', 'if (false)'],
      ['wrong-save-page', 'saved.position?.pageIndex !== part.position.pageIndex ||', ''],
      ['wrong-save-text', 'saved.text !== part.text ||', ''],
      ['wrong-save-order', 'saved.sortIndex !== part.sortIndex', 'false'],
      ['wrong-save-kind', 'saved.type !== type ||', ''],
      [
        'wrong-popup-owner',
        'const popupOwner = nativeObjectIdentity(internal);',
        'const popupOwner = {};',
      ],
      ['displaced-native-popup', 'nativePopup() !== active.shown ||', ''],
    ],
  ],
  [
    'toolkit/main/plugins',
    ['unit/plugin-install'],
    [
      ['changed-install-source', 'source !== admitted.source', 'false'],
      ['changed-install-version', 'addon.version !== admitted.version ||', ''],
      ['changed-install-id', 'addon?.id !== admitted.id ||', ''],
      ['replaced-upgrade', 'existing !== origin.target ||', ''],
    ],
  ],
  [
    'main/settings-appearance',
    ['unit/settings-appearance'],
    [
      ['replaced-preset', 'interactionThemePreference(preferences) === selected &&', ''],
      ['competing-catalog', "preferences.get(CUSTOM, '') === value &&", ''],
    ],
  ],
  [
    'main/controller',
    ['unit/main-selection-input'],
    [
      ['replaced-main-document', 'entry.window.document !== entry.document', 'false'],
      ['revived-window', 'this.#stopping || window.closed', 'window.closed'],
      [
        'retargeted-command',
        'target?.() && isContextAction(mode, action)',
        'isContextAction(mode, action)',
      ],
    ],
  ],
  [
    'ui/key-guide-runtime',
    ['unit/main-selection-input', 'unit/key-guide-runtime', 'unit/reader-controller'],
    [
      ['transferred-chord', 'this.#owner && !this.#owner()', 'false'],
      ['replaced-guide', 'latest.document !== view.document ||', ''],
      ['retired-binding', 'view.bindings.node(mode, prefix)?.action === result.action', 'true'],
    ],
  ],
  [
    'main/picker/shell',
    ['unit/fuzzy-picker'],
    [
      ['lost-tree-handoff', "mainTreeFocused(window, panel, 'root')", 'false'],
      ['stolen-picker-focus', "mainTreeFocused(window, panel, 'root')", 'true'],
      [
        'substituted-candidate',
        '!picker.filtered.includes(item)',
        '!picker.filtered.some(row => row.id === item.id)',
      ],
    ],
  ],
  [
    'toolkit/main/host',
    ['unit/main-window', 'unit/fuzzy-picker', 'unit/main-cursor'],
    [
      [
        'stale-tree-selection',
        'pane.getSelectedCollections ? pane : pane.collectionsView',
        'pane.collectionsView ?? pane',
      ],
      ['replaced-event-source', 'source() === events', 'true'],
    ],
  ],
  [
    'toolkit/main/collections',
    ['unit/collection-host', 'unit/jump-history'],
    [
      ['stale-scope-row', 'view.getRow?.(row)?.id === id', 'true'],
      ['replaced-scope-selection', 'view.selection === selection', 'true'],
      ['wrong-rendered-scope', 'entry.id === id', 'true'],
      ['replaced-scope-items', 'pane.itemsView === items', 'true'],
      ['stolen-scope-focus', 'window.document.activeElement !== tree', 'false'],
      [
        'scope-member-not-set',
        'if (selectedScopeID(window, view) !== first)',
        'if (!selection.selected?.has(row))',
      ],
    ],
  ],
  [
    'platform/cross-compartment',
    ['unit/reader-hints-module', 'unit/reader-native-sidebar', 'unit/flash'],
    [
      [
        'split-wrapper-identity',
        'nativeObjectIdentity(left) === nativeObjectIdentity(right)',
        'left === right',
      ],
      ['foreign-document-key', 'sameNativeNode(document, source)', 'true'],
    ],
  ],
  [
    'modules/reader-navigation/native-sidebar',
    ['unit/reader-native-sidebar'],
    [
      ['stale-sidebar-blur', 'attachment.request === loss', 'false'],
      ['replaced-pdf-focus', 'window.document === pdf', 'true'],
      ['editor-focus-theft', 'readerTextLayerFocused(loss.origin.pdf)', 'true'],
    ],
  ],
  [
    'toolkit/main/plugins',
    ['unit/plugin-install'],
    [
      ['malformed-update-stall', '!isNativeUpdateOffer(available)', 'false'],
      ['wrong-offer-owner', '!isExpectedUpdateOwner(offeredBy, options.id)', 'false'],
      ['wrong-check-owner', '!isExpectedUpdateOwner(reportedBy, options.id)', 'false'],
      ['substituted-update', '} else if (update === null) {', '} else {'],
      [
        'expired-upgrade-permission',
        'assertPluginCanUpgrade(manager, addon);\n    assertPluginInstallEnabled(manager);',
        'assertPluginInstallEnabled(manager);',
      ],
      [
        'redirected-update-offer',
        "options.requireHTTPS && !httpsURL(install.sourceURI?.spec ?? '', options)",
        'false',
      ],
    ],
  ],
  [
    'ui/react/shells/main',
    ['unit/local-find'],
    [
      ['replaced-panel-document', 'window.document === doc &&', ''],
      [
        'reentrant-find-commit',
        'return restore ? inDocument() : this.#revision === revision;',
        'return this.#opening === undefined;',
      ],
      [
        'close-focus-theft',
        'previous.ownerDocument === doc &&',
        'previous.ownerDocument === doc ||',
      ],
    ],
  ],
  [
    'platform/native-ui',
    ['unit/picker-react-view'],
    [
      ['orphan-renderer-command', 'current() && view !== null', 'current()'],
      ['late-script-globals', 'if (!loaded) resources.dispose();', ''],
    ],
  ],
  [
    'modules/collections/actions',
    ['unit/collection-workflows'],
    [
      ['retained-collection-row', 'choice.source !== active.source', 'false'],
      ['double-submit', 'if (submitting || this.#inNativeDialog)', 'if (this.#inNativeDialog)'],
      [
        'transfer-accepted-membership',
        'return () => this.#host.isCurrent() && ownsView();',
        'return () => this.#host.isCurrent();',
      ],
      [
        'wrong-creation-library',
        'const currentScope = () => inScope(accepted);',
        'const currentScope = accepted;',
      ],
    ],
  ],
  [
    'operations/collections',
    ['unit/collection-operations'],
    [['changed-trash-subtree', "if (stage === 'before') {", 'if (false) {']],
  ],
  [
    'modules/extensions/operations',
    ['unit/extensions-operations'],
    [
      ['retired-source-deletion', 'if (removals.has(clearSource))', 'if (true)'],
      ['skip-new-uninstall', 'if (--older === 0) break;', ''],
    ],
  ],
  [
    'main/settings-form',
    ['unit/settings-reader'],
    [['retired-settings-edit', 'field.visible && !field.visible(this.read())', 'false']],
  ],
  [
    'main/settings-appearance',
    ['unit/settings-appearance'],
    [['external-color-lost', 'if (previous[mode][key] !== theme[mode][key])', 'if (false)']],
  ],
];

const requested = new Set(process.argv.slice(2));
const cases = probes.flatMap(([source, files, mutations]) =>
  mutations
    .filter(([id]) => !requested.size || requested.has(id))
    .map(([id, from, to]) => ({
      id,
      file: source.startsWith('node_modules/')
        ? source
        : `src/${source}${source.endsWith('.tsx') ? '' : '.ts'}`,
      files,
      from,
      to,
    })),
);
if (requested.size && cases.length !== requested.size) throw new Error('Unknown mutation ID');

// The temporary tree lives under the project so the same locked tools resolve. No live
// source, tracked or untracked, is edited or restored, even on a timeout or process kill.
mkdirSync('build', { recursive: true });
const root = mkdtempSync(resolve('build/mutations-'));
const report = join(root, 'result.json');
function run(files) {
  rmSync(report, { force: true });
  const child = spawnSync(
    process.execPath,
    [
      resolve('node_modules/vitest/vitest.mjs'),
      'run',
      ...files.map((file) => `tests/${file}.test.ts`),
      '--reporter=json',
      `--outputFile=${report}`,
    ],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  );
  if (child.error) throw child.error;
  if (child.status !== 0 && child.status !== 1)
    throw new Error(child.stderr || `exit ${child.status}`);
  const result = JSON.parse(readFileSync(report, 'utf8'));
  const suites = result.testResults;
  const failures = suites.flatMap((suite) =>
    suite.assertionResults.filter((test) => test.status === 'failed'),
  );
  if (
    suites.length !== files.length ||
    suites.some((suite) => !suite.assertionResults.length) ||
    result.numPendingTests ||
    result.numTodoTests ||
    failures.length !== result.numFailedTests ||
    (child.status === 0) !== (failures.length === 0)
  )
    throw new Error(`Incomplete test run: ${child.stderr}`);
  return {
    inventory: suites
      .flatMap((suite) => suite.assertionResults.map((test) => test.fullName))
      .sort(),
    failures,
  };
}

try {
  for (const path of [
    'package.json',
    'manifest.json',
    'tsconfig.json',
    'vitest.config.ts',
    'src',
    'tests',
    'vendor',
    ...(cases.some(({ file }) => file.startsWith('node_modules/'))
      ? [
          'node_modules/@zotero-neo/pdf-figures/package.json',
          'node_modules/@zotero-neo/pdf-figures/src',
        ]
      : []),
  ])
    cpSync(path, join(root, path), { recursive: true });
  const controls = new Map();
  let killed = 0;
  for (const { id, file, files, from, to } of cases) {
    if (!controls.has(files)) {
      const control = run(files);
      if (control.failures.length)
        throw new Error(`Broken control: ${control.failures[0].fullName}`);
      controls.set(files, JSON.stringify(control.inventory));
    }
    const path = join(root, file);
    const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    if (text.indexOf(from) < 0 || text.indexOf(from) !== text.lastIndexOf(from))
      throw new Error(`${id}: expected one site in ${file}`);
    writeFileSync(
      path,
      text.replace(from, () => to),
    );
    const { inventory, failures } = run(files);
    writeFileSync(path, text);
    if (JSON.stringify(inventory) !== controls.get(files))
      throw new Error(`${id}: changed test inventory`);
    if (failures.length) killed++;
    console.log(
      JSON.stringify({
        id,
        status: failures.length ? 'killed' : 'survived',
        tests: inventory.length,
        witness: failures[0]?.fullName,
      }),
    );
  }
  console.log(JSON.stringify({ killed, survived: cases.length - killed }));
  if (killed !== cases.length) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
