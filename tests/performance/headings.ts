import { strict as assert } from 'node:assert';
import { ReaderCaptionTargets } from '../../src/modules/reader-navigation/caption-targets';
import type { Measure } from './measure';

/** Native block acquisition stops at the SDK boundary. Include construction, lookup and teardown. */
export async function headings(measure: Measure) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Zotero');
  const blocks = Array.from({ length: 6000 }, (_, i) => {
    const page = Math.floor(i / 20);
    const top = 700 - 25 * (i % 20);
    return {
      type: i % 20 === 0 ? 'heading' : 'paragraph',
      content: [{ text: i % 20 === 0 ? `${page + 1}.Section ${page}` : `Body paragraph ${i}.` }],
      anchor: { pageRects: [[page, 40, top - 20, 360, top]] },
    };
  });
  const outline = Array.from({ length: 300 }, (_, pageIndex) => ({
    title: `Section ${pageIndex}`,
    location: { position: { pageIndex: Math.max(0, pageIndex - 1), rects: [] } },
  }));
  const reader = { getTopLevelBlockCount: () => blocks.length, getBlocks: async () => blocks };
  Object.defineProperty(globalThis, 'Zotero', {
    configurable: true,
    value: { SDT: { getReader: async () => reader } },
  });
  try {
    await measure('reader.headings.6000-blocks', async () => {
      const targets = new ReaderCaptionTargets(
        1,
        () => {},
        (error) => assert.fail(error),
        () => true,
        {
          isCurrent: () => true,
          figures: () => assert.fail('Heading navigation started a separate PDF scan'),
        },
      );
      let checksum = 0;
      try {
        await targets.loadHeadings();
        for (const [page, entry] of outline.entries()) {
          const position = targets.headingPosition(entry);
          assert(position && position.pageIndex === page && position.rects[0]?.[3] === 700);
          checksum += position.pageIndex + 1;
        }
        return checksum;
      } finally {
        targets.dispose();
      }
    });
  } finally {
    if (original) Object.defineProperty(globalThis, 'Zotero', original);
    else Reflect.deleteProperty(globalThis, 'Zotero');
  }
}
