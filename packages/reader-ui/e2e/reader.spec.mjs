import { test, expect } from '@playwright/test';
import { capture } from './audit.mjs';

async function openPaper(page, paper = 'paper-06') {
  await page.goto(`/?paper=${paper}`);
  await expect(page.locator("[data-indexed='true']")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('navigation', { name: 'Visual directory' })).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Page' })).toBeVisible();
}

test('page navigation, theme, mention preview and pinned comparison', async ({ page }) => {
  await openPaper(page);
  const chrome = page.locator('.workbench-toolbar');
  await expect(chrome).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(chrome).toHaveCSS('color', 'rgb(34, 34, 34)');
  await capture(page, '01-main-light');
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
  await expect(chrome).toHaveCSS('background-color', 'rgb(30, 30, 30)');
  await expect(chrome).toHaveCSS('color', 'rgb(238, 238, 238)');
  await expect(page.locator('.page-sheet')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await capture(page, '02-main-dark');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();

  const number = page.getByRole('spinbutton', { name: 'Page' });
  const initial = Number(await number.inputValue());
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(number).toHaveValue(String(initial + 1));
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(number).toHaveValue(String(initial));
  await number.fill('14');
  await number.press('Enter');
  await expect(number).toHaveValue('14');
  await number.fill(String(initial));
  await number.press('Enter');
  const mention = page.locator('[data-mention]').first();
  await expect(mention).toBeVisible();
  await mention.hover();
  const preview = page.locator('[data-preview]');
  await expect(preview).toBeVisible();
  await expect(preview.locator('canvas')).toBeVisible();
  await preview.hover();
  await capture(page, '03-mention-preview');
  await preview.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(page.locator('[data-pin]')).toHaveCount(1);
  await expect(number).toHaveValue(String(initial));
  const firstId = await mention.getAttribute('data-mention');
  const allMentions = page.locator('[data-mention]');
  const ids = await allMentions.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-mention')),
  );
  const otherIndex = ids.findIndex((id) => id !== firstId);
  expect(otherIndex).toBeGreaterThanOrEqual(0);
  await allMentions.nth(otherIndex).hover();
  await expect(preview).toBeVisible();
  await preview.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(page.locator('[data-pin]')).toHaveCount(2);
  await expect(page.locator('[data-pin] canvas')).toHaveCount(2);
  await capture(page, '04-pinned-dock');
  await page.locator('[data-mention]').first().hover();
  await preview.getByRole('button', { name: 'View discussion' }).click();
  await expect(page.locator('[data-lightbox]')).toBeVisible();
  const selected = page.locator('[data-discussion]:focus');
  await expect(selected).toBeInViewport({ ratio: 0.95 });
  await expect(selected).toContainText('利用零压力梯度');
});

test('mention preview can jump to the visual page', async ({ page }) => {
  await openPaper(page);
  await page.locator('[data-mention]').first().hover();
  const preview = page.locator('[data-preview]');
  await expect(preview).toBeVisible();
  const target = Number((await preview.getByText(/^Page \d+$/).innerText()).replace('Page ', ''));
  await preview.getByRole('button', { name: 'Jump to page' }).click();
  await expect(preview).not.toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Page' })).toHaveValue(String(target));
});

test('gallery search and multi-panel lightbox controls', async ({ page }) => {
  await openPaper(page, 'paper-11');
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Search visuals' });
  await expect(search).toBeVisible();
  const cards = page.locator('[data-card]');
  await expect(cards.first()).toBeVisible();
  await search.fill('no-figure-matches-this-query-924872');
  await expect(cards).toHaveCount(0);
  await search.clear();
  await expect(cards.first()).toBeVisible();
  await cards.first().click();
  const lightbox = page.locator('[data-lightbox]');
  await expect(lightbox).toBeVisible();
  const image = lightbox.locator('.figure-sheet canvas');
  await expect(image).toBeVisible();
  const initialPixels = await image.evaluate((canvas) => canvas.width);
  await capture(page, '05-lightbox');
  const zoom = lightbox.getByLabel('Zoom level');
  await zoom.selectOption('4');
  await expect(zoom).toHaveValue('4');
  await expect
    .poll(() => image.evaluate((canvas) => canvas.width))
    .toBeGreaterThan(initialPixels * 1.5);
  await expect
    .poll(() => image.evaluate((canvas) => canvas.width / canvas.getBoundingClientRect().width))
    .toBeCloseTo(2, 1);
  await lightbox.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect(zoom).not.toHaveValue('4');
  await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await lightbox.getByRole('button', { name: 'Fit width', exact: true }).click();
  await lightbox.getByRole('button', { name: 'Fit height', exact: true }).click();
  await lightbox.getByRole('button', { name: 'Focus panel a' }).click();
  await expect(lightbox.locator('[data-panel-focus]')).toBeVisible();
  await lightbox.getByRole('button', { name: 'Read figure with context' }).click();
  await expect(page.getByRole('dialog', { name: /^Read .+ with context$/ })).toBeVisible();
});

test('complex table paper exposes searchable table cards', async ({ page }) => {
  await openPaper(page, 'paper-04');
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  await page.getByLabel('Search visuals').fill('table');
  const cards = page.locator('[data-card]');
  await expect(cards.first()).toBeVisible();
  await expect(cards.first()).toContainText(/table/i);
  await cards.first().click();
  const box = page.locator('[data-lightbox]');
  await box.locator('summary').click();
  await expect(box.locator('details p').first()).toContainText(/mean platelet volume/i);
  const image = box.locator('.figure-sheet canvas');
  const pixels = await image.evaluate((canvas) => canvas.width);
  await box.getByLabel('Zoom level').selectOption('4');
  await expect.poll(() => image.evaluate((canvas) => canvas.width)).toBeGreaterThan(pixels * 1.5);
  await expect
    .poll(() => image.evaluate((canvas) => canvas.width / canvas.getBoundingClientRect().width))
    .toBeCloseTo(2, 1);
  await capture(page, '12-table-400');
});
