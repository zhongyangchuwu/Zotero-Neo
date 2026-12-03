export function nativeFocusedWindow(): Window | null | undefined {
  return Services.focus?.focusedWindow as unknown as Window | null | undefined;
}

/** Detect focus movement before the native key event is returned to Gecko. */
export function focusMovedSynchronously(window: Window, move: () => void): boolean {
  const focus = typeof Services === 'undefined' ? undefined : Services.focus;
  const elementBefore = window.document.activeElement;
  const windowBefore = focus?.focusedWindow;
  move();
  return window.document.activeElement !== elementBefore || focus?.focusedWindow !== windowBefore;
}
