import type { Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import type { Logger } from '../../core/logging';
import type { ModuleScope } from '../../core/module-host';
import type { BindingSnapshot } from '../../core/binding-types';
import type { KeyGuideLanguage } from '../../core/key-guide';
import { PluginManagerPanel } from './panel';

interface ExtensionsModuleHost {
  readonly window: MainWindow;
  readonly logger: Logger;
  readonly bindings: () => BindingSnapshot;
  readonly themeRoot: (root: HTMLElement) => Cleanup;
  readonly language: () => KeyGuideLanguage;
}

export interface ExtensionsModule {
  readonly isOpen: boolean;
  open(): boolean;
  close(): void;
  handleKey(event: KeyboardEvent): void;
}

/** Owns one window's installed-extension UI and its asynchronous interaction lifetime. */
export function createExtensionsModule(
  scope: ModuleScope,
  ports: ExtensionsModuleHost,
): ExtensionsModule {
  const panel = new PluginManagerPanel({ ...ports, isCurrent: scope.isCurrent });
  scope.add(() => panel.close());
  return {
    get isOpen() {
      return panel.isOpen;
    },
    open: scope.guard(() => panel.open()),
    close: () => panel.close(),
    handleKey: (event) => panel.handleKey(event),
  };
}
