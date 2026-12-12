export const HINT_ALPHABET = 'ASDFJKLGHQWERTYUIOPZXCVBNM';

/** Generates fixed-width keyboard hint labels in stable display order. */
export function hintLabels(count: number): string[] {
  const base = HINT_ALPHABET.length;
  let capacity = base;
  while (capacity < count) capacity *= base;
  return Array.from({ length: count }, (_, index) => {
    let label = '';
    for (let place = capacity / base; place >= 1; place /= base) {
      label += HINT_ALPHABET[Math.floor(index / place)]!;
      index %= place;
    }
    return label;
  });
}
