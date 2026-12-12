import type { CleanupFailure } from '../core/cleanup';
import { isDeadObject } from '../platform/cross-compartment';

export interface OverlayRoot {
  readonly root: HTMLElement;
  untheme?: () => void;
}

export function removeOverlayNode(node: HTMLElement): void {
  if (!isDeadObject(node)) node.remove();
}

/** Native append can finish after reentrant retirement has already removed the node. */
export function appendOverlayNode(
  parent: HTMLElement,
  node: HTMLElement,
  owns: () => boolean,
): boolean {
  if (!owns()) return false;
  let attached: boolean;
  try {
    parent.appendChild(node);
  } finally {
    attached = owns();
    if (!attached) removeOverlayNode(node);
  }
  return attached;
}

export function mountOverlayRoot(
  overlay: OverlayRoot,
  body: HTMLElement,
  host: { readonly themeRoot: (root: HTMLElement) => () => void },
  owns: () => boolean,
  current: () => boolean,
): boolean {
  if (!current() || !appendOverlayNode(body, overlay.root, owns) || !current()) return false;
  const untheme = host.themeRoot(overlay.root);
  // Record the release before rechecking the host, which may itself retire this root.
  if (owns()) overlay.untheme = untheme;
  else {
    untheme();
    return false;
  }
  return current();
}

export function removeOverlayRoot(overlay: OverlayRoot, failure: CleanupFailure): void {
  if (overlay.untheme) failure.run(overlay.untheme);
  failure.run(() => removeOverlayNode(overlay.root));
}

export interface OverlayViewport {
  readonly width: number;
  readonly height: number;
}

export function overlayViewport(window: Window, document: Document): OverlayViewport {
  return {
    width: window.innerWidth || document.documentElement.clientWidth,
    height: window.innerHeight || document.documentElement.clientHeight,
  };
}
