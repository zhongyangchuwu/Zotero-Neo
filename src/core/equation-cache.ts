import type { VisualItem } from '../../packages/reader-ui/model';
import { PAPER_ANALYSIS_VERSION } from './paper-port';

/** The local transcription belongs to this exact crop, not to a provider account. */
export async function equationKey(
  docHash: string,
  item: Pick<VisualItem, 'id' | 'pageIndex' | 'subjectBox'>,
  subtle: SubtleCrypto,
  Encoder: typeof TextEncoder = TextEncoder,
): Promise<string> {
  const identity = JSON.stringify([
    'equation-latex',
    PAPER_ANALYSIS_VERSION,
    docHash,
    item.id,
    item.pageIndex,
    item.subjectBox,
  ]);
  const bytes = await subtle.digest('SHA-256', new Encoder().encode(identity));
  const key = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
  return `analysis.${docHash}.${key}.json`;
}
