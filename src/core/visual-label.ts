import type { VisualItem } from '../../packages/reader-ui/model';

const ROMAN = /^(?=[MDCLXVI]+$)M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/u;
const ROMAN_UNITS: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

function romanNumber(numeral: string): number {
  if (!ROMAN.test(numeral)) return 0;
  let total = 0;
  let next = 0;
  for (let i = numeral.length - 1; i >= 0; i--) {
    const unit = ROMAN_UNITS[numeral[i]!]!;
    total += unit < next ? -unit : unit;
    next = unit;
  }
  return total;
}

/** Display the resolved visual identity, preserving authored numbering when it is unambiguous. */
export function visualLabel(item: VisualItem, panel?: string): string {
  let label = item.label.trim();
  if (item.kind === 'equation') {
    const bare = label.normalize('NFKC');
    return /^(?:\(.+\)|[a-z]?\d+(?:[.–—−-]\d+)*[a-z]?)$/iu.test(bare) || ROMAN.test(bare)
      ? `Equation ${label}`
      : label;
  }
  if (/^\d+$/u.test(label) || ROMAN.test(label)) {
    label = `${item.kind === 'figure' ? 'Figure' : 'Table'} ${label}`;
  }
  if (item.kind === 'table') {
    const canonical = /^(Table\s+)(\d+)$/iu.exec(label);
    const authored = /^Table\s+([IVXLCDM]+)(?=$|[\s.:：,，;；—–-])/iu.exec(
      item.caption.trimStart(),
    );
    if (canonical && authored) {
      const numeral = authored[1]!.toUpperCase();
      const number = romanNumber(numeral);
      if (number && number === Number(canonical[2])) label = `${canonical[1]}${numeral}`;
    }
  }
  const part = panel
    ?.trim()
    .replace(/^(?:\((.*)\)|（(.*)）|\[(.*)\])$/u, '$1$2$3')
    .trim();
  if (!part) return label;
  const suffix = `(${part})`;
  return label.endsWith(suffix) ? label : `${label}${suffix}`;
}
