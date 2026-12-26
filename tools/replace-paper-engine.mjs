import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { archivePath, browserRelease, releasePath } from './paper-engine.mjs';

const [source, expected] = process.argv.slice(2);
if (!source || process.argv.length > 4)
  throw new Error('Usage: npm run engine:replace -- path/to/engine-browser.zip [expected-sha256]');
const bytes = readFileSync(source);
const { files, read, pin } = browserRelease(bytes);
if (expected && expected !== pin.sha256) throw new Error('Source ZIP SHA-256 mismatch');
// Verify every member before touching either released file. The build also checks the pair.
for (const name of Object.keys(files)) read(name);
const id = randomUUID();
const archive = `${archivePath}.${id}`;
const metadata = `${releasePath}.${id}`;
try {
  writeFileSync(archive, bytes, { flag: 'wx' });
  writeFileSync(metadata, JSON.stringify(pin, null, 2) + '\n', { flag: 'wx' });
  renameSync(archive, archivePath);
  renameSync(metadata, releasePath);
} finally {
  rmSync(archive, { force: true });
  rmSync(metadata, { force: true });
}
console.log(
  `Installed pdf-figures ${pin.engineVersion} · ${Object.keys(files).length} files · ${pin.sha256}`,
);
