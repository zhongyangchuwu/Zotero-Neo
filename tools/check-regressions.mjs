import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { relative, sep } from 'node:path';

// In CI bind evidence to executions, not to filenames or strings in the test source.
const baseline = 'a2f47c44b456d32687de26931e7c50937363661b';
const root = 'evidence/engineering';
const mode = process.argv[2];
const counts = { test: 0, partial: 0, tree: 0, host: 0, gap: 0, retired: 0 };
// Inspect the index, including symlinks, not machine-specific files under the checkout.
const exclusions = new Map([
  ['A01', /(?:^|\/)\.claude\/settings\.local\.json$/iu],
  ['A70', /^vendor\/(?:.*\/)?\.(?:git)?keep$/iu],
  ['C05', /(?:^|\/)node_modules(?:\/|$)/iu],
]);
const gitPaths = (...args) =>
  execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
const tracked =
  existsSync('.git') || process.env.GITHUB_ACTIONS === 'true' || mode === '--history'
    ? gitPaths('ls-files', '--cached', '-z')
    : null;
const ids = new Set();
const sources = new Set();
const failures = [];
const runs = new Map();
if (mode && mode !== '--history') {
  const report = JSON.parse(readFileSync(mode, 'utf8'));
  for (const file of report.testResults) {
    runs.set(relative('.', file.name).split(sep).join('/'), file.assertionResults);
  }
  if (!report.success || !runs.size) throw new Error('Expected a complete green Vitest report');
}

for (const file of readdirSync(root).filter((path) => path.endsWith('.tsv'))) {
  const lines = readFileSync(`${root}/${file}`, 'utf8').trimEnd().split(/\r?\n/u);
  for (const [i, line] of lines.entries()) {
    const [id, refs, symptom, property, level, anchors, extra] = line.split('\t');
    const fail = (why) => failures.push(`${file}:${i + 1} (${id}) ${why}`);
    if (!/^[A-Z]\d+$/u.test(id) || ids.has(id)) fail('duplicate or malformed ID');
    ids.add(id);
    if (!symptom || !property || !Object.hasOwn(counts, level) || !anchors || extra !== undefined) {
      fail('expected six fields: ID, sources, defect, invariant, status, evidence');
      continue;
    }
    counts[level]++;
    for (const ref of refs.split(',')) {
      if (!/^(?:#[1-9]\d*|[a-f0-9]{10})$/u.test(ref)) fail(`invalid source ${ref}`);
      sources.add(ref);
    }
    const exclusion = exclusions.get(id);
    if (exclusion || level === 'tree') {
      if (!exclusion || level !== 'tree' || anchors !== '-') {
        fail('expected a registered source-tree exclusion');
        continue;
      }
      for (const path of tracked ?? [])
        if (exclusion.test(path)) fail(`tracked local file: ${path}`);
      if (mode === '--history') {
        // The first reference in each such row is an actual tree containing the bad path.
        const bad = refs.split(',')[0];
        if (
          !/^[a-f0-9]{10}$/u.test(bad) ||
          !gitPaths('ls-tree', '-rz', '--name-only', bad).some((path) => exclusion.test(path))
        )
          fail('source exclusion no longer rejects its historical counterexample');
      }
      continue;
    }
    if (anchors === '-') {
      if (level === 'test' || level === 'partial') fail('missing test witness');
      continue;
    }
    for (const anchor of anchors.split(',')) {
      const [path, title] = anchor.split('::');
      if (!/^tests\/[\w/-]+\.test\.ts$/u.test(path) || !(title?.length >= 6)) {
        fail(`invalid witness ${anchor}`);
        continue;
      }
      if (!runs.size) continue;
      // Vitest expands it.each placeholders before emitting the report. Require all
      // matching cases to pass, including skipped cases that would otherwise stay green.
      const pattern = new RegExp(title.split('%s').map(RegExp.escape).join('.+?'), 'u');
      const cases = runs.get(path)?.filter((result) => pattern.test(result.title));
      if (!cases?.length || cases.some((result) => result.status !== 'passed'))
        fail(`no passing witness or hidden failure: ${anchor}`);
    }
  }
}
// B01–05 were the same Link Hint defects as A138–142, A167 and A168 at the merge.
for (const [prefix, start, end] of [
  ['A', 1, 170],
  ['B', 6, 88],
  ['C', 1, 141],
]) {
  for (let n = start; n <= end; n++) {
    const id = prefix + String(n).padStart(2, '0');
    if (!ids.has(id)) failures.push(`missing historical defect ${id}`);
  }
}
if (mode === '--history') {
  const history = execFileSync('git', ['log', '--format=%H%x09%s', baseline], { encoding: 'utf8' });
  const commits = new Set();
  for (const line of history.trimEnd().split('\n')) {
    const sha = line.slice(0, 10);
    commits.add(sha);
    if (/^fix(?:\(| |:)/iu.test(line.slice(41)) && !sources.has(sha))
      failures.push(`unclassified fix ${line}`);
  }
  for (const ref of sources) {
    if (!ref.startsWith('#') && !commits.has(ref)) failures.push(`unknown baseline commit ${ref}`);
  }
  if (commits.size !== 711) failures.push('Need complete Git history at the baseline');
}
console.log({
  ...counts,
  total: ids.size,
  resultFiles: runs.size,
  trackedFiles: tracked?.length ?? null,
});
if (failures.length) throw new Error(failures.join('\n'));
