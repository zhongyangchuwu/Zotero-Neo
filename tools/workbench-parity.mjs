import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import release from '../src/core/paper-engine-release.json' with { type: 'json' };

// Coordinates are in PDF points. This permits only floating-point noise, not
// a different detection or a different choice of bounds.
const GEOMETRY_EPSILON = 1e-6;

function validBox(box) {
  return (
    Array.isArray(box) &&
    box.length === 4 &&
    box.every(Number.isFinite) &&
    box[0] < box[2] &&
    box[1] < box[3]
  );
}

function boxIoU(a, b, nullable = false) {
  if (nullable && a === null && b === null) return 1;
  if (!validBox(a) || !validBox(b)) return 0;
  const intersection =
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const areaA = (a[2] - a[0]) * (a[3] - a[1]);
  const areaB = (b[2] - b[0]) * (b[3] - b[1]);
  return intersection / (areaA + areaB - intersection);
}

function category(path, a, b) {
  if (
    path.some((part) =>
      /^(?:subjectBox|captionBox|footnoteBoxes|matchBox|box|width|height)$/u.test(String(part)),
    )
  )
    return 'geometry';
  if (typeof a === 'string' || typeof b === 'string') return 'text';
  return 'value';
}

// Compare every field, including unrecognized future fields, rather than a
// hand-picked subset. Array order remains meaningful below an aligned item.
function differences(a, b, path, result) {
  const typeA = a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
  const typeB = b === null ? 'null' : Array.isArray(b) ? 'array' : typeof b;
  if (typeA !== typeB) {
    result.push({ path, category: category(path, a, b), native: a, cpu: b });
    return;
  }
  if (typeA === 'array') {
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i++) {
      if (i >= a.length || i >= b.length) {
        result.push({
          path: [...path, i],
          category: 'structure',
          native: i < a.length ? a[i] : { missing: true },
          cpu: i < b.length ? b[i] : { missing: true },
        });
      } else differences(a[i], b[i], [...path, i], result);
    }
  } else if (typeA === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) {
        result.push({
          path: [...path, key],
          category: 'structure',
          native: Object.hasOwn(a, key) ? a[key] : { missing: true },
          cpu: Object.hasOwn(b, key) ? b[key] : { missing: true },
        });
      } else differences(a[key], b[key], [...path, key], result);
    }
  } else if (
    a !== b &&
    !(
      typeA === 'number' &&
      category(path, a, b) === 'geometry' &&
      Number.isFinite(a) &&
      Number.isFinite(b) &&
      Math.abs(a - b) <= GEOMETRY_EPSILON
    )
  ) {
    result.push({ path, category: category(path, a, b), native: a, cpu: b });
  }
}

function groupedBy(values, key) {
  const groups = new Map();
  for (const value of values) {
    const id = value?.[key];
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(value);
  }
  return groups;
}

function counts(index) {
  return {
    pages: index.pages.length,
    items: index.items.length,
    mentions: index.items.reduce((sum, item) => sum + (item.mentions?.length ?? 0), 0),
    notes: index.items.filter((item) => item.footnoteText || item.footnoteBoxes?.length).length,
    subpanels: index.items.reduce((sum, item) => sum + (item.subpanels?.length ?? 0), 0),
    bilingualCaptions: index.items.filter(
      (item) =>
        /[\p{Script=Han}]/u.test(item.captionText ?? '') && /[a-z]/iu.test(item.captionText ?? ''),
    ).length,
  };
}

