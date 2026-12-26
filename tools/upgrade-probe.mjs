// Run the authenticated prior XPI first. No index or edit file is synthesized.
export async function exerciseUpgrade(h) {
  const { attachment, result, checks, options, check, entry, z, tabs, read } = h;
  const index = `${options.cache}/index.${options.hash}.json`;
  const edits = `${options.cache}/overrides.${options.hash}.json`;
  const digest = () => IOUtils.computeHexDigest(edits, 'sha256');
  if (!options.restart) {
    await h.noIndex(options.cache);
    attachment.push(await h.importPdf(0));
    await h.settled();
    await h.scan(0);
    check((await read(index)).engineVersion === '4.2.0', 'Expected actual old WASM output');
    await h.editCrop();
    result.override = { before: await digest() };
    checks.push(
      'Track G installed, PDF cold indexed with engine 4.2.0, subject box edited in the native Reader',
    );
  } else {
    const key = entry(0).key;
    const summary = async () => (await z.ZoteroNeo.api.getIndexSummary([key]))[key];
    const before = await digest();
    const legacyHash = await IOUtils.computeHexDigest(index, 'sha256');
    await h.select(attachment[0], 1);
    await h.until(() => h.button('Upgrade index'), 'One-click upgrade for the stale cache');
    const original = await summary();
    check(
      original.indexed &&
        original.engineVersion === '4.2.0' &&
        (await IOUtils.computeHexDigest(index, 'sha256')) === legacyHash &&
        !original.equationCount &&
        !h.meter.record.inferenceWorkers,
      `Unexpected eager migration: ${JSON.stringify(original)}`,
    );
    await h.shot('29-upgrade');
    await h.scan(0, 'Upgrade index');
    const upgraded = await summary();
    const after = await digest();
    const raw = await read(index);
    check(
      upgraded.engineVersion === options.engineVersion &&
        raw.mode === 'precise' &&
        raw.engineVersion === options.engineVersion &&
        h.root().dataset.indexMode === 'precise' &&
        upgraded.equationCount === 18 &&
        before === after &&
        !h.button('Upgrade index'),
      'Upgrade did not preserve edits or refresh version',
    );
    result.override = { before, after, original, upgraded };
    checks.push(
      'Old index read without a scan; a single Upgrade index action replaced it, overrides unchanged byte-for-byte',
    );
  }
  const previous = h.remember();
  tabs.select('zotero-pane');
  result.released = await h.released(previous);
  result.collection = await h.checkCollection();
  await h.closeReaders();
  if (options.restart) {
    await h.addon.uninstall();
    await h.until(() => !('ZoteroNeo' in z) && !z.Neo, 'Upgraded XPI uninstalled');
  }
}
