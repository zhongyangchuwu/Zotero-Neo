import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { verifyEngine } from './paper-engine.mjs';
import { buildManifest, root, xpiName } from './release-metadata.mjs';
import { openZip } from './zip.mjs';

export function checkPackage(bytes, source, target) {
  const zip = openZip(bytes);
  const members = zip.names;
  const expected = [
    'LICENSE',
    'bootstrap.js',
    'content/native-ui.js',
    'content/paper-workbench.js',
    'content/visual-library.js',
    'content/visual-library.html',
    'content/engine/visual-worker.mjs',
    'content/engine/visual-layout.mjs',
    'content/engine/inference-session.mjs',
    'content/engine/pdf-host.mjs',
    'content/engine/worker.mjs',
    ...verifyEngine(zip),
    'content/react-runtime.js',
    'content/preferences/pane.js',
    'content/preferences/pane.xhtml',
    'content/tutor.pdf',
    'content/tutor.xhtml',
    'content/zotero-neo.js',
    'icons/icon-128x128.png',
    'icons/icon-16x16.png',
    'icons/icon-256x256.png',
    'icons/icon-32x32.png',
    'icons/icon-48x48.png',
    'icons/icon-64x64.png',
    'icons/icon-96x96.png',
    'licenses/fuzzysort-LICENSE',
    'licenses/react-NOTICE',
    'licenses/react-provenance.json',
    'manifest.json',
  ].sort();

  const sortedMembers = [...members].sort();
  if (JSON.stringify(sortedMembers) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected XPI members:\n${sortedMembers.join('\n')}`);
  }
  for (const member of members) {
    if (member.includes('\\')) throw new Error(`Backslash in XPI member: ${member}`);
    if (/^(?:src|tests|node_modules|vendor|build)\//.test(member)) {
      throw new Error(`Development file packaged: ${member}`);
    }
    if (member.endsWith('.map') || member.endsWith('.ts')) {
      throw new Error(`Source artifact packaged: ${member}`);
    }
  }
  for (const [member, path] of [
    ['LICENSE', 'LICENSE'],
    ['licenses/fuzzysort-LICENSE', 'vendor/fuzzysort/LICENSE'],
    ['licenses/react-NOTICE', 'vendor/react/NOTICE'],
    ['licenses/react-provenance.json', 'vendor/react/provenance.json'],
  ]) {
    if (!zip.read(member).equals(readFileSync(resolve(root, path)))) {
      throw new Error(`Packaged license notice differs from authoritative source: ${member}`);
    }
  }

  for (const member of ['content/tutor.pdf', 'content/tutor.xhtml']) {
    if (!zip.read(member).equals(readFileSync(resolve(root, 'assets/package', member)))) {
      throw new Error(`Packaged tutor resource differs from source: ${member}`);
    }
  }
  if (!zip.read('content/tutor.pdf').subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('Packaged tutor document is not a PDF');
  }

  const manifest = JSON.parse(zip.read('manifest.json').toString('utf8'));
  if (JSON.stringify(manifest) !== JSON.stringify(buildManifest(source, target)))
    throw new Error('Packaged manifest differs from the expected release channel');
  if (manifest.applications?.zotero?.id !== 'zotero-neo@zotero-neo') {
    throw new Error('Packaged manifest has the wrong extension ID');
  }

  for (const script of [
    'bootstrap.js',
    'content/zotero-neo.js',
    'content/preferences/pane.js',
    'content/native-ui.js',
    'content/paper-workbench.js',
    'content/visual-library.js',
    'content/react-runtime.js',
  ]) {
    const source = zip.read(script).toString('utf8');
    if (/^\s*(?:import|export)\s/m.test(source)) {
      throw new Error(`Unbundled module syntax in ${script}`);
    }
  }

  console.log(`[package] OK — ${members.length} deterministic POSIX-path members`);
}

function runCli() {
  if (process.argv.length > 2) throw new Error('Usage: node tools/check-package.mjs');
  const bytes = readFileSync(resolve(root, xpiName));
  if (!bytes.equals(readFileSync(resolve(root, 'build', xpiName))))
    throw new Error('The installable XPI differs from the release archive');
  const source = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
  if (source.version !== JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version)
    throw new Error('The package and manifest versions differ');
  checkPackage(bytes, source);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) runCli();
