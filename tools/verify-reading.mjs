// This intentionally writes to an EMPTY disposable library. Supply a native path to
// assets/package/content/tutor.pdf: the second copy is a normal, library-backed attachment.
import { connectRDP, sendProbeMouse } from './dev-rdp-client.mjs';

const [port, profile, data, pdf, exit = 'escape', replay, ...extra] = process.argv.slice(2);
if (
  !/^\d+$/u.test(port) ||
  !profile ||
  !data ||
  profile === data ||
  !pdf?.endsWith('.pdf') ||
  !['escape', 'direct'].includes(exit) ||
  (replay !== undefined && replay !== '--echo') ||
  extra.length
)
  throw new Error(
    'Expected RDP port, test profile, test data and local PDF (native paths), [escape|direct] [--echo]',
  );

async function exercise(mouse, profile, data, file, exit, replay) {
  const w = Services.wm.getMostRecentWindow('navigator:browser');
  const z = w.Zotero,
    tabs = w.Zotero_Tabs,
    document = w.document;
  const check = (ok, why) => {
    if (!ok) throw new Error(why);
  };
  check(
    Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path === profile &&
      z.DataDirectory.dir === data &&
      z.Neo &&
      tabs.selectedType === 'library' &&
      !Services.wm.getMostRecentWindow('neo:tutor') &&
      !document.getElementById('zotero-neo-invitation') &&
      !(await z.DB.valueQueryAsync('SELECT COUNT(*) FROM items')) &&
      !(await z.DB.valueQueryAsync('SELECT COUNT(*) FROM collections')),
    'Requires an empty, disposable profile with Neo and the invitation dismissed',
  );
  const prior = [Services.io.offline, Services.io.manageOfflineStatus];
  const now = () => w.performance.now();
  const timings = { zotero: z.version, open: [], query: [], jumps: [], exit };
  const startProbe = now();
  const lostFocus = () => {
    timings.deactivatedAt ??= now() - startProbe;
  };
  const delay = (ms) => new Promise((resolve) => w.setTimeout(resolve, ms));
  async function until(predicate, what) {
    const deadline = now() + 10000;
    while (!(await predicate())) {
      check(now() < deadline, `Timed out: ${what} (focus ${document.activeElement?.id})`);
      await delay(10);
    }
  }
  function click(win, element) {
    const rect = element.getBoundingClientRect();
    const x = rect.x + rect.width * 0.45,
      y = rect.y + rect.height * 0.45;
    check(element.contains(element.ownerDocument.elementFromPoint(x, y)), 'Obscured control');
    for (const type of ['mousemove', 'mousedown', 'mouseup']) mouse(win, type, x, y);
  }
  const tip = Components.classes['@mozilla.org/text-input-processor;1'].createInstance(
    Components.interfaces.nsITextInputProcessor,
  );
  function key(key) {
    check(timings.deactivatedAt === undefined, 'Test window lost foreground before input');
    check(tip.beginInputTransactionForTests(w), 'Gecko declined keyboard input');
    const [code, keyCode] = {
      ' ': ['Space', 32],
      Enter: ['Enter', 13],
      Escape: ['Escape', 27],
      ']': ['BracketRight', 221],
      '[': ['BracketLeft', 219],
    }[key] ?? [`Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0)];
    const event = new w.KeyboardEvent('', { key, code, keyCode });
    tip.keydown(event);
    tip.keyup(event);
  }
  function type(text) {
    for (const k of text) key(k);
  }
  async function article(title) {
    const item = new z.Item('journalArticle');
    item.setField('title', title);
    await item.saveTx();
    return item.id;
  }
  // Exercise the real tab manager, including its asynchronous destruction of
  // the old tab-content. Reusing the ID alone is not proof of a new view.
  async function checkLibraryViews() {
    const pane = w.ZoteroPane;
    const first = pane.libraryView;
    check(first?.isVisible && pane.libraryViews.length === 1, 'Unexpected initial view');
    const id = tabs.addLibraryTab(pane.getNewLibraryTabData());
    async function exerciseView(previous) {
      await until(
        () =>
          pane.libraryView?.tabID === id &&
          pane.libraryView.loaded &&
          pane.libraryView !== previous &&
          pane.itemsView?.tree?._topDiv &&
          pane.itemsView.rowCount >= 2,
        'secondary library',
      );
      const view = pane.libraryView;
      const tree = view.itemsView.tree._topDiv;
      // The load hook schedules its own focus. Don't simulate readiness by
      // focusing the tree early: that queued focus would steal the next popup.
      await until(
        () => tabs.selectedType === 'library' && document.activeElement === tree,
        'native secondary tree focus',
      );
      type(' fq');
      await until(
        () => view.getElement('zotero-tb-search').contains(document.activeElement),
        'secondary Quick Search',
      );
      tree.focus();
      await until(() => document.activeElement === tree, 'return to secondary tree');
      type(' ai');
      const panel = view.getElement('zotero-lookup-panel');
      await until(
        () => panel.state === 'open' && panel.contains(document.activeElement),
        'secondary lookup',
      );
      check(
        tabs.selectedID === id && first.getElement('zotero-lookup-panel').state === 'closed',
        'Wrong identifier destination',
      );
      key('Escape');
      await until(() => panel.state === 'closed', 'native dismissal');
      return view;
    }
    const previous = await exerciseView(first);
    const node = document.getElementById(id);
    tabs.select(first.tabID);
    await until(() => first.isVisible && tabs.canUnload(id), 'unload eligibility');
    tabs.unload(id);
    await until(
      () =>
        !node.isConnected &&
        !pane.getLibraryView(id) &&
        tabs.getTabInfo(id)?.type === 'library-unloaded',
      'native retirement',
    );
    tabs.select(id);
    await exerciseView(previous);
    tabs.close(id);
    await until(() => first.isVisible && pane.libraryViews.length === 1, 'return to primary');
    check(
      document.querySelectorAll('#zotero-neo-main-item-state-style').length === 1,
      'Duplicate window resources',
    );
    timings.libraryViews = 'secondary + rebuilt';
  }
  async function checkCollectionPicker(other) {
    const pane = w.ZoteroPane;
    const collection = new z.Collection();
    collection.libraryID = z.Libraries.userLibraryID;
    collection.name = 'Neo scope probe';
    await collection.saveTx({ skipSelect: true });
    const row = () =>
      [...document.querySelectorAll('[id*="collection-tree-row-"]')].find(
        (node) => node.innerText === collection.name,
      );
    await until(row, 'collection row');
    click(w, row());
    const inScope = () =>
      pane
        .getSelectedCollections()
        .map((c) => c.id)
        .join() === String(collection.id) &&
      pane.itemsView.collectionTreeRows[0]?.id === `C${collection.id}`;
    await until(inScope, 'native collection selection and rendered scope');
    const query = () => document.querySelector('.picker-query');
    const rows = () => document.querySelectorAll('.picker-row');
    type(' fc');
    await until(
      () =>
        query() &&
        document.activeElement === query() &&
        /standalone PDFs|独立 PDF/iu.test(document.querySelector('.picker-empty')?.innerText ?? ''),
      'empty collection, not an error or the whole library',
    );
    check(rows().length === 0, 'An empty collection returned references');
    key('Escape');
    await until(() => !query() && inScope(), 'dismiss empty collection');
    const item = z.Items.get(other);
    item.addToCollection(collection.id);
    await item.saveTx();
    await until(() => inScope() && pane.itemsView.rowCount === 1, 'single collection member');
    click(w, row());
    await until(
      () => document.activeElement?.id.includes('collection-tree'),
      'collection tree focus',
    );
    key('Enter');
    await until(
      () => inScope() && document.activeElement?.id.includes('item-tree'),
      'confirmed scope',
    );
    type(' fc');
    await until(
      () =>
        query() &&
        document.activeElement === query() &&
        rows().length === 1 &&
        rows()[0].innerText.includes('Amber reference'),
      'only the collection member',
    );
    key('Enter');
    await until(
      () => !query() && inScope() && pane.itemsView.getSelectedItems(true).join() === String(other),
      'exact collection target',
    );
    const links = await z.DB.queryAsync('SELECT itemID, collectionID FROM collectionItems');
    check(
      links.length === 1 && links[0].itemID === other && links[0].collectionID === collection.id,
      'Unexpected collection membership',
    );
    timings.collection = [0, links[0].itemID];
  }
  try {
    w.focus();
    await until(() => document.hasFocus(), 'bring the test window to foreground');
    w.addEventListener('deactivate', lostFocus);
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    const other = await article('Amber reference');
    const paper = await article('Quartz study');
    const attachment = await z.Attachments.importFromFile({ file, parentItemID: paper });
    // Let the import's own selection/reveal finish before timing keyboard focus.
    await w.ZoteroPane.itemsView.waitForLoad();
    await w.ZoteroPane.selectItem(paper);
    const frame = () => new Promise((resolve) => w.requestAnimationFrame(resolve));
    await frame();
    const row = (title) =>
      [...document.querySelectorAll('[id^="item-tree-main-default-row-"]')].find((e) =>
        e.innerText.includes(title),
      );
    await until(() => row('Amber reference') && row('Quartz study'), 'two rendered papers');
    click(w, row('Amber reference'));
    const selected = (id) => w.ZoteroPane.itemsView.getSelectedItems(true).join() === String(id);
    // VirtualizedTable.focus() enqueues a separate task. Selection alone does not mean
    // the list owns input: record the first command only after the real focus handoff.
    const treeFocused = () => document.activeElement?.id === 'item-tree-main-default';
    await until(() => selected(other) && treeFocused(), 'focused control item');
    await frame();
    const picker = () => document.querySelector('.picker-query');
    const active = () => document.querySelector('.picker-row[aria-selected="true"]');
    const { open, query, jumps } = timings;
    for (let i = 0; i < 7; i++) {
      await frame();
      const at = now();
      type(' ff');
      await until(
        () =>
          picker() &&
          document.activeElement === picker() &&
          document.querySelectorAll('.picker-row').length === 2,
        `focused picker with both titles, attempt ${i + 1}`,
      );
      open.push(now() - at);
      const typed = now();
      type('quartz');
      await until(
        () =>
          picker()?.value === 'quartz' &&
          document.querySelectorAll('.picker-row').length === 1 &&
          active()?.innerText.includes('Quartz study') &&
          document.querySelector('.picker-preview-title')?.innerText.includes('Quartz study'),
        'matching row and preview',
      );
      query.push(now() - typed);
      key(i === 6 ? 'Enter' : 'Escape');
      await until(
        () => !picker() && selected(i === 6 ? paper : other),
        'picker returned the correct item',
      );
    }
    // With a saved workset, opening still follows the cursor, but a Main tag write would use A.
    click(w, row('Amber reference'));
    await until(() => selected(other) && treeFocused(), 'select A');
    key('s');
    key('Escape');
    await frame();
    click(w, row('Quartz study'));
    await until(() => selected(paper) && treeFocused(), 'move cursor to B');
    await frame();
    type(' ta');
    await until(() => picker() && document.activeElement === picker(), 'tag picker');
    check(
      document.querySelector('.picker-target')?.innerText.includes('Amber reference'),
      'Main workset must remain A while current item is B',
    );
    key('Escape');
    await until(() => !picker() && selected(paper), 'cancel without retargeting');
    const start = now();
    key('o');
    const reader = () => z.Reader.getByTabID(tabs.selectedID);
    const view = () => reader()?._internalReader?._primaryView?._iframeWindow;
    const page = () => view()?.PDFViewerApplication?.pdfViewer?.currentPageNumber;
    const onPage = (n) =>
      page() === n &&
      view().document.querySelector(`.page[data-page-number="${n}"] .textLayer span`);
    await until(() => onPage(1) && view().document.hasFocus(), 'first page ready');
    timings.ready = now() - start;
    const current = reader();
    check(current.itemID === attachment.id, 'Opened the wrong attachment');
    for (const [keys, n] of [
      [']f', 3],
      [']f', 4],
      ['[f', 3],
      [']f', 4],
      ['[f', 3],
      [']t', 5],
      ['l', 6],
    ]) {
      const begin = now();
      type(keys);
      await until(() => onPage(n), `page ${n} via ${keys}`);
      jumps.push(now() - begin);
    }
    const pdf = view(),
      pd = pdf.document,
      rd = current._iframeWindow.document;
    const selectionStart = now();
    key('v');
    await until(() => pd.querySelector('[data-zotero-neo-flash-input]'), 'Flash input');
    type('bias');
    await until(() => pd.querySelector('[data-zotero-neo-flash-hint]'), 'Flash hints');
    key('Enter');
    await until(() => pdf.getSelection().toString() === 'bias', 'exact selection');
    timings.select = now() - selectionStart;
    key('Enter');
    const action = () =>
      [...pd.querySelectorAll('#zv-selection-actions .row')].find(
        (e) => /高亮|highlight/i.test(e.innerText) && /评论|comment/i.test(e.innerText),
      );
    await until(action, 'highlight with comment');
    if (replay) {
      // Repeat only the notification, never the selection or the user's action.
      const selection = pdf.getSelection();
      const range = selection.getRangeAt(0);
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
      click(pdf, action());
      check(
        selection.rangeCount === 1 &&
          selection.getRangeAt(0) === range &&
          selection.anchorNode === anchorNode &&
          selection.anchorOffset === anchorOffset &&
          selection.focusNode === focusNode &&
          selection.focusOffset === focusOffset,
        'Selection replaced before replay',
      );
      timings.echo = true;
      pd.dispatchEvent(new pdf.Event('selectionchange'));
    } else click(pdf, action());
    await until(() => rd.activeElement?.isContentEditable, 'native comment focus');
    const comment = 'check sample';
    type(comment);
    await until(
      () =>
        current._internalReader._state.annotations.some(
          (a) => a.text === 'bias' && a.comment === comment,
        ),
      'accepted comment',
    );
    const queue = current._internalReader._annotationManager;
    timings.busy = Boolean(queue._savingInProgress && queue._unsavedAnnotations.size);
    if (exit === 'escape') key('Escape');
    tabs.close(current.tabID);
    await until(() => !z.Reader.getByTabID(current.tabID), 'tab closed');
    const saved = () => z.DB.queryAsync('SELECT parentItemID,text,comment FROM itemAnnotations');
    try {
      await until(
        async () => (await saved()).some((a) => a.comment === comment),
        'persisted after close',
      );
    } catch (error) {
      timings.rows = (await saved()).map((a) => [a.parentItemID, a.text, a.comment]);
      throw error;
    }
    const [result, ...others] = await saved();
    check(
      !others.length &&
        result.parentItemID === attachment.id &&
        result.text === 'bias' &&
        !(await z.DB.valueQueryAsync('SELECT COUNT(*) FROM itemTags')),
      'Incorrect write target or stray mutation',
    );
    // Reopen only after the measured route and busy close. A page key target can
    // have a different Gecko wrapper from the PDF document returned by Zotero.
    await until(() => row('Quartz study'), 'return to library');
    click(w, row('Quartz study'));
    await until(() => selected(paper) && treeFocused(), 'cursor on the annotated paper');
    await frame();
    key('o');
    await until(() => page() && view().document.hasFocus(), 'reopened PDF');
    const reopened = reader();
    check(reopened.itemID === attachment.id, 'Reopened the wrong attachment');
    type('gg');
    await until(() => onPage(1), 'return to first page for hint keys');
    const hints = () => view().document.querySelector('[data-zotero-neo-hint-prompt]');
    for (const [command, kind] of [
      ['y', 'copy'],
      ['f', 'link'],
    ]) {
      key(command);
      await until(
        () => hints() && view().document.querySelector(`[data-zotero-neo-${kind}-hint]`),
        `${kind} hints`,
      );
      key('Escape');
      await until(() => !hints() && view().document.hasFocus(), `Escape retires ${kind} hints`);
    }
    // A link to an already painted page leaves PDF.js waiting for a later render.
    // Replay only that receipt. Let the real link service and accessibility code move focus.
    const sidebar = reopened._iframeWindow.document;
    const thumbnails = () => sidebar.activeElement?.matches('#thumbnailsView .thumbnails');
    type(' rt');
    await until(thumbnails, 'thumbnail input');
    key('j');
    await until(() => onPage(2), 'next thumbnail');
    check(thumbnails(), 'First thumbnail movement lost keyboard focus');
    const window = view();
    const app = window.PDFViewerApplication;
    const clone = (value) => Components.utils.waiveXrays(Components.utils.cloneInto(value, window));
    await app.pdfLinkService.goToDestination(clone([1, { name: 'XYZ' }, 0, null, null]));
    const receipt = clone({ pageNumber: 2, error: null });
    receipt.source = app.pdfViewer.getPageView(1);
    let interrupted = false;
    const lost = () => {
      interrupted = true;
    };
    sidebar.activeElement.addEventListener('blur', lost, { once: true });
    app.eventBus.dispatch('textlayerrendered', receipt);
    check(interrupted && thumbnails(), 'Late link render displaced thumbnail input');
    key('k');
    await until(() => onPage(1) && thumbnails(), 'previous thumbnail after link replay');
    key('Escape');
    await until(
      () => !reopened._internalReader._state.sidebarOpen && window.document.hasFocus(),
      'sidebar dismissal',
    );
    timings.thumbnails = '1 → 2 → late render → 1';
    tabs.close(reopened.tabID);
    await until(() => !z.Reader.getByTabID(reopened.tabID), 'reopened tab closed');
    check((await saved()).length === 1, 'Hint dismissal changed the annotation count');
    timings.hints = 'copy + link dismissed';
    if (typeof tabs.addLibraryTab === 'function') await checkLibraryViews();
    await checkCollectionPicker(other);
    return {
      ...timings,
      saved: result.comment,
      owner: result.parentItemID,
    };
  } catch (error) {
    // Keep timings up to the failing step. A focus interruption is not a save receipt.
    throw new Error(`${error}; ${JSON.stringify(timings)}`);
  } finally {
    w.removeEventListener('deactivate', lostFocus);
    Services.io.offline = prior[0];
    Services.io.manageOfflineStatus = prior[1];
  }
}

const client = await connectRDP(Number(port), 1);
try {
  const descriptor = await client.request({ to: 'root', type: 'getProcess', id: 0 }, 4000);
  const target = await client.request(
    { to: descriptor.processDescriptor.actor, type: 'getTarget' },
    4000,
  );
  const response = await client.evaluate(
    target.process.consoleActor,
    `(${exercise})(${sendProbeMouse},...${JSON.stringify([profile, data, pdf, exit, replay])}).then(JSON.stringify,e=>JSON.stringify({error:String(e),stack:e.stack}))`,
    45000,
  );
  const result = JSON.parse(response);
  if (result.error) throw new Error(`${result.error}\n${result.stack}`);
  console.log(response);
} finally {
  client.disconnect();
}
