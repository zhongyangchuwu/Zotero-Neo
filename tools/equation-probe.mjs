// Executed inside the real Zotero chrome debugger against cold scans in an empty profile.
export async function exerciseEquations(h) {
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
    mouse,
    point,
    visible,
    query,
    root,
    button,
    click,
    saveWithKey,
    select,
    remember,
    released,
    checkCollection,
    directory,
    noIndex,
    read,
    scan,
    importPdf,
    attachment,
    entry,
    settled,
    shot,
    openLibrary,
    closeLibrary,
    closeReaders,
    q,
    all,
    action,
    card,
    count,
    field,
    filter,
    visiblePreviews,
    cells,
    loaded,
    annotations,
    reader,
    view,
    application,
    createNote,
    showNote,
    noteDoc,
    jumpNote,
  } = h;
  const { hash, secondHash, restart } = options;
  const { openai, gemini } = options.sources.equations;
  const indexPath = (digest) => `${directory}/${digest}/index.${digest}.json`;
  const mix = { equations: 18, mentions: 36, total: 38 };
  const groupName = 'Clinical tables · 2026';
  const origin = (native) =>
    native ? query('dialog[open][data-equation-latex]') : q('dialog[open][data-equation-latex]');
  const control = (dialog, name) =>
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === name);
  const eqCard = (sample) => card(hash, sample.id);
  const output = (dialog) => dialog?.querySelector('[data-equation-output]')?.textContent;
  const status = (dialog) => dialog?.querySelector('[role=status]')?.textContent || '';
  const selector = (attribute) => `[data-${attribute}="${openai.id}"]`;
  const act = () => query(`.gallery-card-shell ${selector('equation-recognize')}`);
  result.stage = 'equations';
  result.recognitions = [];
  if (!restart) {
    check(!attachment.length, 'Cold formula run must start with no imported PDFs');
    await noIndex(`${directory}/${hash}`);
    await noIndex(`${directory}/${secondHash}`);
    attachment.push(await importPdf(0), await importPdf(1));
    await settled();
    await scan(0);
    await scan(1);
    await h.verifyTables();
  }
  check(attachment.length === 2 && !annotations().length, 'Expected two unannotated PDFs');
  const primary = await read(indexPath(hash));
  const secondary = await read(indexPath(secondHash));
  const equations = primary.items.filter((item) => item.kind === 'equation');
  const mentions = equations.reduce((count, item) => count + item.mentions.length, 0);
  const formula = equations.find((item) => item.id === openai.id);
  const libraryFormula = equations.find((item) => item.id === gemini.id);
  const citation = formula?.mentions.find(
    (mention) => mention.page === formula.page && mention.matchText === openai.label,
  );
  check(
    primary.docHash === hash &&
      secondary.docHash === secondHash &&
      [primary, secondary].every((index) => index.engineVersion === options.engineVersion) &&
      primary.items.length + secondary.items.length === mix.total &&
      equations.length === mix.equations &&
      mentions === mix.mentions &&
      secondary.items.length === 7 &&
      secondary.items.every((item) => item.kind === 'table') &&
      formula?.label === openai.label &&
      citation &&
      libraryFormula?.label === gemini.label,
    `Unexpected cold engine evidence: ${equations.length} equations, ${mentions} mentions`,
  );
  result.formulas = {
    hash,
    secondHash,
    equations: equations.length,
    mentions,
    paper04Equations: 0,
    samples: [formula, libraryFormula].map(({ id, label, page, subjectBox }) => ({
      id,
      label,
      page,
      subjectBox,
    })),
  };
  checks.push(
    'Profile indexes: paper-06 has 18 equations and 36 mentions; paper-04 has seven tables and no equations',
  );
  await select(attachment[0], citation.page - 1);
  await until(
    () =>
      root()?.dataset.hash === hash &&
      root().dataset.indexed === 'true' &&
      (root().dataset.source === 'profile' || (!restart && root().dataset.source === 'wasm')),
    'Actual formula index',
  );
  await reader()._initPromise;
  await application().pdfViewer.pagesPromise;
  async function hoverEquation() {
    const frame = view()._iframeWindow;
    const doc = frame.document;
    const page = `.page[data-page-number="${citation.page}"]`;
    const ref = () => doc.querySelector(`${page} ${selector('mention')}[data-kind=equation]`);
    application().pdfViewer.scrollPageIntoView(
      Components.utils.cloneInto({ pageNumber: citation.page }, frame),
    );
    await until(
      () =>
        ref() &&
        doc
          .querySelector(`${page} .textLayer`)
          ?.textContent.replace(/\s+/gu, '')
          .includes(citation.matchText.replace(/\s+/gu, '')),
      `Native text layer and detected ${citation.matchText} citation`,
      12000,
    );
    ref().scrollIntoView({ block: 'center', behavior: 'instant' });
    await wait(440);
    const [x, y] = point(ref());
    const hit = doc.elementFromPoint(x, y);
    check(
      hit?.closest(page) && !hit.closest('.neo-paper-references'),
      'Equation mark intercepted PDF text',
    );
    mouse(frame, 'mousemove', x, y);
    const preview = () => query(`${selector('preview')} canvas`);
    await until(() => preview()?.width > 360, 'Vector hover crop');
    const canvas = preview();
    const rect = canvas.getBoundingClientRect();
    check(
      rect.x >= 0 &&
        rect.y >= 0 &&
        rect.right <= frame.innerWidth &&
        rect.bottom <= frame.innerHeight,
      'Clipped equation hover',
    );
    result.hover = {
      equation: formula.id,
      label: formula.label,
      matchText: citation.matchText,
      matchBox: citation.matchBox,
      page: citation.page,
      width: canvas.width,
      height: canvas.height,
      display: Math.round(rect.width),
    };
    await shot('07-equation-hover');
    mouse(frame, 'mousemove', 10, 10);
    await until(() => !preview(), 'Hover dismissed');
    checks.push(
      `${citation.matchText}: native PDF text hit, vector preview and passive reference layer`,
    );
  }
  async function showGallery() {
    if (!button('Gallery')) await click('Figure tools');
    if (!restart) {
      if (!visible(query('.directory-kind'))) await click('Toggle directory');
      check(
        root().querySelectorAll('[data-directory-item]').length === primary.items.length,
        'Missing mixed visual directory',
      );
      await field(query('.directory-kind'), 'equation');
      await until(
        () => visible(query(`${selector('directory-item')}[data-kind=equation]`)),
        'Equation directory card',
      );
      const items = [...root().querySelectorAll('[data-directory-item]')];
      check(
        items.length === mix.equations &&
          items.every((item) => item.dataset.kind === 'equation') &&
          visible(query(`.directory ${selector('equation-recognize')}`)),
        'Directory equation filter leaked other kinds or lost an equation',
      );
      result.directoryEquations = items.length;
      await shot('08-equation-directory');
      await click('Toggle directory');
    }
    await click('Gallery');
    await click(query('[data-gallery-kind=equation]'));
    await until(
      () => query(`${selector('card')} canvas`)?.width && visible(act()),
      'Gallery equation action',
    );
    const cards = [...root().querySelectorAll('[data-card]')];
    check(
      cards.length === mix.equations &&
        cards.every(
          (item) => item.dataset.kind === 'equation' && !item.querySelector('.review-flag'),
        ),
      'Equation filtering or treatment of numbered formulas failed',
    );
    result.galleryEquations = cards.length;
    if (!restart) await shot('09-equation-gallery');
    checks.push(
      'Reader directory and gallery filters show all 18 equations without caption warnings',
    );
  }
  async function configure(provider) {
    await click('BYOK settings');
    const form = () => query('.pvi-byok-settings');
    await until(form, 'BYOK form');
    await field(form().querySelector('select'), provider);
    const input = (type) => form().querySelector(`input[type=${type}]`);
    input('url').value = options.endpoint;
    input('text').value = 'local-acceptance';
    const rates = form().querySelectorAll('input[type=number]');
    rates[0].value = '1.5';
    rates[1].value = '6';
    await saveWithKey();
    await until(() => !query('dialog[open]'), 'Provider settings saved to the isolated profile');
  }
  async function cached(node, sample, native, screenshot) {
    await click(node);
    await until(() => output(origin(native)) === sample.latex, 'Exact LaTeX cache hit');
    const dialog = origin(native);
    check(
      status(dialog).includes('Loaded from local cache') &&
        dialog.innerText.includes('0 new tokens') &&
        !control(dialog, 'Send to provider'),
      'A cached equation attempted a provider call',
    );
    if (screenshot) await shot(screenshot);
    await click(control(dialog, 'Close'));
  }
  async function recognize(node, sample, native) {
    await click(node);
    const get = () => origin(native);
    await until(
      () => status(get()).includes('Review the payload'),
      'Consent and cost disclosure',
      15000,
    );
    const dialog = get();
    const estimate = [...dialog.querySelectorAll('p')].find((p) =>
      p.textContent.includes('Estimated input:'),
    )?.textContent;
    const preview = dialog.querySelector('img');
    check(
      estimate?.includes('tokens') &&
        estimate.includes('Estimated cost at limit: $') &&
        dialog.innerText.includes(options.endpoint) &&
        dialog.innerText.includes('No request has been sent.') &&
        !dialog.innerText.includes('offline-test-'),
      'Incomplete cost/recipient disclosure',
    );
    await until(() => loaded(preview), 'Visible exact PNG before confirmation');
    const png = Uint8Array.from(w.atob(preview.src.split(',')[1]), (c) => c.charCodeAt(0));
    const size = [preview.naturalWidth, preview.naturalHeight];
    const digest = await w.crypto.subtle.digest('SHA-256', png);
    const sha256 = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, '0')).join('');
    if (native) await shot('10-latex-confirmation');
    const confirmedAt = Date.now();
    await click(control(dialog, 'Send to provider'), 0);
    const partial = sample.latex.slice(0, sample.latex.indexOf('=') + 1);
    await until(
      () => status(dialog).includes('Streaming') && output(dialog) === partial,
      `First ${sample.provider} SSE delta`,
      7000,
    );
    if (native) await shot('11-latex-stream', 10);
    await until(
      () => status(dialog).includes('LaTeX saved locally') && output(dialog) === sample.latex,
      'Pure LaTeX and successful cache write',
    );
    if (native) await shot('12-latex-result');
    else await shot('17-library-latex');
    const delimiters = [];
    for (const [name, expected] of [
      ['inline', `$${sample.latex}$`],
      ['block', `$$\n${sample.latex}\n$$`],
    ]) {
      await click(control(dialog, `Copy ${name} LaTeX`));
      await until(
        () => z.Utilities.Internal.getClipboard('text/plain') === expected,
        `Actual ${name} clipboard`,
      );
      delimiters.push(name);
    }
    result.recognitions.push({
      provider: sample.provider,
      equation: sample.id,
      label: sample.label,
      size,
      confirmedAt,
      sha256,
      estimate,
      partial,
      delimiters,
    });
    await click(control(dialog, 'Close'));
    checks.push(
      `${sample.provider}: explicit costed consent, exact crop, partial and final SSE, system clipboard in both formats`,
    );
  }
  async function exportEquation() {
    const note = await createNote(query(`.gallery-card-shell ${selector('output-main')}`), 1);
    check(
      note.parent === entry(0).parentItemID &&
        note.code.length === 1 &&
        note.code[0] === openai.latex &&
        note.headings.includes(formula.label),
      `Native equation note content ${JSON.stringify(note)}`,
    );
    const page = Components.utils.waiveXrays(await application().pdfDocument.getPage(formula.page));
    const [x, , , y] = page.view;
    const [l, t, r, b] = formula.subjectBox;
    const expected = { pageIndex: formula.page - 1, rects: [[x + l, y - b, x + r, y - t]] };
    await click('Close figure tools');
    await showNote(note.id);
    check(
      noteDoc().querySelector('pre')?.textContent === openai.latex,
      'Zotero editor did not retain the code block',
    );
    await shot('13-equation-note');
    await select(attachment[0], 1);
    application().pdfViewer.scrollPageIntoView(
      Components.utils.cloneInto({ pageNumber: 2 }, view()._iframeWindow),
    );
    await until(
      () => application().page === 2 && application().pdfViewer.getPageView(1).renderingState === 3,
      'Painted page 2 before note navigation',
    );
    const actual = await jumpNote(note, 0, 0, expected, '15-equation-jump');
    check(!annotations().length, 'Equation export polluted the source PDF');
    result.note = {
      equation: formula.id,
      label: formula.label,
      from: 2,
      to: application().page,
      image: note.images[0].size,
      code: note.code,
      expected,
      actual,
      annotations: annotations().length,
    };
    checks.push(
      `Embedded HD equation and literal code; native Go to Page 2 → ${formula.page}, exact rectangle, zero annotations`,
    );
  }
  async function library() {
    await openLibrary(mix.total);
    await filter('kind', 'equation');
    await until(() => count() === mix.equations, 'All 18 equations across both indexed PDFs');
    await visiblePreviews();
    check(
      all('.neo-library-card').every(
        (node) => node.dataset.kind === 'equation' && node.dataset.paper.endsWith(`:${hash}`),
      ),
      'Library filter leaked another kind or an equation from paper-04',
    );
    result.equationLibrary = { total: mix.total, equations: count() };
    await shot('16-library-equations');
    for (const sample of [openai, gemini]) {
      await until(() => eqCard(sample), `Library card ${sample.label}`);
      eqCard(sample).scrollIntoView({ block: 'center', behavior: 'instant' });
      await until(
        () => loaded(eqCard(sample)?.querySelector('img')),
        `Preview ${sample.label}`,
        12000,
      );
      const button = eqCard(sample).querySelector('.neo-library-latex');
      if (sample === openai) await cached(button, sample, false);
      else await recognize(button, sample, false);
    }
    await matrix();
    await shot('18-equation-matrix');
    await cached(matrixCell(gemini).querySelector(action('recognize-latex')), gemini, false);
    checks.push(
      'Library and comparison: 18 equations from paper-06, reversible matrix filter and shared offline cache',
    );
  }
  const matrixCell = (sample) =>
    q(`td[data-comparison-paper$=":${hash}"][data-comparison-item="${sample.id}"]`);
  async function matrix() {
    await click(q('#neo-compare-tab'));
    await until(
      () =>
        q(action('select-group'))?.selectedOptions[0]?.text === groupName &&
        cells().length === mix.total,
      'Saved two-paper comparison',
      15000,
    );
    const columns = all('th.comparison-paper[data-comparison-paper]');
    check(
      columns.length === 2 &&
        [hash, secondHash].every((digest) =>
          columns.some((column) => column.dataset.comparisonPaper.endsWith(`:${digest}`)),
        ),
      'Comparison must include both PDFs',
    );
    const kind = () => q(action('filter-kind'));
    await field(kind(), 'table');
    check(
      cells().length === mix.total &&
        [openai, gemini].every((sample) => {
          const cell = matrixCell(sample);
          return (
            cell?.dataset.filtered === 'true' &&
            !cell.querySelector(`img, ${action('recognize-latex')}`)
          );
        }),
      'Table filter must hide equation previews and actions without deleting assignments',
    );
    await field(kind(), 'equation');
    const visibleEquations = cells().filter((cell) => cell.dataset.kind === 'equation');
    check(
      cells().length === mix.total &&
        visibleEquations.length === mix.equations &&
        cells().filter((cell) => cell.dataset.filtered === 'true').length ===
          mix.total - mix.equations &&
        visibleEquations.every((cell) => cell.dataset.comparisonPaper.endsWith(`:${hash}`)),
      'Equation filter must reveal only the 18 paper-06 equations without deleting assignments',
    );
    matrixCell(gemini).scrollIntoView({ block: 'center', behavior: 'instant' });
    await until(
      () => loaded(matrixCell(gemini)?.querySelector('img')),
      'Restored equation preview',
      12000,
    );
    result.matrix = {
      equations: visibleEquations.length,
      papers: columns.length,
      annotations: annotations().length,
    };
  }
  if (!restart) await hoverEquation();
  await showGallery();
  if (restart) {
    await cached(act(), openai, true, '19-restart-cache');
  } else {
    await configure('openai');
    await recognize(act(), openai, true);
    await configure('gemini');
    await exportEquation();
  }
  const previous = remember();
  tabs.select('zotero-pane');
  result.released = await released(previous);
  result.collection = await checkCollection();
  await closeReaders();
  if (restart) {
    await openLibrary();
    await matrix();
    await cached(matrixCell(gemini).querySelector(action('recognize-latex')), gemini, false);
    check(
      !meter.record.started && !annotations().length,
      'Cache restoration started inference or changed annotations',
    );
    checks.push(
      'Restart: both exact local LaTeX results, zero new tokens and no WASM despite provider change',
    );
    await closeLibrary(true);
    await until(() => !z.Neo && !('ZoteroNeo' in z), 'Disable with a live comparison');
    await addon.uninstall();
    await until(
      async () => !(await AddonManager.getAddonByID(id)) && !z.Neo && !('ZoteroNeo' in z),
      'Uninstalled after cache replay with no remaining API global',
    );
    checks.push(
      'Restored matrix cache; live disable and uninstall released tracked library and Reader objects',
    );
  } else {
    await library();
    await closeLibrary();
    check(!annotations().length, 'BYOK or comparison created an annotation');
    checks.push('Normal close released Reader, library, previews, listeners and graphics');
  }
  check(
    !Services.console.getMessageArray().some((m) => m.message?.includes('offline-test-')),
    'Credential reached the console',
  );
}
