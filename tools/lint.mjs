import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { legacyAllowlist } from '../eslint.config.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const eslint = new ESLint({ cwd });
const results = await eslint.lintFiles(['src']);
const keyFor = (group, file, fingerprint) => `${group} ${file} ${fingerprint}`;
const remaining = new Map();
for (const [group, files] of Object.entries(legacyAllowlist)) {
  for (const [file, fingerprints] of Object.entries(files)) {
    for (const fingerprint of fingerprints) {
      const key = keyFor(group, file, fingerprint);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
  }
}

let frozen = 0;
const failures = [];
for (const result of results) {
  if (!result.messages.length) continue;
  const file = relative(cwd, result.filePath).split(sep).join('/');
  const lines = result.source?.split(/\r?\n/u) ?? [];
  const messages = result.messages.filter((message) => {
    const group =
      message.ruleId === '@typescript-eslint/ban-ts-comment'
        ? 'types'
        : /\[(globals|internals|layers|types)\]/u.exec(message.message)?.[1];
    if (!group) return true;
    // Keep the source span, not its absolute line number; repeated diagnostics consume slots.
    const span = lines
      .slice(message.line - 1, message.endLine ?? message.line)
      .map((line) => line.trim());
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([message.ruleId, message.message, span]))
      .digest('hex')
      .slice(0, 16);
    const key = keyFor(group, file, fingerprint);
    const count = remaining.get(key);
    if (!count) return true;
    if (count === 1) remaining.delete(key);
    else remaining.set(key, count - 1);
    frozen++;
    return false;
  });
  if (!messages.length) continue;
  const warningCount = messages.filter(({ severity }) => severity === 1).length;
  failures.push({ ...result, messages, errorCount: messages.length - warningCount, warningCount });
}

if (failures.length) {
  const formatter = await eslint.loadFormatter('stylish');
  process.stderr.write(await formatter.format(failures));
}
for (const [key, count] of remaining) {
  console.error(`Remove ${count} stale legacyAllowlist entr${count === 1 ? 'y' : 'ies'}: ${key}`);
}
if (failures.length || remaining.size) process.exitCode = 1;
else
  console.log(`Architecture lint passed (${results.length} files; ${frozen} frozen diagnostics).`);
