// Serialized into Zotero's chrome debugger. All measured UI is from the installed archive.
export async function measureBaseline(mouse, createMeter, options) {
  const { AddonManager } = ChromeUtils.importESModule(
    'resource://gre/modules/AddonManager.sys.mjs',
  );
  const { setTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function check(ok, message) {
    if (!ok) throw new Error(message);
  }
  async function until(read, message, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    do {
      const value = read();
      if (value) return value;
      await wait(35);
    } while (Date.now() < deadline);
    throw new Error(typeof message === 'function' ? message() : message);
  }
  const { kind, id, version, papers, profile, data, xpi } = options;
  check(
    Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path === profile,
    'Wrong profile',
  );
  const w = await until(
    () => {
      const win = Services.wm.getMostRecentWindow('navigator:browser');
      return win?.Zotero?.initialized && win.Zotero_Tabs?.selectedID && win;
    },
    'Zotero initialization',
    30_000,
  );
  const z = w.Zotero;
  const tabs = w.Zotero_Tabs;
  await z.uiReadyPromise;
  check(z.DataDirectory.dir === data && data !== profile, 'Wrong Zotero data directory');
  check(z.version.startsWith('11.'), `Expected Zotero 11, got ${z.version}`);
  check(!(await AddonManager.getAddonByID(id)), 'Baseline add-on already installed');
  check(
    !(await z.DB.valueQueryAsync('SELECT COUNT(*) FROM items')),
    'Disposable library is not empty',
  );
  await (await AddonManager.getInstallForFile(z.File.pathToFile(xpi))).install();
  const addon = await AddonManager.getAddonByID(id);
  check(
    addon?.isActive && !addon.temporarilyInstalled && addon.version === version,
    'Wrong XPI installed',
  );
  const neo = kind === 'neo';
  if (neo) {
    await until(() => z.Neo, 'Neo add-on did not start');
    const dismiss = w.document.querySelector('#zotero-neo-invitation button:last-child');
    if (dismiss) (await click(dismiss))();
  }
  w.focus();
  w.resizeTo(1280, 900);
  const attachments = [];
  for (const { file, name } of papers) {
    attachments.push(
      await z.Attachments.importFromFile({
        file,
        libraryID: z.Libraries.userLibraryID,
        contentType: 'application/pdf',
        title: name,
      }),
    );
  }
  // Start the repo's worker/RSS meter before ordinary Reader prewarm can begin.
  const meter = createMeter(w, check, wait, until);
  async function click(node) {
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    await wait(60);
    const { left, top, width, height } = node.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    const hit = node.ownerDocument.elementFromPoint(x, y);
    check(
      node.contains(hit),
      `Control ${node.outerHTML.slice(0, 160)} obscured by ${hit?.className}`,
    );
    return () => {
      const owner = node.ownerDocument.defaultView;
      mouse(owner, 'mousemove', x, y);
      const start = Date.now();
      const started = w.performance.now();
      mouse(owner, 'mousedown', x, y);
      mouse(owner, 'mouseup', x, y);
      return { start, started };
    };
  }
  async function scan(item, { name, pages }) {
    const previousInferenceWorkers = meter.record.inferenceWorkers;
    await z.Reader.open(item.id, { pageIndex: 1 });
    const reader = await until(
      () => {
        const current = z.Reader.getByTabID(tabs.selectedID);
        const app = current?._internalReader?._primaryView?._iframeWindow?.PDFViewerApplication;
        return (
          current?.itemID === item.id &&
          app?.pdfDocument?.numPages === pages &&
          app.pdfViewer?.getPageView(1)?.div &&
          current
        );
      },
      'Reader did not load the expected attachment and page count',
      30_000,
    );
    await reader._initPromise;
    const pdfFrame = reader._internalReader._primaryView._iframeWindow;
    await pdfFrame.PDFViewerApplication.pdfViewer.pagesPromise;
    // Figure extends the surrounding Reader sidebar. Neo lives in the inner PDF.
    const frame = neo ? pdfFrame : reader._iframeWindow;
    const doc = frame.document;
    const root = () => (neo ? doc.getElementById('neo-paper-workbench') : doc);
    if (!neo) {
      reader._internalReader.toggleSidebar(true);
      const tab = await until(() => {
        const node = doc.getElementById('zoterofigure-sidebar-tab');
        return node?.getBoundingClientRect().width && node;
      }, 'Missing stock Figure Reader tab');
      (await click(tab))();
    }
    const control = () =>
      root()?.querySelector(neo ? '.paper-launcher' : '.zoterofigure-analysis-action');
    const cards = () =>
      root()?.querySelectorAll(
        neo ? '[data-card]' : '.zoterofigure-sidebar-list .zoterofigure-sidebar-card',
      ) ?? [];
    const progress = () =>
      root()?.querySelector(neo ? '.detection-progress' : '.zoterofigure-analysis-progress');
    const startButton = await until(
      () => {
        const node = neo ? control() : root()?.querySelector('.zoterofigure-sidebar-empty-action');
        return (
          node &&
          !node.disabled &&
          node.getClientRects().length &&
          (!neo || node.textContent === 'Index figures') &&
          node
        );
      },
      'Missing cold scan action',
      30_000,
    );
    await wait(1600); // Match Track E's ordinary Reader idle before the scan click.
    check(
      !cards().length && root()?.dataset?.indexed !== 'true',
      'Pre-existing results in a cold profile',
    );
    const press = await click(startButton);

    function inViewport(node) {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      const x1 = Math.max(0, left),
        x2 = Math.min(frame.innerWidth, right);
      const y1 = Math.max(0, top),
        y2 = Math.min(frame.innerHeight, bottom);
      if (x2 <= x1 || y2 <= y1 || frame.getComputedStyle(node).visibility !== 'visible')
        return false;
      // Hit-test inside the viewport, including cards partially clipped by their scroll pane.
      return [0.15, 0.5, 0.85].some((fraction) =>
        node.contains(doc.elementFromPoint(x1 + (x2 - x1) / 2, y1 + (y2 - y1) * fraction)),
      );
    }
    function completion() {
      const status = progress();
      if (neo) {
        const { detection, indexed, source } = root()?.dataset ?? {};
        check(
          detection !== 'error',
          root()?.querySelector('.detection-error')?.textContent ?? 'Neo scan failed',
        );
        return !detection && indexed === 'true' && source === 'v4.1';
      }
      check(
        !status?.matches('.is-error,.is-cancelled'),
        status?.textContent ?? 'Figure scan failed',
      );
      return (
        status?.matches('.is-success[aria-valuenow="100"]') &&
        control()?.getAttribute('aria-busy') !== 'true'
      );
    }
    let first;
    let complete;
    let end;
    let completionStatus;
    let peak = meter.rss();
    const rssTimer = w.setInterval(() => {
      peak = Math.max(peak, meter.rss());
    }, 16);
    let start, started;
    try {
      ({ start, started } = press());
      const deadline = started + 150_000;
      for (;;) {
        const now = meter.now();
        if (!complete && completion()) {
          peak = Math.max(peak, meter.rss());
          complete = now;
          end = Date.now();
          completionStatus = progress()?.textContent?.trim();
          w.clearInterval(rssTimer);
        }
        if (!first) {
          for (const card of cards()) {
            const label = card.getAttribute('aria-label')?.trim();
            if (label && inViewport(card)) {
              first = { at: now, label, whileIndexing: !complete };
              break;
            }
          }
        }
        if (complete && first) break;
        check(
          now < deadline && (!complete || now - complete < 10_000),
          `Scan or card timed out: ${JSON.stringify({ state: root()?.dataset, progress: progress()?.outerHTML?.slice(0, 450), cards: cards().length, first: cards()[0]?.outerHTML.slice(0, 250) })}`,
        );
        // Frame-align observations, with a timer fallback if Gecko throttles rendering.
        await new Promise((resolve) => {
          const frameId = w.requestAnimationFrame(() => {
            w.clearTimeout(timer);
            resolve();
          });
          const timer = w.setTimeout(() => {
            w.cancelAnimationFrame(frameId);
            resolve();
          }, 100);
        });
      }
    } finally {
      w.clearInterval(rssTimer);
    }
    const inferenceWorkers = meter.record.inferenceWorkers - previousInferenceWorkers;
    const maxSessions = meter.record.maxSessions;
    if (neo)
      check(
        inferenceWorkers === 1 && maxSessions === 1,
        `Expected one ORT session, observed ${inferenceWorkers}/${maxSessions}`,
      );
    return {
      name,
      pages,
      start,
      end,
      firstVisibleResultMs: meter.round(first.at - started),
      firstResultLabel: first.label,
      firstResultWhileIndexing: first.whileIndexing,
      totalColdMs: meter.round(complete - started),
      peakMainRssMiB: peak,
      resultCount: cards().length,
      ...(completionStatus ? { completionStatus } : {}),
      ...(neo ? { inferenceWorkers, maxSessions, engine: root().dataset.source } : {}),
    };
  }

  const result = {
    zotero: {
      version: z.version,
      build: Services.appinfo.appBuildID,
      gecko: Services.appinfo.platformVersion,
    },
    scans: [],
  };
  for (const [index, paper] of papers.entries()) {
    try {
      result.scans.push(await scan(attachments[index], paper));
    } catch (error) {
      result.failure = { paper: paper.name, message: String(error), stack: error.stack };
      break;
    }
  }
  // The caller quits the disposable process immediately; no GC or worker control in the probe.
  return result;
}
