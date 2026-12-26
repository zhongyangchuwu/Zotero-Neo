// Serialized into Zotero's chrome debugger. All output goes through the installed XPI and native UI.
// The two PDFs are imported into a private library; no index or layout is seeded.
export async function exerciseVisuals({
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
  snapshot,
  select,
  remember,
  released,
  checkCollection,
  noIndex,
  secondCache,
  hostErrors,
  exerciseBatch,
}) {
  const { profile, fixtures, cache, restart, file, second, hash, secondHash } = options;
  const libraryID = z.Libraries.userLibraryID;
  const directory = `${profile}/zotero-neo/paper-workbench`;
  const layoutFile = `${directory}/library/comparisons.json`;
  const read = async (path) => JSON.parse(await IOUtils.readUTF8(path));
  const layout = () => read(layoutFile);
  const reader = () => z.Reader.getByTabID(tabs.selectedID);
  const view = () => reader()?._internalReader?._primaryView;
  const application = () => view()?._iframeWindow?.PDFViewerApplication;
  const { attachment, captures = [], scans = [] } = result;
  Object.assign(result, { captures, scans });
  let libraryTab;
  let lib;
  const q = (selector) => lib?.querySelector(selector);
  const all = (selector) => [...lib.querySelectorAll(selector)];
  const loaded = (img) => img?.complete && img.naturalWidth > 0;
  const action = (name) => `[data-action="${name}"]`;
  const entry = (i) => z.Items.get(attachment[i]);
  const annotations = () => attachment.flatMap((itemID) => z.Items.get(itemID).getAnnotations());
  const count = () => Number.parseInt(q('#neo-library-count')?.textContent, 10);
  // Zotero commits the note row before publishing its queued image notifications.
  // Its attachments pane resolves getBestAttachment() asynchronously after notify.
  const published = new Set();
  let lastChange = 0;
  const observer = z.Notifier.registerObserver(
    {
      notify(action, _type, ids) {
        lastChange = Date.now();
        if (action === 'add') for (const id of ids) published.add(Number(id));
      },
    },
    ['item'],
    'neo-acceptance',
  );
  const settled = () =>
    until(() => Date.now() - lastChange >= 250, 'Native item pane update completed');
  async function closeReaders(
    ids = tabs._tabs.map((tab) => tab.id).filter((id) => z.Reader.getByTabID(id)),
  ) {
    if (!ids.length) return;
    await settled();
    // Zotero writes attachmentLastRead on file close. Closing another tab
    // inside that transaction queues its context removal behind item changes.
    // Use Zotero's multi-close so every pane retires in the same notification.
    await z.DB.waitForTransaction();
    tabs.close(ids);
    await until(
      () =>
        ids.every(
          (id) =>
            !z.Reader.getByTabID(id) &&
            !w.document.getElementById(id) &&
            !w.document.getElementById(`${id}-context`),
        ),
      'Readers and their native item panes closed',
    );
  }
  const records = [
    {
      file,
      title: '基于积分形式的湍流边界层壁面摩擦速度预测方法',
      firstName: 'Xiang',
      lastName: 'Meng',
      year: '2025',
      journal: '力学学报',
      tag: 'Turbulence',
      collection: 'Fluid mechanics',
    },
    {
      file: second,
      title:
        'Assessment of hematologic indices and their correlation to hemoglobin A1c among Bosnian children with type 1 diabetes mellitus and their healthy peers',
      firstName: 'Suzana',
      lastName: 'Tihić Kapidžić',
      year: '2021',
      journal: 'J Med Biochem',
      tag: 'Hematology',
      collection: 'Clinical studies',
    },
  ];
  async function importPdf(i, copy = 0, collectionID) {
    const source = records[i];
    const parent = new z.Item('journalArticle');
    parent.libraryID = libraryID;
    parent.setField('title', source.title + (copy ? ` · ${copy}` : ''));
    parent.setField('date', source.year);
    parent.setField('publicationTitle', source.journal);
    parent.setCreators([
      { firstName: source.firstName, lastName: source.lastName, creatorType: 'author' },
    ]);
    parent.addTag(source.tag);
    if (collectionID) parent.setCollections([collectionID]);
    else if (!copy) {
      const collection = new z.Collection();
      collection.libraryID = libraryID;
      collection.name = source.collection;
      await collection.saveTx({ skipSelect: true });
      parent.setCollections([collection.id]);
    }
    await parent.saveTx({ skipSelect: true });
    const item = await z.Attachments.importFromFile({
      file: source.file,
      parentItemID: parent.id,
      title: 'Full Text PDF',
    });
    return item.id;
  }
  async function shot(name, delay = 160) {
    await wait(delay);
    const bitmap = await w.browsingContext.currentWindowGlobal.drawSnapshot(null, 1.5, '#ffffff');
    const canvas = w.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    const { promise, resolve } = Promise.withResolvers();
    canvas.toBlob(resolve, 'image/png');
    const png = await promise;
    canvas.width = canvas.height = 0;
    await IOUtils.write(`${fixtures}/${name}.png`, new Uint8Array(await png.arrayBuffer()));
    captures.push(name);
  }
  // The memory reporter attributes WASM linear memory to the worker realm.
  // Sample away from startup and shutdown, without forcing a collection.
  async function wasmMemory() {
    const manager = Components.classes['@mozilla.org/memory-reporter-manager;1'].getService(
      Components.interfaces.nsIMemoryReporterManager,
    );
    let bytes = 0;
    await new Promise((finish) =>
      manager.getReports(
        (process, path, _kind, units, amount) => {
          if (
            !process &&
            units === 0 &&
            path.includes('inference-session.mjs,') &&
            /\/elements\/wasm(?:-shared)?$/u.test(path)
          )
            bytes += amount;
        },
        null,
        finish,
        null,
        false,
      ),
    );
    return bytes;
  }
  async function scan(i, trigger = 'Index figures') {
    if (options.stage === 'equations') w.resizeTo(1280, 900);
    await select(attachment[i], 1);
    await until(() => button(trigger) && !button(trigger).disabled, `Reader: ${trigger}`);
    const pages = application().pdfDocument.numPages;
    await wait(1600); // Allow ordinary Reader idle time before the user requests indexing.
    const observe = meter.observe(root(), pages);
    let pipeline;
    const telemetry = (line) => {
      const trace = line.match(/Neo: paper scan (\{[^\n]+\})/);
      if (trace) pipeline = JSON.parse(trace[1]);
    };
    let elapsed;
    z.Debug.addListener(telemetry);
    try {
      observe.clicked(await click(trigger, 0));
      await observe.during(1);
      elapsed = await observe.finish();
    } finally {
      if (!elapsed) observe.stop();
      z.Debug.removeListener(telemetry);
    }
    if (trigger === 'Index figures') {
      check(
        elapsed.firstMs > 0 && elapsed.firstMs <= elapsed.elapsedMs,
        `Missing first visible result: ${JSON.stringify(elapsed)}`,
      );
    }
    if (options.stage !== 'legacy')
      check(root().dataset.indexMode === 'precise', 'Precise result mislabeled in native Reader');
    check(
      pipeline?.prefetchedPages === pages - 1 && pipeline.overlapMs > 0,
      `No render/inference overlap: ${JSON.stringify(pipeline)}`,
    );
    check(
      pipeline.inputBuffers === 2 && pipeline.canvasAllocations === 1,
      `Unbounded detector buffers: ${JSON.stringify(pipeline)}`,
    );
    const name = i ? 'paper-04' : 'paper-06';
    scans.push({
      name,
      engineVersion: pipeline.engineVersion,
      pipeline,
      ...elapsed,
    });
    if (options.stage === 'equations' && i === 1) w.resizeTo(1540, 1000);
    check(!annotations().length, 'Indexing must not create any annotations');
    checks.push(
      `${name}: cold ${pages}-page ${options.engineVersion} scan with a single ORT session`,
    );
  }
  // getReports pauses JS runtimes. Profile a separate, cancellable re-index
  // rather than charging the profiler's stop-the-world pause to the Reader.
  async function profileHeap() {
    const path = `${secondCache}/index.${secondHash}.json`;
    const before = await IOUtils.computeHexDigest(path, 'sha256');
    if (!button('Re-index figures')) await click('Figure tools');
    const observe = meter.observe(root(), application().pdfDocument.numPages);
    await click('Re-index figures');
    await observe.during(1);
    const first = await wasmMemory();
    await observe.during(4);
    const later = await wasmMemory();
    check(first > 0 && later > 0, 'Missing Gecko WASM linear memory reports');
    const at = observe.page();
    const started = await click('Cancel', 0);
    await meter.idle();
    const delayMs = meter.round(meter.now() - started);
    observe.stop();
    const last = observe.stats.pages.at(-1);
    check(last <= at + 1 && delayMs < 1000, `Cancellation: ${at} → ${last} in ${delayMs}ms`);
    await until(
      () => !root().dataset.detection && root().dataset.indexed === 'true',
      'Restore previous index after cancellation',
    );
    await meter.collect();
    const released = await wasmMemory();
    check(released === 0, 'Retained ONNX linear memory after worker teardown');
    check((await IOUtils.computeHexDigest(path, 'sha256')) === before, 'Cancel changed index');
    result.heap = { first, later, released, at, last, delayMs };
    checks.push('Gecko WASM memory measured and released on cancellation, complete index retained');
  }
  async function gallery(i) {
    await select(attachment[i], 1);
    await until(() => root()?.dataset.indexed === 'true', 'Cached attachment');
    if (!visible(query('[data-card]'))) {
      if (!button('Gallery')) await click('Figure tools');
      await click('Gallery');
    }
    await until(
      () =>
        visible(query('[data-card]')) &&
        query('[data-output-paper]') &&
        !query('[data-output-paper]').disabled,
      'Gallery output',
    );
  }
  async function editCrop(id = 'fig-1') {
    await gallery(0);
    await click(query(`[data-card="${id}"]`));
    await click('Edit boxes');
    const handle = () => query('.pvi-editor-subject.is-selected .pvi-editor-handle.top-left');
    await until(() => visible(handle()), 'Original box editor');
    handle().scrollIntoView({ block: 'center', behavior: 'instant' });
    await wait(400);
    const [x, y] = point(handle());
    const frame = view()._iframeWindow;
    mouse(frame, 'mousemove', x, y);
    mouse(frame, 'mousedown', x, y);
    mouse(frame, 'mousemove', x + 8, y + 5);
    mouse(frame, 'mouseup', x + 8, y + 5);
    await until(
      () => query('.workbench-status').innerText.includes('Saved locally'),
      'User crop persisted',
    );
    await click('Close editor');
    if (button('Close figure tools')) await click('Close figure tools');
  }
  const notes = () =>
    z.DB.columnQueryAsync(
      `SELECT itemID FROM items WHERE itemTypeID = ? AND itemID NOT IN (SELECT itemID FROM deletedItems)`,
      [z.ItemTypes.getID('note')],
    );
  async function createNote(trigger, expected) {
    const before = new Set(await notes());
    await click(trigger);
    let note;
    let html;
    await until(
      async () => {
        const added = (await notes()).filter((id) => !before.has(id));
        check(added.length <= 1, 'One action created multiple notes');
        if (!added.length || !published.has(added[0])) return false;
        note = await z.Items.getAsync(added[0]);
        if (!note?._loaded.note || !note.getNote()) return false;
        html = new w.DOMParser().parseFromString(note.getNote(), 'text/html');
        return html.querySelectorAll('img[data-annotation]').length === expected;
      },
      `Create ${expected}-image note`,
      30000,
    );
    await settled();
    const images = [];
    for (const img of html.querySelectorAll('img')) {
      const key = img.getAttribute('data-attachment-key');
      const embedded = await z.Items.getByLibraryAndKeyAsync(note.libraryID, key);
      check(
        embedded?.parentItemID === note.id && embedded.attachmentContentType === 'image/png',
        'Image must be a native embedded PNG',
      );
      const bytes = await IOUtils.read(await embedded.getFilePathAsync(), { maxBytes: 24 });
      const png = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const size = [png.getUint32(16), png.getUint32(20)];
      check(
        png.getUint32(0) === 0x89504e47 && Math.max(...size) >= 2200,
        `Not a high-resolution PNG: ${size}`,
      );
      const data = JSON.parse(decodeURIComponent(img.getAttribute('data-annotation')));
      check(
        data.attachmentURI && !data.annotationKey && data.position?.rects?.length === 1,
        'Incomplete note image target',
      );
      images.push({ size, ...data });
    }
    check(images.length === expected, 'Unexpected note images');
    const headings = [...html.querySelectorAll('h1,h2,h3')].map((node) => node.textContent);
    return {
      id: note.id,
      parent: note.parentItemID || null,
      headings,
      images,
      text: html.body.textContent,
      citations: html.querySelectorAll('[data-citation]').length,
      code: [...html.querySelectorAll('pre')].map((block) => block.textContent),
    };
  }
  const noteDoc = () =>
    [...w.document.querySelectorAll('note-editor')].find(visible)?._iframe?.contentDocument;
  const noteImage = (i) => noteDoc()?.querySelectorAll('.image.annotation img')[i];
  async function showNote(id, i = 0) {
    tabs.select('zotero-pane');
    await settled();
    await w.ZoteroPane.selectItem(id);
    await until(
      () =>
        [...w.document.querySelectorAll('note-editor')].some(
          (n) => visible(n) && n.item?.id === id,
        ) && loaded(noteImage(i)),
      'Zotero note editor and embedded PNG',
      12000,
    );
    noteImage(i).scrollIntoView({ block: 'center', behavior: 'instant' });
    await wait(220);
  }
  function samePosition(position, expected) {
    return (
      position?.pageIndex === expected.pageIndex &&
      position.rects?.length === 1 &&
      position.rects[0]?.length === 4 &&
      expected.rects[0].every((n, j) => Math.abs(n - position.rects[0][j]) < 0.01)
    );
  }
  async function jumpNote(note, index, source, expected, screenshot) {
    const image = note.images[index];
    check(
      image.attachmentURI === z.URI.getItemURI(entry(source)) &&
        samePosition(image.position, expected),
      'Stored image does not target the exact PDF crop',
    );
    await showNote(note.id, index);
    await click(noteImage(index));
    const go = () =>
      [...noteDoc().querySelectorAll('button')].find(
        (n) => visible(n) && (n.title === 'Go to Page' || n.innerText === 'Go to Page'),
      );
    await until(go, 'Native Go to Page popup');
    if (screenshot === '05-highlight') await shot('04-go-to-page');
    if (screenshot === '15-equation-jump') await shot('14-go-to-page');
    await click(go());
    await until(
      () =>
        reader()?.itemID === attachment[source] &&
        application()?.page === expected.pageIndex + 1 &&
        samePosition(view()._highlightedPosition, expected),
      'Native Reader highlighted the requested rectangle',
    );
    const actual = JSON.parse(JSON.stringify(view()._highlightedPosition));
    await shot(screenshot, 370);
    return actual;
  }
  async function checkNotes() {
    await gallery(0);
    await click('Equation');
    check(root().querySelectorAll('[data-card]').length === 18, 'Expected all 18 equations');
    await click('All');
    await click(query('[data-card="fig-2"]'));
    await click('Focus panel c');
    const panel = () => query('.inspector [data-output-panel="(c)"]');
    await until(
      () => panel() && !panel().disabled && query('.inspector canvas')?.width,
      'Panel (c) render',
    );
    check(
      query('.inspector [data-output-discussion]').checked,
      'Discussion must be enabled by default',
    );
    await shot('01-panel', 420);
    const note = await createNote(panel(), 1);
    check(
      note.parent === entry(0).parentItemID && note.headings[0] === '图 2(c)',
      'Missing normalized child note title',
    );
    check(
      note.text.includes('壁面摩擦速度预测模型的相对误差云图') &&
        note.text.includes('Contour plots of the relative error in wall friction velocity') &&
        note.text.includes('p. 8'),
      'Missing full bilingual caption or discussion',
    );
    const index = await read(`${cache}/index.${hash}.json`);
    const item = index.items.find((item) => item.id === 'fig-2');
    const [left, top, right, bottom] = item.subpanels.find((p) => p.label === '(c)').box;
    const page = Components.utils.waiveXrays(await application().pdfDocument.getPage(8));
    const crop = page.view;
    const expected = {
      pageIndex: 7,
      rects: [[crop[0] + left, crop[3] - bottom, crop[0] + right, crop[3] - top]],
    };
    await click('Close inspector');
    if (button('Close figure tools')) await click('Close figure tools');
    await showNote(note.id);
    await shot('02-native-note');
    await select(attachment[0], 1);
    const frame = view()._iframeWindow;
    application().pdfViewer.scrollPageIntoView(
      Components.utils.cloneInto({ pageNumber: 2 }, frame),
    );
    await until(
      () => application().page === 2 && application().pdfViewer.getPageView(1).renderingState === 3,
      'Painted page 2 before note navigation',
    );
    await shot('03-departure');
    const from = application().page;
    const highlight = await jumpNote(note, 0, 0, expected, '05-highlight');
    check(!annotations().length, 'Panel note polluted the annotation list');
    result.panel = {
      title: note.headings[0],
      size: note.images[0].size,
      from,
      to: application().page,
      highlight,
      annotations: annotations().length,
    };
    checks.push(
      'Native child note: 图 2(c), bilingual caption, p.2 → p.8, exact highlighted subpanel, zero annotations',
    );

    await gallery(1);
    const table = await createNote(query('[data-output-main="tab-7"]'), 1);
    check(
      table.parent === entry(1).parentItemID &&
        table.headings[0] === 'Table VII' &&
        !table.text.includes('Table 100'),
      'Wrong Roman numeral',
    );
    const footnote = table.text.slice(
      table.text.indexOf('All correlations'),
      table.text.indexOf('white blood cells.') + 18,
    );
    check(
      footnote.length > 650 &&
        footnote.includes('Spearman') &&
        footnote.includes('0.01') &&
        footnote.includes('0.05') &&
        footnote.includes('distribution width') &&
        footnote.endsWith('white blood cells.'),
      `Incomplete Table VII note: ${table.text.slice(0, 1600)}`,
    );
    check(
      table.text.includes('also showed significant positive') && table.text.includes('p. 6'),
      'Missing p.6 discussion',
    );
    await click(query('[data-output-discussion]'));
    await click(query('[data-output-select="tab-7"]'));
    await click(query('[data-output-select="tab-1"]'));
    await shot('08-batch');
    const batch = await createNote(query('[data-output-selected]'), 2);
    check(
      batch.headings.slice(-2).join(',') === 'Table I,Table VII' &&
        !batch.text.includes('Discussion') &&
        batch.text.includes('white blood cells.'),
      'Discussion switch, order, or multi-select failed',
    );
    await click(query('[data-output-footnotes]'));
    const summary = await createNote(query('[data-output-paper]'), 7);
    check(
      !summary.text.includes('Table notes') &&
        !summary.text.includes('Discussion') &&
        summary.headings.at(-1) === 'Table VII',
      'Whole-paper options or coverage failed',
    );
    check(!annotations().length, 'Native note creation wrote annotations');
    result.table = {
      title: table.headings[0],
      size: table.images[0].size,
      footnote,
      page: 6,
      batch: batch.headings.slice(-2),
      summary: summary.images.length,
      annotations: annotations().length,
    };
    await showNote(table.id);
    await shot('06-table');
    const last = [...noteDoc().querySelectorAll('p,li')].find((p) =>
      p.textContent.includes('white blood cells.'),
    );
    check(last, 'Footnote did not survive native editor loading');
    last.scrollIntoView({ block: 'center', behavior: 'instant' });
    await shot('07-footnote');
    checks.push(
      'Native Table VII, complete footnote, discussion on/off, reversed multi-selection and all seven tables',
    );
    await gallery(1);
    await click(query('[data-output-menu="tab-7"]'));
    await until(
      () => visible(query('[data-output-annotation="tab-7"]')),
      'Explicit annotation menu',
    );
    await shot('09-annotation');
    await click(query('[data-output-annotation="tab-7"]'));
    await until(() => annotations().length, 'Create one image annotation');
    await wait(350);
    const marked = annotations();
    check(
      marked.length === 1 &&
        marked[0].annotationType === 'image' &&
        marked[0].parentItemID === attachment[1] &&
        samePosition(JSON.parse(marked[0].annotationPosition), table.images[0].position),
      'Incorrect explicit annotation',
    );
    result.annotation = {
      count: marked.length,
      type: marked[0].annotationType,
      page: marked[0].annotationPageLabel,
    };
    checks.push('One explicit menu command created exactly one native PDF image annotation');
  }

  async function openLibrary(total, comparison) {
    if (comparison) await z.ZoteroNeo.api.openComparison(comparison);
    else {
      tabs.select('zotero-pane');
      await wait(180);
      const popup = w.document.getElementById('menu_ToolsPopup');
      popup.openPopup(w.document.getElementById('toolsMenu'), 'after_start');
      const menu = () => popup.querySelector('[data-neo-visual-library]');
      await until(() => popup.state === 'open' && menu(), 'Native Tools menu');
      popup.activateItem(menu());
    }
    await until(() => tabs.selectedType === 'neo-visuals', 'Native figure library tab');
    libraryTab = tabs.selectedID;
    await until(() => {
      lib = w.document.getElementById(libraryTab)?.querySelector('browser')?.contentDocument;
      return q('#neo-library-count');
    }, 'Mounted local library');
    if (total === undefined) return;
    await until(
      () => count() === total && q('.neo-library-card'),
      `${total} cached visuals`,
      20000,
    );
    await until(() => all('.neo-library-preview img').some(loaded), 'Visible PDF previews', 12000);
  }
  async function field(control, value) {
    check(
      visible(control) && !control.disabled,
      `Unavailable field ${control?.id || control?.name}`,
    );
    control.focus();
    const win = control.ownerDocument.defaultView;
    control.value = value;
    check(control.value === value, `Unavailable ${control.id} option ${value}`);
    control.dispatchEvent(
      new win.Event(control.localName === 'select' ? 'change' : 'input', { bubbles: true }),
    );
    await wait(85);
  }
  const search = (value) => field(q('#neo-library-search'), value);
  const filter = (name, value) => field(q(`#neo-library-${name}`), value);
  const card = (hash, item) => q(`.neo-library-card[data-paper$=":${hash}"][data-item="${item}"]`);
  async function visiblePreviews() {
    await until(
      () => {
        const viewport = q('.neo-library-results').getBoundingClientRect();
        const visible = all('.neo-library-preview').filter((preview) => {
          const rect = preview.getBoundingClientRect();
          return rect.bottom > viewport.top && rect.top < viewport.bottom - 4;
        });
        return visible.length > 0 && visible.every((p) => loaded(p.querySelector('img')));
      },
      'All on-screen previews',
      20000,
    );
  }
  async function filters() {
    const before = meter.rss();
    await openLibrary(38);
    await visiblePreviews();
    await shot('10-library');
    const allCount = count();
    const title = q('#neo-library-collection');
    await filter('collection', [...title.options].find((n) => n.text === 'Fluid mechanics').value);
    check(count() === 31, 'Collection filter');
    await filter('kind', 'figure');
    check(count() === 6, 'Figure filter');
    await filter('collection', '');
    await filter('kind', 'table');
    check(count() === 14, 'Table filter');
    await filter('kind', 'equation');
    check(count() === 18, 'Equation filter');
    await filter('kind', '');
    await filter('tag', 'Hematology');
    check(count() === 7, 'Attachment parent tags');
    await filter('tag', '');
    await filter('year-from', '2025');
    check(count() === 31, 'Lower year bound');
    await filter('year-to', '2021');
    check(
      count() === 0 && q('#neo-library-panel').dataset.state === 'invalid',
      'Invalid year range',
    );
    await filter('year-from', '');
    check(count() === 7, 'Upper year bound');
    await filter('year-to', '');
    const parent = entry(0).parentItem;
    parent.removeTag(records[0].tag);
    await parent.saveTx({ skipSelect: true });
    await until(
      () => !all('#neo-library-tag option').some((o) => o.value === records[0].tag),
      'Live metadata notification',
    );
    await filter('tag', records[1].tag);
    check(count() === 7, 'Live tag results');
    await filter('tag', '');
    const changed = meter.now();
    await click(q('#neo-library-layout-papers'));
    await until(() => all('.neo-library-paper-heading').length === 2, 'Paper columns');
    const switchMs = meter.round(meter.now() - changed);
    const columns = all('.neo-library-paper-heading').map((n) => n.textContent);
    check(
      columns.some((s) => s.includes('Meng') && s.includes('2025') && s.includes('力学学报')) &&
        columns.some(
          (s) => s.includes('Suzana') && s.includes('2021') && s.includes('J Med Biochem'),
        ),
      'Live first author, year and venue',
    );
    await visiblePreviews();
    await shot('11-columns');
    await click(q('#neo-library-layout-waterfall'));
    const hits = {};
    for (const [term, fieldName] of [
      ['Assessment', 'title'],
      ['Contour plots', 'caption'],
      ['white blood cells', 'footnote'],
      ['also showed', 'discussion'],
    ]) {
      await search(term);
      await until(
        () => q(`.neo-library-excerpt[data-field="${fieldName}"] mark`),
        `Highlighted ${fieldName}`,
      );
      hits[fieldName] = count();
    }
    await until(
      () => loaded(card(secondHash, 'tab-7')?.querySelector('img')),
      'Discussion result thumbnail',
    );
    await visiblePreviews();
    await shot('12-search');
    await search('Contour plots');
    await until(
      () => card(hash, 'fig-2') && loaded(card(hash, 'fig-2').querySelector('img')),
      'Figure source result',
    );
    await click(card(hash, 'fig-2').querySelector('.neo-library-jump'));
    await until(
      () =>
        reader()?.itemID === attachment[0] &&
        application()?.page === 8 &&
        view()._highlightedPosition?.pageIndex === 7,
      'Card source page and highlight',
    );
    tabs.select(libraryTab);
    await wait(220);
    result.library = {
      allCount,
      columns,
      hits,
      switchMs,
      beforeMiB: before,
      afterMiB: meter.rss(),
    };
    checks.push(
      'All 38 visuals; filters, four highlighted fields, live tags, both layouts and PDF source jump',
    );
  }
  const rows = () => all('tr[data-comparison-row]');
  const cells = () => all('td[data-occupied=true]');
  const selected = () => q(action('select-group'))?.selectedOptions[0]?.text;
  const groupName = 'Research synthesis';
  const dimension = 'Main results';
  const panelRow = 'Error contours';
  async function editName(trigger, name) {
    await click(trigger);
    await field(q('dialog[open] [name=name]'), name);
    await click(q(action('save-name')));
  }
  async function choose(which, item, term, row, open = false, panel) {
    await search(term);
    await until(() => card(which, item), `Card ${item}`);
    await click(card(which, item).querySelector('.neo-library-compare'));
    await until(() => q('dialog[data-dialog=add][open]'), 'Add dialog');
    const input = (name) => q(`dialog[open] [name=${name}]`);
    if (visible(input('groupName'))) await field(input('groupName'), groupName);
    if (panel) await field(input('panel'), panel);
    if (row) {
      if (visible(input('row'))) await field(input('row'), '');
      await field(input('rowName'), row);
    } else
      check(
        input('row').selectedOptions[0].text === dimension,
        'Second paper should join the same dimension',
      );
    if (panel) await shot('13-choice');
    await click(q(action(open ? 'add-and-open' : 'add-visual')));
    await until(() => !q('dialog[open]'), 'Add saved');
  }
  function dragCell(from, to) {
    const win = lib.defaultView;
    const dataTransfer = new win.DataTransfer();
    for (const [target, type] of [
      [from, 'dragstart'],
      [to, 'dragover'],
      [to, 'drop'],
      [from, 'dragend'],
    ]) {
      target.dispatchEvent(
        new win.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }),
      );
    }
  }
  async function comparison() {
    await choose(hash, 'tab-1', 'total shear stress', dimension);
    await choose(secondHash, 'tab-1', 'Table I Anthropometric', undefined, true);
    await until(() => cells().length === 2 && rows().length === 1, 'Align two Table 1 entries');
    await editName(q(action('new-group')), 'Draft');
    await editName(q(action('rename-group')), 'Alternate group');
    check(
      selected() === 'Alternate group' && q(action('select-group')).options.length === 2,
      'Multiple named groups',
    );
    await click(q(action('delete-group')));
    await click(q(action('confirm-delete')));
    await until(() => selected() === groupName, 'Delete only the alternate group');
    await click(q('#neo-library-tab'));
    await choose(hash, 'fig-2', 'Contour plots', 'Contours', true, '(c)');
    await editName(rows()[1].querySelector(action('rename-row')), panelRow);
    await editName(q(action('add-row')), 'Alignment');
    const target = (row) => rows()[row].querySelector(`td[data-comparison-paper$=":${hash}"]`);
    dragCell(target(1).querySelector(action('cell-drag')), target(2));
    await until(
      () => target(2).dataset.occupied === 'true' && target(1).dataset.occupied === 'false',
      'Drag to another row',
    );
    dragCell(target(2).querySelector(action('cell-drag')), target(1));
    await until(
      () =>
        target(1).dataset.occupied === 'true' &&
        cells().length === 3 &&
        cells().every((cell) => loaded(cell.querySelector('img'))),
      'Restore panel to destination',
    );
    const tableCell = () => rows()[0].querySelector(`td[data-comparison-paper$=":${secondHash}"]`);
    const stage = () => tableCell().querySelector(action('preview-stage'));
    const initialWidth = stage().querySelector('img').naturalWidth;
    await shot('14-matrix');
    await click(tableCell().querySelector(action('zoom-in')));
    await click(tableCell().querySelector(action('zoom-in')));
    await until(
      () =>
        stage().querySelector('img')?.naturalWidth > initialWidth &&
        stage().classList.contains('can-pan'),
      'Independent sharp zoom',
    );
    const [x, y] = point(stage());
    mouse(lib.defaultView, 'mousemove', x, y);
    mouse(lib.defaultView, 'mousedown', x, y);
    for (let i = 1; i <= 5; i++) {
      mouse(lib.defaultView, 'mousemove', x + 8 * i, y + 6 * i);
      await wait(22);
    }
    mouse(lib.defaultView, 'mouseup', x + 40, y + 30);
    await until(async () => {
      if (!(await IOUtils.exists(layoutFile))) return false;
      const state = await layout();
      const main = state.groups[0]?.rows[0]?.cells;
      return (
        main?.length === 2 &&
        main[0].view.zoom === 1 &&
        main[1].view.zoom > 1 &&
        (main[1].view.x || main[1].view.y)
      );
    }, 'Persisted independent cell pan and zoom');
    result.layout = await layout();
    await click(tableCell().querySelector(action('magnify')));
    await until(() => loaded(q('[data-dialog=magnifier] img')), 'Magnifier preview');
    await click(q(`[data-dialog=magnifier] ${action('zoom-in')}`));
    await until(
      () => q('[data-dialog=magnifier] img')?.naturalWidth > initialWidth,
      'Magnifier resolution',
    );
    result.magnifier = { initialWidth, width: q('[data-dialog=magnifier] img').naturalWidth };
    await shot('15-magnifier');
    await click(q(`[data-dialog=magnifier] ${action('cancel')}`));
    await click(q(action('export-review')));
    const review = await createNote(q(action('confirm-export')), 3);
    check(
      !review.parent &&
        review.citations === 3 &&
        review.headings.join('|') ===
          [groupName, dimension, '表 1', 'Table I', panelRow, '图 2(c)'].join('|'),
      `Review sources or order: ${review.headings}`,
    );
    check(
      review.images[0].attachmentURI === z.URI.getItemURI(entry(0)) &&
        review.images[1].attachmentURI === z.URI.getItemURI(entry(1)) &&
        samePosition(review.images[2].position, result.panel.highlight),
      'Review source alignment',
    );
    await showNote(review.id);
    await shot('16-review');
    await select(attachment[1], 1);
    const index = await read(`${secondCache}/index.${secondHash}.json`);
    const first = index.items.find((item) => item.id === 'tab-1');
    const page = Components.utils.waiveXrays(await application().pdfDocument.getPage(first.page));
    const [x0, y0, x1, y1] = first.subjectBox;
    const expected = {
      pageIndex: first.page - 1,
      rects: [[page.view[0] + x0, page.view[3] - y1, page.view[0] + x1, page.view[3] - y0]],
    };
    const highlight = await jumpNote(review, 1, 1, expected, '17-review-jump');
    result.review = {
      headings: review.headings,
      parent: review.parent,
      citations: review.citations,
      images: review.images,
      highlight,
    };
    check(
      annotations().length === 1 && !entry(0).getAnnotations().length,
      'Review polluted PDF annotations',
    );
    checks.push(
      'Two table columns, panel, dimension edits, drag/drop, zoom/pan, magnifier and standalone review with native source jump',
    );
  }
  async function restore() {
    await openLibrary(38);
    await click(q('#neo-compare-tab'));
    await until(
      () =>
        selected() === groupName &&
        rows().length === 3 &&
        cells().length === 3 &&
        cells().every((cell) => loaded(cell.querySelector('img'))),
      'Restored group and cells',
    );
    result.layout = await layout();
    const group = result.layout.groups[0];
    check(
      rows()[0].textContent.includes(dimension) &&
        rows()[1].textContent.includes(panelRow) &&
        cells()[2].textContent.includes('图 2(c)'),
      'Restored dimension titles and subpanel',
    );
    for (const [i, cell] of cells().slice(0, 2).entries()) {
      const visual = group.rows[0].cells[i];
      check(
        cell.dataset.comparisonPaper === visual.ref.paper &&
          cell.querySelector('img').style.transform.includes(`scale(${visual.view.zoom})`),
        'Restored per-cell zoom or source',
      );
    }
    await shot('18-restart');
    check(annotations().length === 1, 'Explicit annotation did not survive restart');
    checks.push(
      'Process restart restored selected group, all rows, papers, panels, zoom, pan and annotation',
    );
  }
  async function closeLibrary(disable = false) {
    const tab = libraryTab;
    const browser = new w.WeakRef(w.document.getElementById(tab).querySelector('browser'));
    const nodes = [q('#neo-visual-library'), ...all('#neo-visual-library *')];
    const refs = nodes.map((n) => new w.WeakRef(n));
    nodes.length = 0;
    lib = null;
    if (disable) await addon.disable();
    else tabs.close(tab);
    await until(
      () => !browser.deref()?.isConnected && !w.document.getElementById(tab),
      'Library tab closed',
    );
    const started = meter.now();
    const samples = [];
    function survivors() {
      const live = [];
      for (const ref of refs) {
        const node = ref.deref();
        if (node && !Components.utils.isDeadWrapper(node))
          live.push(node.id || node.className || node.dataset.action || node.localName);
      }
      samples.push({ ms: meter.round(meter.now() - started), retained: live.length });
      return live;
    }
    // A native tab can finish detaching on a later event-loop turn; neither
    // the observer nor a retained <browser> must keep its content window alive.
    await meter.collect();
    let live = survivors();
    if (live.length) {
      await new Promise((done) => w.requestIdleCallback(done, { timeout: 1000 }));
      await meter.collect();
      live = survivors();
    }
    check(!live.length, `Retained library nodes: ${JSON.stringify({ samples, live })}`);
    (result.libraries ??= []).push({ observed: refs.length, retained: live.length, samples });
  }
  async function stress() {
    const copies = 9;
    // Use actual imported Zotero attachments and their Reader cache hits, not fabricated index JSON.
    for (let copy = 1; copy <= copies; copy++) {
      for (const i of [0, 1]) {
        const itemID = await importPdf(i, copy);
        await select(itemID, 0);
        await until(
          () => root()?.dataset.source === 'profile' && root().dataset.indexed === 'true',
          'Open shared cached PDF',
        );
        const path = `${i ? secondCache : cache}/sources.json`;
        await until(
          async () => (await read(path)).some((source) => source.key === z.Items.get(itemID).key),
          'Zotero attachment identity',
        );
        await until(
          () => application().pdfViewer.getPageView(0)?.renderingState === 3,
          'Finish native PDF paint before closing',
        );
        const tab = tabs.selectedID;
        tabs.select('zotero-pane');
        await wait(120);
        await closeReaders([tab]);
      }
    }
    const beforeMiB = await meter.collect();
    const start = Date.now();
    const total = 38 * (1 + copies);
    await openLibrary(total);
    const scroll = q('.neo-library-results');
    const visited = new Set();
    let cards = 0,
      previews = 0,
      peakMiB = beforeMiB;
    const runs = [];
    for (const reverse of [false, true]) {
      const extent = scroll.scrollHeight - scroll.clientHeight;
      const steps = Math.ceil(extent / (scroll.clientHeight * 0.7));
      for (let i = 0; i <= steps; i++) {
        scroll.scrollTop = Math.round(extent * (reverse ? 1 - i / steps : i / steps));
        await wait(75);
        const visibleCards = all('.neo-library-card');
        for (const card of visibleCards) visited.add(`${card.dataset.paper}#${card.dataset.item}`);
        cards = Math.max(cards, visibleCards.length);
        previews = Math.max(previews, all('.neo-library-preview img').length);
        peakMiB = Math.max(peakMiB, meter.rss());
      }
      await wait(500);
      runs.push(meter.rss());
    }
    check(
      visited.size === total && previews > 0 && previews <= 32 && cards < total / 3,
      `Library virtualization ${visited.size}/${total}, ${previews} previews, ${cards} mounted`,
    );
    result.stress = {
      start,
      end: Date.now(),
      attachments: 2 * (1 + copies),
      total,
      visited: visited.size,
      cards,
      previews,
      beforeMiB,
      peakMiB,
      runs,
    };
    await visiblePreviews();
    await shot('19-scale');
    checks.push(
      `${total} visuals across real attachment copies: both scroll directions and bounded live previews`,
    );
  }
  try {
    w.resizeTo(1540, 1000);
    await wait(260);
    if (exerciseBatch) {
      await exerciseBatch({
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
        snapshot,
        select,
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
        editCrop,
        wasmMemory,
        openLibrary,
        closeLibrary,
        closeReaders,
        q,
        all,
        action,
        card,
        count,
        visiblePreviews,
        field,
        filter,
        choose,
        rows,
        cells,
        loaded,
        annotations,
        reader,
        view,
        application,
        gallery,
        createNote,
        showNote,
        noteDoc,
        jumpNote,
        get libraryTab() {
          return libraryTab;
        },
      });
    } else if (!restart) {
      await noIndex(cache);
      await noIndex(secondCache);
      attachment.push(await importPdf(0), await importPdf(1));
      await settled();
      await scan(0);
      await scan(1);
      await profileHeap();
      await checkNotes();
      const previous = remember();
      tabs.select('zotero-pane');
      result.released = await released(previous);
      result.collection = await checkCollection();
      await filters();
      await comparison();
      tabs.select('zotero-pane');
      await wait(300);
      await closeLibrary();
      await closeReaders();
    } else {
      await restore();
      await closeLibrary();
      await stress();
      await closeLibrary(true);
      await until(() => !z.Neo, 'Disable with the library open');
      await addon.uninstall();
      await until(async () => !(await AddonManager.getAddonByID(id)), 'Uninstall production XPI');
      checks.push(
        'Close and disable while live: library DOM, tabs and workers released, addon uninstalled',
      );
    }
    result.memory = await meter.close();
    check(
      !Services.console.getMessageArray().some((m) => m.message?.includes('offline-test-')),
      'Test credential appeared in the host console',
    );
    result.errors = hostErrors;
    check(!result.errors.length, `Console errors: ${result.errors.join(', ')}`);
    checks.push('No host or plugin console errors or surviving engine workers');
    return result;
  } catch (error) {
    const messages = Services.console
      .getMessageArray()
      .filter((m) => m.sourceName && !(m.flags & 1))
      .slice(-8)
      .map(
        (m) => `${m.sourceName.split('/').pop()}:${m.lineNumber} ${m.errorMessage ?? m.message}`,
      );
    const details = {
      checks,
      captures,
      active: tabs.selectedType,
      status: root()?.querySelector('.workbench-notice')?.textContent,
      library: lib?.body?.innerText?.slice(0, 950),
      messages,
      workers: meter.workers(),
      batch: w.document.querySelector('[data-neo-paper-batch]')?.outerHTML?.slice(0, 2500),
      dialog: root()?.querySelector('dialog[open]')?.innerText?.slice(0, 800),
      hostErrors: hostErrors.slice(-6),
      scans,
    };
    throw new Error(
      `${error.message ?? error} ${error.stack?.split('\n').slice(0, 4)} ${JSON.stringify(details)}`,
    );
  } finally {
    z.Notifier.unregisterObserver(observer);
  }
}
