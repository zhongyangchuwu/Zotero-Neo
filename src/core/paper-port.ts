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
type PinBox = readonly [number, number, number, number];

/** Only explicit source/mention jumps enter history, not PDF.js scroll notifications. */
export type PaperVisualJump = (
  pageIndex: number,
  label: string | undefined,
  rect: PinBox | undefined,
  show: () => void,
) => void;

/** One exact page or PDF-space region, optionally sourced from a detached PDF. */
export interface PaperJumpPin {
  readonly id: string;
  readonly title: string;
  readonly label?: string;
  readonly pageIndex: number;
  readonly rect?: PinBox;
  readonly detachedPage?: {
    readonly box: PinBox;
    readonly rotation: number;
    readonly userUnit?: number;
  };
}

/** A zero edge cancels the current request. Only cloned PNG bytes cross into the Reader. */
export type PaperPinRaster = (
  longEdge: number,
  receive?: (png: ArrayBuffer | null) => void,
) => void;

export interface PaperView {
  receive(id: number, status: 'chunk' | 'ok' | 'error', data: string): void;
  hasReference(page: number, x: number, y: number): boolean;
  pinLocation(pin: PaperJumpPin, current: () => boolean, raster?: PaperPinRaster): Promise<boolean>;
  destroy(): void;
}
export interface PaperWindow extends Window {
  NeoPaperWorkbench?: (
    docHash: string,
    title: string,
    dispatch: PaperDispatch,
    allowPointer: () => boolean,
    jump: PaperVisualJump,
  ) => PaperView;
}
