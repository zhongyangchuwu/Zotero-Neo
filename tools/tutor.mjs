import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const source = join(root, 'assets/tutor');
const manifestPath = join(source, 'manifest.json');
const pdfPath = join(root, 'assets/package/content/tutor.pdf');
const version = 'typst 0.15.1 (9dfd3a08)';
const required = ['paper.typ', 'figures/difficulty.png', 'figures/reading-order.png'];
const fonts = ['Source Serif 4', 'Source Sans 3', 'IBM Plex Mono', 'Noto Sans CJK SC'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function sources() {
  const entries = [];
  function visit(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const name = prefix + entry.name;
      if (name === 'manifest.json') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path, `${name}/`);
      else if (entry.isFile()) entries.push([name, sha256(readFileSync(path))]);
      else throw new Error(`Unsupported tutor source ${name}; remove symlinks and special files`);
    }
  }
  visit(source);
  const files = Object.fromEntries(entries);
  for (const name of required) {
    if (!Object.hasOwn(files, name))
      throw new Error(`Missing tutor source ${name}; restore it before building`);
  }
  return files;
}

/** Verify the checked-in tutor inputs and PDF without requiring Typst. */
export function checkTutor() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest?.schema !== 1 || manifest.compiler !== version)
    throw new Error('Invalid tutor manifest; run npm run tutor:build');
  const files = sources();
  if (!isDeepStrictEqual(manifest.files, files))
    throw new Error('Tutor source files changed; run npm run tutor:build');
  if (sha256(readFileSync(pdfPath)) !== manifest.pdf)
    throw new Error('Tutor PDF does not match the manifest; run npm run tutor:build');
}

function runTypst(args, env) {
  const result = spawnSync('typst', args, { env, maxBuffer: 64 * 1024 * 1024 });
  if (result.error)
    throw new Error(`Cannot run Typst: ${result.error.message}; install ${version}`);
  if (result.status !== 0) {
    throw new Error(
      `Typst ${args[0]} failed: ${result.stderr.toString().trim() || `exit ${result.status}`}`,
    );
  }
  if (result.stderr.length)
    throw new Error(`Typst ${args[0]} emitted diagnostics:\n${result.stderr.toString().trim()}`);
  return result.stdout;
}

function buildTutor() {
  const files = sources();
  const env = { ...process.env, TZ: 'UTC', SOURCE_DATE_EPOCH: '0' };
  for (const key of Object.keys(env)) if (key.startsWith('TYPST_')) delete env[key];
  const installed = runTypst(['--version'], env).toString().trim();
  if (installed !== version) throw new Error(`Expected ${version}, found ${installed}`);
  const available = new Set(
    runTypst(['fonts', '--ignore-embedded-fonts'], env).toString().trim().split(/\r?\n/u),
  );
  const missing = fonts.filter((font) => !available.has(font));
  if (missing.length) throw new Error(`Install required system fonts: ${missing.join(', ')}`);
  const pdf = runTypst(
    [
      'compile',
      '--root',
      source,
      '--creation-timestamp',
      '0',
      '--ignore-embedded-fonts',
      '--format',
      'pdf',
      join(source, 'paper.typ'),
      '-',
    ],
    env,
  );
  // Typst emits font names in PDF font descriptors. Refuse unexpected fallback families.
  const names = [
    ...pdf.toString('latin1').matchAll(/\/FontName\/(?:[A-Z]{6}\+)?([^\s/<>\[\]()]+)/gu),
  ].map((match) => match[1]);
  if (
    !pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
    !names.length ||
    names.some(
      (name) =>
        !/^(?:SourceSerif4|SourceSans3|IBMPlexMono|NotoSansCJKsc)(?:[-A-Za-z0-9]*)$/u.test(name),
    )
  )
    throw new Error(
      'Tutor PDF uses an unexpected or unidentifiable font; install the required fonts and remove fallbacks',
    );
  // Detect edits during compilation before updating either checked-in artifact.
  if (!isDeepStrictEqual(files, sources()))
    throw new Error('Tutor sources changed during compilation; build again');
  const manifest = { schema: 1, compiler: version, files, pdf: sha256(pdf) };
  writeFileSync(pdfPath, pdf);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[tutor] ${version} · ${Object.keys(files).length} inputs · PDF ${manifest.pdf}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3 || !['build', 'check'].includes(process.argv[2])) {
      throw new Error('Usage: node tools/tutor.mjs <build|check>');
    }
    if (process.argv[2] === 'build') buildTutor();
    else {
      checkTutor();
      console.log('[tutor] Source and PDF SHA-256 match the manifest');
    }
  } catch (error) {
    console.error(`tutor: ${error.message}`);
    process.exitCode = 1;
  }
}
