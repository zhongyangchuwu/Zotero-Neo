import type { TextLinkRange } from '../text-link-hit';

const SVG = 'http://www.w3.org/2000/svg';
const CLIPPING_OVERFLOW = /^(?:auto|clip|hidden|overlay|scroll)$/;
type Clip = readonly [left: number, top: number, right: number, bottom: number];

/** Gecko ESR 140 colors custom highlights but does not paint their text-decoration. */
export function createCommentLinkUnderlines(document: Document) {
  const overlay = document.createElementNS(SVG, 'svg');
  const path = document.createElementNS(SVG, 'path');
  overlay.setAttribute('data-zv-comment-link-underlines', '');
  overlay.setAttribute('aria-hidden', 'true');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.2');
  overlay.append(path);

  return {
    overlay,
    paint(window: Window, ranges: ReadonlyMap<Element, readonly TextLinkRange[]>): void {
      const viewport: Clip = [0, 0, window.innerWidth, window.innerHeight];
      const clips = new Map<Element, Clip | null>();
      function clipFor(element: Element): Clip | null {
        const cached = clips.get(element);
        if (cached !== undefined) return cached;
        let clip = element.parentElement ? clipFor(element.parentElement) : viewport;
        const style = clip && window.getComputedStyle(element);
        const clipX = style && CLIPPING_OVERFLOW.test(style.overflowX);
        const clipY = style && CLIPPING_OVERFLOW.test(style.overflowY);
        if (clip && (clipX || clipY)) {
          const rect = element.getBoundingClientRect();
          const x = rect.left + element.clientLeft;
          const y = rect.top + element.clientTop;
          const left = clipX ? Math.max(clip[0], x) : clip[0];
          const top = clipY ? Math.max(clip[1], y) : clip[1];
          const right = clipX ? Math.min(clip[2], x + element.clientWidth) : clip[2];
          const bottom = clipY ? Math.min(clip[3], y + element.clientHeight) : clip[3];
          clip = left < right && top < bottom ? [left, top, right, bottom] : null;
        }
        clips.set(element, clip);
        return clip;
      }

      let lines = '';
      for (const [content, links] of ranges) {
        if (!content.isConnected || !content.getClientRects()?.length) continue;
        // A frame's links share sidebar and popup clipping ancestors.
        const clip = clipFor(content);
        if (!clip) continue;
        const [left, top, right, bottom] = clip;
        for (const { range } of links) {
          const rects = range.getClientRects();
          if (!rects) continue;
          for (let index = 0; index < rects.length; index++) {
            const rect = rects[index]!;
            const x1 = Math.max(left, rect.left);
            const x2 = Math.min(right, rect.right);
            const y = rect.bottom - 1;
            if (x2 <= x1 || y < top || y >= bottom || rect.height <= 0) continue;
            const hit = document.elementFromPoint((x1 + x2) / 2, (Math.max(top, rect.top) + y) / 2);
            if (hit && content.contains(hit)) lines += `M${x1} ${y}H${x2}`;
          }
        }
      }
      path.setAttribute('d', lines);
    },
  };
}
