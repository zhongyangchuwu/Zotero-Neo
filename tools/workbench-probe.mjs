// Serialized by verify-workbench.mjs into Zotero's privileged debugger, with no access to Node globals.
export async function exercise(mouse, options, createMeter, exerciseVisuals, exerciseBatch) {
  const { profile, data, xpi, file, second, hash, secondHash, cache, restart } = options;
  const { AddonManager } = ChromeUtils.importESModule(
    'resource://gre/modules/AddonManager.sys.mjs',
  );
  const { setTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const wait = (ms) => {
    const { promise, resolve } = Promise.withResolvers();
    setTimeout(resolve, ms);
    return promise;
  };
  const check = (state, label) => {
    if (!state) throw new Error(label);
  };
  const checks = [];
  const images = {};
  const id = 'zotero-neo@zotero-neo';
  let w, z, tabs, reader, frame, app, doc;
  const root = () =>
    doc && !Components.utils.isDeadWrapper(doc) ? doc.getElementById('neo-paper-workbench') : null;
  const query = (selector) => root()?.querySelector(selector);
  const hostErrors = [];
  const monitor = {
    observe(message) {
      if (!(message instanceof Components.interfaces.nsIScriptError)) return;
      if (message.sourceName && !(message.flags & 1))
        hostErrors.push(
          `${message.sourceName.split('/').pop()}:${message.lineNumber} ${message.errorMessage} (${tabs?.selectedType ?? 'startup'}, after ${checks.at(-1) ?? 'startup'})`,
        );
    },
  };
  if (exerciseVisuals || options.threadProbe) {
    for (const message of Services.console.getMessageArray()) monitor.observe(message);
    Services.console.registerListener(monitor);
  }
  const consoleErrors = () =>
    Services.console
      .getMessageArray()
      .filter((m) => /zotero-neo|paper-workbench/.test(m.sourceName ?? '') && !(m.flags & 1))
      .map((m) => `${m.sourceName.split('/').pop()}:${m.lineNumber}`);
  async function until(predicate, label, ms = 5000) {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() >= deadline) {
        const details = {
          checks,
          available: Boolean(z?.Neo),
          url: doc?.documentURI,
          page: app?.pdfViewer?.currentPageNumber,
          visible: app?.pdfViewer?._getVisiblePages().views.map(({ id }) => id),
          tools: root()?.dataset?.tools,
          detection: root()?.dataset?.detection,
          progress: query('.detection-progress')?.textContent,
          focus: w?.document.activeElement?.id,
          notice: query('.workbench-notice')?.textContent,
          launcher: query('.paper-launcher')?.textContent,
          error: query('[role=alert]')?.textContent,
          status: query('dialog[open] [role=status]')?.textContent,
          active: doc?.activeElement?.className,
          state: root()?.dataset?.mode,
          errors: consoleErrors().slice(-5),
        };
        throw new Error(`${label}: ${JSON.stringify(details)}`);
      }
      await wait(35);
    }
  }
  check(
    Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path === profile,
    'Wrong profile',
  );
  await until(
    () => {
      w = Services.wm.getMostRecentWindow('navigator:browser');
      z = w?.Zotero;
      tabs = w?.Zotero_Tabs;
      return z?.initialized && tabs?.selectedID;
    },
    'Zotero initialization',
    30000,
  );
  await z.initializationPromise;
  check(
    z.DataDirectory.dir === data && z.version.startsWith('11.') && profile !== data,
    'Wrong data directory or Zotero version',
  );
  w.focus();
  const meter = createMeter(w, check, wait, until);
  const secondCache = `${profile}/zotero-neo/paper-workbench/${secondHash}`;
  const secondIndex = `${secondCache}/index.${secondHash}.json`;
  const noIndex = async (directory) => {
    if (!(await IOUtils.exists(directory))) return;
    const files = await IOUtils.getChildren(directory);
    check(
      !files.some((name) => /\/(?:index\.|\.neo-paper-stage)/.test(name)),
      'Unexpected partial or preloaded index',
    );
  };
  w.resizeTo(1280, 900);
  const libraries = z.Libraries.userLibraryID;
  let addon = await AddonManager.getAddonByID(id);
  const figureID = 'zoterofigure@polygon.org';
  const figureTab = () => reader?._iframeWindow.document.getElementById('zoterofigure-sidebar-tab');
  const figureLauncher = () =>
    reader?._iframeWindow.document.querySelector('.zoterofigure-sidebar-empty-action');
  let figure;
  let attachment = options.attachment;
  async function installXpi() {
    const install = await AddonManager.getInstallForFile(z.File.pathToFile(xpi));
    await install.install();
    addon = await AddonManager.getAddonByID(id);
    await until(() => addon?.isActive && z.Neo, 'Neo startup');
  }
  if (!restart) {
    check(
      !addon && !(await z.DB.valueQueryAsync('SELECT COUNT(*) FROM items')),
      'Expected an empty disposable profile',
    );
    await installXpi();
  } else {
    await until(() => addon?.isActive && z.Neo, 'Neo startup after restart');
    if (options.stage === 'upgrade') await installXpi();
  }
  if (options.figureXpi) {
    if (!restart) {
      const install = await AddonManager.getInstallForFile(z.File.pathToFile(options.figureXpi));
      await install.install();
    }
    figure = await AddonManager.getAddonByID(figureID);
    check(
      figure?.isActive && figure.version === '1.0.9',
      'Expected the real Zotero Figure 1.0.9 companion',
    );
    checks.push('Zotero Neo and Zotero Figure installed together');
  }
  if (options.stage !== 'legacy') {
    await until(() => z.ZoteroNeo?.api?.version === 1, 'Public API v1');
    for (const name of [
      'getIndexSummary',
      'enqueueBatchIndex',
      'openComparison',
      'indexFigures',
      'compareFigures',
    ])
      check(typeof z.ZoteroNeo.api[name] === 'function', `Missing external API ${name}`);
    checks.push('Public API v1 and Bases entry points active');
  }
  check(
    !addon.temporarilyInstalled && addon.version === options.version,
    'Expected persistent XPI installation',
  );
  checks.push(restart ? 'persistent XPI after restart' : 'permanent XPI installation');
  w.document.querySelector('#zotero-neo-invitation button:last-child')?.click();
  if (options.threadProbe) {
    const probe = new w.Worker('chrome://zotero-neo-ui/content/engine/thread-probe.mjs', {
      type: 'module',
    });
    let threads, failure;
    try {
      probe.onmessage = ({ data }) => {
        threads = data;
      };
      probe.onerror = (event) => {
        failure = event.message;
      };
      const binary = await IOUtils.read(options.modelFile);
      probe.postMessage(
        {
          model: binary.subarray(0, options.pack.modelBytes),
          wasm: binary.subarray(options.pack.modelBytes),
        },
        [binary.buffer],
      );
      await until(() => threads || failure, 'ORT shared-memory forward pass', 45000);
      check(
        !failure && threads && !threads.failure,
        `ORT thread probe: ${failure ?? threads?.failure}`,
      );
      check(
        threads.requested === 2 &&
          threads.shape?.join() === '1,14,8400' &&
          threads.effective === threads.concurrency &&
          (threads.effective === 2 ? threads.transfer : threads.effective === 1),
        `Unexpected ORT runtime: ${JSON.stringify(threads)}`,
      );
      checks.push('Real ORT numThreads: 2 request, message cloning and forward pass');
    } finally {
      probe.terminate();
      Services.console.unregisterListener(monitor);
    }
    await addon.uninstall();
    const memory = await meter.close();
    check(!hostErrors.length && !('ZoteroNeo' in z), `Thread probe cleanup: ${hostErrors}`);
    return {
      version: z.version,
      gecko: Services.appinfo.platformVersion,
      threads,
      checks,
      memory,
      errors: hostErrors,
      images,
    };
  }
  if (exerciseVisuals) attachment ??= [];
  else if (!restart) {
    await noIndex(cache);
    await noIndex(secondCache);
    checks.push('empty profile; no precomputed detections');
    const prefs = z.Utilities.Internal.openPreferences('zotero-neo-prefs');
    const control = (name) => prefs.document.getElementById(`zv-paper-model-${name}`);
    try {
      const ready = () =>
        control('status')?.dataset.state === 'ready' && !control('recheck').disabled;
      await until(ready, 'Local model preference status', 12000);
      for (const name of ['download', 'import', 'recheck', 'delete'])
        check(visible(control(name)), `Missing model control: ${name}`);
      await click(control('recheck'));
      await until(ready, 'Verify installed model');
      await snapshot('28-zotero-model', prefs);
      checks.push(`preferences: ${control('status').textContent}`);
    } finally {
      prefs.close();
      w.focus();
    }
    const first = await z.Attachments.importFromFile({
      file,
      libraryID: libraries,
      title: 'Friction velocity · bilingual figures',
    });
    const other = await z.Attachments.importFromFile({
      file: second,
      libraryID: libraries,
      title: 'Hematologic indices · tables',
    });
    attachment = [first.id, other.id];
  }
  const [firstID, secondID] = attachment;
  async function select(itemID, pageIndex) {
    await z.Reader.open(itemID, { pageIndex });
    await until(
      () => {
        reader = z.Reader.getByTabID(tabs.selectedID);
        frame = reader?._internalReader?._primaryView?._iframeWindow;
        app = frame?.PDFViewerApplication;
        doc = frame?.document;
        return (
          reader?.itemID === itemID &&
          app?.pdfDocument &&
          app.pdfViewer?.getPageView(pageIndex)?.div &&
          root()
        );
      },
      'Native Reader attachment',
      25000,
    );
    await until(
      () =>
        root()?.dataset.indexed === 'true' ||
        root()?.dataset.detection === 'indexing' ||
        query('.paper-launcher')?.textContent === 'Index figures',
      'Figure index',
      30000,
    );
  }
  function visible(node) {
    return Boolean(node?.getClientRects().length);
  }
  const button = (name) =>
    [...(root()?.querySelectorAll('button') ?? [])].find(
      (node) =>
        visible(node) &&
        !node.closest('[inert]') &&
        (node.textContent === name || node.getAttribute('aria-label') === name),
    );
  function point(node) {
    const rect = node.getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2];
  }
  async function click(node, settle = 60) {
    if (typeof node === 'string') {
      const name = node;
      await until(() => button(name) && !button(name).disabled, `Button ${name}`);
      node = button(name);
    }
    check(visible(node), 'Control is not visible');
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    await wait(60);
    const [x, y] = point(node);
    const hit = node.ownerDocument.elementFromPoint(x, y);
    check(node.contains(hit), `Obscured ${node.className} by ${hit?.className} at ${x},${y}`);
    const start = meter.now();
    for (const event of ['mousemove', 'mousedown', 'mouseup'])
      mouse(node.ownerDocument.defaultView, event, x, y);
    if (settle) await wait(settle);
    return start;
  }
  async function saveWithKey() {
    check(!query('.pvi-byok-settings input[type=password]'), 'Secret field inside the PDF');
    const enter = async () => {
      let prompt;
      await until(
        () => {
          prompt = Services.wm.getMostRecentWindow(null)?.document;
          return (
            prompt?.documentURI === 'chrome://global/content/commonDialog.xhtml' &&
            prompt
              .getElementById('infoBody')
              ?.textContent.includes(`API key for ${options.endpoint}`) &&
            visible(prompt.getElementById('password1Textbox'))
          );
        },
        'Native credential prompt',
        8000,
      );
      const field = prompt.getElementById('password1Textbox');
      check(field.type === 'password' && !field.value, 'Key prompt must be masked and blank');
      field.value = `offline-test-${w.crypto.randomUUID()}`;
      prompt.getElementById('commonDialog').acceptDialog();
    };
    await Promise.all([enter(), click('Save settings')]);
  }
  async function snapshot(name, target = w) {
    await wait(200);
    const bitmap = await target.browsingContext.currentWindowGlobal.drawSnapshot(
      null,
      1,
      'rgb(255,255,255)',
    );
    const canvas = w.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    images[name] = canvas.toDataURL('image/png').split(',')[1];
    canvas.width = canvas.height = 0;
  }
  const tip = Components.classes['@mozilla.org/text-input-processor;1'].createInstance(
    Components.interfaces.nsITextInputProcessor,
  );
  function key(name, ctrl = false, alt = false) {
    check(tip.beginInputTransactionForTests(w), 'Gecko declined keyboard input');
    const [code, keyCode] = {
      ' ': ['Space', 32],
      Escape: ['Escape', 27],
      '/': ['Slash', 191],
      PageDown: ['PageDown', 34],
      ArrowUp: ['ArrowUp', 38],
      ArrowDown: ['ArrowDown', 40],
      Enter: ['Enter', 13],
      '-': ['Minus', 189],
    }[name] ?? [
      /^\d$/.test(name) ? `Digit${name}` : `Key${name.toUpperCase()}`,
      name.toUpperCase().charCodeAt(0),
    ];
    const modifier = new w.KeyboardEvent(
      '',
      alt
        ? { key: 'Alt', code: 'AltLeft', keyCode: 18 }
        : { key: 'Control', code: 'ControlLeft', keyCode: 17 },
    );
    if (ctrl || alt) tip.keydown(modifier);
    const event = new w.KeyboardEvent('', { key: name, code, keyCode, ctrlKey: ctrl, altKey: alt });
    tip.keydown(event);
    tip.keyup(event);
    if (ctrl || alt) tip.keyup(modifier);
  }
  const read = async (name) => JSON.parse(await IOUtils.readUTF8(`${cache}/${name}.${hash}.json`));
  async function inspectCard(id) {
    // Thumbnails are lazy. Scroll the card into view through click() before waiting for pixels.
    await click(query(`[data-card="${id}"]`));
    await until(
      () => query(`[data-lightbox="${id}"] canvas`)?.width > 10,
      `Rendered inspector for ${id}`,
    );
  }
  const readings = async () => {
    await inspectCard('fig-1');
    await click('Read figure with context');
    await until(
      () =>
        query('dialog[open]')?.innerText.includes('Review the payload') ||
        query('dialog[open]')?.innerText.includes('Loaded from local cache.'),
      'BYOK preview or cache',
    );
  };
  const retired = [];
  function workbenchListeners(targets) {
    const listeners = [];
    for (const target of targets) {
      for (const { listenerObject } of Services.els.getListenerInfoFor(target)) {
        // Bound native Reader handlers have no script location (NS_ERROR_ILLEGAL_VALUE).
        if (typeof listenerObject !== 'function' || listenerObject.name.startsWith('bound '))
          continue;
        const location = Components.utils.getFunctionSourceLocation(listenerObject);
        if (location?.filename?.endsWith('/paper-workbench.js')) listeners.push(listenerObject);
      }
    }
    return listeners;
  }
  function remember() {
    const targets = [frame, doc, app.pdfViewer.container];
    const listeners = workbenchListeners(targets);
    const active = listeners.length;
    check(active > 0, 'No live workbench listeners identified');
    const canvas = [...root().querySelectorAll('canvas')];
    for (const object of [
      root(),
      ...root().querySelectorAll('*'),
      doc.getElementById('neo-paper-style'),
      ...listeners,
      ...doc.querySelectorAll(
        '.neo-paper-references, .neo-paper-references *, .neo-paper-flash, .neo-paper-flash *',
      ),
    ]) {
      // Use the PDF realm, not a weak reference to a short-lived chrome wrapper.
      const ref = new frame.WeakRef(object);
      check(
        Components.utils.waiveXrays(ref.deref()) === Components.utils.waiveXrays(object),
        'Could not track Reader object',
      );
      retired.push(ref);
    }
    return {
      doc,
      root: root(),
      proxy: app.pdfDocument,
      worker: app.pdfLoadingTask?._worker,
      app,
      view: reader._internalReader._primaryView,
      linkHandler: reader._internalReader._primaryView._getSelectableOverlay,
      targets,
      active,
      canvas,
    };
  }
  async function released(previous) {
    await until(() => previous.root.dataset.released, 'Drained render and text tasks');
    const stats = JSON.parse(previous.root.dataset.released);
    check(
      stats.closed &&
        stats.pages === 0 &&
        stats.cacheEntries === 0 &&
        stats.cachedPixels === 0 &&
        stats.activeRenders === 0 &&
        stats.activeTextReads === 0,
      'Retained workbench resources',
    );
    check(
      !previous.root.isConnected &&
        !previous.doc.querySelector(
          '#neo-paper-workbench,#neo-paper-style,.neo-paper-references,.neo-paper-flash',
        ) &&
        !previous.doc
          .querySelector('#viewerContainer')
          .style.getPropertyValue('--neo-paper-insets'),
      'DOM or viewer insets retained',
    );
    check(
      previous.canvas.every((c) => c.width === 0 && c.height === 0),
      'Canvas retained backing pixels',
    );
    check(
      previous.app.pdfDocument === previous.proxy &&
        previous.app.pdfLoadingTask?._worker === previous.worker,
      'Reader-owned PDF or worker replaced',
    );
    check(
      previous.view._getSelectableOverlay !== previous.linkHandler,
      'Reader link filter retained',
    );
    const retained = workbenchListeners(previous.targets).length;
    check(retained === 0, 'Workbench listeners retained after release');
    stats.listeners = { active: previous.active, retained };
    previous.root = previous.linkHandler = null;
    previous.canvas.length = 0;
    return stats;
  }
  async function checkCollection() {
    // Collect while the original PDF realm is still alive; unloading it would invalidate the probes.
    for (let i = 0; i < 3; i++) {
      await wait(50);
      Components.utils.forceGC();
      Components.utils.forceCC();
    }
    await wait(50);
    const surviving = retired.flatMap((ref) => {
      const object = ref.deref();
      return object ? [object.id || object.className || object.localName || object.name] : [];
    });
    check(
      !surviving.length,
      `Still reachable after GC: ${surviving.length}/${retired.length} (${surviving.slice(0, 5).join(', ')})`,
    );
    return { observed: retired.length, retained: surviving.length };
  }
  async function followTab(next) {
    await until(() => {
      reader = z.Reader.getByTabID(tabs.selectedID);
      frame = reader?._internalReader?._primaryView?._iframeWindow;
      doc = frame?.document;
      app = frame?.PDFViewerApplication;
      return (
        reader?.tabID === next &&
        root()?.dataset.indexed === 'true' &&
        root().dataset.source === 'profile'
      );
    }, 'Reattach after tab switch');
    check(doc.querySelectorAll('#neo-paper-workbench').length === 1, 'Duplicate attachment');
  }
  async function inspectLongTable() {
    const detected = JSON.parse(await IOUtils.readUTF8(secondIndex));
    const table = detected.items.find(
      (item) => item.kind === 'table' && item.footnoteText && item.footnoteBoxes.length,
    );
    check(
      detected.docHash === secondHash &&
        detected.mode === 'precise' &&
        detected.engineVersion === options.engineVersion &&
        table,
      'Long table notes were lost',
    );
    await inspectCard(table.id);
    const notes = () => query(`[data-lightbox="${table.id}"] [data-footnotes="${table.id}"]`);
    await click(notes().querySelector('summary'));
    await until(() => notes().open && visible(notes().querySelector('p')), 'Live table notes');
    check(
      notes().querySelector('p').textContent === table.footnoteText,
      'Displayed note differs from the engine output',
    );
    await snapshot('27-zotero-table');
    await click('Close inspector');
    result.detected = detected.items.length;
    checks.push('second attachment: long table, full footnote text and vector inspection');
  }
  const result = {
    version: z.version,
    build: Services.appinfo.appBuildID,
    gecko: Services.appinfo.platformVersion,
    addonVersion: addon.version,
    restart,
    attachment,
    checks,
    images,
  };
  if (exerciseVisuals) {
    try {
      return await exerciseVisuals({
        options,
        w,
        z,
        tabs,
        addon,
        AddonManager,
        id,
        result,
        checks,
        meter,
        wait,
        check,
        until,
        mouse,
        point,
        visible,
        query,
        root,
        button,
        click,
        saveWithKey,
        key,
        followTab,
        inspectCard,
        inspectLongTable,
        snapshot,
        select,
        remember,
        released,
        checkCollection,
        noIndex,
        secondCache,
        hostErrors,
        exerciseBatch,
      });
    } finally {
      Services.console.unregisterListener(monitor);
    }
  }
  async function complete(name, trigger, interact) {
    const scan = meter.observe(root(), app.pdfDocument.numPages);
    await click(trigger);
    await scan.during(1);
    const bar = query('.detection-track');
    check(
      visible(bar) &&
        bar.max === app.pdfDocument.numPages &&
        bar.value >= 1 &&
        visible(button('Cancel')),
      'Missing live progress or Cancel',
    );
    await interact(scan);
    result[name] = await scan.finish();
    checks.push(
      `${name}: complete ${options.engineVersion} WASM, sequential progress, bounded UI latency, both workers released`,
    );
  }
  async function interrupt(closeTab) {
    const total = app.pdfDocument.numPages;
    const target = reader.tabID;
    const scan = meter.observe(root(), total);
    await click('Index figures');
    await scan.during(1);
    if (closeTab) {
      const launched = meter.record.started;
      await select(firstID, 5);
      await click('Figure tools');
      await click('Re-index figures');
      await until(() => root().dataset.detection === 'queued', 'Second scan queued');
      check(meter.record.started === launched, 'A queued tab started a concurrent worker');
      await click('Cancel');
      await until(
        () => !root().dataset.detection && root().dataset.indexed === 'true',
        'Previous index restored after queue cancellation',
      );
      await select(secondID, 2);
      check(reader.tabID === target, 'Backgrounded scan lost its Reader');
      checks.push('background scan, FIFO admission and queued cancellation');
    }
    await scan.during(Math.ceil(total / 2));
    const at = scan.page();
    const before = meter.rss();
    const started = closeTab ? meter.now() : await click('Cancel', 0);
    if (closeTab) tabs.close(target);
    await meter.idle();
    const delayMs = meter.round(meter.now() - started);
    scan.stop();
    const last = scan.stats.pages.at(-1);
    check(last <= at + 1 && delayMs < 1000, `Slow cancellation: ${at} → ${last} in ${delayMs}ms`);
    if (closeTab) await until(() => !z.Reader.getByTabID(target), 'Close a running attachment');
    else
      await until(
        () => !root().dataset.detection && button('Index figures'),
        'Cancel restored launcher',
      );
    const afterMiB = await meter.collect();
    await noIndex(secondCache);
    checks.push(
      `${closeTab ? 'close tab' : 'Cancel'} mid-scan: no worker, partial index or staging file`,
    );
    return { at, last, total, delayMs, beforeMiB: before, peakMiB: scan.stats.peakMiB, afterMiB };
  }
  const opened = meter.now();
  await select(firstID, 5);
  if (!restart) {
    await reader._initPromise;
    await app.pdfViewer.pagesPromise;
    await noIndex(cache);
    await complete('paper06', 'Index figures', async (scan) => {
      const clickAt = await click('Reader', 0);
      await until(() => root().dataset.mode === 'reader', 'Read during inference');
      scan.stats.clickMs = meter.round(meter.now() - clickAt);
      const viewer = app.pdfViewer;
      viewer.container.focus();
      const top = viewer.container.scrollTop;
      const scrollAt = meter.now();
      key('PageDown');
      await until(() => viewer.container.scrollTop !== top, 'Native scroll during indexing');
      scan.stats.scrollMs = meter.round(meter.now() - scrollAt);
      await until(() => !reader._internalReader._primaryView._scrolling, 'Settled during scan');
      viewer.scrollPageIntoView(Components.utils.cloneInto({ pageNumber: 6 }, frame));
      await scan.during(
        6,
        () =>
          query('[data-directory-item]') &&
          doc.querySelector('.page[data-page-number="6"] [data-mention]'),
      );
      scan.stats.liveAtPage = scan.page();
      await noIndex(cache);
      await click('Gallery');
      await scan.during(6, () => query('[data-card] canvas')?.width > 10);
      await click(query('[data-card]'));
      await scan.during(6, () => visible(query('[data-lightbox] canvas')));
      check(
        button('Edit boxes')?.disabled || !button('Edit boxes'),
        'Partial results can be edited',
      );
      await click('Close inspector');
      await scan.during(8, () => root().querySelectorAll('[data-card] canvas').length > 1);
      await snapshot('25-zotero-progress');
      check(root().dataset.detection === 'indexing', 'Stream screenshot was taken too late');
      checks.push(
        'native click, PageDown, provisional reference, directory and live inspection before commit',
      );
    });
    await click('Close figure tools');
  } else {
    result.openMs = meter.round(meter.now() - opened);
    result.cacheMs = meter.round(Number(root().dataset.cacheMs));
    check(
      Number.isFinite(result.cacheMs) && result.cacheMs < 1000 && meter.record.started === 0,
      'Cache miss or slow profile read',
    );
    checks.push('millisecond cache hit without launching WASM');
  }
  check(
    root().dataset.hash === hash &&
      root().dataset.source === (restart ? 'profile' : 'wasm') &&
      root().dataset.indexMode === 'precise' &&
      !query('.reader-page, .textLayer, iframe'),
    'Expected the actual attachment and no second Reader',
  );
  const index = await read('index');
  check(
    index.schemaVersion === '1.0' &&
      index.mode === 'precise' &&
      index.engineVersion === options.engineVersion &&
      index.docHash === hash &&
      index.pages.length === app.pdfDocument.numPages &&
      index.items.some(
        (item) =>
          item.subpanels.length >= 3 &&
          /图/.test(item.captionText) &&
          /Fig\./.test(item.captionText),
      ) &&
      index.items.some((x) => x.mentions.length),
    'V1 index not persisted',
  );
  checks.push('native PDF, bilingual captions, panels and authoritative citations');
  result.figures = index.items.length;
  const proxy = app.pdfDocument;
  const worker = app.pdfLoadingTask?._worker;
  check(worker && !worker.destroyed, 'Native PDF worker unavailable');
  const view = app.pdfViewer;
  if (!restart) {
    await until(
      () => doc.querySelector('.page[data-page-number="6"] .textLayer span'),
      'Host text layer',
    );
    // v4.3 also indexes equations. Their hover previews leave clicks to Zotero.
    const reference = () =>
      doc.querySelector('.page[data-page-number="6"] [data-mention][data-kind="figure"]');
    await reader._initPromise;
    await app.pdfViewer.pagesPromise;
    await wait(400);
    const showReferencePage = () =>
      view.scrollPageIntoView(Components.utils.cloneInto({ pageNumber: 6 }, frame));
    showReferencePage();
    await until(reference, 'Page 6 figure citation');
    check(
      frame.getComputedStyle(root()).position === 'fixed' &&
        frame.getComputedStyle(reference()).position === 'absolute',
      'Reader did not apply the overlay stylesheet',
    );
    reference().scrollIntoView({ block: 'center', behavior: 'instant' });
    await wait(350);
    await until(() => {
      const box = reference()?.getBoundingClientRect();
      return box && box.width > 0 && box.top >= 0 && box.bottom < frame.innerHeight;
    }, 'Citation visible after Reader layout');
    const citation = reference();
    const [x, y] = point(citation);
    check(
      !doc.elementFromPoint(x, y).closest('.neo-paper-references'),
      'Marks obstruct native selection',
    );
    mouse(frame, 'mousemove', x, y);
    await until(() => query('.hover-preview canvas')?.width > 10, 'Vector hover');
    const rect = query('.hover-preview').getBoundingClientRect();
    check(
      rect.x >= 0 &&
        rect.y >= 0 &&
        rect.right <= frame.innerWidth &&
        rect.bottom <= frame.innerHeight,
      'Preview clipped',
    );
    await snapshot('20-zotero-reader');
    check(!reader._internalReader._primaryView._overlayPopup, 'Duplicate native link preview');
    for (const event of ['mousedown', 'mouseup']) mouse(frame, event, x, y);
    await until(
      () => query(`[data-pin="${citation.dataset.mention}"] canvas`)?.width > 10,
      'Pin the cited figure from its native reference',
    );
    check(view.currentPageNumber === 6, 'Pinning followed the underlying PDF link');
    checks.push('hover, click to pin');
    await click('Gallery');
    await until(() => query('[data-card] canvas'), 'Gallery crop');
    const initial = query('[data-card][aria-current=true]')?.dataset.card;
    key('j');
    await until(
      () => query('[data-card][aria-current=true]')?.dataset.card !== initial,
      'Scoped J',
    );
    key('k');
    await until(
      () => query('[data-card][aria-current=true]')?.dataset.card === initial,
      'Scoped K',
    );
    key(' ');
    await until(() => visible(query('.inspector')), 'Scoped space');
    key(' ');
    await until(() => !visible(query('.inspector')), 'Return from inspector');
    key('/');
    await until(() => doc.activeElement === query('.gallery-search'), 'Scoped search');
    for (const ch of 'jkepg') key(ch);
    check(
      query('.gallery-search').value === 'jkepg' && !root().classList.contains('editing'),
      'Gallery input captured commands',
    );
    query('.gallery-search').select();
    doc.execCommand('delete');
    for (const ch of 'contour') key(ch);
    await until(
      () =>
        query('[data-card="fig-2"] mark') &&
        root().querySelectorAll('[data-card]').length < index.items.length,
      'Gallery search and match',
    );
    await inspectCard('fig-2');
    await click('Focus panel c');
    await until(
      () =>
        visible(query('[data-panel-focus="c"]')) &&
        query('.full-caption')?.innerText.includes('图 2') &&
        query('.full-caption')?.innerText.includes('Fig. 2'),
      'Panel focus and bilingual caption',
    );
    check(
      root().querySelectorAll('[data-discussion]').length ===
        index.items.find((item) => item.id === 'fig-2').mentions.length,
      'Discussion count differs from the index',
    );
    await snapshot('26-zotero-panels');
    await click('Close inspector');
    checks.push('gallery text search, panel c focus and exact discussion list');
    key('/');
    await until(() => doc.activeElement === query('.gallery-search'), 'Refocus search');
    query('.gallery-search').select();
    doc.execCommand('delete');
    key('Escape');
    await until(() => root() === doc.activeElement && query('[data-card]'), 'Search exit');
    key('j');
    key('p');
    await until(() => root().querySelectorAll('[data-pin] canvas').length >= 2, 'Scoped P');
    check(
      new Set([...root().querySelectorAll('[data-pin]')].map((node) => node.dataset.pin)).size >= 2,
      'Expected two distinct pins',
    );
    await click('Reader');
    reader._internalReader.toggleSidebar(true);
    reader._internalReader.setSidebarWidth(210);
    w.ZoteroContextPane.collapsed = false;
    await wait(500);
    result.paneWidth = frame.innerWidth;
    check(
      frame.innerWidth < 1000 && view.container.clientWidth > 200,
      'Reader did not reserve a usable narrow column',
    );
    await snapshot('21-zotero-pins');
    await click('Gallery');
    await until(() => query('[data-card] canvas'), 'Gallery re-open');
    await snapshot('22-zotero-gallery');
    key('g');
    await until(
      () => doc.querySelector('.neo-paper-flash') && root().dataset.mode === 'reader',
      'G jumps to original with flash',
    );
    checks.push('J/K, Space, /, P, G and narrow pane');
    await click('Close figure tools');
    view.container.focus();
    const before = view.container.scrollTop;
    key('PageDown');
    await until(
      () => view.container.scrollTop !== before && root().dataset.tools !== 'open',
      'Native PageDown',
    );
    key('f', true);
    const find = () => reader._iframeWindow.document.querySelector('.find-popup input');
    await until(() => visible(find()), 'Native Ctrl+F');
    for (const ch of 'jke') key(ch);
    await until(
      () => find().value.includes('jke') && !root().classList.contains('editing'),
      'Native typing',
    );
    key('Escape');
    await until(() => !visible(find()), 'Native search dismissal');
    if (figure) {
      const { _internalReader: native } = reader;
      native.toggleSidebar(true);
      await until(() => visible(figureTab()), 'Actual Figure sidebar tab alongside Neo');
      await click(figureTab());
      await until(
        () => visible(figureLauncher()),
        'The companion sidebar opens on the native Reader',
      );
      native.toggleSidebar(false);
      checks.push('Zotero Figure sidebar remains usable after Neo and native Escape handling');
    }
    await until(() => !reader._internalReader._primaryView._scrolling, 'Native paging settled');
    showReferencePage();
    let pos;
    await until(() => {
      if (reader._internalReader._primaryView._scrolling) return false;
      const text = view.getPageView(5).div.querySelectorAll('.textLayer span');
      const next = [...text]
        .find((n) => {
          const r = n.getBoundingClientRect();
          return (
            n.textContent.trim().length > 8 &&
            r.width > 50 &&
            r.left > 0 &&
            r.right < frame.innerWidth - 20 &&
            r.top > 80 &&
            r.top < frame.innerHeight - 40
          );
        })
        ?.getBoundingClientRect();
      const stable =
        next && pos?.top === next.top && pos.left === next.left && pos.width === next.width;
      pos = next;
      return stable;
    }, 'Selectable text after native search and reflow');
    const sy = pos.top + pos.height / 2;
    mouse(frame, 'mousemove', pos.left + 2, sy);
    mouse(frame, 'mousedown', pos.left + 2, sy);
    // Zotero processes pointer movement between frames, not in one synchronous burst.
    for (let i = 1; i <= 6; i++) {
      mouse(frame, 'mousemove', pos.left + (pos.width * i) / 7, sy);
      await wait(24);
    }
    mouse(frame, 'mouseup', pos.left + (pos.width * 6) / 7, sy);
    await until(
      () =>
        frame.getSelection().toString().trim().length > 1 ||
        reader._internalReader._primaryView._selectionRanges?.some((r) => r.text),
      'Native selection',
    );
    check(root().dataset.tools !== 'open', 'Selecting text opened the workbench');
    const outer = reader._iframeWindow.document;
    const color = () => outer.querySelector('.selection-popup .color-button');
    await until(() => visible(color()), 'Native selection popup');
    await click(color());
    const highlight = () => outer.querySelector('.annotation .content');
    await until(
      () =>
        visible(highlight()) &&
        reader._internalReader._state.annotations.some(
          (item) => item.type === 'highlight' && item.text.length > 1,
        ),
      'Native highlight',
    );
    await click(highlight());
    const comment = () => outer.querySelector('.annotation [contenteditable=true]');
    await until(() => visible(comment()), 'Native comment editor');
    await click(comment());
    for (const ch of 'jke pg/') key(ch);
    await until(
      () => comment()?.innerText === 'jke pg/' && root().dataset.tools !== 'open',
      'Annotation keys',
    );
    key('Escape');
    checks.push('native PageDown, Ctrl+F, typing, selection, highlight and annotation comment');
    await click('Figure tools');
    await click('Gallery');
    // Edit the same figure that readings() reopens after restart, not the first equation.
    await inspectCard('fig-1');
    key('e');
    const handle = () => query('.pvi-editor-subject.is-selected .pvi-editor-handle.top-left');
    await until(() => visible(handle()), 'Scoped E');
    handle().scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    await wait(400);
    await snapshot('23-zotero-editor');
    const [hx, hy] = point(handle());
    check(
      handle().contains(doc.elementFromPoint(hx, hy)),
      `Editor handle not clickable ${hx},${hy}`,
    );
    mouse(frame, 'mousemove', hx, hy);
    mouse(frame, 'mousedown', hx, hy);
    mouse(frame, 'mousemove', hx + 8, hy + 5);
    mouse(frame, 'mouseup', hx + 8, hy + 5);
    await until(
      () => query('.workbench-status').innerText.includes('Saved locally'),
      'Profile edit save',
    );
    await click('Export regression fixture');
    await until(
      () => query('.workbench-notice')?.textContent.includes('exported'),
      'Export regression case',
    );
    await click('Close editor');
    checks.push('edit via pointer, save and export');
    const overrideBefore = await read('overrides');
    const correction = overrideBefore.entries[0].history.at(-1);
    const original = index.items.find((item) => item.id === correction.id);
    const nativePage = Components.utils.waiveXrays(await proxy.getPage(original.page));
    const [x0, , , y1] = nativePage.view;
    const unit = nativePage.userUnit;
    const [l, t, r, b] = original.subjectBox;
    const pdfBox = [x0 + l / unit, y1 - b / unit, x0 + r / unit, y1 - t / unit];
    result.correctedPoints = Math.max(
      ...pdfBox.map((value, i) => Math.abs(value - correction.subjectBox[i])),
    );
    check(result.correctedPoints > 1, 'Dragged subject did not change geometry');
    reader._internalReader.toggleSidebar(false);
    w.ZoteroContextPane.collapsed = true;
    await wait(250);
    await complete('reindex', 'Re-index figures', (scan) =>
      scan.during(8, () => root().querySelectorAll('[data-card] canvas').length > 1),
    );
    check(
      JSON.stringify(await read('overrides')) === JSON.stringify(overrideBefore),
      'Re-index changed override history',
    );
    check(
      JSON.stringify(await read('index')) === JSON.stringify(index),
      'Same document produced different indexes',
    );
    checks.push('forced fresh WASM index preserves the complete override history');
    await click('BYOK settings');
    await until(() => query('.pvi-byok-settings input[type=url]'), 'BYOK settings');
    const input = (type) => query(`.pvi-byok-settings input[type=${type}]`);
    input('url').value = options.endpoint;
    input('text').value = 'local-acceptance';
    await saveWithKey();
    await until(() => !query('dialog[open]'), 'Credential save');
    await click('Gallery');
    await readings();
    await click('Send to provider');
    await until(
      () => query('dialog[open]')?.innerText.includes('Local streaming proof.'),
      'Partial SSE response',
    );
    await click('Close');
    await wait(200);
    await click('Read figure with context');
    await click('Send to provider');
    await until(
      () =>
        query('dialog[open]')?.innerText.includes('Local protocol only.') &&
        query('dialog[open] [role=status]')?.textContent === 'Response complete.',
      'Complete and store SSE response',
    );
    await click('Close');
    await click('Close inspector');
    checks.push('secure settings, partial stream, abort, persisted result');
    Services.prefs.setIntPref('ui.systemUsesDarkTheme', 1);
    Services.prefs.setStringPref('extensions.zotero-neo.appearance.theme', 'dark');
    const darkWorkbench = () =>
      root().dataset.zoteroNeoTheme === 'dark' &&
      frame.getComputedStyle(root()).colorScheme === 'dark';
    await until(darkWorkbench, 'Theme change');
    await snapshot('24-zotero-dark');
    check(
      app.pdfDocument === proxy && app.pdfLoadingTask?._worker === worker,
      'A second Reader engine took over',
    );
    const firstTab = reader.tabID;
    const held = remember();
    await select(secondID, 2);
    result.release = await released(held);
    await noIndex(secondCache);
    result.cancel = await interrupt(false);
    result.closeTab = await interrupt(true);
    await select(secondID, 2);
    await noIndex(secondCache);
    const secondTab = reader.tabID;
    const secondWorker = app.pdfLoadingTask._worker;
    await complete('paper04', 'Index figures', async (scan) => {
      await scan.during(3, () => query('[data-directory-item]') && query('[data-card]'));
      await noIndex(secondCache);
    });
    check(darkWorkbench(), 'New Reader did not inherit the explicit dark theme');
    await inspectLongTable();
    for (let i = 0; i < 4; i++) {
      const prev = remember();
      const next = i % 2 === 0 ? firstTab : secondTab;
      tabs.select(next);
      await released(prev);
      await followTab(next);
    }
    check(
      w.matchMedia('(prefers-color-scheme: dark)').matches,
      'Global dark mode disabled before collection',
    );
    result.collection = await checkCollection();
    // Test the independent Neo override only after the strict cross-tab collection.
    Services.prefs.setIntPref('ui.systemUsesDarkTheme', 0);
    await until(
      () => !w.matchMedia('(prefers-color-scheme: dark)').matches && darkWorkbench(),
      'Explicit dark workbench on a light host',
    );
    checks.push('forced global dark collection and independent Neo override');
    const secondRoot = root();
    tabs.close(secondTab);
    await until(
      () =>
        !z.Reader.getByTabID(secondTab) &&
        Components.utils.isDeadWrapper(secondRoot) &&
        Components.utils.isDeadWrapper(secondWorker),
      'Closed second attachment and worker realm',
    );
    await until(
      () =>
        tabs.selectedID === firstTab &&
        held.doc.querySelector('#neo-paper-workbench')?.dataset.indexed === 'true',
      'First attachment after closing the second',
    );
    const firstRoot = held.doc.querySelector('#neo-paper-workbench');
    tabs.close(firstTab);
    await until(
      () =>
        !z.Reader.getByTabID(firstTab) &&
        Components.utils.isDeadWrapper(firstRoot) &&
        Components.utils.isDeadWrapper(worker),
      'Closed first attachment and worker realm',
    );
    checks.push('4 tab switches, drained resources, GC and tab closure');
    await addon.disable();
    await until(() => !z.Neo, 'Disable after two cold attachments');
    await addon.uninstall();
    await until(async () => !(await AddonManager.getAddonByID(id)), 'Uninstall after closing tabs');
    result.unloadedMiB = await meter.collect();
    check(!meter.workers().length && !z.Neo, 'Engine or plugin survived uninstall');
    checks.push('disable, uninstall and collect in the indexing process after both tabs close');
    // Preserve the actual profile and its files for the cold-restart cache check.
    await installXpi();
  } else {
    const edits = await read('overrides');
    const changed = edits.entries[0].history.at(-1);
    await click('Figure tools');
    await click('Gallery');
    await readings();
    check(
      query('dialog[open]').innerText.includes('Loaded from local cache.') &&
        !button('Send to provider'),
      'A cached reading prompted a request',
    );
    await click('Close');
    await click('Edit boxes');
    await until(() => visible(query('.pvi-editor-subject.is-selected')), 'Restored editor');
    const page = view.getPageView(changed.pageIndex);
    const box = Components.utils.cloneInto(changed.subjectBox, frame);
    await until(() => {
      const element = query('.pvi-editor-subject.is-selected');
      if (!element) return false;
      const [a, b, c, d] = page.viewport.convertToViewportRectangle(box);
      const scale = page.div.getBoundingClientRect().width / page.viewport.width;
      const expected = [Math.min(a, c), Math.min(b, d), Math.abs(c - a), Math.abs(d - b)];
      return ['left', 'top', 'width', 'height'].every(
        (key, i) => Math.abs(Number.parseFloat(element.style[key]) - expected[i] * scale) < 1.5,
      );
    }, 'Persisted edit not reflected in the editor');
    await click('Undo item');
    await until(async () => !(await read('overrides')).entries.length, 'Undo persisted edit');
    checks.push('restart restores corrected geometry, secure cache hit and undo');
    await click('Close editor');
    await click('Gallery');
    await until(() => query('[data-card] canvas'), 'Canvas before disable');
    if (figure) query('[data-card]').focus();
    const disabling = remember();
    await addon.disable();
    await released(disabling);
    await until(() => !z.Neo, 'Plugin disable');
    const firstPage = Components.utils.waiveXrays(await proxy.getPage(1));
    check(firstPage.view.length === 4, 'Reader PDF unusable after disable');
    await addon.enable();
    await until(() => root()?.dataset.indexed === 'true', 'Plugin re-enable');
    const uninstalling = remember();
    await addon.uninstall();
    await released(uninstalling);
    await until(async () => !z.Neo && !(await AddonManager.getAddonByID(id)), 'Plugin uninstall');
    if (figure) {
      check(
        !doc.activeElement?.closest('.pvi-workbench'),
        'Uninstall left focus inside the removed Neo workbench',
      );
      reader._internalReader.toggleSidebar(true);
      await until(() => visible(figureTab()), 'Figure sidebar survives Neo uninstall');
      if (!visible(figureLauncher())) await click(figureTab());
      await until(
        () => visible(figureLauncher()),
        'Figure sidebar still acts on the live PDF after Neo uninstall',
      );
      await figure.uninstall();
      checks.push('Native focus and Figure sidebar survive Neo disable, re-enable, and uninstall');
    }
    result.collection = await checkCollection();
    checks.push('disable, re-enable, uninstall with live Reader');
  }
  result.memory = await meter.close();
  if (restart)
    check(
      !result.memory.started && !result.memory.pdfWorkers,
      'A cached attachment relaunched inference',
    );
  check(
    !Services.console.getMessageArray().some((m) => m.message?.includes('offline-test-')),
    'A test credential escaped into the console',
  );
  const errors = consoleErrors();
  check(errors.length === 0, `Plugin console errors: ${errors.join(',')}`);
  result.errors = errors;
  return result;
}
