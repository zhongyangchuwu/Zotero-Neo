import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

import sourceManifest from '../manifest.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };
import { stageEngine } from './paper-engine.mjs';
import { buildManifest, manifestIdentity, xpiName } from './release-metadata.mjs';
import { checkTutor } from './tutor.mjs';
import { zipDirectory } from './zip.mjs';

const root = resolve(import.meta.dirname, '..');
const packageAssets = resolve(root, 'assets/package');
const args = process.argv.slice(2);
const [mode, candidate, outputDirectory] = args;
const release = args.length > 0;
if (release && (args.length !== 3 || mode !== '--release' || !candidate || !outputDirectory)) {
  throw new Error('Usage: node tools/build.mjs [--release <version> <new output directory>]');
}
if (sourceManifest.version !== pkg.version)
  throw new Error('The package and manifest versions differ');
const source = release ? { ...sourceManifest, version: candidate } : sourceManifest;
const identity = manifestIdentity(`v${source.version}`, source);
const output = release ? resolve(outputDirectory) : root;
const buildRoot = release ? resolve(output, 'addon') : resolve(root, 'build/addon');

checkTutor();
if (release) {
  mkdirSync(output);
} else {
  rmSync(buildRoot, { recursive: true, force: true });
  rmSync(resolve(root, xpiName), { force: true });
}
mkdirSync(buildRoot, { recursive: true });
cpSync(packageAssets, buildRoot, { recursive: true, filter: (src) => !src.endsWith('.d.mts') });
cpSync(resolve(root, 'LICENSE'), resolve(buildRoot, 'LICENSE'));
const licenseDirectory = resolve(buildRoot, 'licenses');
mkdirSync(licenseDirectory, { recursive: true });
cpSync(resolve(root, 'vendor/fuzzysort/LICENSE'), resolve(licenseDirectory, 'fuzzysort-LICENSE'));
for (const file of ['NOTICE', 'provenance.json']) {
  cpSync(resolve(root, 'vendor/react', file), resolve(licenseDirectory, `react-${file}`));
}
stageEngine(buildRoot);

const common = {
  target: ['firefox153'],
  charset: 'utf8',
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  logLevel: 'info',
};

// UI components share one audited React instance in each native DOM owner.
// The library entry itself is deliberately built without this binding.
const nativeReactBinding = {
  name: 'native-react-binding',
  setup(builder) {
    const binding = { path: 'native-react', namespace: 'neo-native-react' };
    builder.onResolve({ filter: /vendor[\\/]react[\\/]index\.js$/ }, () => binding);
    builder.onLoad({ filter: /.*/, namespace: 'neo-native-react' }, () => ({
      contents: `const library = globalThis.NeoReactRuntime;
if (!library) throw new Error('Native React library has not been loaded in this window');
export const React = library.React;
export const ReactDOM = library.ReactDOM;
export const JSXRuntime = library.JSXRuntime;
export const createRoot = library.createRoot;
export const flushSync = library.flushSync;`,
      loader: 'js',
    }));
  },
};

await build({
  ...common,
  entryPoints: [resolve(root, 'src/bootstrap.ts')],
  outfile: resolve(buildRoot, 'bootstrap.js'),
  bundle: false,
});

await build({
  ...common,
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile: resolve(buildRoot, 'content/zotero-neo.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
});

await build({
  ...common,
  entryPoints: [resolve(root, 'src/preferences/index.ts')],
  outfile: resolve(buildRoot, 'content/preferences/pane.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
});

for (const [entry, output] of [
  ['src/ui/react/library.ts', 'content/react-runtime.js'],
  ['src/ui/react/index.ts', 'content/native-ui.js'],
]) {
  const usesOwnerReact = output === 'content/native-ui.js';
  const result = await build({
    ...common,
    entryPoints: [resolve(root, entry)],
    outfile: resolve(buildRoot, output),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: usesOwnerReact ? [nativeReactBinding] : [],
    metafile: usesOwnerReact,
  });
  if (
    usesOwnerReact &&
    (!result.metafile?.inputs['neo-native-react:native-react'] ||
      Object.keys(result.metafile.inputs).some((path) =>
        /(?:^|\/)(?:vendor\/react\/index\.js|node_modules\/react(?:-dom)?\/)/u.test(path),
      ))
  )
    throw new Error(`${output} must use the owner window's React runtime`);
}

const paper = await build({
  ...common,
  entryPoints: [resolve(root, 'packages/reader-ui/native.ts')],
  outfile: resolve(buildRoot, 'content/paper-workbench.js'),
  loader: { '.css': 'text' },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  metafile: true,
});
for (const path of Object.keys(paper.metafile.inputs)) {
  if (/(?:^|\/)(?:node_modules\/|pdf\.ts$|local\.ts$|workbench\.ts$)/u.test(path))
    throw new Error(`Web-only dependency in the native Reader: ${path}`);
}

await build({
  ...common,
  entryPoints: [resolve(root, 'packages/reader-ui/library.ts')],
  outfile: resolve(buildRoot, 'content/visual-library.js'),
  loader: { '.css': 'text' },
  bundle: true,
  format: 'iife',
  platform: 'browser',
});

const targets = release ? identity.targets : identity.targets.slice(0, 1);
for (const target of targets) {
  const manifest = buildManifest(source, target);
  writeFileSync(resolve(buildRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const archive = resolve(output, target.asset);
  zipDirectory(buildRoot, archive);
  if (!release) cpSync(archive, resolve(root, 'build', xpiName));
  console.log(`Built ${archive}`);
}
if (release) rmSync(buildRoot, { recursive: true });
