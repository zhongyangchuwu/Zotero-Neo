import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

async function importPair(page, buffer, detection, name) {
  await page.getByRole('button', { name: 'Open local PDF' }).click();
  const modal = page.locator('#app > dialog');
  await modal
    .locator('input[name="pdf"]')
    .setInputFiles({ name: `${name}.pdf`, mimeType: 'application/pdf', buffer });
  await modal
    .locator('input[name="index"]')
    .setInputFiles({
      name: 'visuals.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(detection)),
    });
  await modal.getByRole('button', { name: 'Open paper' }).click();
}

test('local PDF accepts v4 envelopes and V1 geometry, preserves provided mentions and rejects mismatched identity', async ({
  page,
  request,
}) => {
  await page.goto('/?paper=paper-06');
  await expect(page.locator('[data-indexed=true]')).toBeVisible();
  const pdf = await (await request.get('/workbench-api/papers/paper-06/pdf')).body();
  const [first] = await (await request.get('/workbench-api/papers/paper-06/detection')).json();
  await importPair(page, pdf, { version: 4, items: [{ ...first, flags: ['needs-review'] }] }, 'v4');
  await expect(page.locator('.paper-title')).toHaveText('v4');
  await expect(page.locator('[data-indexed=true]')).toBeVisible();
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  await page.getByRole('button', { name: 'Needs review', exact: true }).click();
  await expect(page.locator('[data-card]')).toHaveCount(1);
  await expect(page.locator('[data-card]')).toContainText(/\d+ references/);
  await page.locator('[data-card]').click();
  const citation = page.locator('[data-discussion]').first();
  await expect(citation).toBeVisible();
  const targetPage = Number(await citation.getAttribute('data-discussion'));
  await citation.click();
  const region = page.locator('[data-mention]').first();
  await expect(region).toBeVisible();
  const reference = await region.evaluate((node) => {
    const page = node.closest('.page-sheet').getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const scale = page.width / 595.25;
    return [
      (rect.left - page.left) / scale,
      (page.bottom - rect.bottom) / scale,
      (rect.right - page.left) / scale,
      (page.bottom - rect.top) / scale,
    ];
  });
  const index = {
    version: 1,
    docHash: createHash('sha256').update(pdf).digest('hex'),
    pages: Array.from({ length: 14 }, (_, pageIndex) => ({
      pageIndex,
      box: [0, 0, 595.25, 841.83],
      rotation: 0,
    })),
    items: [
      {
        id: 'stable-figure',
        pageIndex: first.pageIndex,
        kind: first.kind,
        label: first.label,
        subjectBox: first.body.rect,
        captionBox: first.caption.rect,
        caption: first.caption.text,
        footnoteBoxes: [],
        footnotes: [],
        flags: [],
        subpanels: first.subpanels.map((p) => ({ box: p.rect, label: p.label })),
        mentions: [
          {
            pageIndex: targetPage,
            boxes: [reference],
            text: '图 1',
            context: 'Imported citation context',
          },
        ],
      },
    ],
  };
  await importPair(page, pdf, index, 'V1');
  await expect(page.locator('.paper-title')).toHaveText('V1');
  await page.locator('[data-directory-item]').click();
  await expect(page.locator('[data-discussion]')).toHaveCount(1);
  await page.getByText('Imported citation context').click();
  await expect(page.locator('[data-mention="stable-figure"]')).toBeVisible();
  await importPair(page, pdf, { ...index, docHash: '0'.repeat(64) }, 'wrong-hash');
  await expect(page.getByText(/belongs to a different PDF/).first()).toBeVisible();
});
