import type { NeoEcosystemHost } from '../core/ecosystem';
import { isZoteroItemRef, type ZoteroItemRef } from '../core/item-ref';
import type {
  FigureTargets,
  FiguresIndexApi,
  IndexSummary,
  NeoApi,
  NeoApiNamespace,
  NeoBatchAdmission,
} from '../core/neo-api';
import { MAX_COMPARISON_PAPERS } from '../core/visual-library';
import { createAbortController } from './abort-controller';
import { isDeadObject, nativeObjectIdentity } from './cross-compartment';
import { isLivePDF, verifyPaperSource } from './paper-source';
import { createPaperStorage } from './paper-storage';
import { record } from './paper-storage-shapes';
import { rememberPaper } from './visual-catalog';
import { zoteroMainWindow } from './zotero-app';

interface NeoApiHost {
  ZoteroNeo?: NeoApiNamespace;
}

interface NeoApiActions {
  enqueue(
    owner: Window,
    attachmentIDs: readonly number[],
    force: boolean,
    assertOpen: () => void,
    showProgress: boolean,
  ): Promise<NeoBatchAdmission>;
  openComparison(
    owner: Window,
    attachmentIDs: readonly number[],
    groupName?: string,
  ): Promise<void>;
}

type LibraryWindow = Window & {
  readonly ZoteroPane?: { getSelectedLibraryIDs?(): readonly number[] };
};

function emptySummary(): IndexSummary {
  return { indexed: false, engineVersion: null, figureCount: 0, tableCount: 0, equationCount: 0 };
}

async function resolveTargets(
  targets: FigureTargets,
  owner: LibraryWindow,
  assertOpen: () => void,
) {
  // Snapshot the entire request before any await. Bare keys retain the legacy single-library rule.
  let requested: number;
  const refs = new Map<string, ZoteroItemRef>();
  if ('items' in targets) {
    if (!Array.isArray(targets.items) || 'keys' in targets)
      throw new Error('Supply either items or keys.');
    requested = targets.items.length;
    for (const ref of targets.items) {
      if (!isZoteroItemRef(ref)) throw new Error('Invalid Zotero item reference.');
      const { libraryID, key } = ref;
      refs.set(`${libraryID}:${key}`, { libraryID, key });
    }
  } else {
    const libraries = owner.ZoteroPane?.getSelectedLibraryIDs?.();
    const libraryID = libraries?.[0];
    if (
      !libraryID ||
      !Number.isSafeInteger(libraryID) ||
      libraryID < 1 ||
      libraries?.some((id) => id !== libraryID)
    )
      throw new Error('Select exactly one Zotero library.');
    requested = targets.keys.length;
    for (const key of targets.keys) {
      const ref = { libraryID, key };
      if (isZoteroItemRef(ref)) refs.set(key, ref);
    }
  }
  const items = new Map<string, Zotero.Item>();
  const parents: Zotero.Item[] = [];
  for (const [identity, { libraryID, key }] of refs) {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
    assertOpen();
    if (!item || item.deleted || item.libraryID !== libraryID || item.key !== key) continue;
    if (item.isRegularItem()) parents.push(item);
    else if (!isLivePDF(item)) continue;
    items.set(identity, item);
  }
  if (parents.length) {
    await Zotero.Items.loadDataTypes(parents, ['childItems']);
    assertOpen();
  }
  const childIDs = new Set<number>();
  for (const parent of parents) {
    if (!parent.deleted) for (const id of parent.getAttachments(false)) childIDs.add(id);
  }
  const children = new Map<number, Zotero.Item>();
  if (childIDs.size) {
    const loaded = await Zotero.Items.getAsync([...childIDs]);
    assertOpen();
    for (const child of loaded) {
      if (isLivePDF(child)) children.set(child.id, child);
    }
  }
  const resolved = new Map<string, Zotero.Item[]>();
  for (const [key, item] of items) {
    if (item.deleted) continue;
    if (item.isRegularItem()) {
      const attachments: Zotero.Item[] = [];
      for (const id of new Set(item.getAttachments(false))) {
        const child = children.get(id);
        if (
          child &&
          child.libraryID === item.libraryID &&
          child.parentItemID === item.id &&
          isLivePDF(child)
        )
          attachments.push(child);
      }
      resolved.set(key, attachments);
    } else if (isLivePDF(item)) resolved.set(key, [item]);
  }
  return { resolved, requested };
}

function uniqueAttachments(resolved: ReadonlyMap<string, Zotero.Item[]>, requested: number) {
  const unique = new Map<number, Zotero.Item>();
  let skipped = requested - resolved.size;
  for (const attachments of resolved.values()) {
    if (!attachments.length) skipped += 1;
    for (const attachment of attachments) {
      if (unique.has(attachment.id)) skipped += 1;
      else unique.set(attachment.id, attachment);
    }
  }
  return { unique, skipped };
}

async function readBoundIndex(owner: Window, hash: string) {
  const raw = record(await createPaperStorage(owner, hash).read(`index.${hash}.json`));
  // Unlike the workbench's display adapter, only count indexes bound to the verified bytes.
  if (raw?.docHash !== hash || (raw.schemaVersion !== '1.0' && raw.version !== 1)) return;
  return raw;
}

