import type { AnnotationSelectionParams } from '../toolkit/reader';
export type { PdfWindow, ReaderRuntime, ReaderViewRuntime } from '../toolkit/reader';

export const COLORS = {
  yellow: '#ffd400',
  red: '#ff6666',
  green: '#5fb236',
  blue: '#2ea8e5',
  purple: '#a28ae5',
} as const;

export type AnnotationColor = (typeof COLORS)[keyof typeof COLORS];
export type ReaderMode = 'normal' | 'visual';

export interface AnnotationRuntime {
  readonly id?: number;
  readonly key: string;
  libraryID?: number;
  readonly deleted?: boolean;
  annotationType?: string;
  annotationColor?: string;
  annotationText?: string;
  annotationComment?: string;
  annotationPosition?: string;
  annotationSortIndex?: string;
  annotationPageLabel?: string;
  readonly tags?: readonly { readonly tag: string }[];
  saveTx(): Promise<unknown>;
  eraseTx?(): Promise<unknown>;
}

export interface AnnotationDraft extends AnnotationRuntime {
  libraryID: number;
  parentID: number;
  annotationIsExternal: boolean;
}
export interface ItemRuntime extends AnnotationRuntime {
  readonly parentItemID?: number;
  readonly parentID?: number;
  readonly itemType?: string;
  getAnnotations?(): readonly AnnotationRuntime[];
  getField?(field: 'extra'): string;
  setField?(field: 'extra', value: string): void;
}

export interface Mark {
  readonly pageIndex: number | null;
  readonly ratio: number;
  readonly key: string | null;
  readonly ts: number;
}

export interface MarksPayload {
  readonly v: 1;
  readonly marks: Readonly<Record<string, Omit<Mark, 'ts'>>>;
}

export interface ReaderSessionState {
  selectionParams: AnnotationSelectionParams | null;
  indicator: HTMLElement | null;
  indicatorThemeCleanup: (() => void) | null;
}
