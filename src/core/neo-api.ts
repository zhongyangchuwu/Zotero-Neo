import type { NeoEcosystemHost } from './ecosystem';
import type { ZoteroItemRef } from './item-ref';

export interface IndexSummary {
  indexed: boolean;
  engineVersion: string | null;
  figureCount: number;
  tableCount: number;
  equationCount: number;
}

export interface NeoBatchAdmission {
  queued: number;
  skipped: number;
}

export type FigureTargets =
  | { readonly items: readonly ZoteroItemRef[]; readonly keys?: never }
  | { readonly keys: readonly string[]; readonly items?: never };

type EnqueueOptions = {
  readonly force?: boolean;
  readonly showProgress?: boolean;
  readonly window?: Window;
};

type ComparisonOptions = { readonly groupName?: string; readonly window?: Window };

/** Explicit library identity is mandatory for the capability; only the legacy API admits keys. */
export interface FiguresIndexApi {
  enqueueBatchIndex(
    options: EnqueueOptions & { items: readonly ZoteroItemRef[] },
  ): Promise<NeoBatchAdmission>;
  openComparison(options: ComparisonOptions & { items: readonly ZoteroItemRef[] }): Promise<void>;
}

export interface NeoApi extends FiguresIndexApi {
  readonly version: 1;
  getIndexSummary(keys: string[]): Promise<Record<string, IndexSummary>>;
  enqueueBatchIndex(options: EnqueueOptions & FigureTargets): Promise<NeoBatchAdmission>;
  openComparison(options: ComparisonOptions & FigureTargets): Promise<void>;
  indexFigures(keys: string[]): Promise<NeoBatchAdmission>;
  compareFigures(keys: string[]): Promise<void>;
}

export interface NeoApiNamespace {
  readonly api: NeoApi;
  readonly host: NeoEcosystemHost;
}