/** Compare two raw indexes without running the engine or accessing the filesystem. */
export function compareIndexes(native, cpu) {
  for (const [name, value] of [
    ['native', native],
    ['cpu', cpu],
  ]) {
    if (!value || !Array.isArray(value.pages) || !Array.isArray(value.items)) {
      throw new Error(`${name} index must contain pages and items arrays`);
    }
  }
  const globalDifferences = [];
  const nativeMeta = { ...native };
  const cpuMeta = { ...cpu };
  delete nativeMeta.pages;
  delete nativeMeta.items;
  delete cpuMeta.pages;
  delete cpuMeta.items;
  differences(nativeMeta, cpuMeta, [], globalDifferences);
  for (const [side, index] of [
    ['native', native],
    ['cpu', cpu],
  ]) {
    if (index.schemaVersion !== '1.0' || index.engineVersion !== release.engineVersion) {
      globalDifferences.push({
        path: [side],
        category: 'structure',
        message: `Expected schemaVersion 1.0 and engineVersion ${release.engineVersion}`,
        schemaVersion: index.schemaVersion,
        engineVersion: index.engineVersion,
      });
    }
  }

  const pageGroups = [groupedBy(native.pages, 'page'), groupedBy(cpu.pages, 'page')];
  for (const page of new Set([...pageGroups[0].keys(), ...pageGroups[1].keys()])) {
    const left = pageGroups[0].get(page) ?? [];
    const right = pageGroups[1].get(page) ?? [];
    if (!Number.isInteger(page) || page < 1 || left.length > 1 || right.length > 1) {
      globalDifferences.push({
        path: ['pages', page],
        category: 'structure',
        message: 'Invalid or duplicate page number',
      });
    }
    differences(left, right, ['pages', page], globalDifferences);
  }

  const groups = [groupedBy(native.items, 'id'), groupedBy(cpu.items, 'id')];
  const itemDetails = [];
  const alignment = { matched: 0, missingNative: 0, missingCpu: 0, pageOrKindMismatch: 0 };
  let minSubjectIoU = 1;
  let minCaptionIoU = 1;
  for (const id of new Set([...groups[0].keys(), ...groups[1].keys()])) {
    const left = groups[0].get(id) ?? [];
    const right = groups[1].get(id) ?? [];
    if (typeof id !== 'string' || !id || left.length > 1 || right.length > 1) {
      globalDifferences.push({
        path: ['items', id],
        category: 'structure',
        message: 'Invalid or duplicate item id',
      });
    }
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const a = left[i];
      const b = right[i];
      if (!a) alignment.missingNative++;
      else if (!b) alignment.missingCpu++;
      else if (a.page !== b.page || a.kind !== b.kind) alignment.pageOrKindMismatch++;
      else alignment.matched++;
      const changes = [];
      if (!a || !b) {
        changes.push({
          path: [],
          category: 'structure',
          message: a ? 'Missing CPU item' : 'Missing native item',
          native: a ?? { missing: true },
          cpu: b ?? { missing: true },
        });
      } else {
        differences(a, b, [], changes);
        for (const [side, item] of [
          ['native', a],
          ['cpu', b],
        ]) {
          if (
            !validBox(item.subjectBox) ||
            !(item.captionBox === null || validBox(item.captionBox))
          ) {
            changes.push({
              path: [],
              category: 'geometry',
              message: `Invalid ${side} subject or caption box`,
            });
          }
        }
      }
      const subjectIoU = a && b ? boxIoU(a.subjectBox, b.subjectBox) : 0;
      const captionIoU = a && b ? boxIoU(a.captionBox, b.captionBox, true) : 0;
      minSubjectIoU = Math.min(minSubjectIoU, subjectIoU);
      minCaptionIoU = Math.min(minCaptionIoU, captionIoU);
      itemDetails.push({
        id: id ?? null,
        nativePage: a?.page ?? null,
        cpuPage: b?.page ?? null,
        nativeKind: a?.kind ?? null,
        cpuKind: b?.kind ?? null,
        subjectIoU,
        captionIoU,
        differences: changes,
      });
    }
  }
  const breakdown = { geometry: 0, text: 0, structure: 0, value: 0 };
  for (const change of [...globalDifferences, ...itemDetails.flatMap((item) => item.differences)])
    breakdown[change.category]++;
  const nativeCounts = counts(native);
  const cpuCounts = counts(cpu);
  return {
    pass: Object.values(breakdown).every((count) => count === 0),
    pages: nativeCounts.pages,
    items: nativeCounts.items,
    mentions: nativeCounts.mentions,
    minSubjectIoU,
    minCaptionIoU,
    nativeCounts,
    cpuCounts,
    alignment,
    breakdown,
    globalDifferences,
    itemDetails,
  };
}

async function runCpu(pdf, engineRoot, modelPath) {
  const env = { ...process.env };
  // Do not inherit the CLI's optional evidence-output paths from the caller.
  for (const key of Object.keys(env)) if (key.startsWith('PDF_FIGURES_V4_')) delete env[key];
  const start = performance.now();
  const child = spawn(
    process.execPath,
    [
      join(engineRoot, 'dist', 'cli.js'),
      '--pipeline',
      'v4',
      '--model',
      modelPath,
      '--index',
      '--no-cache',
      '--',
      pdf,
    ],
    { cwd: engineRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
  });
  const cpuMs = performance.now() - start;
  if (code !== 0)
    throw new Error(
      `CPU index failed (${signal ?? code}): ${Buffer.concat(stderr).toString('utf8')}`,
    );
  let index;
  try {
    index = JSON.parse(Buffer.concat(stdout).toString('utf8'));
  } catch (error) {
    throw new Error(`CPU index returned invalid JSON: ${error.message}`);
  }
  return { index, cpuMs };
}

/** Run one fresh local CPU index and save detailed parity evidence privately. */
export async function compareWithCpu({ pdf, index, engineRoot, modelPath, outputDirectory, name }) {
  for (const [key, value] of Object.entries({ pdf, engineRoot, modelPath, outputDirectory })) {
    if (typeof value !== 'string' || !isAbsolute(value))
      throw new Error(`${key} must be an absolute local path`);
  }
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(name)) {
    throw new Error('name must be a safe filename component');
  }
  const { index: cpu, cpuMs } = await runCpu(pdf, engineRoot, modelPath);
  // The CPU CLI emits the same precise detector index without Neo's mode marker.
  const comparison = compareIndexes(index, { ...cpu, mode: 'precise' });
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const directory = await realpath(outputDirectory);
  const detailsPath = join(directory, `${name}.parity-${randomUUID()}.json`);
  await writeFile(detailsPath, `${JSON.stringify({ name, cpuMs, ...comparison }, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  const { globalDifferences, itemDetails, ...summary } = comparison;
  return { ...summary, cpuMs, detailsPath };
}
