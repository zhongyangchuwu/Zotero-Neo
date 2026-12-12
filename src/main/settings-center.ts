import manifest from '../../manifest.json';
import type { BuiltinModuleRuntime } from '../core/module-runtime';
import type { MainWindow } from '../core/contracts';
import type { PreferenceStore } from '../core/preference-store';
import { LANGUAGE_PREFERENCE_KEY, type PreferencePresenceReader } from '../core/preferences';
import { CleanupFailure } from '../core/cleanup';
import { ZoteroLogger } from '../platform/zotero-logger';
import { isDeadObject } from '../platform/cross-compartment';
import { compositionOwnsKey } from '../input/composition';
import { asElement } from '../platform/dom';
import { mountNativeReactView } from '../platform/native-ui';
import { openSettingsHelp } from '../platform/settings-help';
import { zoteroLocale, zoteroVersion } from '../platform/zotero-app';
import {
  confirmSettingsImport,
  neoSettingsJSONPreferences,
  readSettingsJSONFile,
  writeSettingsJSONFile,
} from '../platform/settings-json-files';
import {
  exportSettingsJSON,
  prepareSettingsImport,
  SettingsJSONError,
} from '../settings-snapshots/json';
import { t } from '../i18n';
import type { ThemeManager } from '../ui/theme';
import { SETTINGS_BACKDROP_STYLE, SETTINGS_PANEL_STYLE } from '../ui/react/shells/main';
import type { NativeReactView } from '../platform/native-ui-contracts';
import type { InteractionAppearanceManager } from './interaction-appearance';
import { SettingsAdvanced } from './settings-advanced';
import { SettingsAppearance, type SettingsAppearanceState } from './settings-appearance';
import { SettingsInteraction } from './settings-interaction';
import { settingsLanguage, settingsText, type SettingsLanguage } from './settings-i18n';
import { SettingsKeybindings } from './settings-keybindings';
import { SettingsModules } from './settings-modules';
import { SettingsReader } from './settings-reader';
import type {
  SettingsPageCommand,
  SettingsPageKind,
  SettingsPagePresentation,
  SettingsReactCommand,
  SettingsReactModel,
  SettingsSection,
} from './settings-react-model';

const H = 'http://www.w3.org/1999/xhtml';
// The native pickers and preferences are shared by all Main windows in the profile.
let transferOwner: HTMLElement | undefined;

interface Page {
  present(): SettingsPagePresentation;
  dispatch(command: SettingsPageCommand): void;
  dispose(): void;
}

interface Workspace {
  readonly panel: HTMLElement;
  readonly previous: Element | null;
  readonly cleanups: Array<() => void>;
  view?: NativeReactView<SettingsReactModel>;
  page?: { readonly language: SettingsLanguage; controller?: Page };
  generation: number;
  focusPart: 'heading' | 'export-json';
  composing: boolean;
  transferStatus: string;
}

function bindPage<K extends SettingsPageKind>(
  kind: K,
  controller: {
    model(): SettingsPagePresentation<K>['model'];
    dispatch(command: SettingsPageCommand<K>['command']): void;
    dispose(): void;
  },
): Page {
  return {
    present: () => ({ kind, model: controller.model() }) as SettingsPagePresentation,
    dispatch(command) {
      if (command.type === kind)
        controller.dispatch(command.command as SettingsPageCommand<K>['command']);
    },
    dispose: () => controller.dispose(),
  };
}

// Gecko can return client rects for controls hidden inside a closed disclosure.
function insideClosedDetails(node: Element, panel: Element): boolean {
  let child = node;
  for (
    let parent = child.parentElement;
    parent && parent !== panel;
    parent = parent.parentElement
  ) {
    if (
      parent.localName === 'details' &&
      parent.getAttribute('open') === null &&
      child.localName !== 'summary'
    )
      return true;
    child = parent;
  }
  return false;
}

