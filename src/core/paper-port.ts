// Version of a single analysis, independent of the profile container and PDF index.
export const PAPER_ANALYSIS_VERSION = 2;

export const QUICK_ENGINE_VERSION = 'quick-1';
export type PaperDetectionMode = 'quick' | 'precise';

export interface PaperProgress {
  readonly phase: 'queued' | 'loading' | 'indexing';
  readonly page: number;
  readonly totalPages: number;
  readonly partialItems: unknown[];
}

/** Only primitives cross the Reader boundary. Requests are scoped to one loaded document. */
export type PaperOperation =
  | 'read'
  | 'write'
  | 'preference'
  | 'configure'
  | 'export'
  | 'output'
  | 'copy'
  | 'model-status'
  | 'model-preferences'
  | 'detect'
  | 'stream'
  | 'cancel';
export type PaperDispatch = (
  id: number,
  operation: PaperOperation,
  key: string,
  data: string,
) => void;
export interface PaperView {
  receive(id: number, status: 'chunk' | 'ok' | 'error', data: string): void;
  hasReference(page: number, x: number, y: number): boolean;
  destroy(): void;
}
export interface PaperWindow extends Window {
  NeoPaperWorkbench?: (
    docHash: string,
    title: string,
    dispatch: PaperDispatch,
    allowPointer: () => boolean,
  ) => PaperView;
}
