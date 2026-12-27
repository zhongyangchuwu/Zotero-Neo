// Serialized into Zotero's parent process. Drive the installed XPI, not its internal controllers.
export async function exerciseJumpTrail(h) {
  const {
    options,
    w,
    z,
    tabs,
    addon,
    id,
    AddonManager,
    result,
    checks,
    meter,
    wait,
    check,
    until,
    key,
    root,
    query,
    click,
    snapshot,
    followTab,
    inspectCard,
    remember,
    released,
    checkCollection,
  } = h;
  const libraryID = z.Libraries.userLibraryID;
  const gc = options.stage === 'trail-gc';
  result.stage = options.stage;
  for (const [file, title] of [
    [options.file, gc ? 'Friction velocity · bilingual figures' : 'paper-06'],
    [options.second, gc ? 'Hematologic indices · tables' : 'paper-04'],
  ]) {
    const item = await z.Attachments.importFromFile({ file, title, libraryID });
    result.attachment.push(item.id);
  }
  const [first, second] = result.attachment;
  const reader = () => z.Reader.getByTabID(tabs.selectedID);
  const internal = () => reader()?._internalReader;
  const frame = (view = internal()?._primaryView) => view?._iframeWindow;
  const app = (view) => frame(view)?.PDFViewerApplication;
  const page = (view) => app(view)?.pdfViewer?.currentPageNumber;
  const dark = (window) => window.matchMedia('(prefers-color-scheme: dark)').matches;
  const forced = () => Services.prefs.getIntPref('ui.systemUsesDarkTheme') === 1 && dark(w);
  const forceDark = async () => {
    Services.prefs.setIntPref('ui.systemUsesDarkTheme', 1);
    Services.prefs.setStringPref('extensions.zotero-neo.appearance.theme', 'dark');
    await until(
      () =>
        forced() &&
        dark(frame()) &&
        root()?.dataset.zoteroNeoTheme === 'dark' &&
        frame().getComputedStyle(root()).colorScheme === 'dark',
      'Global and workbench dark mode',
    );
  };
  async function uninstall() {
    await addon.disable();
    await until(() => !z.Neo && !('ZoteroNeo' in z), 'Released Neo and public API');
    await addon.uninstall();
    await until(async () => !(await AddonManager.getAddonByID(id)), 'Uninstalled XPI');
  }
  const trail = () => w.document.querySelector('.neo-jump-trail');
  const rows = () => [...trail().querySelectorAll('[role=option]')];
  const current = () => rows().findIndex((row) => row.getAttribute('aria-current') === 'true');
  const selected = () => rows().findIndex((row) => row.getAttribute('aria-selected') === 'true');
  const preview = () => trail().querySelector('[data-trail-preview]').textContent;
  const describe = () =>
    rows().map((row) => ({
      source: row.dataset.source,
      title: row.querySelector('.trail-name').textContent,
      detail: row.querySelector('.trail-detail')?.textContent ?? '',
      current: row.hasAttribute('aria-current'),
      unavailable: row.getAttribute('aria-disabled') === 'true',
    }));
  async function open(leader = false) {
    const origin = page();
    if (leader) {
      key(' ');
      key('j');
    } else key('ArrowUp', false, true);
    await until(
      () => trail() && w.document.activeElement === trail().querySelector('.trail-list'),
      leader ? 'Space j in active surface' : 'Alt+Up in active surface',
    );
    check(page() === origin, `Opening the trail changed the Reader page: ${origin} → ${page()}`);
    check(
      current() >= 0 && current() === selected(),
      `Unexpected cursor: ${JSON.stringify(describe())}`,
    );
  }
  async function choose(index) {
    check(index >= 0 && index < rows().length, `Missing target: ${JSON.stringify(describe())}`);
    const delta = index - selected();
    for (let i = 0; i < Math.abs(delta); ++i) key(delta < 0 ? 'k' : 'j');
    await until(() => selected() === index, 'Traverse visible trail');
  }
  async function enter(index) {
    await choose(index);
    key('Enter');
    await until(() => !trail(), 'Enter closes the trail');
  }
  async function focus(view = internal()._primaryView) {
    const window = frame(view);
    view.focus();
    window.focus();
    window.document.getElementById('viewerContainer').focus({ preventScroll: true });
    await until(() => window.document.hasFocus(), 'PDF focus');
  }
  async function jump(source, itemID, pageIndex) {
    const receipt = await z.ZoteroNeo.host.jump.navigate({
      sourceWindow: w,
      source,
      target: { libraryID, itemID, pageIndex },
    });
    check(
      receipt.kind === 'completed' && receipt.recorded,
      `${source}: ${receipt.kind}, recorded=${receipt.recorded}`,
    );
    await until(() => reader()?.itemID === itemID && page() === pageIndex + 1, `${source} page`);
    await followTab(tabs.selectedID);
  }
  async function verifyRelease() {
    await h.select(first, 5);
    await reader()._initPromise;
    await app().pdfViewer.pagesPromise;
    await wait(300);
    await click('Figure tools');
    await click('Gallery');
    await inspectCard('fig-1');
    await click('Close inspector');
    await forceDark();
    await snapshot('24-zotero-dark');
    const a = tabs.selectedID;
    const retired = remember();
    await h.select(second, 2);
    const retirements = [await released(retired)];
    const b = tabs.selectedID;
    await click('Figure tools');
    await click('Gallery');
    await h.inspectLongTable();
    const bothDark = () =>
      forced() &&
      dark(retired.doc.defaultView) &&
      dark(frame()) &&
      root()?.dataset.zoteroNeoTheme === 'dark';
    for (const next of [a, b, a, b]) {
      check(bothDark(), 'Global dark mode did not persist');
      const prior = remember();
      tabs.select(next);
      retirements.push(await released(prior));
      await followTab(next);
    }
    result.listeners = retirements.map((s) => s.listeners);
    const started = meter.now();
    result.collection = await checkCollection();
    result.collection.ms = Math.round(meter.now() - started);
    check(
      bothDark() && z.Reader.getByTabID(a) && z.Reader.getByTabID(b),
      'Closed a tracked realm or disabled global dark mode',
    );
    checks.push(
      'Forced dark: five retirements, two live PDF realms, zero retained nodes and listeners',
    );
    await click('Figure tools');
    await click('Gallery');
    await until(
      () => query('[data-card] canvas')?.width > 0,
      'Rendered dark thumbnails before uninstall',
    );
    const last = remember();
    const api = [z.ZoteroNeo, z.ZoteroNeo.api, z.ZoteroNeo.host].map((obj) => new w.WeakRef(obj));
    await uninstall();
    result.listeners.push((await released(last)).listeners);
    const all = await checkCollection();
    result.unload = { observed: all.observed - result.collection.observed, retained: all.retained };
    const live = api.filter((ref) => ref.deref() && !Components.utils.isDeadWrapper(ref.deref()));
    result.api = { observed: api.length, retained: live.length };
    check(
      !live.length && forced() && dark(retired.doc.defaultView) && dark(last.doc.defaultView),
      'Unload leaked API or lost dark Reader realms',
    );
    checks.push(
      'Disabled and uninstalled with both documents alive in forced dark; zero retained API or workbench objects',
    );
  }
  async function verifyTrail() {
    w.resizeTo(1440, 980);
    await w.ZoteroPane.selectItem(first);
    await until(
      () => tabs.selectedID === 'zotero-pane' && w.ZoteroPane.getSelectedItems()[0]?.id === first,
      'Library selection',
    );
    check(z.ZoteroNeo.host.version === 1, 'Expected Host v1');
    await jump('neo.reader', first, 1);
    const a = tabs.selectedID;
    await until(
      async () =>
        (await z.ZoteroNeo.api.getIndexSummary([z.Items.get(first).key]))[z.Items.get(first).key]
          ?.indexed,
      'Published visual index',
    );
    const popup = w.document.getElementById('menu_ToolsPopup');
    popup.openPopup(w.document.getElementById('toolsMenu'), 'after_start');
    const menu = () => popup.querySelector('[data-neo-visual-library]');
    await until(() => popup.state === 'open' && menu(), 'Tools menu → Gallery');
    popup.activateItem(menu());
    await until(() => tabs.selectedType === 'neo-visuals', 'Gallery tab');
    const galleryID = tabs.selectedID;
    const libraryDoc = () =>
      w.document.getElementById(galleryID)?.querySelector('browser')?.contentDocument;
    await until(
      () => libraryDoc()?.querySelector('.neo-library-card'),
      'Virtualized Gallery cards',
      15000,
    );
    const search = libraryDoc().getElementById('neo-library-search');
    search.focus();
    search.value = 'Contour plots';
    search.dispatchEvent(new search.ownerDocument.defaultView.Event('input', { bubbles: true }));
    const figure = () =>
      libraryDoc().querySelector(
        `.neo-library-card[data-paper$=":${options.hash}"][data-item="fig-2"] .neo-library-jump`,
      );
    await until(figure, 'Real Gallery figure', 15000);
    await click(figure());
    await until(
      () =>
        tabs.selectedID === a &&
        page() === 8 &&
        internal()._primaryView._highlightedPosition?.pageIndex === 7,
      'Gallery → figure 2',
    );
    await followTab(a);
    await click('Figure tools');
    await click('Gallery');
    await inspectCard('eq-4');
    await click('Go to page');
    await until(
      () => page() === 5 && frame().document.querySelector('[data-flash="4"]'),
      'Equation 4 source',
    );
    await click('Close figure tools');
    await until(() => !internal()._primaryView._scrolling, 'Equation viewport settled');
    await wait(300);
    await jump('refs.citation', first, 12);
    await focus();
    const before = frame().document.activeElement;
    await open();
    const stops = (result.stops = describe());
    const library = stops.findIndex((s) => s.source === 'Library');
    const pdf = stops.findIndex((s) => s.source === 'PDF');
    const gallery = stops.findIndex((s) => s.source === 'Gallery' && s.detail.includes('2'));
    const equation = stops.findIndex((s) => s.source === 'PDF' && s.detail.includes('(4)'));
    const refs = current();
    check(
      library >= 0 &&
        library < pdf &&
        pdf < gallery &&
        gallery < equation &&
        equation < refs &&
        stops[refs].source === 'Refs' &&
        stops[refs].detail.includes('13') &&
        stops[equation].detail.includes('5') &&
        [pdf, gallery, equation, refs].every(
          (i) => stops[i].title.includes('paper-06') && !stops[i].unavailable,
        ),
      `Unexpected trail ${JSON.stringify(stops)}`,
    );
    checks.push(
      'Library → PDF → Gallery figure → equation 4 → Refs Host v1, with source, paper and target',
    );
    const end = preview();
    key('ArrowUp');
    check(selected() === refs - 1 && preview() !== end, 'Up arrow did not update preview');
    key('ArrowDown');
    check(selected() === refs && preview() === end, 'Down arrow did not restore preview');
    await choose(equation);
    check(preview().includes('(4)') && page() === 13, 'Preview changed the viewport');
    await snapshot('20-zotero-light');
    key('Escape');
    await until(
      () => !trail() && frame().document.hasFocus() && frame().document.activeElement === before,
      'Escape restores the exact PDF focus',
    );
    await open(true);
    check(current() === refs && page() === 13, 'Escape changed history');
    checks.push('Alt+Up / Space j, arrow and j/k live preview, Escape restores focus and position');
    await enter(gallery);
    await until(
      () => page() === 8 && !internal()._primaryView._scrolling,
      'Direct jump to Gallery figure',
    );
    await open();
    check(
      current() === gallery && rows().length === stops.length && describe()[refs].source === 'Refs',
      'Forward branch lost',
    );
    await choose(equation);
    await forceDark();
    await until(() => trail()?.dataset.zoteroNeoTheme === 'dark', 'Live trail theme');
    await snapshot('21-zotero-dark');
    key('Escape');
    key('i', true);
    await until(() => page() === 5, 'Forward to equation');
    await open();
    check(current() === equation, `Wrong Forward cursor: ${JSON.stringify(describe())}`);
    await click(rows()[refs]);
    await until(() => !trail() && page() === 13, 'Mouse jump to Refs');
    checks.push('Non-adjacent Enter preserves Forward; Ctrl+I and pointer restore exact targets');
    await open();
    check(current() === refs, 'Rapid reopen used the pre-click history cursor');
    await choose(equation);
    key('p');
    await until(
      () => !trail() && query('[data-trail-pin=region] canvas')?.width > 10,
      'Pinned equation crop',
    );
    // The crop can finish before the resized native Reader has repainted the citation page.
    await until(() => {
      const viewer = app().pdfViewer;
      return (
        viewer.container.clientWidth <=
          query('[data-trail-pin=region]').getBoundingClientRect().left &&
        viewer.getPageView(12)?.renderingState === 3
      );
    }, 'Paint the citation page alongside the pinned equation');
    check(
      tabs.selectedID === a &&
        page() === 13 &&
        query('[data-trail-pin=region]').textContent.includes('(4)'),
      'Pin changed Reader',
    );
    await snapshot('22-zotero-pin');
    await click('Close figure tools');
    await focus();
    key('o', true);
    await until(() => page() === 5, 'Back to equation after pinning');
    await open();
    check(current() === equation, 'Pin replaced the Back destination');
    key('Escape');
    key('i', true);
    await until(() => page() === 13, 'Forward to citation after pinning');
    await open();
    check(current() === refs, 'Pin replaced the Forward destination');
    checks.push('Ctrl+O and Ctrl+I retain the same equation and citation after pinning');
    await enter(library);
    await until(
      () => tabs.selectedID === 'zotero-pane' && w.ZoteroPane.getSelectedItems()[0]?.id === first,
      'Restore Library row',
    );
    await open();
    check(
      current() === library,
      `Library history cursor: ${JSON.stringify(describe())}; focus: ${w.document.activeElement?.id}; notice: ${w.document.querySelector('.neo-main-notice')?.textContent}`,
    );
    await choose(equation);
    const prior = preview();
    key('p');
    await wait(100);
    check(
      trail() && preview() === prior && tabs.selectedID === 'zotero-pane',
      'Pin must be silent in Library',
    );
    await enter(equation);
    await until(
      () =>
        page() === 5 &&
        w.document.querySelector('.neo-main-notice:not([hidden])')?.textContent.includes('Forward'),
      'Restore equation from Library and commit Forward',
    );
    checks.push('Reader pins exact equation; Library pin is silent and does not navigate');
    await jump('bases.open-pdf', second, 2);
    const b = tabs.selectedID;
    await focus();
    await open();
    check(describe()[current()].source === 'Bases', 'Bases provenance');
    await choose(pdf);
    key('p');
    await until(
      () => !trail() && query('[data-trail-pin=page] canvas')?.width > 10,
      'Cross-document page pin',
      15000,
    );
    check(tabs.selectedID === b && page() === 3, 'Cross-document pin navigated');
    await click('Close figure tools');
    tabs.close(a);
    tabs.close(galleryID);
    await until(() => !z.Reader.getByTabID(a) && tabs.selectedID === b, 'Close old tab');
    await focus();
    await open();
    const missing = describe().findIndex((s) => s.unavailable && s.source === 'Gallery');
    await choose(missing);
    key('Enter');
    check(
      trail() && selected() === missing && tabs.selectedID === b,
      'Closed Gallery should be disabled',
    );
    await snapshot('23-zotero-unavailable');
    await enter(equation);
    await until(
      () => reader()?.itemID === first && tabs.selectedID !== a && page() === 5,
      'Reopen PDF by attachment identity',
      15000,
    );
    const rebound = tabs.selectedID;
    await followTab(rebound);
    await focus();
    await open();
    check(current() === equation, 'Reopened tab was not committed');
    await enter(gallery);
    await until(() => tabs.selectedID === rebound && page() === 8, 'Other stops share rebound tab');
    await open();
    check(current() === gallery, 'Rebound stop did not use the new tab');
    key('Escape');
    checks.push(
      'Bases, cross-document page pin, closed Gallery disabled, PDF reopened and all matching stops rebound',
    );
    await focus();
    key(' ');
    key('-');
    const secondary = () => internal()?._secondaryView;
    await until(
      () => app(secondary())?.pdfViewer?.pagesCount && secondary(),
      'Secondary split',
      15000,
    );
    await secondary().initializedPromise;
    await focus(secondary());
    key('3');
    key('g');
    key('g');
    await until(
      () => page(secondary()) === 3 && !secondary()._scrolling,
      'Secondary explicit page jump',
    );
    await wait(250);
    const primaryPage = page();
    await jump('refs.citation', second, 6);
    await focus();
    await open();
    const split = current() - 1;
    await enter(split);
    await until(
      () =>
        tabs.selectedID === rebound &&
        secondary() &&
        internal()._lastView === secondary() &&
        page(secondary()) === 3,
      'Restore exact secondary pane',
    );
    check(page() === primaryPage, 'Split restoration moved the primary pane');
    await open();
    check(current() === split, 'Wrong secondary-pane cursor');
    await snapshot('25-zotero-split');
    key('Escape');
    await until(() => frame(secondary()).document.hasFocus(), 'Secondary focus after Escape');
    checks.push(
      'Secondary split restored and focused; primary unchanged, Escape returned to the secondary pane',
    );
    await uninstall();
    check(!trail(), 'Jump trail remained after unload');
  }
  if (gc) await verifyRelease();
  else await verifyTrail();
  result.memory = await meter.close();
  result.errors = h.hostErrors;
  check(!result.errors.length, `Console errors: ${JSON.stringify(result.errors)}`);
  checks.push('No host console errors or retained workers');
  return result;
}

