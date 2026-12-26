// Runs entirely in the debugger's chrome realm. Observe the shipped UI and Gecko's
// own worker registry, not a debug build, simulated progress or an instrumented detector.
export function createMeter(w, check, wait, until) {
  const Ci = Components.interfaces;
  const registry = Components.classes[
    '@mozilla.org/dom/workers/workerdebuggermanager;1'
  ].getService(Ci.nsIWorkerDebuggerManager);
  const memory = Components.classes['@mozilla.org/memory-reporter-manager;1'].getService(
    Ci.nsIMemoryReporterManager,
  );
  const now = () => w.performance.now();
  const round = (n) => Math.round(n * 10) / 10;
  const rss = () => round(memory.resident / 1048576);
  const entry = 'chrome://zotero-neo-ui/content/engine/';
  const historicalPdf = `${entry}pdfjs/legacy/build/pdf.worker.mjs`;
  const hostPdf = 'resource://zotero/reader/pdf/build/pdf.worker.mjs';
  const isPdfWorker = (worker) =>
    worker.url === historicalPdf ||
    (worker.url === hostPdf && worker.parent?.url === `${entry}worker.mjs`);
  const ownedWorkers = () =>
    [...registry.getWorkerDebuggerEnumerator()]
      .map((item) => item.QueryInterface(Ci.nsIWorkerDebugger))
      .filter((worker) => worker.url.startsWith(entry) || isPdfWorker(worker));
  const workers = () => ownedWorkers().map((worker) => worker.url);
  const record = {
    started: 0,
    pdfWorkers: 0,
    inferenceWorkers: 0,
    maxSessions: 0,
    maxConcurrent: 0,
    maxPdfWorkers: 0,
    initialMiB: rss(),
    peakMiB: rss(),
  };
  let sessions = 0;
  const listener = {
    onRegister(worker) {
      if (worker.url === `${entry}worker.mjs`) record.started++;
      if (worker.url === `${entry}inference-session.mjs`) {
        record.inferenceWorkers++;
        record.maxSessions = Math.max(record.maxSessions, ++sessions);
      }
      if (isPdfWorker(worker)) record.pdfWorkers++;
    },
    onUnregister(worker) {
      if (worker.url === `${entry}inference-session.mjs`) sessions--;
    },
  };
  registry.addListener(listener);
  const sample = () => {
    record.peakMiB = Math.max(record.peakMiB, rss());
    const active = ownedWorkers();
    record.maxConcurrent = Math.max(
      record.maxConcurrent,
      active.filter((worker) => worker.url === `${entry}worker.mjs`).length,
    );
    record.maxPdfWorkers = Math.max(record.maxPdfWorkers, active.filter(isPdfWorker).length);
  };
  const interval = w.setInterval(sample, 50);
  async function idle() {
    const start = now();
    while (workers().length) {
      check(now() - start < 3000, `Engine worker still active: ${workers().join(', ')}`);
      await wait(8);
    }
  }
  async function collect() {
    await idle();
    for (let i = 0; i < 3; i++) {
      await wait(45);
      Components.utils.forceGC();
      Components.utils.forceCC();
    }
    await wait(100);
    return rss();
  }
  function observe(root, total) {
    let started = now();
    const initialWorkers = record.started;
    const initialPdf = record.pdfWorkers;
    const initialSessions = record.inferenceWorkers;
    const stats = {
      pages: [],
      beforeMiB: rss(),
      peakMiB: rss(),
      maxFrameMs: 0,
      frames: 0,
      maxTimerGapMs: 0,
    };
    let lastFrame = started;
    let lastTick = started;
    let frameId;
    const frame = () => {
      const time = now();
      if (stats.firstMs === undefined) firstResult();
      stats.maxFrameMs = Math.max(stats.maxFrameMs, time - lastFrame);
      stats.frames++;
      lastFrame = time;
      frameId = w.requestAnimationFrame(frame);
    };
    frameId = w.requestAnimationFrame(frame);
    const tick = w.setInterval(() => {
      const time = now();
      stats.maxTimerGapMs = Math.max(stats.maxTimerGapMs, time - lastTick);
      lastTick = time;
      stats.peakMiB = Math.max(stats.peakMiB, rss());
      record.peakMiB = Math.max(record.peakMiB, stats.peakMiB);
    }, 16);
    const progress = () => root.querySelector('.detection-progress');
    function firstResult() {
      if (stats.firstMs !== undefined || root.dataset.detection !== 'indexing') return;
      const item = root.querySelector('[data-card][aria-label]');
      if (!item) return;
      const { left, right, top, bottom } = item.getBoundingClientRect();
      const doc = root.ownerDocument;
      const x = (Math.max(left, 0) + Math.min(right, doc.defaultView.innerWidth)) / 2;
      const y = Math.max(top, 0);
      const height = Math.min(bottom, doc.defaultView.innerHeight) - y;
      if (
        height <= 0 ||
        ![0.15, 0.5, 0.85].some((at) => item.contains(doc.elementFromPoint(x, y + height * at)))
      )
        return;
      stats.firstMs = round(now() - started);
      stats.firstPage = page();
      stats.firstItem = item.getAttribute('aria-label');
    }
    const page = () => Number(progress()?.dataset.page ?? 0);
    const observeProgress = () => {
      if (root.dataset.detection !== 'indexing') return;
      const n = page();
      if (n && n !== stats.pages.at(-1)) stats.pages.push(n);
    };
    const observer = new w.MutationObserver(observeProgress);
    observer.observe(root, { subtree: true, attributes: true, attributeFilter: ['data-page'] });
    function healthy() {
      if (root.dataset.detection === 'error')
        throw new Error(
          `WASM: ${root.querySelector('.detection-error')?.textContent}; ${JSON.stringify({ record, stats })}`,
        );
      return root.dataset.detection === 'indexing';
    }
    function stop() {
      observer.disconnect();
      w.clearInterval(tick);
      w.cancelAnimationFrame(frameId);
      // A cancelled animation frame may outlive its callback. Stop the meter
      // itself from pinning the retired Reader across the WeakRef check.
      root = null;
      stats.elapsedMs = round(now() - started);
      stats.end = Date.now();
      stats.maxTimerGapMs = round(stats.maxTimerGapMs);
      stats.maxFrameMs = round(stats.maxFrameMs);
      stats.workers = record.started - initialWorkers;
      stats.pdfWorkers = record.pdfWorkers - initialPdf;
      stats.inferenceWorkers = record.inferenceWorkers - initialSessions;
    }
    return {
      clicked(at) {
        started = at;
        stats.start = Date.now() - Math.round(now() - at);
      },
      page,
      stats,
      stop,
      async during(n, condition = () => true) {
        await until(
          () => {
            const streaming = healthy();
            check(
              root.dataset.detection || !stats.pages.length,
              `Index finished before live page ${n}`,
            );
            return streaming && page() >= n && page() < total && condition();
          },
          `Streaming page ${n}`,
          90000,
        );
        check(
          Number(progress().dataset.total) === total && workers().length >= 2,
          'Expected a real indexing Worker and a PDF Worker',
        );
      },
      async finish() {
        await until(
          () => {
            healthy();
            return (
              !root.dataset.detection &&
              root.dataset.indexed === 'true' &&
              root.dataset.source === 'wasm'
            );
          },
          'Complete WASM index',
          120000,
        );
        stop();
        await idle();
        check(
          stats.workers === 1 && stats.pdfWorkers === 1 && stats.inferenceWorkers === 1,
          `Wrong worker lifecycle: ${JSON.stringify(stats)}`,
        );
        check(
          stats.frames > total && stats.maxTimerGapMs < 250,
          `Unresponsive UI: ${JSON.stringify(stats)}`,
        );
        check(
          stats.pages.length === total && stats.pages.every((p, i) => p === i + 1),
          `Skipped progress: ${stats.pages}`,
        );
        stats.afterMiB = await collect();
        return stats;
      },
    };
  }
  return {
    now,
    round,
    rss,
    observe,
    workers,
    record,
    idle,
    collect,
    async close() {
      w.clearInterval(interval);
      registry.removeListener(listener);
      record.afterMiB = await collect();
      record.remainingWorkers = workers().length;
      check(
        record.maxConcurrent <= 1 && record.maxSessions <= 1 && !record.remainingWorkers,
        `Concurrent or retained engine workers: ${JSON.stringify(record)}`,
      );
      return record;
    },
  };
}
