/** Stable identity of a host Reader. The handle is the actual host object, never a wrapper. */
export interface ReaderRuntime {
  readonly itemID?: number;
  readonly tabID?: string;
  focus?(): void | Promise<void>;
}

/** Opaque native view identity; capabilities must resolve private state internally. */
export type ReaderViewRuntime = object;

export type PdfWindow = Window;

export type ReaderTimer = number | NodeJS.Timeout;

export interface ReaderLinkPosition {
  readonly pageIndex: number;
  readonly rects: readonly (readonly number[])[];
  readonly nextPageRects?: readonly (readonly number[])[];
}

export type ReaderLinkOverlay =
  | {
      readonly type: 'internal-link';
      readonly position: ReaderLinkPosition;
      readonly destinationPosition: ReaderLinkPosition;
    }
  | {
      readonly type: 'citation';
      readonly position: ReaderLinkPosition;
      readonly references: readonly { readonly position: ReaderLinkPosition }[];
    }
  | {
      readonly type: 'external-link';
      readonly position: ReaderLinkPosition;
      readonly url: string;
    };

/** Native Reader navigation entries; kind and numbering are not document metadata fields. */
export interface ReaderNativeOutlineEntry {
  readonly title: string;
  readonly items?: readonly ReaderNativeOutlineEntry[];
  /** Zotero 10.0.6 native Outline resolves PDF destinations to a position before publishing. */
  readonly location?: { readonly position: ReaderLinkPosition };
  readonly active?: boolean;
  readonly expanded?: boolean;
  readonly matched?: boolean;
  readonly childMatched?: boolean;
}

export interface Pointer {
  readonly textNode: Text;
  readonly offset: number;
}

export interface AnnotationSelectionParams {
  readonly annotation: {
    readonly id?: string;
    readonly tags?: readonly { readonly name: string }[];
    readonly text?: string;
    readonly sortIndex?: string;
    readonly pageLabel?: string;
    readonly position?: string | unknown;
  };
  readonly onAddAnnotation?: unknown;
}

export interface ReaderEventRuntime {
  readonly reader?: ReaderRuntime;
  readonly params?: AnnotationSelectionParams;
  readonly doc?: Document;
  readonly append?: (element: Element) => void;
}

export type ComputedAnnotationPosition =
  | {
      readonly position: string;
      readonly sortIndex: string;
      readonly pageLabel: string;
      readonly failure?: never;
    }
  | {
      readonly position: null;
      readonly sortIndex?: never;
      readonly pageLabel: string;
      readonly failure: 'unsupported-page-span' | 'invalid-geometry';
    };