export function jumpTrailAudit({ runs, version, archiveHash }) {
  const [gc, trail] = runs;
  const captures = [
    ['20-zotero-light', '浅色 · 预览公式，当前位置仍在引文页'],
    ['21-zotero-dark', '深色 · 直跳后的前进分支'],
    ['25-zotero-split', '分屏 · 恢复副窗格，保留主页位置'],
    ['22-zotero-pin', '对照 · 在引文页固定公式原图'],
    ['23-zotero-unavailable', '失效目标 · 已关闭的 Gallery 标签'],
    ['24-zotero-dark', '持续全局深色 · 第一份 PDF'],
    ['27-zotero-table', '持续全局深色 · 第二份 PDF 表注'],
  ];
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>跳转轨迹 · Zotero Neo ${version}</title><style>
:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}body{max-width:1240px;margin:auto;padding:2rem}figure{margin:2.5rem 0}figcaption{margin-bottom:.5rem;font-size:1.1rem}img{display:block;width:100%;border:1px solid GrayText;border-radius:.4rem}code{overflow-wrap:anywhere}a{color:LinkText}</style>
<h1>跳转轨迹 · Zotero Neo ${version}</h1><p>Linux / Xvfb · Zotero ${trail.version} · Gecko ${trail.gecko} · 控制台错误 ${runs.flatMap((run) => run.errors).length}</p>
<p>强制深色：跨标签 ${gc.collection.retained}/${gc.collection.observed} 残留，卸载 ${gc.unload.retained}/${gc.unload.observed} 残留。<a href="zotero-jump-trail.json">验收记录</a></p>
<code>XPI SHA-256 ${archiveHash}</code>
${captures.map(([file, caption]) => `<figure><figcaption>${caption}</figcaption><a href="${file}.png"><img src="${file}.png" alt="${caption}"></a></figure>`).join('\n')}</html>\n`;
}
