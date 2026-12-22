import type { CleanupScope } from '../core/cleanup';

export function cloneInto<T extends object>(value: T, targetWindow: Window): T {
  return Components.utils.cloneInto(value, targetWindow) as T;
}

/** Canonicalizes native objects whose chrome wrappers differ across callback/getter boundaries. */
export function nativeObjectIdentity<T extends object>(value: T): T {
  return Components.utils.waiveXrays(value) as T;
}

/** Detects chrome wrappers invalidated when their content iframe is destroyed. */
export function isDeadObject(value: object): boolean {
  return (typeof Components !== 'undefined' && Components.utils?.isDeadWrapper?.(value)) || false;
}

/** A host may destroy the content browser before its close event reaches Neo. */
export function listenToNativeEvent(
  scope: CleanupScope,
  target: EventTarget,
  type: string,
  listener: EventListener,
  options?: boolean | AddEventListenerOptions,
): void {
  if (scope.disposed || isDeadObject(target)) return;
  const remove = (): void => {
    if (!isDeadObject(target)) target.removeEventListener(type, listener, options);
  };
  try {
    target.addEventListener(type, listener, options);
  } catch (error) {
    try {
      remove();
    } catch {}
    throw error;
  }
  scope.add(remove);
}

/** A chrome key target and a Reader getter can wrap the same native DOM node differently. */
export function sameNativeNode(left: Node, right: Node | null): boolean {
  return left === right || (!!right && nativeObjectIdentity(left) === nativeObjectIdentity(right));
}

/** Forwarded keys may lack a DOM source. A known source must belong to this exact document. */
export function acceptsDocumentKey(event: KeyboardEvent, document: Document): boolean {
  const target = event.target as Node | null;
  if (!target) return true;
  if (isDeadObject(target)) return false;
  const source = target.nodeType === 9 ? target : target.ownerDocument;
  return !source || sameNativeNode(document, source);
}

/** Clones an adapter-owned callback object into the native caller's realm. */
export function cloneIntoWithFunctions<T extends object>(value: T, targetWindow: Window): T {
  return Components.utils.cloneInto(value, targetWindow, { cloneFunctions: true }) as T;
}
