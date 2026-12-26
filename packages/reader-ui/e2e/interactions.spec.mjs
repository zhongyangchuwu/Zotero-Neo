import { expect, test } from '@playwright/test';
import { capture } from './audit.mjs';

async function open(page, id = 'paper-06') {
  await page.goto(`/?paper=${id}`);
  await expect(page.locator('[data-indexed=true]')).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.page-sheet > canvas')).toBeVisible();
}

async function drag(page, node, dx, dy) {
  const box = await node.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
}

test('reference click modes, direct jumps and page highlights', async ({ page }) => {
  await open(page);
  const field = page.getByRole('spinbutton', { name: 'Page' });
  const table = page.getByRole('button', { name: /^Reference to Table 1:/ }).first();
  await table.click();
  await expect(field).toHaveValue('6');
  await expect(page.locator('[data-pin]')).toHaveCount(1);
  await table.click({ modifiers: ['Control'] });
  await expect(field).toHaveValue('7');
  await expect(page.locator('[data-flash="6"]')).toBeVisible();
  await page.getByLabel('Reference click action').selectOption('jump');
  await page.reload();
  await expect(page.getByLabel('Reference click action')).toHaveValue('jump');
  await table.click();
  await expect(field).toHaveValue('7');
  await expect(page.locator('[data-pin]')).toHaveCount(0);
});

test('three independent zoomable pins, resize, collapse, restore and capacity', async ({
  page,
}) => {
  await open(page);
  const directory = page.getByRole('navigation', { name: 'Visual directory' });
  const rows = directory.locator('[data-directory-item]');
  for (const i of [0, 1, 2, 3]) {
    await rows.nth(i).click();
    await page.keyboard.press('p');
    await expect(page.locator('[data-pin]')).toHaveCount(Math.min(i + 1, 3));
  }
  await expect(page.getByText('Three visuals are pinned.', { exact: false })).toBeVisible();
  const pins = page.locator('[data-pin]');
  await expect(pins.locator('canvas')).toHaveCount(3);
  const port = pins.first().locator('.figure-port');
  await pins.first().getByLabel('Zoom level').selectOption('4');
  await expect
    .poll(() => port.evaluate((node) => node.scrollHeight / node.clientHeight))
    .toBeGreaterThan(4);
  await expect(pins.nth(1).getByLabel('Zoom level')).toHaveValue('fit');
  const y = await port.evaluate((node) => node.scrollTop);
  await drag(page, port, -15, -45);
  await expect.poll(() => port.evaluate((node) => node.scrollTop)).toBeGreaterThan(y + 10);
  const dock = page.getByLabel('Pin dock', { exact: true });
  const before = await dock.boundingBox();
  await drag(page, page.getByRole('separator', { name: 'Resize pin dock' }), -55, 0);
  await expect
    .poll(async () => (await dock.boundingBox()).width)
    .toBeGreaterThan(before.width + 35);
  await page.getByRole('button', { name: 'Collapse pins' }).click();
  await expect(pins.first()).toBeHidden();
  await page.getByRole('button', { name: 'Restore pins' }).click();
  await expect(pins.first().getByLabel('Zoom level')).toHaveValue('4');
  await pins
    .nth(1)
    .getByRole('button', { name: /^Unpin/ })
    .click();
  await expect(pins).toHaveCount(2);
});

test('keyboard inspection, table notes, list/grid and text-only discussion search', async ({
  page,
}) => {
  await open(page, 'paper-04');
  await expect(
    page.getByRole('button', { name: /^Reference to Table I: Table\s*I/ }).first(),
  ).toBeVisible();
  await page.keyboard.press('/');
  const search = page.getByLabel('Search visuals');
  await expect(search).toBeFocused();
  await search.fill('mean platelet volume');
  await expect(page.locator('[data-card] mark').first()).toHaveText(/mean platelet volume/i);
  await expect(page.getByText('Footnote', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'List view' }).click();
  await page.getByRole('button', { name: 'Grid view' }).click();
  await page.locator('[data-card]').first().click();
  const lightbox = page.locator('[data-lightbox]');
  await expect(lightbox.locator('details mark').first()).toBeVisible();
  await lightbox.locator('summary').click();
  await expect(lightbox.locator('details mark').first()).toBeHidden();
  await page.keyboard.press('Space');
  await expect(lightbox.locator('details mark').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);
  await search.fill('Mann-Whitney');
  await expect(page.locator('[data-card] mark').first()).toBeVisible();
  await search.clear();
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.locator('[data-card]')).toHaveCount(7);
  await page.getByRole('button', { name: 'Figure', exact: true }).click();
  await expect(page.locator('[data-card]')).toHaveCount(0);
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page.keyboard.press('Space');
  await expect(lightbox).toBeVisible();
  await page.keyboard.press('Space');
  await expect(lightbox).toHaveCount(0);
  await page.keyboard.press('Space');
  const initial = await lightbox.getAttribute('data-lightbox');
  await page.keyboard.press('j');
  await expect(lightbox).not.toHaveAttribute('data-lightbox', initial);
  await page.keyboard.press('k');
  await expect(lightbox).toHaveAttribute('data-lightbox', initial);
  await page.keyboard.press('g');
  await expect(page.getByRole('spinbutton', { name: 'Page' })).toHaveValue('4');
  await page.keyboard.press('?');
  await expect(page.getByText('Keyboard shortcuts', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Toggle directory' }).click();
  await expect(page.getByRole('navigation', { name: 'Visual directory' })).toBeHidden();
});

test('gallery searches body prose and jumps back to the actual citation; panel c and magnifier use PDF pixels', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  const search = page.getByLabel('Search visuals');
  const card = page.locator('[data-card]').first();
  const thumbnail = card.locator('.gallery-thumbnail canvas');
  await expect(thumbnail).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('[data-card]').nth(5).locator('canvas')).toBeInViewport({
    ratio: 0.99,
  });
  await capture(page, '11-gallery');
  await page.getByRole('button', { name: 'List view' }).click();
  await expect(thumbnail).toBeInViewport({ ratio: 0.99 });
  await expect(card.locator('.gallery-body')).toBeInViewport({ ratio: 0.99 });
  await page.getByRole('button', { name: 'Grid view' }).click();
  await expect(thumbnail).toBeInViewport({ ratio: 0.99 });
  await card.click();
  const box = page.locator('[data-lightbox]');
  await box.getByRole('button', { name: 'Focus panel c' }).click();
  await expect(box.locator('[data-panel-focus="c"]')).toBeInViewport({ ratio: 0.95 });
  await box.getByRole('button', { name: 'Magnifier' }).click();
  const port = box.locator('.figure-port');
  await port.hover();
  await expect(box.locator('.magnifier canvas')).toBeVisible();
  await page.keyboard.press('Escape');
  await search.fill('利用零压力梯度');
  await expect(card.locator('mark').first()).toBeVisible();
  await expect(card).toContainText('Discussion');
  await card.click();
  const discussion = box.locator('[data-discussion]').filter({ hasText: '利用零压力梯度' }).first();
  const pageIndex = Number(await discussion.getAttribute('data-discussion'));
  await discussion.click();
  await expect(box).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: 'Page' })).toHaveValue(String(pageIndex + 1));
  await expect(page.locator('[data-flash]').first()).toBeVisible();
});
