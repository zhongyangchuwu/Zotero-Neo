import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assets from '../src/core/paper-model-assets.json' with { type: 'json' };
import { openZip } from './zip.mjs';

const root = resolve(import.meta.dirname, '..');
const engine = 'content/engine/';
export const archivePath = resolve(root, 'vendor/pdf-figures/engine-browser.zip');
export const releasePath = resolve(root, 'src/core/paper-engine-release.json');
export const upstream = 'zhongyangchuwu/pdf-figures';
const packageName = '@zotero-neo/pdf-figures';
const packagePath = `node_modules/${packageName}`;
const wasm = 'ort/ort-wasm-simd-threaded.wasm';
// These entry points create their own browser/Node sessions; Zotero has one native owner.
const alternateEntries = new Set(['v4/browser.js', 'v4/inference.js', 'v4/inference-worker.js']);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Inspect the local archive without executing any of its JavaScript. */
export function browserRelease(bytes) {
  const zip = openZip(bytes);
  const read = (name) => zip.read(`engine-browser/${name}`);
  const manifest = read('manifest.json');
  const { files, entry, engineVersion, schema } = JSON.parse(manifest);
  if (schema !== 1 || entry !== 'v4/browser.js' || !/^4\.\d+\.\d+$/u.test(engineVersion))
    throw new Error('Unsupported pdf-figures browser release');
  const names = Object.keys(files);
  if (
    zip.names.length !== names.length + 1 ||
    names.some(
      (name) =>
        !/^(?:[\w.-]+\/)*[\w.-]+$/u.test(name) ||
        name.split('/').some((segment) => segment.startsWith('.')) ||
        (!name.includes('/') && !name.endsWith('.js')) ||
        !zip.names.includes(`engine-browser/${name}`),
    )
  )
    throw new Error('Unsafe or unexpected engine member');
  for (const name of [
    entry,
    'v4/index.js',
    'v4/detector.js',
    'v4/decode.js',
    'v4/raster.js',
    'v4/raster-budget.js',
    'v4/raster-panels.js',
    'v4/preprocess.js',
    'v4/wasm.js',
    'pdfjs/legacy/build/pdf.mjs',
    'pdfjs/legacy/build/pdf.worker.mjs',
    'ort/ort.wasm.min.mjs',
    'ort/ort-wasm-simd-threaded.mjs',
    'ort/ort-wasm-simd-threaded.wasm',
  ]) {
    if (!Object.hasOwn(files, name)) throw new Error(`Missing engine dependency: ${name}`);
  }
  const detector = read('v4/detector.js').toString();
  if (
    detector.match(/export const engineVersion = ['"]([^'"]+)['"]/)?.[1] !== engineVersion ||
    detector.match(/export const modelSha256 = ['"]([^'"]+)['"]/)?.[1] !== assets.model.sha256
  )
    throw new Error('Engine version or ONNX model does not match the browser manifest and host');
  const checked = (name) => check(name, read(name), files[name]);
  return { read: checked, files, manifest, pin: { engineVersion, sha256: sha256(bytes) } };
}

export function sourceArchive(commit) {
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error('Expected a full pdf-figures commit SHA');
  return `https://codeload.github.com/${upstream}/tar.gz/${commit}`;
}

export function sourcePin(commit) {
  const url = sourceArchive(commit);
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json')));
  const { packages } = JSON.parse(readFileSync(resolve(root, 'package-lock.json')));
  const locked = packages[packagePath];
  if (pkg.devDependencies?.[packageName] !== url)
    throw new Error(`package.json must pin ${packageName} to ${url}`);
  if (packages['']?.devDependencies?.[packageName] !== url || locked?.resolved !== url)
    throw new Error(`package-lock.json must resolve ${packageName} to ${url}`);
  if (!locked.version || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(locked.integrity))
    throw new Error(`Missing ${packageName} version or SHA-512 integrity in package-lock.json`);
  return { commit, packageVersion: locked.version, integrity: locked.integrity };
}

// The upstream npm package version and the browser engine version are independent.
export function checkInstalledSource({ engineVersion, packageVersion }) {
  const directory = resolve(root, packagePath);
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json')));
  const detector = readFileSync(join(directory, 'src/v4/detector.ts'), 'utf8');
  if (
    pkg.name !== packageName ||
    pkg.version !== packageVersion ||
    detector.match(/^export const engineVersion = ['"]([^'"]+)['"]/mu)?.[1] !== engineVersion
  )
    throw new Error(`Installed ${packageName} does not match engine ${engineVersion}. Run npm ci.`);
}

function frozenRelease() {
  const pin = JSON.parse(readFileSync(releasePath));
  const source = sourcePin(pin.commit);
  if (source.packageVersion !== pin.packageVersion || source.integrity !== pin.integrity)
    throw new Error('pdf-figures version or integrity differs from paper-engine-release.json');
  const release = browserRelease(readFileSync(archivePath));
  if (release.pin.sha256 !== pin.sha256 || release.pin.engineVersion !== pin.engineVersion)
    throw new Error('Unexpected engine ZIP. Use npm run engine:replace with a verified release.');
  return { ...release, pin };
}

function check(name, bytes, expected) {
  if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256)
    throw new Error(`Unexpected size or SHA-256 for ${name}`);
  return bytes;
}

// Reuse the host's PDF.js and ship only frozen reachable engine code and its licences.
function shippedFiles(files) {
  return Object.keys(files).filter(
    (name) => name !== wasm && !name.startsWith('pdfjs/') && !alternateEntries.has(name),
  );
}

export function stageEngine(directory) {
  const { read, files, manifest, pin } = frozenRelease();
  checkInstalledSource(pin);
  const put = (name, bytes) => {
    const path = join(directory, engine, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  };
  put('manifest.json', manifest);
  for (const name of shippedFiles(files)) put(name, read(name));
}

export function verifyEngine(zip) {
  const { files, manifest } = frozenRelease();
  const read = (name) => zip.read(engine + name);
  if (!read('manifest.json').equals(manifest)) throw new Error('Unexpected engine manifest');
  const names = shippedFiles(files);
  for (const name of names) check(name, read(name), files[name]);
  return ['manifest.json', ...names].map((name) => engine + name);
}

export function writePaperModelPack(modelPath, outputPath) {
  const release = frozenRelease();
  if (release.pin.engineVersion !== assets.version) throw new Error('Model asset pin is stale');
  const model = check('model.onnx', readFileSync(modelPath), assets.model);
  const binary = check(wasm, release.read(wasm), assets.wasm);
  const packed = check('model asset pack', Buffer.concat([model, binary]), assets.pack);
  writeFileSync(outputPath, packed, { flag: 'wx' });
  return assets.pack;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pin, files, read } = frozenRelease();
  checkInstalledSource(pin);
  for (const name of Object.keys(files)) read(name);
  console.log(`[engine] pdf-figures v${pin.engineVersion} · ${pin.commit} · ZIP ${pin.sha256}`);
}
