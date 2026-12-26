export type ByokSection = {
  body: HTMLElement;
  status: HTMLElement;
  footer: HTMLElement;
  signal: AbortSignal;
};

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function action(label: string, handler: () => void, primary = false) {
  const button = element('button', label, primary ? 'pvi-byok-primary' : undefined);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

export function status(section: ByokSection, text: string, error = false) {
  if (section.signal.aborted) return;
  section.status.textContent = text;
  if (error) section.status.dataset.error = 'true';
  else delete section.status.dataset.error;
}

export function createByokDialog(root: HTMLElement, signal: AbortSignal, singleUse = false) {
  const dialog = element('dialog', undefined, 'pvi-byok');
  let screen: AbortController | undefined;
  let destroyed = false;

  function close() {
    screen?.abort();
    screen = undefined;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    dialog.remove();
    if (singleUse) {
      destroyed = true;
      signal.removeEventListener('abort', destroy);
    }
  }

  function destroy() {
    destroyed = true;
    signal.removeEventListener('abort', destroy);
    close();
  }

  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open && screen) close();
  });
  dialog.addEventListener('keydown', (event) => event.stopPropagation());
  if (!signal.aborted) signal.addEventListener('abort', destroy, { once: true });

  function open(title: string, equation = false): ByokSection | undefined {
    if (destroyed || signal.aborted || !root.isConnected) return;
    screen?.abort();
    screen = new AbortController();
    dialog.toggleAttribute('data-equation-latex', equation);
    const heading = element('h2', title);
    heading.tabIndex = -1;
    dialog.setAttribute('aria-label', title);
    const header = element('header', undefined, 'pvi-byok-header');
    header.append(heading, action('Close', close));
    const body = element('div', undefined, 'pvi-byok-body');
    const message = element('p', undefined, 'pvi-byok-status');
    message.setAttribute('role', 'status');
    const footer = element('footer', undefined, 'pvi-byok-footer');
    dialog.replaceChildren(header, body, message, footer);
    if (!dialog.isConnected) root.append(dialog);
    if (!dialog.open) dialog.showModal();
    heading.focus();
    return { body, status: message, footer, signal: screen.signal };
  }

  return { open, close, destroy };
}
