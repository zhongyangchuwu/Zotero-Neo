import { strict as assert } from 'node:assert';
import { cpus } from 'node:os';
import { interactions } from './interactions';
import { reading } from './reading';
import { headings } from './headings';
import { workset } from './workset';
import type { Measure } from './measure';

const smoke = process.argv.includes('--smoke');
const results = new Map<string, object>();
const measure: Measure = async (name, run, samples = 25) => {
  assert(!results.has(name), `Duplicate workload: ${name}`);
  const times: number[] = [];
  global.gc!();
  const before = process.memoryUsage().heapUsed;
  let checksum: number | undefined;
  let first = 0;
  const warmup = smoke ? 1 : 4;
  for (let i = 0; i < warmup + (smoke ? 1 : samples); i++) {
    const start = performance.now();
    const value = await run(i);
    const ms = performance.now() - start;
    assert(Number.isFinite(value), `${name}: missing result`);
    checksum ??= value;
    assert.equal(value, checksum, `${name}: output changed on repetition ${i}`);
    if (!i) first = ms;
    if (i >= warmup) times.push(ms);
  }
  const uncollected = process.memoryUsage().heapUsed - before;
  global.gc!();
  const retained = process.memoryUsage().heapUsed - before;
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
  results.set(name, {
    n: times.length,
    checksum,
    first,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: percentile(1),
    heapBeforeGC: uncollected,
    heapAfterGC: retained,
  });
};

async function main() {
  const onlyWorkset = process.argv.includes('--workset');
  const onlyHeadings = process.argv.includes('--headings');
  if (!onlyWorkset && !onlyHeadings) {
    await interactions(measure);
    await reading(measure);
  }
  const projection = onlyWorkset || smoke ? await workset(measure) : undefined;
  if (smoke) assert.deepEqual(projection, { notifications: 1, visibleReads: 1024 });
  if (onlyHeadings || smoke) await headings(measure);
  console.log(
    JSON.stringify({
      node: process.version,
      cpu: cpus()[0].model,
      platform: process.platform,
      maxRssKiB: process.resourceUsage().maxRSS,
      projection,
      results: Object.fromEntries(results),
    }),
  );
}

void main();
