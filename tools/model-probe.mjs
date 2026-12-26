// Serialized into Zotero's chrome debugger. Only the OS file chooser is substituted.
export async function exerciseModelManager(h) {
  const {
    options,
    w,
    z,
    tabs,
    result,
    checks,
    attachment,
    check,
    until,
    click,
    button,
    root,
    query,
    meter,
  } = h;
  const { pack, modelFile, modelEndpoint, cache, hash, secondHash, wasmFault, quickOnly } = options;
  const model = (result.model = {});
  const part = `${modelFile}.part`;
  const paperDir = (docHash) => `${h.directory}/${docHash}`;
  const indexPath = (docHash) => `${paperDir(docHash)}/index.${docHash}.json`;
  const edits = `${cache}/overrides.${hash}.json`;
  const digest = (path) => IOUtils.computeHexDigest(path, 'sha256');
  const exists = (path) => IOUtils.exists(path);
  const absent = async () => !(await exists(modelFile)) && !(await exists(part));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const inference = () => meter.workers().filter((url) => url.endsWith('/inference-session.mjs'));
  let prefs;
  const control = (name) => prefs?.document.getElementById(`zv-paper-model-${name}`);
  const status = () => control('status')?.dataset.state;
  const feedback = () => control('feedback')?.dataset.state;
  const idle = () => control('download') && !control('download').disabled;
  const prefsReady = (state) =>
    until(
      () => idle() && status() === state,
      `Model preferences: expected ${state}, ${control('status')?.textContent ?? 'no status'}`,
      12000,
    );
  function closePreferences() {
    prefs?.close();
    prefs = null;
    w.focus();
  }
  function openPreferences() {
    prefs = z.Utilities.Internal.openPreferences('zotero-neo-prefs');
  }
  async function beginDownload(name) {
    const field = control('download-url');
    field.value = `${modelEndpoint}/${name}`;
    field.dispatchEvent(new prefs.Event('change', { bubbles: true }));
    check(
      Services.prefs.getStringPref('extensions.zotero-neo.paper-workbench.modelURL') ===
        field.value,
      'Model URL was not saved by native Preferences',
    );
    await click(control('download'), 0);
  }
  async function verifiedInstallation() {
    await prefsReady('ready');
    const sha256 = await digest(modelFile);
    const { size } = await IOUtils.stat(modelFile);
    check(
      sha256 === pack.sha256 &&
        size === pack.bytes &&
        !(await exists(part)) &&
        control('path').textContent === modelFile &&
        control('model-sha256').textContent === pack.modelSha256 &&
        control('wasm-sha256').textContent === pack.wasmSha256,
      'Managed pack or native component hashes do not match the pinned bytes',
    );
    return { sha256, bytes: size };
  }
  async function removeModel(whileIndexing = false) {
    await prefsReady('ready');
    const confirm = async () => {
      let prompt;
      await until(() => {
        prompt = Services.wm.getMostRecentWindow(null)?.document;
        return (
          prompt?.documentURI === 'chrome://global/content/commonDialog.xhtml' &&
          /saved indexes and manual corrections are kept/i.test(
            prompt.getElementById('infoBody')?.textContent,
          )
        );
      }, 'Native model deletion confirmation');
      check(await exists(modelFile), 'Model removed before the user confirmed');
      if (whileIndexing) {
        check(
          root().dataset.detection === 'indexing' && inference().length === 1,
          'The precise worker must be active when deletion is confirmed',
        );
      }
      prompt.getElementById('commonDialog').acceptDialog();
    };
    prefs.focus();
    await Promise.all([confirm(), click(control('delete'), 0)]);
    await prefsReady('missing');
    check(await absent(), 'Native deletion did not clear the model and its staging file');
    check(!inference().length, 'The managed model was unlinked before inference stopped');
    await meter.idle();
  }
  async function beginSlowDownload() {
    await beginDownload('slow');
    await until(
      async () =>
        h.visible(control('progress')) &&
        h.visible(control('cancel')) &&
        control('progress').value > 0 &&
        (await exists(part)),
      'Partial download is visible on disk and in Preferences',
      12000,
    );
    const partialBytes = (await IOUtils.stat(part)).size;
    check(
      partialBytes > 0 &&
        partialBytes < pack.bytes &&
        control('progress').max === pack.bytes &&
        !(await exists(modelFile)),
      'Unverified download published a final model or wrong progress',
    );
    return partialBytes;
  }

  async function importFromPicker() {
    const ci = Components.interfaces;
    const contract = '@mozilla.org/filepicker;1';
    const registrar = Components.manager.QueryInterface(ci.nsIComponentRegistrar);
    const original = registrar.contractIDToCID(contract);
    const mockID = Services.uuid.generateUUID();
    const selected = z.File.pathToFile(pack.path);
    const chooser = [];
    const factory = {
      QueryInterface: ChromeUtils.generateQI(['nsIFactory']),
      createInstance(iid) {
        return {
          QueryInterface: ChromeUtils.generateQI(['nsIFilePicker']),
          init(context, title, mode) {
            chooser.push({ context: context.id, title, mode });
          },
          appendFilter(_label, pattern) {
            chooser.at(-1).pattern = pattern;
          },
          get file() {
            return selected;
          },
          open(callback) {
            chooser.at(-1).opened = true;
            Services.tm.dispatchToMainThread(() => callback.done(ci.nsIFilePicker.returnOK));
          },
        }.QueryInterface(iid);
      },
    };
    registrar.registerFactory(mockID, '', contract, factory);
    try {
      await click(control('import'), 0);
      await until(
        () => idle() && (status() === 'ready' || feedback()),
        'File chooser import',
        15000,
      );
      check(
        chooser.length === 1 &&
          chooser[0].opened &&
          chooser[0].context === prefs.browsingContext.id &&
          chooser[0].mode === ci.nsIFilePicker.modeOpen &&
          chooser[0].pattern.includes('*.bin'),
        `Native Preferences did not request model selection: ${JSON.stringify(chooser)}`,
      );
      model.import = { ...(await verifiedInstallation()), picker: chooser[0] };
    } finally {
      registrar.unregisterFactory(mockID, factory);
      registrar.registerFactory(original, '', contract, null);
    }
  }
  async function showQuickChoice() {
    await click('Index figures');
    await until(
      () =>
        root().dataset.detection === 'choice' &&
        query('[data-quick-index]') &&
        h.visible(query('[data-quick-index]')) &&
        button('Download model'),
      'Reader offers Quick and Download model',
      20000,
    );
    check(!root().querySelector('.detection-error').hidden, 'Missing native model explanation');
  }
  async function quickIndex(i, docHash) {
    const workerCount = meter.record.inferenceWorkers;
    const started = await click(query('[data-quick-index]'), 0);
    await until(
      () =>
        !root().dataset.detection &&
        root().dataset.indexed === 'true' &&
        root().dataset.indexMode === 'quick' &&
        root().dataset.source === 'quick',
      'Quick Reader index without the model',
      5000,
    );
    const elapsedMs = meter.round(meter.now() - started);
    const raw = await h.read(indexPath(docHash));
    check(
      raw.schemaVersion === '1.0' &&
        raw.mode === 'quick' &&
        raw.engineVersion === 'quick-1' &&
        raw.docHash === docHash &&
        raw.pages.length === h.application().pdfDocument.numPages &&
        raw.items.some((item) => item.kind === 'figure' && item.subjectBox && item.captionText) &&
        raw.items.every((item) => item.kind !== 'equation') &&
        h.reader().itemID === attachment[i] &&
        meter.record.inferenceWorkers === workerCount &&
        !meter.workers().length,
      'Quick mode did not save a complete zero-inference index for the selected PDF',
    );
    return { mode: raw.mode, engineVersion: raw.engineVersion, elapsedMs, items: raw.items.length };
  }
  async function effectiveCrop(id, pageIndex) {
    await h.gallery(0);
    await click(query(`[data-card="${id}"]`));
    await click('Edit boxes');
    await until(
      () => h.visible(query('.pvi-editor-subject.is-selected')),
      'Corrected crop in the Reader',
    );
    const fixture = `${options.fixtures}/regression.${hash.slice(0, 12)}.p${pageIndex + 1}.json`;
    await IOUtils.remove(fixture, { ignoreAbsent: true });
    await click('Export regression fixture');
    await until(() => exists(fixture), 'Export the effective crop through the Reader');
    const exported = await h.read(fixture);
    const crop = [...exported.checks, ...exported.unpaired].find((item) => item.id === id);
    check(
      exported.sha256 === hash && crop?.pageIndex === pageIndex && crop.rect?.length === 4,
      'The effective crop did not export for the edited figure',
    );
    await click('Close editor');
    if (button('Close figure tools')) await click('Close figure tools');
    return crop.rect;
  }

  try {
    const stable = options.version.split('-')[0];
    const comparisons = ['beta', 'rc'].map((channel) =>
      Services.vc.compare(stable, `${stable}-${channel}.1`),
    );
    check(
      comparisons.every((value) => value > 0),
      'Gecko must offer stable to beta and RC users',
    );
    model.geckoStableOrdering = comparisons;
    checks.push('Gecko orders a stable release after the same-version beta and release candidate');
    await h.noIndex(cache);
    await h.noIndex(paperDir(secondHash));
    check(wasmFault ? await exists(modelFile) : await absent(), 'Wrong cold model state');
    attachment.push(await h.importPdf(0));
    await h.settled();
    await h.select(attachment[0], 1);
    if (wasmFault) {
      openPreferences();
      await prefsReady('ready'); // Valid length, but the digest has not yet been checked.
      await click(control('recheck'), 0);
      await prefsReady('invalid');
      model.fault = { status: status(), sha256: await digest(modelFile) };
      closePreferences();
    }
    await showQuickChoice();
    if (!wasmFault && !quickOnly) {
      await click('Download model');
      await until(
        () => {
          prefs = Services.wm.getMostRecentWindow(null);
          return prefs !== w && idle() && status() === 'missing';
        },
        'Reader routes to the native model Preferences pane',
        12000,
      );
      closePreferences();
      await showQuickChoice();
    }
    await h.noIndex(cache);
    check(
      !meter.record.started && !meter.record.inferenceWorkers,
      'An absent or corrupt pack reached inference before Quick was selected',
    );
    model.quick = await quickIndex(0, hash);
    await h.snapshot('29-zotero-quick');
    checks.push(
      wasmFault
        ? 'Invalid external binary rejected before inference; Quick still works'
        : 'Missing pack offers Download model or Quick; cold real PDF indexes without inference',
    );

    if (!quickOnly && !wasmFault) {
      const quick = await h.read(indexPath(hash));
      const figures = quick.items.filter((item) => item.kind === 'figure' && item.subjectBox);
      const figure = figures.find((item) => item.id === 'fig-1') ?? figures[0];
      check(figure, 'No painted figure crop to edit in the cold quick index');
      await h.editCrop(figure.id);
      const overrideBefore = await digest(edits);
      const edit = (await h.read(edits)).entries[0].history.at(-1);
      const crop = await effectiveCrop(edit.id, edit.pageIndex);
      check(
        same(crop, edit.subjectBox),
        'Reader did not apply the saved correction before upgrade',
      );
      const quickDigest = await digest(indexPath(hash));
      openPreferences();
      await prefsReady('missing');
      for (const name of [
        'status',
        'path',
        'download',
        'download-url',
        'proxy',
        'import',
        'recheck',
        'delete',
        'model-sha256',
        'wasm-sha256',
      ]) {
        check(h.visible(control(name)), `Missing native model control ${name}`);
      }
      await beginDownload('corrupt');
      await until(
        () => idle() && feedback() === 'fileInvalid',
        'Reject an exact-size corrupt download',
        20000,
      );
      check(
        status() === 'missing' && (await absent()),
        'Corrupt response left an installed pack or staging file',
      );
      model.rejected = { feedback: feedback() };
      checks.push(
        'Corrupted full-length HTTP pack rejected by digest; no installed model or .part',
      );

      await beginDownload('valid');
      model.download = await verifiedInstallation();
      await h.snapshot('28-zotero-model', prefs);
      check(
        (await digest(indexPath(hash))) === quickDigest && (await digest(edits)) === overrideBefore,
        'Model installation rewrote existing quick index or overrides',
      );
      checks.push('HTTP download publishes the pinned pack and both component hashes');

      await removeModel();
      check(
        (await digest(indexPath(hash))) === quickDigest && (await digest(edits)) === overrideBefore,
        'Deleting a ready model changed the quick index or its edits',
      );
      model.readyDeletion = true;
      checks.push('Ready model deleted through native confirmation without inference or remnants');
      const partialBytes = await beginSlowDownload();
      await click(control('cancel'), 0);
      await until(
        () => idle() && feedback() === 'cancelled',
        'Cancel the incomplete HTTP model download',
        12000,
      );
      check(
        status() === 'missing' && (await absent()),
        'Cancelled download left an installed pack or staging file',
      );
      model.cancelled = { partialBytes, feedback: feedback() };
      checks.push(
        'Cancel aborts a live model download after visible progress and removes its .part',
      );
      const closingBytes = await beginSlowDownload();
      closePreferences();
      await until(absent, 'Closing Preferences removes the staging file', 12000);
      openPreferences();
      await prefsReady('missing');
      model.cancelledOnClose = { partialBytes: closingBytes };
      checks.push('Closing Preferences cancels a live transfer and releases model admission');

      await importFromPicker();
      closePreferences();
      check(
        (await digest(pack.path)) === pack.sha256,
        'Native import modified the original local file',
      );
      checks.push(
        'Native Preferences import uses the chooser, verifies the real source file and keeps it untouched',
      );

      await h.scan(0, 'Upgrade index');
      const precise = await h.read(indexPath(hash));
      const upgradedCrop = await effectiveCrop(edit.id, edit.pageIndex);
      const overrideAfter = await digest(edits);
      check(
        precise.schemaVersion === '1.0' &&
          precise.mode === 'precise' &&
          precise.engineVersion === options.engineVersion &&
          precise.docHash === hash &&
          precise.items.filter((item) => item.kind === 'equation').length === 18 &&
          root().dataset.indexMode === 'precise' &&
          overrideAfter === overrideBefore &&
          same(crop, upgradedCrop),
        'Precision upgrade lost equations, raw overrides, or the exact effective crop',
      );
      model.upgrade = { overrideBefore, overrideAfter, crop, upgradedCrop, equations: 18 };
      checks.push(
        'Quick-to-precise upgrade returns all 18 paper-06 equations and keeps the exact edited crop and override bytes',
      );

      attachment.push(await h.importPdf(1));
      await h.settled();
      await h.scan(1);
      const tableIndex = await h.read(indexPath(secondHash));
      const tables = tableIndex.items.filter((item) => item.kind === 'table');
      check(
        tableIndex.mode === 'precise' &&
          tableIndex.engineVersion === options.engineVersion &&
          tableIndex.docHash === secondHash &&
          tables.map((item) => item.footnoteText.length).join() === '457,537,508,108,446,734,742',
        'Cold paper-04 did not preserve all seven precise table notes',
      );
      model.tables = tables.length;
      checks.push('Model-ready cold paper-04 persists all seven complete table notes');

      const paths = [indexPath(hash), indexPath(secondHash), edits];
      const cached = await Promise.all(paths.map(digest));
      // Preopen Preferences before starting inference so the modal can be accepted mid-scan.
      openPreferences();
      await prefsReady('ready');
      w.focus();
      if (!button('Re-index figures')) await click('Figure tools');
      await click('Re-index figures', 0);
      await until(
        () => root().dataset.detection === 'indexing' && inference().length === 1,
        'Active precise scan with a real ONNX worker',
        45000,
      );
      await removeModel(true);
      closePreferences();
      await until(
        () => !root().dataset.detection && root().dataset.indexed === 'true',
        'Deleting a live model restores the completed Reader index',
      );
      check(
        same(await Promise.all(paths.map(digest)), cached) &&
          (await digest(pack.path)) === pack.sha256,
        'Deleting the active model altered the stored indexes, edits or picker source',
      );
      model.activeDeletion = {
        indexesAndOverrides: cached,
        remainingWorkers: meter.workers().length,
      };
      checks.push(
        'Confirmed deletion during a real precise scan drains workers and preserves both indexes and overrides',
      );

      const { hash: thirdHash, ...source } = options.sources.m09;
      h.records.push(source);
      await h.noIndex(paperDir(thirdHash));
      attachment.push(await h.importPdf(2));
      await h.settled();
      await h.select(attachment[2], 1);
      await showQuickChoice();
      model.fallback = await quickIndex(2, thirdHash);
      check(
        same(await Promise.all(paths.map(digest)), cached) && (await absent()),
        'Post-delete Quick scan changed a previously indexed paper or recreated the model',
      );
      checks.push(
        'After deletion, a different cold Reader attachment indexes in Quick mode with no model',
      );
    }

    const retiring = h.remember();
    await h.addon.uninstall();
    result.released = await h.released(retiring);
    await until(
      async () => !z.Neo && !('ZoteroNeo' in z) && !(await h.AddonManager.getAddonByID(h.id)),
      'Model-manager XPI and external API removed',
    );
    result.collection = await h.checkCollection();
    tabs.select('zotero-pane');
    await h.closeReaders();
    checks.push(
      'Uninstall releases the real Reader DOM, listeners, renders, and workbench weak references',
    );
  } finally {
    if (prefs && prefs !== w) closePreferences();
  }
}
