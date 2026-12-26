// Chrome-realm UAT: interact via Zotero menus and the shipped public API only.
export async function exerciseBatch(h) {
  const {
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
    visible,
    click,
    remember,
    released,
    checkCollection,
    noIndex,
    directory,
    read,
    records,
    importPdf,
    attachment,
    entry,
    settled,
    shot,
    scan,
    wasmMemory,
    openLibrary,
    closeLibrary,
    closeReaders,
    count,
    annotations,
  } = h;
  const { m01, m08, m09 } = options.sources;
  result.stage = options.stage;
  const manifest = await (
    await w.fetch('chrome://zotero-neo-ui/content/engine/manifest.json')
  ).arrayBuffer();
  const manifestHash = Array.from(
    new Uint8Array(await w.crypto.subtle.digest('SHA-256', manifest)),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('');
  const installed = JSON.parse(new w.TextDecoder().decode(manifest));
  check(
    installed.engineVersion === options.engineVersion && manifestHash === options.manifestHash,
    'Installed chrome engine differs from the verified XPI',
  );
  result.engine = {
    version: installed.engineVersion,
    manifestHash,
    members: Object.keys(installed.files).length,
  };
  checks.push('Installed engine manifest SHA-256 and version match all verified release files');
  const pane = w.ZoteroPane;
  const hashes = [options.hash, options.secondHash, m01.hash, m09.hash, m08.hash];
  const names = ['paper-06', 'paper-04', 'm01', 'm09', 'm08'];
  const path = (hash, type = 'index') => `${directory}/${hash}/${type}.${hash}.json`;
  const index = (i) => read(path(hashes[i]));
  const digest = (file) => IOUtils.computeHexDigest(file, 'sha256');
  const bar = () => w.document.querySelector('[data-neo-paper-batch]');
  const data = () => bar()?.dataset;
  const control = (name) => bar()?.querySelector(`[data-neo-paper-batch-action="${name}"]`);
  const title = () => bar()?.querySelector('[data-neo-paper-batch-current]')?.textContent;
  const failures = () => [...bar().querySelectorAll('details li')].map((li) => li.textContent);
  const refs = [];
  function track() {
    for (const element of [bar(), ...bar().querySelectorAll('*')])
      refs.push(new w.WeakRef(element));
  }
  const state = (expected) => {
    const state = data()?.state;
    check(state !== 'failed', `Batch failed: ${bar()?.innerText}`);
    return state === expected;
  };
  async function press(name, settle = 60) {
    await until(() => visible(control(name)) && !control(name).disabled, `Batch control ${name}`);
    return click(control(name), settle);
  }
  async function closeBar() {
    await press('close');
    await until(() => !bar(), 'Footer removed');
  }
  let collection;
  records.push(m01, m09, m08, { ...m01, title: 'Damaged PDF · incomplete download' });
  if (!options.restart) {
    collection = new z.Collection();
    collection.libraryID = z.Libraries.userLibraryID;
    collection.name = 'Methods · paper comparison';
    await collection.saveTx({ skipSelect: true });
    // Damage only an imported, disposable copy. Five good PDFs must follow it.
    const bad = await importPdf(5, 0, collection.id);
    for (let i = 0; i < 5; i++) attachment.push(await importPdf(i, 0, collection.id));
    attachment.push(bad);
    await settled();
    const path = await entry(5).getFilePathAsync();
    check(path.startsWith(`${options.data}/storage/`) && path !== m01.file, 'Not an isolated copy');
    await IOUtils.writeUTF8(path, '%PDF-1.7\n% incomplete cross-reference table\n');
  } else {
    collection = z.Collections.get(entry(0).parentItem.getCollections()[0]);
    check(collection && attachment.length === 6, 'Lost the imported test collection on restart');
  }
  for (const hash of hashes.slice(options.stage === 'batch' ? 1 : 0))
    await noIndex(`${directory}/${hash}`);
  const damaged = await entry(5).getFilePathAsync();
  const badHash = await digest(damaged);
  await pane.collectionsView.selectByID(`C${collection.id}`);
  await until(
    () => pane.getSelectedCollection()?.id === collection.id,
    'Selected the actual collection',
  );
  await pane.itemsView.waitForLoad();
  async function menu(kind, ids, total) {
    tabs.select('zotero-pane');
    await wait(200);
    if (kind === 'item') {
      await pane.selectItems(ids);
      await until(
        () => ids.every((itemID) => pane.getSelectedItems(true).includes(itemID)),
        'Native item selection',
      );
      await pane.onItemsContextMenuOpen({ target: w.document.documentElement }, 580, 330);
    } else {
      await pane.collectionsView.selectByID(`C${collection.id}`);
      await until(
        () => pane.getSelectedCollection()?.id === collection.id,
        'Batch source collection',
      );
      await pane.onCollectionsContextMenuOpen({}, 172, 260);
    }
    const popup = w.document.getElementById(`zotero-${kind}menu`);
    const item = () => popup.querySelector(`[data-neo-paper-batch-menu="${kind}"]`);
    await until(
      () => popup.state === 'open' && item() && !item().hidden && !item().disabled,
      `Native ${kind} context menu`,
    );
    (result.menus ??= []).push({ kind, label: item().getAttribute('label'), selected: ids.length });
    popup.activateItem(item());
    await until(() => state('confirm') && visible(control('start')), 'Start confirmation');
    check(
      !control('force').checked && Number(data().total) === total,
      `Unexpected ${kind} targets: ${bar().innerText}`,
    );
    track();
  }
  async function progress(position, page) {
    await until(
      () => {
        check(!state('completed'), `Queue ended early: ${JSON.stringify(failures())}`);
        return (
          state('running') && Number(data().position) === position && Number(data().page) >= page
        );
      },
      `Document ${position}, page ${page}`,
      90000,
    );
    check(title() && Number(data().pages) >= page, 'Missing title or page count');
  }
  async function verifyControls() {
    const key = entry(1).parentItem.key;
    const before = await z.ZoteroNeo.api.getIndexSummary([key]);
    check(
      before[key]?.indexed === false &&
        before[key].engineVersion === null &&
        !before[key].figureCount &&
        !before[key].tableCount &&
        !before[key].equationCount,
      'Public summary did not report an unindexed parent',
    );
    checks.push('Empty user library: public summary reports no index before the first scan');
    await menu('item', [entry(1).parentItemID, entry(2).parentItemID], 2);
    await shot('01-confirm');
    await press('start');
    await progress(1, 1);
    await shot('02-running');
    await press('pause');
    await until(() => state('paused'), 'Paused batch');
    // The in-flight page can finish. A second page must not start while paused.
    const startPage = Number(data().page);
    await wait(3500);
    const at = Number(data().page);
    const held = Date.now();
    await shot('03-paused');
    await wait(2250);
    check(
      state('paused') && at <= startPage + 1 && at === Number(data().page),
      'Pause did not hold the page gate',
    );
    result.pause = { startPage, at, heldMs: Date.now() - held };
    await press('resume');
    await progress(1, at + 1);
    result.pause.resumedPage = Number(data().page);
    await shot('04-resumed');
    await press('skip');
    await progress(2, 1);
    check(
      data().skipped === '1' && title() === m01.title,
      'Skip did not advance to the second selection',
    );
    const cancelAt = Number(data().page);
    const time = await press('cancel', 0);
    await until(() => state('cancelled'), 'Cancel and drain', 10000);
    await meter.idle();
    result.interrupted = {
      skip: Number(data().skipped),
      cancelAt,
      cancelMs: meter.round(meter.now() - time),
    };
    check(
      data().indexed === '0' && data().failed === '0',
      'Cancel wrote or counted incomplete documents',
    );
    await noIndex(`${directory}/${hashes[1]}`);
    await noIndex(`${directory}/${hashes[2]}`);
    await shot('05-cancelled');
    await closeBar();
    checks.push(
      'Native multiselect and explicit start; pause at a page gate, resume, skip and cancel mid-scan without a partial index',
    );
  }
  async function singleControl() {
    await scan(0);
    result.single = result.scans.pop();
    await h.editCrop();
    const edits = path(hashes[0], 'overrides');
    const edited = (await read(edits)).entries[0].history.at(-1);
    check(edited.subjectBox?.length === 4, 'No user geometry');
    result.override = { id: edited.id, box: edited.subjectBox, before: await digest(edits) };
  }
  async function cachedTargets(ids, total) {
    const before = meter.record.inferenceWorkers;
    await menu('item', ids, total);
    await press('start');
    await until(() => state('completed'), 'Default smart skip', 10000);
    check(
      Number(data().skipped) === total &&
        data().indexed === '0' &&
        data().failed === '0' &&
        meter.record.inferenceWorkers === before,
      'Current PDF hash and engine did not skip without ORT',
    );
    await closeBar();
    return total;
  }
  async function collectionRun() {
    await openLibrary();
    const firstCount = (await index(0)).items.length;
    await until(() => count() === firstCount, 'Only the first document is indexed', 18000);
    await h.visiblePreviews();
    await menu('collection', [], 6);
    await press('force');
    check(control('force').checked, 'Force was not selected');
    await shot('06-collection-force');
    const started = meter.record.inferenceWorkers;
    const before = meter.rss();
    const scans = result.scans;
    const logs = new Map();
    const telemetry = (line) => {
      const match = line.match(/Neo: paper scan (\{[^\n]+\})/u);
      if (match) {
        const stats = JSON.parse(match[1]);
        logs.set(stats.docHash, stats);
      }
    };
    z.Debug.addListener(telemetry);
    let start;
    let firstCommitMs;
    let completed;
    let current;
    let peakMiB = before;
    const sample = () => {
      const rss = meter.rss();
      peakMiB = Math.max(peakMiB, rss);
      if (!current) return;
      current.peakMiB = Math.max(current.peakMiB, rss);
      current.lastMiB = rss;
    };
    const timer = w.setInterval(sample, 16);
    const observe = () => {
      if (!firstCommitMs && Number(data().indexed)) firstCommitMs = Date.now() - start;
      if (data().state === 'completed') completed ??= Date.now();
      const position = Number(data().position);
      if (position < 2) return;
      if (current?.position !== position) {
        if (current) current.end = Date.now();
        const rss = meter.rss();
        current = {
          position,
          name: names[position - 2],
          start: Date.now(),
          beforeMiB: rss,
          peakMiB: rss,
          lastMiB: rss,
          pages: [],
        };
        scans.push(current);
      }
      const page = Number(data().page);
      if (page > 0 && current.pages.at(-1) !== page) current.pages.push(page);
    };
    const observer = new w.MutationObserver(observe);
    observer.observe(bar(), {
      attributes: true,
      attributeFilter: ['data-position', 'data-page', 'data-indexed', 'data-state'],
    });
    const feed = [];
    try {
      const pressed = await press('start', 0);
      start = Date.now() - Math.round(meter.now() - pressed);
      await progress(2, 1);
      check(
        data().failed === '1' &&
          failures().length === 1 &&
          failures()[0].includes(records[5].title),
        'Damaged attachment did not produce exactly one actionable error',
      );
      await noIndex(`${directory}/${badHash}`);
      tabs.select(h.libraryTab);
      await until(
        () => tabs.selectedType === 'neo-visuals' && visible(bar()),
        'Queue is visible over the library',
      );
      let expected = 0;
      for (let i = 0; i < hashes.length; i++) {
        const position = i + 2;
        await progress(position, 2);
        current.heap = await wasmMemory();
        check(
          current.heap === 2141 * 65536,
          `Unexpected WASM memory for ${names[i]}: ${current.heap}`,
        );
        await until(
          () => Number(data().indexed) >= i + 1 || state('completed'),
          `Commit ${names[i]}`,
          140000,
        );
        const raw = await index(i);
        check(
          raw.docHash === hashes[i] &&
            raw.engineVersion === installed.engineVersion &&
            raw.pages.length > 0,
          'Mismatched on-disk engine index',
        );
        expected += raw.items.length;
        await until(() => count() === expected, `Live library count ${expected}`, 20000);
        await new Promise((resolve) => w.requestAnimationFrame(resolve));
        await h.visiblePreviews();
        const running = state('running');
        if (i < hashes.length - 1) check(running, 'Library did not refresh until the batch ended');
        feed.push({
          name: names[i],
          items: raw.items.length,
          total: expected,
          running,
          visible: true,
        });
        if (i === 1) await shot('20-live-library');
      }
      await until(() => state('completed'), 'Batch finished and session released', 10000);
      sample();
      current.end = completed;
    } finally {
      observer.disconnect();
      w.clearInterval(timer);
      z.Debug.removeListener(telemetry);
    }
    const sessions = meter.record.inferenceWorkers - started;
    result.batch = {
      start,
      end: completed,
      elapsedMs: completed - start,
      firstCommitMs,
      before,
      peakMiB,
      sessions,
      feed,
      failures: failures(),
      indexed: Number(data().indexed),
    };
    check(
      sessions === 1 &&
        logs.size === 5 &&
        firstCommitMs > 0 &&
        completed > start + firstCommitMs &&
        scans.length === 5 &&
        result.batch.indexed === 5 &&
        data().failed === '1',
      `Unexpected completed batch: ${JSON.stringify(result.batch)}, reports ${logs.size}`,
    );
    check(
      new Set([...logs.values()].map((s) => s.sessionId)).size === 1,
      'ORT session changed between documents',
    );
    for (const [i, row] of scans.entries()) {
      const stats = logs.get(hashes[i]);
      check(
        stats?.pdfDisposed &&
          stats.canvasAllocations === 1 &&
          stats.inputBuffers === 1 &&
          stats.pageCount === row.pages.length &&
          row.pages.every((page, j) => page === j + 1),
        `Per-document lifecycle or page order failed: ${row.name} ${JSON.stringify(stats)}`,
      );
      row.pipeline = stats;
      row.elapsedMs = row.end - row.start;
      if (stats.firstItemAt) row.firstMs = stats.firstItemAt - row.start;
    }
    result.batch.firstMs = scans[0].pipeline.firstItemAt - start;
    check(
      result.batch.firstMs > 0 && result.batch.firstMs < firstCommitMs,
      'Missing first batch detection',
    );
    check(!annotations().length, 'Batch polluted the library with annotations');
    await shot('21-completed');
    await closeBar();
    tabs.select('zotero-pane');
    await closeLibrary();
    result.batch.afterMiB = await meter.collect();
    result.batch.releasedHeap = await wasmMemory();
    check(
      result.batch.releasedHeap === 0 &&
        meter.record.maxSessions === 1 &&
        meter.record.maxPdfWorkers === 1,
      'Retained WASM heap, overlapping sessions or concurrent PDF workers',
    );
    result.override.after = await digest(path(hashes[0], 'overrides'));
    check(
      result.override.before === result.override.after,
      'Force changed the stored crop history',
    );
    checks.push(
      'Collection: bad PDF recorded first, then five distinct PDFs committed serially with one ORT session and one canvas per file',
    );
    checks.push(
      'Each commit visible immediately in the live library; forced re-index preserves edited overrides byte for byte',
    );
    checks.push(
      'Measured five WASM heaps, then zero linear memory or workers after closing the queue and library',
    );
  }
  async function visualQuality() {
    const author = await index(2),
      panels = await index(3),
      second = await index(4);
    const portraits = author.items.filter((i) => i.page === 16);
    check(
      author.pages.length === 16 && !portraits.length,
      'Author portrait page produced a visual',
    );
    const main = panels.items.filter(
      (i) => i.id === 'fig-11' && i.page === 12 && i.kind === 'figure',
    );
    const panelCount = main[0]?.subpanels.length;
    const secondary = second.items.find((i) => i.id === 'fig-9' && i.page === 11);
    check(
      main.length === 1 && panelCount === 8 && secondary?.subpanels.length === 4,
      `Incomplete panel groups: ${panelCount}, ${secondary?.subpanels.length}`,
    );
    result.quality = {
      portraitPage: 16,
      portraits: portraits.length,
      annotatedPortraits: 5,
      m09Figure11: panelCount,
      m08Figure9: secondary.subpanels.length,
    };
    checks.push(
      'Actual WASM output: m01 biography page empty; m09 Fig. 11 has 8 panels and m08 Fig. 9 has 4',
    );
  }
  async function checkFooter() {
    await meter.collect();
    const retained = refs.filter((ref) => {
      const node = ref.deref();
      return node && !Components.utils.isDeadWrapper(node);
    });
    result.queueObjects = { observed: refs.length, retained: retained.length };
    check(
      !retained.length,
      `Retained batch elements: ${retained.map((ref) => ref.deref()?.localName)}`,
    );
  }
  async function verifyPublicQueue() {
    const api = z.ZoteroNeo.api;
    const keys = [entry(1).parentItem.key, entry(1).key];
    const start = meter.record.inferenceWorkers;
    const cached = await api.enqueueBatchIndex({ keys });
    check(
      cached.queued === 0 && cached.skipped === 2 && meter.record.inferenceWorkers === start,
      `API did not skip a current parent/PDF pair: ${JSON.stringify(cached)}`,
    );
    let committed;
    const record = (line) => {
      const match = line.match(/Neo: paper scan (\{[^\n]+\})/u);
      if (match) committed = JSON.parse(match[1]);
    };
    z.Debug.addListener(record);
    try {
      const admitted = await api.enqueueBatchIndex({ keys, window: w, force: true });
      check(
        admitted.queued === 1 && admitted.skipped === 1,
        `API did not deduplicate a paper and its PDF: ${JSON.stringify(admitted)}`,
      );
      await until(() => meter.record.inferenceWorkers > start, 'Public queue starts ORT', 20000);
      const busy = await api.enqueueBatchIndex({ keys: [keys[1]], force: true });
      check(!busy.queued && busy.skipped === 1, 'Already running attachment admitted twice');
      await until(
        () => committed && !meter.workers().length,
        'Public index commit and session disposal',
        120000,
      );
      const summary = await api.getIndexSummary(keys);
      check(
        committed.docHash === hashes[1] &&
          committed.engineVersion === options.engineVersion &&
          meter.record.inferenceWorkers === start + 1 &&
          keys.every(
            (key) =>
              summary[key]?.indexed &&
              summary[key].engineVersion === options.engineVersion &&
              summary[key].tableCount === 7 &&
              summary[key].equationCount === 0,
          ),
        'External enqueue did not produce one valid, readable index',
      );
      result.apiQueue = { cached, admitted, busy, summary, session: committed.sessionId };
    } finally {
      z.Debug.removeListener(record);
    }
    checks.push(
      'External enqueueBatchIndex: current, forced and in-flight duplicate; one real session and updated parent/PDF summaries',
    );
  }
  if (options.stage === 'controls') {
    await verifyControls();
    await checkFooter();
    return;
  }
  if (options.stage === 'reader') {
    await singleControl();
    const previous = remember();
    tabs.select('zotero-pane');
    result.released = await released(previous);
    result.collection = await checkCollection();
    await closeReaders();
    return;
  }
  result.override = { before: await digest(path(hashes[0], 'overrides')) };
  await collectionRun();
  await visualQuality();
  result.singleSkip = await cachedTargets([entry(0).id], 1);
  checks.push(
    'Native PDF attachment context action skipped a verified current index without starting inference',
  );
  result.cached = await cachedTargets(
    hashes.map((_, i) => entry(i).parentItemID),
    5,
  );
  checks.push('Five current hashes skipped; no new session');
  await verifyPublicQueue();
  await menu('item', [entry(1).id], 1);
  await press('force');
  await press('start');
  await progress(1, 1);
  const prior = await digest(path(hashes[1]));
  const apiRef = new w.WeakRef(z.ZoteroNeo.api);
  const namespaceRef = new w.WeakRef(z.ZoteroNeo);
  await addon.disable();
  await until(
    () => !z.Neo && !('ZoteroNeo' in z) && !bar(),
    'Disable removed batch controls and both APIs',
  );
  await meter.collect();
  check(
    (await digest(path(hashes[1]))) === prior,
    'Interrupted replacement changed a committed index',
  );
  await addon.uninstall();
  await until(async () => !(await AddonManager.getAddonByID(id)), 'Uninstall queue XPI');
  await checkFooter();
  const retained = [apiRef, namespaceRef].filter((ref) => {
    const obj = ref.deref();
    return obj && !Components.utils.isDeadWrapper(obj);
  }).length;
  result.apiObjects = { observed: 2, retained };
  check(!('ZoteroNeo' in z) && !retained, `Public API references survived unload: ${retained}`);
  checks.push('Uninstall removed Zotero.ZoteroNeo; neither the API nor its namespace survived GC');
  for (const hash of hashes) {
    const files = await IOUtils.getChildren(`${directory}/${hash}`);
    check(
      !files.some((file) => file.includes('neo-paper-stage')),
      'Atomic replacement stage leaked',
    );
  }
  checks.push(
    'Disable during active forced scan, uninstall: previous index intact, zero surviving queue nodes or staged writes',
  );
}
