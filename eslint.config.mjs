import { readdirSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';

// Each file lists exact diagnostic fingerprints (including multiplicity), not disabled rules.
// `npx eslint src` shows the unfiltered debt; `npm run lint` rejects new or stale entries.
export const legacyAllowlist = {
  // 1. Raw host globals: move each caller to a named adapter.
  globals: {
    'src/core/logging.ts': [
      '2e50963016a52c8b',
      '5f89b9b430cc4309',
      '3a03a803c8256a5f',
      '4ba34e963cb1b105',
      'f1d872ebccc4dfc9',
      '65d3c19b4be99ca2',
      '43c20b282fd479cc',
      'df2c2bfc992f746f',
      'ebedb2a93f2d318f',
    ],
    'src/core/preference-store.ts': [
      'd1c442bd2572b7cd',
      'dea0e979dc25fa88',
      '92545e40c6657c9b',
      '244136990f674d9c',
      'aec774416a5498b7',
      '82d7cb90fd17d24c',
      '15a94198cfc16485',
      '5fa3ed3034176857',
      '4b9f9da80bcca144',
      'd540af7c130102ea',
      '148efef4b3a9850d',
    ],
    'src/main/controller.ts': [
      '41dc53072c53c434',
      '41dc53072c53c434',
      '4fbec5f4d8d7ecdf',
      '4fbec5f4d8d7ecdf',
    ],
    'src/main/picker/shell.ts': ['a218460d80c4856f', '851dd1c90138483e'],
    'src/main/settings-center.ts': [
      '41dc53072c53c434',
      '41dc53072c53c434',
      '3e9368561129386c',
      '0ea2851931937fb7',
    ],
    'src/modules/collections/actions.ts': [
      'dbadc5fc9d45e144',
      '8db9bfcc1e4ae173',
      '21d5a0ed480f5ab3',
      'f58b5838e6878e6b',
      '7c7375b87dfb1422',
      'ca959ad733dc4e0e',
      '066c59d42832ef78',
      '7f4924631c194dab',
      'a43edf52bf3d4869',
      '131761539ff6ec74',
      '8db9bfcc1e4ae173',
      '594750de86015d5b',
      '297492a34da8e3b5',
      'c77dee156a95f3ed',
      '8b5eee0c5ab28cfd',
      'c991de28304f7397',
      'a06615e94d5d0ad6',
    ],
    'src/modules/extensions/host.ts': ['8af9b75170a685dc'],
    'src/modules/library/items-provider.ts': ['174ebac488610e38', '174ebac488610e38'],
    'src/modules/library/navigation.ts': ['36dbb9de51fe5061'],
    'src/modules/notes/provider.ts': [
      'ee030913f11be8f0',
      '5a84572ad453a6dc',
      '5d97073894b4974a',
      '9da8d2bbf7ad0755',
      'db662b4c7cc9b7a4',
      'ea13ad6327b37fd0',
    ],
    'src/modules/reader-annotations/index.ts': ['b4dee1519ee49ff4'],
    'src/modules/tags/actions.ts': ['d7f7e325212945a5', 'd7f7e325212945a5', '2ef663ed57e17771'],
    'src/reader/local-layout.ts': ['f14224e120f38983'],
    'src/reader/session.ts': ['f32b96f2915450fb', '41dc53072c53c434', '41dc53072c53c434'],
  },
  // 2. Private properties and dead-wrapper checks.
  internals: {},
  // 3. Upward imports, including type imports.
  layers: {
    'src/core/contracts.ts': ['f7eb55df334937b4', 'b0c5bd6d61a559fd', 'cf1e05db6dacc4a8'],
    'src/core/module-host.ts': ['f7eb55df334937b4', '52ac7f31a7e08d49'],
    'src/core/module-runtime.ts': [
      'f7eb55df334937b4',
      '8ff3b680f86cc4b1',
      '1219718ca1559b6a',
      '27b6fd3bf309ba6c',
    ],
    'src/core/preferences.ts': ['5fd200d37d9d9a0a', '8300d2acd64d880d'],
    'src/platform/module-startup.ts': ['11a0da111f4c087a'],
    'src/platform/native-ui.ts': ['20b531200b08693f'],
    'src/toolkit/reader/host.ts': ['c0b3c4d439c83d26'],
    'src/toolkit/reader/jump-host.ts': ['82eb3c13486aae17'],
    'src/toolkit/reader/links.ts': ['485264911ad0d2dd'],
    'src/toolkit/reader/marks.ts': ['dfd9f449d83c2012'],
    'src/toolkit/reader/navigation.ts': ['9afe3e3ef94897e4'],
    'src/toolkit/reader/outline-follow.ts': ['719763347577758c'],
    'src/toolkit/reader/private-types.ts': ['062929e08f0a598a'],
    'src/toolkit/reader/reading-text.ts': ['cd6ee880dc8af0ab'],
    'src/toolkit/reader/sidebar.ts': ['719763347577758c'],
    'src/toolkit/reader/text-source.ts': ['9948c2dfcc2e4fd8'],
  },
  // 4. Casts to any and @ts-ignore.
  types: {},
};

const extensions = '{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const business = `src/{core,input,navigation,document-analysis,modules,reader,main}/**/*.${extensions}`;
const hostGlobals = [
  'Zotero',
  'Services',
  'Components',
  'Cu',
  'Cc',
  'Ci',
  'ChromeUtils',
  'cloneInto',
];
const hostInternals = ['_isTabClosed', '_iframeWindow', '_internalReader', 'isDeadWrapper'];
const useAdapter = '[globals] Use or add a named adapter in src/platform/ or src/toolkit/.';
const useCapability =
  '[internals] Put private host access in src/toolkit/; use isDeadObject from src/platform/cross-compartment for liveness.';
const usePort =
  '[layers] Move the shared contract to the lower layer or inject a narrow port; do not import an upper layer.';
const narrow =
  '[types] Narrow unknown with a type guard or fix the typed adapter instead of casting to any.';
const assertionRules = ['TSAsExpression', 'TSTypeAssertion'].map((type) => ({
  selector: `${type}[typeAnnotation.type="TSAnyKeyword"]`,
  message: narrow,
}));

const src = fileURLToPath(new URL('./src/', import.meta.url));
const parent = String.raw`(?:\./)*\.\./`;
const fromRoot = String.raw`(?:\./)*`;
const backtracking = String.raw`(?:^|/)(?!\.{1,2}(?:/|$))[^/]+/(?:[^/]+/)*\.\.(?:/|$)`;

function layerRules(layer, targets) {
  const url = new URL(`./src/${layer}/`, import.meta.url);
  const directories = [
    [layer],
    ...readdirSync(url, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => [...relative(src, entry.parentPath).split(sep), entry.name]),
  ];
  return directories.map((segments) => {
    // Count the actual path depth so e.g. toolkit/main -> ../reader stays inside Toolkit.
    const depth = segments.length;
    const sources = `(?:${parent}){${depth}}|(?:${parent}){${depth + 1}}${fromRoot}src/`;
    const forbidden = `^(?:${sources})${fromRoot}(?:${targets})|${backtracking}`;
    const path = `/` + forbidden.replaceAll('/', '\\/') + `/`;
    return {
      files: [`src/${segments.join('/')}/*.${extensions}`],
      rules: {
        'no-restricted-imports': ['error', { patterns: [{ regex: forbidden, message: usePort }] }],
        'no-restricted-syntax': [
          'error',
          ...assertionRules,
          {
            selector: [
              `ImportExpression[source.value=${path}]`,
              `ImportExpression > TemplateLiteral[expressions.length=0] > TemplateElement[value.cooked=${path}]`,
              `TSImportType > Literal[value=${path}]`,
              `TSImportType > TSLiteralType > Literal[value=${path}]`,
              `TSExternalModuleReference[expression.value=${path}]`,
              `CallExpression[callee.name="require"][arguments.0.value=${path}]`,
            ].join(', '),
            message: usePort,
          },
        ],
      },
    };
  });
}

export default [
  {
    files: [`src/**/*.${extensions}`],
    languageOptions: { parser: tseslint.parser },
    plugins: { '@typescript-eslint': tseslint.plugin },
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-restricted-syntax': ['error', ...assertionRules],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-ignore': true,
          'ts-nocheck': false,
          'ts-expect-error': false,
          'ts-check': false,
        },
      ],
    },
  },
  {
    files: [business],
    rules: {
      'no-restricted-globals': [
        'error',
        ...hostGlobals.map((name) => ({ name, message: useAdapter })),
        { name: 'isDeadWrapper', message: useCapability },
      ],
      'no-restricted-properties': [
        'error',
        ...hostGlobals
          .filter((property) => property !== 'cloneInto')
          .map((property) => ({
            property,
            message: useAdapter,
          })),
        ...['globalThis', 'window', 'self'].map((object) => ({
          object,
          property: 'cloneInto',
          message: useAdapter,
        })),
        ...hostInternals.map((property) => ({ property, message: useCapability })),
      ],
    },
  },
  ...layerRules('core', String.raw`(?!core(?:/|$))[^./][^/]*(?:/|$)`),
  ...['platform', 'toolkit'].flatMap((layer) =>
    layerRules(
      layer,
      String.raw`(?:reader|main|modules|ui)(?:/|$)|(?:addon|bootstrap|index)(?:\.[cm]?[jt]sx?)?$`,
    ),
  ),
];
