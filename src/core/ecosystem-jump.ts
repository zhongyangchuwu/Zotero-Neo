import type { NavigationResult } from './navigation';

export interface EcosystemJumpTarget {
  readonly libraryID: number;
  readonly itemID?: number;
  readonly attachmentKey?: string;
  readonly pageIndex?: number;
  readonly top?: number;
  readonly left?: number;
  /** A PDF box in page coordinates, used instead of top/left. */
  readonly rect?: readonly [number, number, number, number];
}

export interface EcosystemJumpRequest {
  readonly sourceWindow: Window;
  /** A namespaced caller ID, such as `neo.gallery`. */
  readonly source: string;
  readonly target: EcosystemJumpTarget;
  readonly openInNewTab?: boolean;
  readonly signal?: AbortSignal;
}

export interface EcosystemJumpPort {
  navigate(request: EcosystemJumpRequest): Promise<NavigationResult>;
}
