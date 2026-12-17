import { readdirSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';

const extensions = '{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const business = `src/{core,input,navigation,document-analysis,modules,reader,main}/**/*.${extensions}`;
const pdfFigures = `packages/pdf-figures/src/**/*.${extensions}`;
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
assertionRules.push({
  selector:
    'BinaryExpression[operator="instanceof"] > Identifier.right[name=/^(?:Node|Element|HTML\\w*Element|SVG\\w*Element|Document|Window|Range|Text|Event|KeyboardEvent|MouseEvent|PointerEvent|FocusEvent)$/]',
  message: '[realm] DOM constructors belong to the target window. Use a realm-independent guard.',
});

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
    files: [`src/**/*.${extensions}`, pdfFigures],
    languageOptions: { parser: tseslint.parser },
    plugins: { '@typescript-eslint': tseslint.plugin },
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-restricted-syntax': ['error', ...assertionRules],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-expect-error': true,
          'ts-check': false,
        },
      ],
    },
  },
  {
    files: [business, pdfFigures],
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
