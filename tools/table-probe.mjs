// Serialized into the Zotero chrome debugger. Compare against the just-completed
// Reader index, never load a result fixture into the test profile.
export async function verifyTables(h) {
  const {
    options,
    z,
    w,
    result,
    checks,
    check,
    click,
    shot,
    until,
    query,
    visible,
    button,
    entry,
    read,
    directory,
    annotations,
    q,
    all,
    loaded,
    cells,
    select,
    attachment,
  } = h;
  const { hash, secondHash } = options;
  const raw = await read(`${directory}/${secondHash}/index.${secondHash}.json`);
  const tables = raw.items.filter((item) => item.kind === 'table');
  const lengths = tables.map((item) => item.footnoteText.length);
  check(
    raw.engineVersion === options.engineVersion &&
      raw.mode === 'precise' &&
      raw.pages.length === 12 &&
      lengths.join() === '457,537,508,108,446,734,742',
    `Expected all seven full paper-04 table notes, got ${lengths}`,
  );
  const normalize = (text) => text.replace(/\s+/gu, '');
  const matches = (text, item) => normalize(text).includes(normalize(item.footnoteText));
  const proof = (result.tables = { lengths, directory: 0, gallery: 0, matrix: 0, note: 0 });
  const show = async (details, item, surface, capture) => {
    check(details && visible(details), `Missing ${surface} table note: ${item.id}`);
    const summary = details.querySelector('summary');
    summary.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (!details.open) await click(summary);
    const paragraphs = [...details.querySelectorAll('p')];
    check(
      details.open &&
        paragraphs.length &&
        paragraphs.every(
          (p) =>
            visible(p) &&
            p.scrollWidth <= p.clientWidth + 1 &&
            p.scrollHeight <= p.clientHeight + 1,
        ) &&
        normalize(paragraphs.map((p) => p.textContent).join('')) === normalize(item.footnoteText),
      `Truncated ${surface} note: ${item.id}`,
    );
    proof[surface]++;
    if (capture) {
      details.scrollIntoView({ block: 'center', behavior: 'instant' });
      await shot(capture, 400);
    }
    await click(summary);
  };
  await h.gallery(1);
  if (!visible(query('.directory-rows'))) await click('Toggle directory');
  for (const item of tables) {
    await show(
      query(`.directory [data-footnotes="${item.id}"]`),
      item,
      'directory',
      item.id === 'tab-6' ? '22-table-six-directory' : undefined,
    );
  }
  await click('Toggle directory');
  for (const item of tables) {
    await show(
      query(`.gallery [data-footnotes="${item.id}"]`),
      item,
      'gallery',
      item.id === 'tab-7' ? '23-table-seven-gallery' : undefined,
    );
  }
  checks.push(
    'All seven notes match the complete WASM text in both the Reader directory and gallery',
  );
  check(query('[data-output-footnotes]').checked, 'Table notes not included by default');
  const note = await h.createNote(query('[data-output-paper]'), 7);
  check(
    note.parent === entry(1).parentItemID &&
      note.headings.slice(-2).join() === 'Table VI,Table VII',
    'Wrong table note or parent',
  );
  for (const item of tables) {
    check(matches(note.text, item), `Truncated note export: ${item.id}`);
    proof.note++;
  }
  if (button('Close figure tools')) await click('Close figure tools');
  await h.showNote(note.id, 6);
  for (const i of [5, 6]) {
    const text = [...h.noteDoc().querySelectorAll('p')].find((p) =>
      matches(p.textContent, tables[i]),
    );
    check(text, `Missing Table ${i + 1} in native editor`);
    text.scrollIntoView({ block: 'center', behavior: 'instant' });
    await shot(i === 5 ? '24-note-six' : '25-note-seven');
  }
  proof.annotations = annotations().length;
  check(!proof.annotations, 'Table export created PDF annotations');
  checks.push(
    'Native child note: seven high-resolution images, complete Table I–VII notes, zero annotations',
  );
  const keys = [entry(0).parentItem.key, entry(1).key];
  const summary = await z.ZoteroNeo.api.getIndexSummary(keys);
  for (const [index, key] of keys.entries()) {
    const row = summary[key];
    check(
      row?.indexed &&
        row.engineVersion === options.engineVersion &&
        row.tableCount === 7 &&
        row.equationCount === (index ? 0 : 18) &&
        row.figureCount === (index ? 0 : 6),
      `Incorrect public summary: ${JSON.stringify(row)}`,
    );
  }
  const groupName = 'Clinical tables · 2026';
  await h.openLibrary(undefined, { keys, groupName, window: w });
  const matrix = async () => {
    const columns = all('th.comparison-paper[data-comparison-paper]').map(
      (th) => th.dataset.comparisonPaper,
    );
    check(
      q('#neo-compare-tab[aria-selected=true]') &&
        q('[data-action=select-group]').selectedOptions[0].text === groupName &&
        columns.length === 2 &&
        [hash, secondHash].every((digest) => columns.some((id) => id.endsWith(`:${digest}`))) &&
        cells().length === 38 &&
        all('td[data-kind=equation]').length === 18,
      `Public comparison did not load both requested papers: ${columns}, ${cells().length} cells`,
    );
    const cell = (digest, id) =>
      q(`td[data-comparison-paper$=":${digest}"][data-comparison-item="${id}"]`);
    const row = cell(secondHash, 'tab-1');
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    await until(
      () =>
        [hash, secondHash].every((digest) => loaded(cell(digest, 'tab-1')?.querySelector('img'))),
      'Both table previews',
      20000,
    );
    await shot('26-api-comparison');
    for (const item of tables) {
      const td = cell(secondHash, item.id);
      await show(
        td?.querySelector('[data-comparison-table-notes]'),
        item,
        'matrix',
        item.id === 'tab-6' ? '27-matrix-six' : item.id === 'tab-7' ? '28-matrix-seven' : undefined,
      );
    }
    result.api = {
      version: z.ZoteroNeo.api.version,
      summary,
      groupName,
      columns,
      cells: cells().length,
    };
  };
  await matrix();
  checks.push(
    'External getIndexSummary resolved a paper and a PDF with the actual counts and engine',
  );
  checks.push(
    'External openComparison opened the named matrix with both requested papers and seven complete table notes',
  );
  await h.closeLibrary();
  await select(attachment[0], 1);
  await until(() => h.root().dataset.indexed === 'true', 'Return to indexed paper-06');
  if (button('Close figure tools')) await click('Close figure tools');
}
