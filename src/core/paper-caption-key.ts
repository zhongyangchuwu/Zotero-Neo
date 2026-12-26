const chineseDigits = '零一二三四五六七八九';

function chineseNumber(label: string): string {
  const digits = label.replace(/〇/gu, '零').replace(/两/gu, '二');
  if (!/[十百千万亿]/u.test(digits))
    return [...digits].map((char) => chineseDigits.indexOf(char)).join('');
  let total = 0;
  let group = 0;
  let digit = 0;
  for (const char of digits) {
    const scale = (
      { 十: 10, 百: 100, 千: 1_000, 万: 10_000, 亿: 100_000_000 } as Record<string, number>
    )[char];
    if (!scale) {
      digit = chineseDigits.indexOf(char);
      continue;
    }
    if (scale < 10_000) group += (digit || 1) * scale;
    else {
      total += (group + digit || 1) * scale;
      group = 0;
    }
    digit = 0;
  }
  return String(total + group + digit);
}

/** The semantic part of a caption's v4.3 ID (without the document/page occurrence). */
export function paperCaptionKey(label: string): string {
  const raw = label
    .normalize('NFKC')
    .trim()
    .replace(/^extended\s+data\s+(?:fig(?:ure)?\.?|table)\s*/iu, 'extended-')
    .replace(/^(?:fig(?:ure)?\.?|table|tab\.?|图|表)\s*/iu, '')
    .replace(/^scheme\s+/iu, 'scheme-')
    .replace(/[‐‑‒–—−⁃]/gu, '-')
    .replace(/\s+/gu, '');
  const roman = /^(?=[IVXLCDM]+$)M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/u;
  if (roman.test(raw)) {
    const value: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
    let result = 0;
    for (let i = 0; i < raw.length; i++) {
      const digit = value[raw[i]];
      result += digit < (value[raw[i + 1]] ?? 0) ? -digit : digit;
    }
    return String(result);
  }
  return raw
    .toLowerCase()
    .replace(/^([a-z])\.(?=\d)/u, '$1')
    .replace(/[零〇一二两三四五六七八九十百千万亿]+/gu, chineseNumber)
    .replace(/\d+/gu, (n) => n.replace(/^0+(?=\d)/u, ''))
    .replace(/(?<=\d)(?:[a-z]|\([a-z]\)|\(\d{1,2}\))$/u, '');
}
