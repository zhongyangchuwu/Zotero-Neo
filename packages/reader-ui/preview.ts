/** Position a fixed preview against the visible viewport, flipping around the anchor when needed. */
export function positionPreview(preview: HTMLElement, anchor: DOMRect): void {
  const win = preview.ownerDocument.defaultView;
  if (!win) return;
  const viewport = win.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? win.innerWidth;
  const height = viewport?.height ?? win.innerHeight;
  const margin = 8;
  const gap = 5;
  preview.style.maxWidth = `${Math.max(0, width - margin * 2)}px`;
  preview.style.maxHeight = `${Math.max(0, height - margin * 2)}px`;
  // A host can establish a fixed-position containing block; measure its origin.
  preview.style.left = '0px';
  preview.style.top = '0px';
  const bounds = preview.getBoundingClientRect();
  const right = left + width;
  const bottom = top + height;
  const clamp = (value: number, min: number, max: number) =>
    Math.max(min, Math.min(Math.max(min, max), value));

  let x = anchor.left;
  let y: number;
  if (anchor.bottom + gap + bounds.height <= bottom - margin) {
    y = anchor.bottom + gap;
  } else if (anchor.top - gap - bounds.height >= top + margin) {
    y = anchor.top - gap - bounds.height;
  } else if (anchor.right + gap + bounds.width <= right - margin) {
    x = anchor.right + gap;
    y = anchor.top;
  } else if (anchor.left - gap - bounds.width >= left + margin) {
    x = anchor.left - gap - bounds.width;
    y = anchor.top;
  } else {
    y =
      bottom - anchor.bottom >= anchor.top - top
        ? anchor.bottom + gap
        : anchor.top - gap - bounds.height;
  }
  if (x + bounds.width > right - margin && x === anchor.left) x = anchor.right - bounds.width;
  preview.style.left = `${clamp(x, left + margin, right - margin - bounds.width) - bounds.left}px`;
  preview.style.top = `${clamp(y, top + margin, bottom - margin - bounds.height) - bounds.top}px`;
}
