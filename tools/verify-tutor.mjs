// Run only against a disposable Zotero instance with local RDP enabled and Neo installed:
// node tools/verify-tutor.mjs PORT NATIVE_PROFILE_PATH NATIVE_DATA_PATH
import { connectRDP, sendProbeMouse } from './dev-rdp-client.mjs';

const [port, profile, data] = process.argv.slice(2);
if (!Number.isInteger(Number(port)) || !profile || !data || data === profile) {
  throw new Error(
    'Supply the local RDP port and exact, distinct native paths for the test profile and data.',
  );
}

// Runs in the privileged console, never in the add-on. Observe the actual rendered PDF and
// native annotation manager. Only menu/button activation and Gecko input drive the exercise.
async function exercise(mouse, expectedProfile, expectedData) {
  const main = Services.wm.getMostRecentWindow('navigator:browser');
  const z = main?.Zotero;
  const check = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  check(
    Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path === expectedProfile &&
      z?.DataDirectory.dir === expectedData &&
      z.Neo &&
      main.Zotero_Tabs.selectedIsLibrary,
    'Wrong test profile/data path, Neo not loaded or library not selected',
  );
  const current = () => Services.wm.getMostRecentWindow('neo:tutor');
  check(!current(), 'Close any existing Tutor before the smoke run');
  const counts = () =>
    Promise.all(
      ['items', 'itemAttachments', 'itemAnnotations', 'itemTags'].map((table) =>
        z.DB.valueQueryAsync(`SELECT COUNT(*) FROM ${table}`),
      ),
    );
  const before = await counts();
  check(before[0] === 0, 'Requires an empty test library');
  const delay = (ms) => new Promise((resolve) => main.setTimeout(resolve, ms));
  async function until(predicate, message) {
    const deadline = Date.now() + 8000;
    while (!predicate()) {
      check(Date.now() < deadline, message);
      await delay(50);
    }
  }
  const menu = main.document.getElementById('helpMenu');
  const popup = main.document.getElementById('menu_HelpPopup');
  const offline = Services.io.offline,
    auto = Services.io.manageOfflineStatus;
  let win;
  try {
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    main.focus();
    await until(() => main.document.hasFocus(), 'Bring the test library to the foreground');
    menu.open = true;
    await until(() => popup.state === 'open', 'Help menu did not open');
    const entries = [...popup.querySelectorAll('menuitem')].filter(
      (e) => !e.hidden && e.label?.includes('Neo'),
    );
    check(entries.length === 1 && !entries[0].disabled, 'Expected one enabled Tutor entry');
    popup.activateItem(entries[0]);
    await until(current, 'Tutor window did not open');
    win = current();
    const element = (id) => win.document.getElementById(id);
    const reader = () =>
      element('stage')?.querySelector('browser')?.contentWindow?.wrappedJSObject?._reader;
    const pdf = () => reader()?._primaryView?._iframeWindow;
    const app = () => pdf()?.PDFViewerApplication;
    const page = () => app()?.pdfViewer?.currentPageNumber;
    const ready = () =>
      page() === 1 &&
      app().pagesCount === 7 &&
      element('notice').hidden &&
      pdf().document.querySelector('.textLayer span') &&
      !reader()._state.annotations.length;
    await until(ready, 'Expected a clean, seven-page native PDF');
    await until(() => win.document.hasFocus(), 'Help left Tutor in the background');
    const key = async (text) => {
      check(
        current() === win &&
          win.document.hasFocus() &&
          win.document.activeElement === element('stage').querySelector('browser'),
        'Tutor lost Reader focus',
      );
      const tip = Components.classes['@mozilla.org/text-input-processor;1'].createInstance(
        Components.interfaces.nsITextInputProcessor,
      );
      check(tip.beginInputTransactionForTests(win), 'Gecko declined keyboard input');
      for (const k of text) {
        const [code, keyCode] = {
          ']': ['BracketRight', 221],
          '[': ['BracketLeft', 219],
          Enter: ['Enter', 13],
          Escape: ['Escape', 27],
          ArrowDown: ['ArrowDown', 40],
        }[k] ?? [`Key${k.toUpperCase()}`, k.toUpperCase().charCodeAt(0)];
        const event = new win.KeyboardEvent('', { key: k, code, keyCode });
        tip.keydown(event);
        tip.keyup(event);
        await delay(70);
      }
    };
    const route = [page()];
    async function go(sequence, destination) {
      await key(sequence);
      await until(
        () =>
          page() === destination &&
          pdf().document.querySelector(`.page[data-page-number="${destination}"] .textLayer span`),
        `Expected page ${destination} after ${sequence}`,
      );
      await delay(350);
      check(page() === destination, `Did not settle on page ${destination}`);
      route.push(page());
    }
    await key(']');
    const guide = () =>
      [pdf().document, reader()._primaryView._iframe.ownerDocument]
        .map((doc) => doc.querySelector('.neo-key-guide')?.innerText)
        .find(Boolean);
    await until(() => /下一个图|next figure/i.test(guide() ?? ''), 'Missing first figure hint');
    // A novice may need longer than the normal Reader's five-second timeout.
    await delay(5200);
    check(
      win.document.hasFocus() && pdf().document.hasFocus(),
      'Tutor lost focus during guide dwell',
    );
    check(/下一个图|next figure/i.test(guide() ?? ''), 'Tutor dismissed the guide while reading');
    await go('f', 3);
    await go(']f', 4);
    await go('[f', 3);
    await go(']t', 5);
    await go('l', 6);
    async function selectBias() {
      await key('vbias');
      await key(['Enter']);
      await until(
        () => pdf().getSelection().toString() === 'bias',
        'Expected the single word bias',
      );
    }
    await selectBias();
    await key(['Enter']);
    const menuRows = () =>
      [...pdf().document.querySelectorAll('#zv-selection-actions .row')].map((e) => e.innerText);
    await until(() => menuRows().length, 'Expected visible selection actions');
    const actions = menuRows();
    const highlight = actions.findIndex(
      (label) => /高亮|highlight/i.test(label) && !/评论|comment/i.test(label),
    );
    check(
      highlight >= 0 && actions.some((label) => /评论|comment/i.test(label)),
      `Missing highlight or comment action: ${actions.join(', ')}`,
    );
    await key(Array(highlight).fill('ArrowDown'));
    const button = pdf().document.querySelector('#zv-selection-actions button.selected');
    check(button?.innerText === actions[highlight], 'Keyboard navigation missed Highlight');
    const rect = button.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    check(button.contains(pdf().document.elementFromPoint(x, y)), 'Highlight is obscured');
    // A DOM click() bypasses the Reader's mousedown, which can clear the selection.
    for (const type of ['mousemove', 'mousedown', 'mouseup']) {
      mouse(pdf(), type, x, y);
      await delay(50);
    }
    await until(
      () =>
        reader()._state.annotations.some(
          (a) => a.text === 'bias' && a.position.pageIndex === 5 && a.type === 'highlight',
        ),
      'Expected a practice highlight on exactly the chosen word',
    );
    element('reset').doCommand();
    await until(ready, 'Reset did not restore a clean first page');
    await go('l', 2);
    await go(']f', 3);
    await go(']t', 5);
    await go('l', 6);
    await selectBias();
    await key('zy');
    await until(
      () =>
        reader()._state.annotations.some(
          (a) =>
            a.text === 'bias' &&
            a.position.pageIndex === 5 &&
            a.type === 'highlight' &&
            a.color === '#ffd400',
        ),
      'Expected a yellow practice highlight via z y',
    );
    await go('l', 7);
    await key('[');
    await until(
      () => /上一个图|previous figure/i.test(guide() ?? ''),
      'Missing previous figure hint',
    );
    await key(['Escape']);
    await until(() => !guide(), 'Escape did not dismiss the guide');
    element('exit').doCommand();
    await until(() => !current(), 'Tutor did not close');
    const after = await counts();
    check(
      before.every((n, i) => n === after[i]),
      'Tutor changed library counts',
    );
    return { zotero: z.version, offline: Services.io.offline, route, actions, before, after };
  } finally {
    menu.open = false;
    if (win && !win.closed) win.close();
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = auto;
  }
}

const client = await connectRDP(Number(port), 1);
try {
  const descriptor = await client.request({ to: 'root', type: 'getProcess', id: 0 }, 4000);
  const target = await client.request(
    { to: descriptor.processDescriptor.actor, type: 'getTarget' },
    4000,
  );
  const result = await client.evaluate(
    target.process.consoleActor,
    `(${exercise})(${sendProbeMouse},${JSON.stringify(profile)},${JSON.stringify(data)}).then(JSON.stringify, e => JSON.stringify({error:String(e),stack:e.stack}))`,
    45000,
  );
  const report = JSON.parse(result);
  if (report.error) throw new Error(`${report.error}\n${report.stack}`);
  console.log(report);
} finally {
  client.disconnect();
}
