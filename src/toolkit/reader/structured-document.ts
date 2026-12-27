type RecordValue = Readonly<Record<string, unknown>>;
function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' ? (value as RecordValue) : null;
}

type StructuredReader = RecordValue & {
  getTopLevelBlockCount(): Promise<unknown>;
  getBlocks(first: number, last: number): Promise<unknown>;
};

function hasBlocks(reader: RecordValue | null): reader is StructuredReader {
  return (
    !!reader &&
    typeof reader.getTopLevelBlockCount === 'function' &&
    typeof reader.getBlocks === 'function'
  );
}

async function structuredReader(
  itemID: number | undefined,
  isCurrent: () => boolean,
): Promise<StructuredReader | null> {
  const sdk = typeof Zotero === 'undefined' ? null : record(Reflect.get(Zotero, 'SDT'));
  const getReader = sdk?.getReader;
  if (typeof getReader !== 'function' || !itemID || !isCurrent()) return null;
  const reader = record(await getReader.call(sdk, itemID));
  return isCurrent() && hasBlocks(reader) ? reader : null;
}

async function readBlocks(
  reader: StructuredReader,
  isCurrent: () => boolean,
): Promise<readonly unknown[] | null> {
  if (!isCurrent()) return null;
  const count: unknown = await reader.getTopLevelBlockCount();
  if (!isCurrent() || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    return null;
  const blocks: unknown = count ? await reader.getBlocks(0, count - 1) : [];
  return isCurrent() && Array.isArray(blocks) ? blocks : null;
}

/** Native extraction cannot be cancelled; stop requesting later stages after retirement. */
export async function structuredDocumentBlocks(
  itemID: number | undefined,
  isCurrent: () => boolean,
): Promise<readonly unknown[] | null> {
  const reader = await structuredReader(itemID, isCurrent);
  return reader ? readBlocks(reader, isCurrent) : null;
}
