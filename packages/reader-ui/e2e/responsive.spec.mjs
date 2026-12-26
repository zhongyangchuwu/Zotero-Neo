import { expect, test } from '@playwright/test';
import { capture } from './audit.mjs';

async function open(page) {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?paper=paper-06');
  await expect(page.locator('[data-indexed=true]')).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.page-sheet > canvas')).toBeVisible();
}

// Scroll the real, zoomed PDF until an existing citation lies near the requested edge.
async function hoverAtEdge(page, edge) {
  const port = page.locator('.page-port');
  const mentions = page.locator('[data-mention]');
  const index = await port.evaluate(async (node, edge) => {
    const portBox = node.getBoundingClientRect();
    const best = [...node.querySelectorAll('[data-mention]')]
      .map((element, index) => {
        const box = element.getBoundingClientRect();
        // Keep the perpendicular axis inside the port too, so automation cannot scroll during hover.
        const left =
          edge === 'left'
            ? 18
            : edge === 'right'
              ? portBox.width - box.width - 18
              : (portBox.width - box.width) / 2;
        const top = edge === 'bottom' ? node.clientHeight - box.height - 12 : 12;
        const x = node.scrollLeft + box.left - portBox.left - left;
        const y = node.scrollTop + box.top - portBox.top - top;
        const scrollLeft = Math.max(0, Math.min(node.scrollWidth - node.clientWidth, x));
        const scrollTop = Math.max(0, Math.min(node.scrollHeight - node.clientHeight, y));
        return {
          index,
          scrollLeft,
          scrollTop,
          error: Math.abs(scrollLeft - x) + Math.abs(scrollTop - y),
        };
      })
      .sort((a, b) => a.error - b.error)[0];
    node.scrollTo({ left: best.scrollLeft, top: best.scrollTop, behavior: 'instant' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return best.index;
  }, edge);
  const mention = mentions.nth(index);
  const anchor = await mention.boundingBox();
  const area = await port.boundingBox();
  expect(
    Math.abs(
      edge === 'left'
        ? anchor.x - area.x
        : edge === 'right'
          ? area.x + area.width - anchor.x - anchor.width
          : edge === 'top'
            ? anchor.y - area.y
            : area.y + area.height - anchor.y - anchor.height,
    ),
  ).toBeLessThan(30);
  await page.mouse.move(anchor.x + anchor.width / 2, anchor.y + anchor.height / 2);
  const preview = page.locator('[data-preview]');
  await expect(preview).toBeVisible();
  await expect(preview.locator('canvas')).toBeVisible();
  const geometry = await preview.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const viewport = window.visualViewport;
    return {
      left: box.left,
      top: box.top,
      right: box.right,
      bottom: box.bottom,
      minX: viewport.offsetLeft,
      minY: viewport.offsetTop,
      maxX: viewport.offsetLeft + viewport.width,
      maxY: viewport.offsetTop + viewport.height,
    };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(geometry.minX);
  expect(geometry.top).toBeGreaterThanOrEqual(geometry.minY);
  expect(geometry.right).toBeLessThanOrEqual(geometry.maxX);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.maxY);
  return {
    anchor,
    preview: await preview.boundingBox(),
  };
}

test('preview follows real citations near all four viewport edges', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Toggle directory' }).click();
  // Page 8 has real references in both columns, with room to scroll to all four edges.
  const pageNumber = page.getByRole('spinbutton', { name: 'Page' });
  await pageNumber.fill('8');
  await pageNumber.press('Enter');
  await expect(page.locator('.page-sheet:not(.waiting) [data-mention]')).toHaveCount(4);
  const canvas = page.locator('.page-sheet > canvas');
  const oldWidth = await canvas.evaluate((node) => node.getBoundingClientRect().width);
  await page.getByLabel('Page zoom').selectOption('4');
  await expect
    .poll(() => canvas.evaluate((node) => node.getBoundingClientRect().width))
    .toBeGreaterThan(oldWidth * 1.5);
  await expect(page.locator('[data-mention]').first()).toBeAttached();
  for (const edge of ['top', 'bottom', 'left', 'right']) {
    const { anchor, preview } = await hoverAtEdge(page, edge);
    if (edge === 'top') expect(preview.y).toBeGreaterThanOrEqual(anchor.y + anchor.height);
    if (edge === 'bottom') expect(preview.y + preview.height).toBeLessThanOrEqual(anchor.y);
    if (edge === 'left') expect(Math.abs(preview.x - anchor.x)).toBeLessThan(15);
    if (edge === 'right')
      expect(Math.abs(preview.x + preview.width - anchor.x - anchor.width)).toBeLessThan(15);
    await capture(
      page,
      `${{ top: '13', bottom: '14', left: '15', right: '16' }[edge]}-preview-${edge}`,
    );
    await page.mouse.move(2, 2);
    await expect(page.locator('[data-preview]')).toHaveCount(0);
  }
});

test('narrow pane keeps reader and pins usable while switching gallery layouts', async ({
  page,
}) => {
  await open(page);
  await page.locator('#app').evaluate((node) => {
    node.style.width = '760px';
  });
  const rows = page
    .getByRole('navigation', { name: 'Visual directory' })
    .locator('[data-directory-item]');
  await rows.first().click();
  await page.keyboard.press('p');
  const dock = page.getByLabel('Pin dock', { exact: true });
  await expect(dock.locator('canvas')).toBeVisible();
  await expect(page.locator('.page-sheet > canvas')).toBeVisible();
  expect((await page.locator('.workspace').boundingBox()).width).toBeGreaterThan(190);
  expect((await dock.boundingBox()).width).toBeGreaterThan(180);
  await capture(page, '17-narrow-pins');
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  await expect(page.locator('[data-card]').first()).toBeVisible();
  await page.getByRole('button', { name: 'List view' }).click();
  await expect(page.locator('[data-card]').first().locator('canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Grid view' }).click();
  await capture(page, '18-narrow-gallery');
  await page.getByRole('button', { name: 'Reader', exact: true }).click();
  await expect(page.locator('.page-sheet > canvas')).toBeVisible();
  await expect(dock.locator('canvas')).toBeVisible();
});

test('preview and dock honor native host theme tokens', async ({ page }) => {
  await open(page);
  await page.locator('.pvi-workbench').evaluate((node) => {
    node.style.setProperty('--zotero-neo-surface', 'rgb(35, 42, 52)');
    node.style.setProperty('--zotero-neo-text', 'rgb(231, 235, 240)');
    node.style.setProperty('--zotero-neo-border', 'rgb(80, 90, 100)');
  });
  const darkToggle = page.getByRole('button', { name: 'Switch to dark theme' });
  if (await darkToggle.isVisible()) await darkToggle.click();
  await page.locator('[data-mention]').first().hover();
  const preview = page.locator('[data-preview]');
  await expect(preview).toHaveCSS('background-color', 'rgb(35, 42, 52)');
  await expect(preview).toHaveCSS('color', 'rgb(231, 235, 240)');
  await capture(page, '19-host-theme');
  await preview.getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(page.getByLabel('Pin dock', { exact: true })).toHaveCSS(
    'background-color',
    'rgb(35, 42, 52)',
  );
});
