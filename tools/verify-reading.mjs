// This intentionally writes to an EMPTY disposable library. Supply a native path to
// assets/package/content/tutor.pdf: the second copy is a normal, library-backed attachment.
import { connectRDP } from './dev-rdp-client.mjs';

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

async function exercise(profile, data, file, exit, replay) {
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
      !(await z.DB.valueQueryAsync('SELECT COUNT(*) FROM items')),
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
    for (const type of ['mousemove', 'mousedown', 'mouseup'])
      Components.utils
        .unwaiveXrays(win)
        .windowUtils.sendMouseEvent(type, x, y, 0, type === 'mousemove' ? 0 : 1, 0);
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
    `(${exercise})(...${JSON.stringify([profile, data, pdf, exit, replay])}).then(JSON.stringify,e=>JSON.stringify({error:String(e),stack:e.stack}))`,
    45000,
  );
  const result = JSON.parse(response);
  if (result.error) throw new Error(`${result.error}\n${result.stack}`);
  console.log(response);
} finally {
  client.disconnect();
}
