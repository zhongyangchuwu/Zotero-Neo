import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openZip } from './zip.mjs';

const root = resolve(import.meta.dirname, '..');
const engine = 'content/engine/';
export const archivePath = resolve(root, 'vendor/pdf-figures/engine-browser.zip');
export const releasePath = resolve(root, 'src/core/paper-engine-release.json');
const model = {
  sha256: '6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac',
  bytes: 19505323,
};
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
    detector.match(/export const modelSha256 = ['"]([^'"]+)['"]/)?.[1] !== model.sha256
  )
    throw new Error('Engine version or ONNX model does not match the browser manifest and host');
  const checked = (name) => check(name, read(name), files[name]);
  return { read: checked, files, manifest, pin: { engineVersion, sha256: sha256(bytes) } };
}

function frozenRelease() {
  const release = browserRelease(readFileSync(archivePath));
  const pin = JSON.parse(readFileSync(releasePath));
  if (release.pin.sha256 !== pin.sha256 || release.pin.engineVersion !== pin.engineVersion)
    throw new Error('Unexpected engine ZIP. Use npm run engine:replace with a verified release.');
  return release;
}

function check(name, bytes, expected) {
  if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256)
    throw new Error(`Unexpected size or SHA-256 for ${name}`);
  return bytes;
}

export function stageEngine(directory, bundled) {
  const { read, files, manifest } = frozenRelease();
  const put = (name, bytes) => {
    const path = join(directory, engine, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  };
  put('manifest.json', manifest);
  for (const name of Object.keys(files)) put(name, read(name));
  put('config.json', JSON.stringify({ bundled, ...model }));
  if (bundled) {
    const path =
      process.env.WORKBENCH_MODEL ?? resolve(root, '../pdf-figures/build/v4/vision/model.onnx');
    put('model.onnx', check('model.onnx', readFileSync(path), model));
  }
}

export function verifyEngine(zip, bundled) {
  const { files, manifest } = frozenRelease();
  const read = (name) => zip.read(engine + name);
  if (
    !read('manifest.json').equals(manifest) ||
    read('config.json').toString() !== JSON.stringify({ bundled, ...model })
  )
    throw new Error('Packaged engine manifest or weight strategy does not match the build');
  if (bundled) files['model.onnx'] = model;
  for (const [name, expected] of Object.entries(files)) check(name, read(name), expected);
  return ['manifest.json', 'config.json', ...Object.keys(files)].map((name) => engine + name);
}
