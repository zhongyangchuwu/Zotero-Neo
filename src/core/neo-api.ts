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

export interface NeoApi {
  readonly version: 1;
  getIndexSummary(keys: string[]): Promise<Record<string, IndexSummary>>;
  enqueueBatchIndex(options: {
    keys: string[];
    force?: boolean;
    showProgress?: boolean;
    window?: Window;
  }): Promise<NeoBatchAdmission>;
  openComparison(options: { keys: string[]; groupName?: string; window?: Window }): Promise<void>;
  indexFigures(keys: string[]): Promise<NeoBatchAdmission>;
  compareFigures(keys: string[]): Promise<void>;
}

export interface NeoApiNamespace {
  readonly api: NeoApi;
}
