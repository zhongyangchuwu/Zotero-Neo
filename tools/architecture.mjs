import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';

// Count the whole authored runtime, not only the tree-shaken entry points. Keep markup,
// translations and declarations in the total; report syntax independently of line wrapping.
const files = (root) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => posix.join(file.parentPath.replaceAll('\\', '/'), file.name))
    .sort();
const figurePackage = 'node_modules/@zotero-neo/pdf-figures/src/';
const figureSource = '@zotero-neo/pdf-figures/source/';
// Only the portable extractor may enter the host graph. An import of an upstream
// Node adapter or the separately verified browser engine must fail resolution.
const figureCore = [
  ...['contracts', 'index', 'object-groups', 'pdf-figure-geometry', 'text-blocks'].map(
    (name) => `${figurePackage}${name}.ts`,
  ),
  ...files(`${figurePackage}local-rules`),
];
// Shared, DOM-free visual index adapter used in both the native host and Reader.
const sources = new Set([
  ...files('src'),
  ...figureCore,
  'packages/reader-ui/model.ts',
  'manifest.json',
]);
const paths = [...sources, ...files('assets/package').filter((p) => p.endsWith('.xhtml'))];
const graph = new Map();
const layers = new Map();
const errors = [];
const totals = {
  files: paths.length,
  lines: 0,
  nonblank: 0,
  bytes: 0,
  nodes: 0,
  decisions: 0,
  fields: 0,
  runtimeEdges: 0,
};
const layer = (file) =>
  file.startsWith(figurePackage)
    ? 'pdf-figures'
    : file.split('/').length > 2
      ? file.split('/')[1]
      : 'entry';

function edge(file, specifier, typeOnly) {
  const sharedFigureSource = specifier.startsWith(figureSource);
  if (!specifier.startsWith('.') && !sharedFigureSource) {
    if (!typeOnly) errors.push(`${file}: runtime package ${specifier} is not bundled from vendor`);
    return;
  }
  const base = sharedFigureSource
    ? figurePackage + specifier.slice(figureSource.length)
    : posix.join(posix.dirname(file), specifier);
  if (file.startsWith(figurePackage) && !base.startsWith(figurePackage)) {
    errors.push(`${file}: figure extraction core cannot depend on ${specifier}`);
    return;
  }
  if (base.startsWith('vendor/')) return;
  const target = [
    base,
    base.replace(/\.js$/u, '.ts'),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ].find((p) => sources.has(p));
  if (!target) {
    errors.push(`${file}: unresolved local edge ${specifier}`);
    return;
  }
  const from = layer(file),
    to = layer(target);
  const deny = (reason) => errors.push(`${file} -> ${target}: ${reason}`);
  if (
    ['document-analysis', 'navigation', 'identifiers'].includes(from) &&
    to !== from &&
    to !== 'core' &&
    !(from === 'document-analysis' && to === 'pdf-figures')
  )
    deny('pure algorithms depend only on their own layer and core');
  if (from === 'input' && !['input', 'core', 'i18n'].includes(to))
    deny('input depends only on core command contracts and translations');
  if (to === 'toolkit' && target.endsWith('/private-types.ts') && from !== 'toolkit')
    deny('consume host capabilities, not private shapes');
  if (from === 'operations' && ['reader', 'main', 'modules', 'ui'].includes(to))
    deny('writes take explicit targets and cannot resolve a surface');
  if (typeOnly) return;
  graph.get(file).add(target);
  if (from !== to) {
    const key = `${from} --> ${to}`;
    layers.set(key, (layers.get(key) ?? 0) + 1);
  }
}

for (const file of paths) {
  const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const lines = text.split('\n');
  totals.lines += lines.length - Number(text.endsWith('\n'));
  totals.nonblank += lines.filter((line) => line.trim()).length;
  totals.bytes += Buffer.byteLength(text);
  if (!sources.has(file)) continue;
  graph.set(file, new Set());
  if (file.endsWith('.json')) continue;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function visit(node) {
    totals.nodes++;
    if (ts.isPropertyDeclaration(node)) totals.fields++;
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node) ||
      ts.isIterationStatement(node, false) ||
      ts.isCatchClause(node)
    )
      totals.decisions++;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const clause = ts.isImportDeclaration(node) ? node.importClause : node;
      if (node.moduleSpecifier) edge(file, node.moduleSpecifier.text, !!clause?.isTypeOnly);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      edge(file, node.argument.literal.text, true);
    } else if (
      ts.isExternalModuleReference(node) ||
      (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          node.expression.text === 'require'))
    ) {
      errors.push(`${file}: use static local imports; dynamic dependencies cannot be audited`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

const complete = new Set();
const stack = new Set();
function traverse(file) {
  if (complete.has(file)) return;
  if (stack.has(file)) {
    const path = [...stack, file];
    errors.push(`runtime dependency cycle: ${path.slice(path.indexOf(file)).join(' -> ')}`);
    return;
  }
  stack.add(file);
  for (const next of graph.get(file)) traverse(next);
  stack.delete(file);
  complete.add(file);
}
for (const [file, edges] of graph) {
  totals.runtimeEdges += edges.size;
  traverse(file);
}
if (process.argv.includes('--graph')) {
  console.log('flowchart LR');
  for (const [key, count] of [...layers].sort())
    console.log(`  ${key.replace('-->', `-->|${count}|`)}`);
} else console.log(JSON.stringify(totals));
if (errors.length) throw new Error(errors.join('\n'));