function summarizeIndex(raw: Record<string, unknown>): IndexSummary {
  const summary = emptySummary();
  summary.indexed = true;
  summary.engineVersion = typeof raw.engineVersion === 'string' ? raw.engineVersion : null;
  for (const item of raw.items as { kind: string }[]) {
    if (item.kind === 'figure') summary.figureCount += 1;
    else if (item.kind === 'table') summary.tableCount += 1;
    else if (item.kind === 'equation') summary.equationCount += 1;
  }
  return summary;
}

/** Mount one revocable API. Saved methods must stop working even across re-enables. */
export function mountNeoApi(
  host: NeoApiHost,
  actions: NeoApiActions,
  ecosystem: NeoEcosystemHost,
  provider: { providerId: string; instanceId: string },
): () => void {
  let current: NeoApiActions | undefined = actions;
  const lifetime = createAbortController();
  const requireActive = () => {
    if (!current || host.ZoteroNeo !== namespace)
      throw new Error('The Zotero Neo API is inactive.');
    return current;
  };
  function scope(window?: Window) {
    requireActive();
    const requested = window === undefined ? zoteroMainWindow() : window;
    if (!requested || isDeadObject(requested)) throw new Error('No live Zotero main window.');
    const owner = nativeObjectIdentity(requested) as LibraryWindow;
    const assertOpen = () => {
      requireActive();
      if (isDeadObject(owner) || owner.closed) throw new Error('The Zotero window is closed.');
    };
    assertOpen();
    return { owner, assertOpen };
  }
  const api: NeoApi = {
    version: 1,
    async getIndexSummary(keys) {
      const { owner, assertOpen } = scope();
      const { resolved } = await resolveTargets({ keys }, owner, assertOpen);
      const byAttachment = new Map<number, IndexSummary | undefined>();
      const byHash = new Map<string, IndexSummary | undefined>();
      const output: Record<string, IndexSummary> = {};
      for (const [key, attachments] of resolved) {
        const combined = emptySummary();
        for (const attachment of attachments) {
          let summary = byAttachment.get(attachment.id);
          if (!byAttachment.has(attachment.id)) {
            try {
              const { hash } = await verifyPaperSource(attachment, assertOpen);
              if (!byHash.has(hash)) {
                const index = await readBoundIndex(owner, hash);
                byHash.set(hash, index && summarizeIndex(index));
              }
              summary = byHash.get(hash);
            } catch {
              assertOpen(); // One malformed index or missing linked file is not a batch failure.
            }
            assertOpen();
            byAttachment.set(attachment.id, summary);
          }
          if (!summary) continue;
          if (!combined.indexed) combined.engineVersion = summary.engineVersion;
          else if (combined.engineVersion !== summary.engineVersion) combined.engineVersion = null;
          combined.indexed = true;
          combined.figureCount += summary.figureCount;
          combined.tableCount += summary.tableCount;
          combined.equationCount += summary.equationCount;
        }
        output[key] = combined;
      }
      assertOpen();
      return output;
    },
    async enqueueBatchIndex(options) {
      const { force = false, window, showProgress = false } = options;
      const { owner, assertOpen } = scope(window);
      const { resolved, requested } = await resolveTargets(options, owner, assertOpen);
      const { unique, skipped } = uniqueAttachments(resolved, requested);
      assertOpen();
      if (!unique.size) return { queued: 0, skipped };
      const admitted = await requireActive().enqueue(
        owner,
        [...unique.keys()],
        force,
        assertOpen,
        showProgress,
      );
      assertOpen();
      return { queued: admitted.queued, skipped: admitted.skipped + skipped };
    },
    async openComparison(options) {
      const { groupName, window } = options;
      const { owner, assertOpen } = scope(window);
      const { resolved, requested } = await resolveTargets(options, owner, assertOpen);
      const { unique } = uniqueAttachments(resolved, requested);
      assertOpen();
      if (!unique.size) return;
      if (unique.size > MAX_COMPARISON_PAPERS)
        throw new Error(`Select at most ${MAX_COMPARISON_PAPERS} PDFs to compare.`);
      // A copied/imported PDF can have an index but no catalog binding for this attachment.
      for (const attachment of unique.values()) {
        try {
          const { hash } = await verifyPaperSource(attachment, assertOpen);
          const index = await readBoundIndex(owner, hash);
          assertOpen();
          if (index) await rememberPaper(owner, hash, attachment.id, undefined, lifetime.signal);
        } catch {
          assertOpen(); // Comparison owns unavailable-document handling.
        }
      }
      assertOpen();
      await requireActive().openComparison(owner, [...unique.keys()], groupName);
      assertOpen();
    },
    indexFigures: (keys) => api.enqueueBatchIndex({ keys, showProgress: true }),
    compareFigures: (keys) => api.openComparison({ keys }),
  };
  // Only the compatibility API accepts bare keys. A v1 provider never infers a library.
  const figures: FiguresIndexApi = {
    enqueueBatchIndex: ({ items, force, showProgress, window }) =>
      api.enqueueBatchIndex({ items, force, showProgress, window }),
    openComparison: ({ items, groupName, window }) =>
      api.openComparison({ items, groupName, window }),
  };
  ecosystem.registerCapability({ ...provider, id: 'figures.index', version: 1, api: figures });
  const namespace: NeoApiNamespace = { api, host: ecosystem };
  host.ZoteroNeo = namespace;
  return () => {
    current = undefined;
    try {
      if (host.ZoteroNeo === namespace) delete host.ZoteroNeo;
    } finally {
      lifetime.abort();
    }
  };
}
