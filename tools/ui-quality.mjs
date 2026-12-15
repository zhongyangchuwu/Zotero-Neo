/** Stringify into the guarded Zotero RDP probe. Read the actual computed DOM, never write it. */
export function sampleUI(document, selector = '[data-zotero-neo-link-hint]') {
  const window = document.defaultView;
  const rect = (node) => {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return [left, top, right, bottom];
  };
  const visible = (node) => !node.hidden && window.getComputedStyle(node).visibility === 'visible';
  const labels = Array.from(document.querySelectorAll(selector))
    .filter(visible)
    .map((node) => {
      const box = rect(node);
      const target = JSON.parse(node.dataset.neoTarget ?? 'null');
      const mark = Array.from(node.querySelectorAll('[data-neo-link-fragment]'))
        .filter(visible)
        .map(rect);
      const line = node.querySelector('[data-neo-leader]');
      let leader = null;
      if (line && visible(line)) {
        const style = window.getComputedStyle(line);
        const matrix = new window.DOMMatrixReadOnly(style.transform);
        const x = box[0] + line.offsetLeft;
        const y = box[1] + line.offsetTop + line.offsetHeight / 2;
        const length = parseFloat(style.width);
        leader = [x, y, x + matrix.a * length, y + matrix.b * length];
      }
      const key = node.dataset.neoLabel ?? node.textContent.split(' ')[0];
      return { key, box, target, mark, leader };
    });
  const ink = Array.from(document.querySelectorAll('.textLayer span'))
    .filter((node) => node.textContent.trim())
    .map(rect)
    .filter(([l, t, r, b]) => r > 0 && b > 0 && l < window.innerWidth && t < window.innerHeight);
  const prompt = Array.from(document.querySelectorAll('[data-zotero-neo-hint-prompt]'))
    .filter(visible)
    .map(rect);
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    focused: document.hasFocus(),
    labels,
    ink,
    prompt,
  };
}

const intersection = (a, b) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const onBox = (x, y, [l, t, r, b], n = 1.5) => x >= l - n && x <= r + n && y >= t - n && y <= b + n;

export function checkUI(snapshot, { previous, count, anchored = true, focused = true } = {}) {
  const { width, height, labels, prompt } = snapshot;
  const prior = new Map(previous?.labels.map((label) => [label.key, label]));
  const problems = [];
  if (count !== undefined && count !== labels.length)
    problems.push(`expected ${count} labels, found ${labels.length}`);
  if (focused && !snapshot.focused) problems.push('Reader lost keyboard focus');
  const seen = new Set();
  for (const [index, { key, box, target, mark, leader }] of labels.entries()) {
    if (seen.has(key)) problems.push(`${key} is ambiguous`);
    seen.add(key);
    if (box[0] < 0 || box[1] < 0 || box[2] > width || box[3] > height)
      problems.push(`${key} outside viewport`);
    for (const other of labels.slice(0, index))
      if (intersection(box, other.box) > 0) problems.push(`${key} overlaps ${other.key}`);
    for (const obstruction of prompt)
      if (intersection(box, obstruction) > 0) problems.push(`${key} overlaps prompt`);
    if (anchored) {
      if (!target || !mark.some((box) => box.every((edge, i) => Math.abs(edge - target[i]) < 1)))
        problems.push(`${key} missing its exact target highlight`);
      if (
        target &&
        leader &&
        (!onBox(...leader.slice(0, 2), box) || !onBox(...leader.slice(2), target))
      )
        problems.push(`${key} leader misses its label or target`);
      if (target && !leader) {
        const x = Math.max(box[0], target[0]);
        const y = Math.max(box[1], target[1]);
        if (!onBox(x, y, box) || !onBox(x, y, target))
          problems.push(`${key} has no connection to its target`);
      }
    }
    if (previous && !prior.get(key)?.box.every((edge, i) => Math.abs(edge - box[i]) < 0.02))
      problems.push(`${key} moved after filtering`);
  }
  return problems;
}

/** Compare on the same pane geometry. Ink-box overlap is a proxy, not a visual pass. */
export function uiMetrics({ labels, ink }) {
  let inkOverlap = 0;
  let longestLeader = 0;
  for (const { box, leader } of labels) {
    for (const rect of ink) inkOverlap += intersection(box, rect);
    if (leader)
      longestLeader = Math.max(
        longestLeader,
        Math.hypot(leader[0] - leader[2], leader[1] - leader[3]),
      );
  }
  return {
    count: labels.length,
    inkOverlap: Math.round(inkOverlap),
    longestLeader: Math.round(longestLeader),
  };
}
