import { el as node } from './view.ts';

const chinese = navigator.language.toLowerCase().startsWith('zh');

export function text(en: string, zh: string): string {
  return chinese ? zh : en;
}

export function button(
  caption: string,
  action: string,
  onClick?: (event: MouseEvent) => void,
  label?: string,
) {
  const element = node('button', '', caption);
  element.type = onClick ? 'button' : 'submit';
  element.dataset.action = action;
  if (label) {
    element.setAttribute('aria-label', label);
    element.title = label;
  }
  if (onClick) element.addEventListener('click', onClick);
  return element;
}

export function field(caption: string, control: HTMLElement) {
  const label = node('label', 'comparison-field');
  label.append(node('span', '', caption), control);
  return label;
}

export function dialogs(restoreFocus: () => void) {
  let closeActive: ((restore?: boolean) => void) | undefined;

  function create(kind: string, title: string, anchor: HTMLElement, onClose?: () => void) {
    closeActive?.(false);
    const dialog = node('dialog', 'neo-comparison-dialog');
    dialog.dataset.dialog = kind;
    const heading = node('h2', '', title);
    heading.id = 'neo-comparison-dialog-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    const form = node('form');
    const body = node('div', 'comparison-dialog-body');
    const error = node('p', 'comparison-dialog-error');
    error.setAttribute('role', 'alert');
    const footer = node('footer', 'comparison-dialog-actions');
    const cancel = button(text('Cancel', '取消'), 'cancel', () => close());
    footer.append(cancel);
    form.append(body, error, footer);
    dialog.append(heading, form);

    function close(restore = true) {
      if (closeActive !== close) return;
      closeActive = undefined;
      onClose?.();
      dialog.close();
      dialog.remove();
      if (restore) {
        if (anchor.isConnected) anchor.focus();
        else restoreFocus();
      }
    }

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      close();
    });
    dialog.addEventListener('close', () => close());

    function open(focus?: HTMLElement) {
      const root = document.getElementById('neo-visual-library') ?? document.body;
      root.append(dialog);
      closeActive = close;
      dialog.showModal();
      focus?.focus();
    }

    return { form, body, error, footer, cancel, open, close };
  }

  return {
    create,
    close() {
      closeActive?.(false);
    },
  };
}
