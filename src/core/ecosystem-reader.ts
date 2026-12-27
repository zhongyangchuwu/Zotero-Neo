/** Stable identity only: the host retains ownership of the native Reader. */
interface ReaderIdentity {
  readonly itemID?: number;
  readonly tabID?: string;
}

export interface ReaderSidebarSectionDefinition {
  readonly id: string;
  readonly title: string;
  readonly mount: (context: {
    readonly reader: ReaderIdentity;
    readonly window: Window;
    readonly root: HTMLElement;
  }) => void | (() => void);
}

export interface ReaderOverlayOwnerDefinition {
  readonly id: string;
  readonly priority: number;
  readonly owns: (context: {
    readonly reader: ReaderIdentity;
    readonly window: Window;
    readonly pageIndex: number;
    readonly x: number;
    readonly y: number;
  }) => boolean;
}