/** One Main-window-owned React Settings workspace; page policies remain headless controllers. */
export class SettingsCenter {
  readonly #window: MainWindow;
  readonly #theme: ThemeManager;
  readonly #appearance: InteractionAppearanceManager;
  readonly #preferences: PreferenceStore & PreferencePresenceReader;
  readonly #modules: BuiltinModuleRuntime;
  readonly #logger = new ZoteroLogger();
  #workspace: Workspace | undefined;
  #section: SettingsSection = 'Appearance';
  readonly #appearanceState: SettingsAppearanceState = {
    view: 'library',
    editingThemeId: null,
    paletteMode: 'light',
  };
  readonly #pages: Record<
    SettingsSection,
    (language: SettingsLanguage, changed: () => void) => Page
  > = {
    Appearance: (language, changed) =>
      bindPage(
        'appearance',
        new SettingsAppearance(
          this.#window,
          this.#preferences,
          this.#appearance,
          this.#appearanceState,
          language,
          changed,
        ),
      ),
    Interaction: (language, changed) =>
      bindPage('form', new SettingsInteraction(this.#window, this.#preferences, language, changed)),
    Reader: (language, changed) =>
      bindPage('form', new SettingsReader(this.#preferences, language, changed)),
    Keybindings: (language, changed) =>
      bindPage('keybindings', new SettingsKeybindings(this.#preferences, language, changed)),
    Modules: (language, changed) =>
      bindPage(
        'form',
        new SettingsModules(this.#window, this.#preferences, this.#modules, language, changed),
      ),
    Advanced: (language, changed) =>
      bindPage('form', new SettingsAdvanced(this.#window, this.#preferences, language, changed)),
  };
  readonly #sections = Object.keys(this.#pages) as SettingsSection[];

  constructor(
    window: MainWindow,
    theme: ThemeManager,
    appearance: InteractionAppearanceManager,
    preferences: PreferenceStore & PreferencePresenceReader,
    modules: BuiltinModuleRuntime,
  ) {
    this.#window = window;
    this.#theme = theme;
    this.#appearance = appearance;
    this.#preferences = preferences;
    this.#modules = modules;
  }

  get open(): boolean {
    return !!this.#workspace && this.#isCurrent(this.#workspace);
  }
  get section(): SettingsSection {
    return this.#section;
  }
  contains(target: EventTarget | null): boolean {
    return (
      !!target && !!this.#workspace && this.open && this.#workspace.panel.contains(target as Node)
    );
  }
  #language(): SettingsLanguage {
    return settingsLanguage(this.#preferences, zoteroLocale());
  }

  #isCurrent(workspace: Workspace): boolean {
    const { panel } = workspace;
    return (
      this.#workspace === workspace &&
      !isDeadObject(this.#window) &&
      !this.#window.closed &&
      !isDeadObject(panel) &&
      panel.isConnected &&
      this.#window.document === panel.ownerDocument
    );
  }

  #focus(workspace: Workspace): void {
    if (this.#isCurrent(workspace))
      (workspace.view?.getElement(workspace.focusPart) ?? workspace.panel).focus();
  }

  openWorkspace(focusTransfer = false): void {
    const focusPart = focusTransfer ? 'export-json' : 'heading';
    const existing = this.#workspace;
    if (existing && this.#isCurrent(existing)) {
      existing.focusPart = focusPart;
      this.#render(existing);
      this.#focus(existing);
      return;
    }
    if (existing) this.close();
    if (this.#workspace || isDeadObject(this.#window) || this.#window.closed) return;
    const doc = this.#window.document;
    const backdrop = doc.createElementNS(H, 'div');
    backdrop.id = 'zotero-neo-settings-backdrop';
    backdrop.style.cssText = SETTINGS_BACKDROP_STYLE;
    const panel = doc.createElementNS(H, 'aside');
    panel.id = 'zotero-neo-settings-center';
    panel.className = 'neo-appearance neo-settings';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.tabIndex = -1;
    panel.style.cssText = SETTINGS_PANEL_STYLE;
    const workspace: Workspace = {
      panel,
      previous: doc.activeElement,
      cleanups: [() => backdrop.remove(), () => panel.remove()],
      generation: 0,
      focusPart,
      composing: false,
      transferStatus: '',
    };
    this.#workspace = workspace;
    const isCurrent = () => this.#isCurrent(workspace);
    const own = (cleanup: () => void): void => {
      if (this.#workspace === workspace) workspace.cleanups.push(cleanup);
      else cleanup();
    };
    const listen = (
      target: EventTarget,
      type: string,
      listener: EventListener,
      capture = false,
    ) => {
      target.addEventListener(type, listener, capture);
      own(() => target.removeEventListener(type, listener, capture));
    };
    try {
      listen(backdrop, 'click', (event) => {
        if (event.target === backdrop && isCurrent()) this.close();
      });
      listen(panel, 'compositionstart', () => {
        workspace.composing = true;
      });
      listen(panel, 'compositionend', () => {
        workspace.composing = false;
      });
      listen(panel, 'keydown', (event) => this.#keyDown(workspace, event as KeyboardEvent), true);
      // Let React/native defaults run, but not unrelated host commands.
      listen(panel, 'keydown', (event) => event.stopPropagation());
      (doc.body ?? doc.documentElement).append(backdrop, panel);
      if (!isCurrent()) return;
      own(this.#theme.add(backdrop));
      if (!isCurrent()) return;
      own(this.#theme.add(panel));
      if (!isCurrent()) return;
      own(this.#preferences.observe(LANGUAGE_PREFERENCE_KEY, () => this.#render(workspace, true)));
      this.#render(workspace);
      const model = this.#model(workspace);
      if (!model) return;
      const zh = model.language === 'zh-CN';
      const view = mountNativeReactView<SettingsReactModel, SettingsReactCommand>({
        surface: 'settings',
        root: panel,
        model,
        dispatch: (command) => this.#dispatch(workspace, command),
        isCurrent,
        loadingText: zh ? '正在准备设置界面…' : 'Preparing Settings…',
        errorText: zh
          ? '无法打开设置界面。按 Escape 关闭。'
          : 'Could not load Settings. Press Escape to close.',
        onError: (error) => this.#logger.debug(`Settings renderer failed: ${String(error)}`),
      });
      if (!isCurrent()) {
        view.dispose();
        return;
      }
      workspace.view = view;
      panel.focus();
      void view.ready.then(
        () => this.#focus(workspace),
        () => undefined,
      );
    } catch (error) {
      const failure = new CleanupFailure();
      failure.record(error);
      if (this.#workspace === workspace) failure.run(() => this.close());
      failure.rethrow();
    } finally {
      if (this.#workspace === workspace && !isCurrent()) this.close();
    }
  }

  close(): void {
    const workspace = this.#workspace;
    if (!workspace) return;
    const { panel, previous, page, view, cleanups } = workspace;
    const restore = this.#isCurrent(workspace) && panel.contains(panel.ownerDocument.activeElement);
    this.#workspace = undefined;
    workspace.page = undefined;
    workspace.view = undefined;
    const failure = new CleanupFailure();
    failure.run(() => page?.controller?.dispose());
    failure.run(() => view?.dispose());
    while (cleanups.length) failure.run(cleanups.pop()!);
    if (restore && !this.#workspace && previous && !isDeadObject(previous)) {
      try {
        if (previous.isConnected && this.#window.document === previous.ownerDocument)
          (previous as HTMLElement).focus();
      } catch {
        /* A native focus target may retire with its document. */
      }
    }
    failure.rethrow();
  }

  #keyDown(workspace: Workspace, event: KeyboardEvent): void {
    const { panel, composing } = workspace;
    if (!this.#isCurrent(workspace) || compositionOwnsKey(event, composing)) return;
    const { key } = event;
    if (key !== 'Tab' && key !== 'Escape') return;
    const target = asElement(event.target);
    const active = panel.ownerDocument.activeElement;
    // One literal keystroke belongs to the focused recorder, before modal navigation.
    if (target === active && target?.matches('[data-neo-ui-record-next]')) return;
    if (key === 'Escape') {
      if (target?.closest('[data-neo-ui-key-scope="recorder"]')) return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    let first: HTMLElement | undefined;
    let last: HTMLElement | undefined;
    let activeIsFocusable = false;
    const controls = panel.querySelectorAll<HTMLElement>(
      'button,input,select,textarea,summary,a[href],[tabindex],[contenteditable="true"]',
    );
    for (let i = 0; i < controls.length; i++) {
      const node = controls[i];
      if (
        node.tabIndex >= 0 &&
        !(node as HTMLButtonElement).disabled &&
        node.getClientRects().length > 0 &&
        !insideClosedDetails(node, panel) &&
        this.#window.getComputedStyle(node)?.visibility !== 'hidden'
      ) {
        first ??= node;
        last = node;
        activeIsFocusable ||= node === active;
      }
    }
    if (!activeIsFocusable || active === (event.shiftKey ? first : last)) {
      event.preventDefault();
      ((event.shiftKey ? last : first) ?? panel).focus();
    }
  }

  #render(workspace: Workspace, replacePage = false): void {
    if (!this.#isCurrent(workspace)) return;
    const language = this.#language();
    const previous = workspace.page;
    if (replacePage || !previous?.controller || previous.language !== language) {
      const section = this.#section;
      const slot: NonNullable<Workspace['page']> = { language };
      workspace.page = slot;
      ++workspace.generation;
      previous?.controller?.dispose();
      const ownsPage = () => workspace.page === slot && this.#isCurrent(workspace);
      if (!ownsPage()) return;
      const controller = this.#pages[section](language, () => {
        if (slot.controller && ownsPage()) this.#render(workspace);
      });
      if (!ownsPage()) {
        controller.dispose();
        return;
      }
      slot.controller = controller;
      workspace.panel.setAttribute('aria-label', settingsText(language, 'Zotero Neo Settings'));
    }
    this.#publish(workspace);
  }

  #model(workspace: Workspace): SettingsReactModel | undefined {
    if (!this.#isCurrent(workspace)) return;
    const page = workspace.page;
    if (!page?.controller) return;
    const { language } = page;
    return {
      generation: ++workspace.generation,
      language,
      title: settingsText(language, 'Zotero Neo Settings'),
      closeLabel: settingsText(language, 'Close Neo Settings'),
      navigationLabel: settingsText(language, 'Settings sections'),
      helpLabel: language === 'zh-CN' ? '使用指南' : 'User guide',
      transfer: {
        exportLabel: t('settingsJSON.export', language),
        importLabel: t('settingsJSON.import', language),
        busy: transferOwner === workspace.panel,
        status: workspace.transferStatus,
      },
      section: this.#section,
      sections: this.#sections.map((id) => ({ id, label: settingsText(language, id) })),
      page: page.controller.present(),
    };
  }

  #publish(workspace: Workspace): void {
    const view = workspace.view;
    if (!view) return;
    const model = this.#model(workspace);
    if (model?.generation === workspace.generation && this.#workspace === workspace)
      view.update(model);
  }

  async #transferSettings(
    workspace: Workspace,
    type: 'export-json' | 'import-json',
  ): Promise<void> {
    const isCurrent = () => this.#isCurrent(workspace);
    const text = (key: string) => t(`settingsJSON.${key}`, this.#language());
    if (transferOwner) {
      if (transferOwner !== workspace.panel) {
        workspace.transferStatus = text('blocked');
        this.#publish(workspace);
      }
      return;
    }
    transferOwner = workspace.panel;
    let status = 'cancelled';
    let count = 0;
    try {
      workspace.transferStatus = text('busy');
      this.#publish(workspace);
      if (!isCurrent()) return;
      if (type === 'export-json') {
        const json = exportSettingsJSON(
          { neo: manifest.version, zotero: zoteroVersion() },
          neoSettingsJSONPreferences,
        );
        if (await writeSettingsJSONFile(this.#window, json, isCurrent)) status = 'exported';
        return;
      }
      const json = await readSettingsJSONFile(this.#window, isCurrent);
      if (json === null || !isCurrent()) return;
      const prepared = prepareSettingsImport(json);
      const confirmed = confirmSettingsImport(
        this.#window,
        text('import'),
        text('confirm')
          .replace('{count}', String(prepared.count))
          .replace('{ignored}', String(prepared.ignored)),
      );
      if (!confirmed || !isCurrent()) return;
      const { applied, failedKey } = prepared.apply(neoSettingsJSONPreferences);
      count = applied;
      status = failedKey === undefined ? 'imported' : 'partial';
    } catch (error) {
      status =
        error instanceof SettingsJSONError
          ? error.code
          : type === 'import-json'
            ? 'importFailed'
            : 'exportFailed';
    } finally {
      transferOwner = undefined;
      if (isCurrent()) {
        workspace.transferStatus = text(status).replace('{count}', String(count));
        this.#render(workspace);
      }
    }
  }

  #dispatch(workspace: Workspace, command: SettingsReactCommand): void {
    if (!this.#isCurrent(workspace) || !command || command.generation !== workspace.generation)
      return;
    switch (command.type) {
      case 'help':
        openSettingsHelp();
        return;
      case 'import-json':
      case 'export-json':
        void this.#transferSettings(workspace, command.type);
        return;
      case 'close':
        this.close();
        return;
      case 'section':
        if (this.#sections.includes(command.section)) {
          const changed = this.#section !== command.section;
          this.#section = command.section;
          this.#render(workspace, changed);
        }
        return;
      default:
        workspace.page?.controller?.dispatch(command);
    }
  }
}
