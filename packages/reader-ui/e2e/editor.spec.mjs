import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { capture } from './audit.mjs';
import { scorePaper } from '../../../../pdf-figures/benchmark/zotero-figure/score/score.mjs';
import { normalizeV3 } from '../../../../pdf-figures/benchmark/detection-v3/score.mjs';

async function exportFixture(page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export regression fixture' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^regression\..+\.p\d+\.json$/);
  return JSON.parse(await readFile(await download.path(), 'utf8'));
}

function records(fixture) {
  return [...fixture.checks, ...fixture.unpaired];
}

test('resizing a subject changes exported PDF coordinates and survives reload', async ({
  page,
}) => {
  await page.goto('/?paper=paper-06');
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  await page.locator('[data-card]').first().click();
  await page
    .locator('[data-lightbox]')
    .getByRole('button', { name: 'Edit boxes', exact: true })
    .click();
  const subject = page.locator("[data-region='subject']").first();
  await expect(subject).toBeVisible();
  const before = await exportFixture(page);
  await subject.click();
  const handle = page.getByRole('button', { name: 'Resize subject bottom right' });
  await expect(handle).toBeVisible();
  await capture(page, '06-editor');
  expect((await exportFixture(page)).checks).toEqual(before.checks);
  const pageNumber = before.completePages[0] + 1;
  const beforeBounds = await subject.boundingBox();
  const handleBounds = await handle.boundingBox();
  expect(beforeBounds).not.toBeNull();
  expect(handleBounds).not.toBeNull();
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2,
    handleBounds.y + handleBounds.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2 + 24,
    handleBounds.y + handleBounds.height / 2 + 18,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect
    .poll(async () => (await subject.boundingBox())?.width)
    .toBeGreaterThan(beforeBounds.width + 5);
  const after = await exportFixture(page);
  const changed = records(after).filter((item) => {
    const original = records(before).find((entry) => entry.id === item.id);
    return original && JSON.stringify(original.rect) !== JSON.stringify(item.rect);
  });
  expect(changed).toHaveLength(1);
  const edited = changed[0];
  expect(edited.rect[2]).toBeGreaterThan(
    records(before).find((item) => item.id === edited.id).rect[2],
  );
  const actual = await (await page.request.get('/workbench-api/papers/paper-06/detection')).json();
  const score = scorePaper(after, normalizeV3(after, 'ok', actual));
  expect(score.pages.map((p) => p.page)).toEqual(after.completePages);
  expect(score.perThreshold[0.5].cases.find((row) => row.label.id === edited.id).pair).toBeTruthy();

  await page.reload();
  const number = page.getByRole('spinbutton', { name: 'Page' });
  await number.fill(String(pageNumber));
  await number.press('Enter');
  await page.getByRole('button', { name: 'Edit boxes', exact: true }).click();
  await expect(page.locator("[data-region='subject']").first()).toBeVisible();
  const restored = await exportFixture(page);
  expect(records(restored).find((item) => item.id === edited.id)?.rect).toEqual(edited.rect);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Reset all edits' }).click();
  await expect
    .poll(async () => records(await exportFixture(page)).find((row) => row.id === edited.id)?.rect)
    .toEqual(records(before).find((row) => row.id === edited.id).rect);
  await page.getByRole('button', { name: 'Close editor' }).click();
  await expect(page.getByRole('button', { name: /^Reference to Figure 1:/ })).toBeVisible();
});

test('panel merge, split and item undo preserve hierarchy; drawing and deletion do not mutate detections', async ({
  page,
}) => {
  await page.goto('/?paper=paper-06');
  await expect(page.locator('[data-indexed=true]')).toBeVisible();
  await page.keyboard.press('e');
  await expect(page.locator('[data-region=panel]')).toHaveCount(3);
  const before = await exportFixture(page);
  await page.getByLabel('Select panel a', { exact: true }).check();
  await page.getByLabel('Select panel b', { exact: true }).check();
  await page.getByRole('button', { name: 'Merge selected panels' }).click();
  const merged = await exportFixture(page);
  expect(merged.checks[0].subpanels.map((p) => p.label)).toEqual(['a+b', 'c']);
  await page.getByLabel('Select panel a+b', { exact: true }).check();
  await page.getByRole('button', { name: 'Split panel horizontal' }).click();
  const split = await exportFixture(page);
  expect(split.checks[0].subpanels).toHaveLength(3);
  expect(split.checks[0].subpanels[0].box[1]).toBe(split.checks[0].subpanels[1].box[3]);
  await page.getByRole('button', { name: 'Undo item' }).click();
  await expect(page.locator('[data-region=panel]')).toHaveCount(2);
  await page.getByRole('button', { name: 'Undo item' }).click();
  await expect(page.locator('[data-region=panel]')).toHaveCount(3);
  expect((await exportFixture(page)).checks).toEqual(before.checks);
  await page.getByRole('button', { name: 'Draw table', exact: true }).click();
  const paper = await page.locator('.page-sheet > canvas').boundingBox();
  const x = paper.x + paper.width * 0.15,
    y = paper.y + paper.height * 0.25;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 110, y + 65);
  await page.mouse.up();
  await expect(page.locator('[data-region=subject]')).toHaveCount(2);
  const added = await exportFixture(page);
  expect(added.unpaired).toMatchObject([{ kind: 'table', captionRect: null }]);
  await page.getByRole('button', { name: 'Delete visual' }).click();
  await expect(page.locator('[data-region=subject]')).toHaveCount(1);
  expect((await exportFixture(page)).unpaired).toEqual([]);
  await page.getByRole('button', { name: 'Restore deleted visual' }).click();
  await expect(page.locator('[data-region=subject]')).toHaveCount(2);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Reset all edits' }).click();
  await expect(page.locator('[data-region=subject]')).toHaveCount(1);
  expect((await exportFixture(page)).checks).toEqual(before.checks);
});

test('caption and separate table-note resize are independently reversible', async ({ page }) => {
  await page.goto('/?paper=paper-04');
  await expect(page.locator('[data-indexed=true]')).toBeVisible();
  const pageNumber = page.getByRole('spinbutton', { name: 'Page' });
  await pageNumber.fill('4');
  await pageNumber.press('Enter');
  await expect(page.getByLabel('PDF page 4', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit boxes', exact: true }).click();
  const before = await exportFixture(page);
  for (const [region, key] of [
    ['caption', 'captionRect'],
    ['footnote 1', 'footnoteBoxes'],
  ]) {
    const handle = page.getByRole('button', { name: `Resize ${region} bottom right` });
    await handle.press('ArrowLeft');
    const changed = await exportFixture(page);
    expect(changed.checks[0][key]).not.toEqual(before.checks[0][key]);
    expect(changed.checks[1]).toEqual(before.checks[1]);
    await page.getByRole('button', { name: 'Undo item' }).click();
    expect((await exportFixture(page)).checks).toEqual(before.checks);
  }
});
