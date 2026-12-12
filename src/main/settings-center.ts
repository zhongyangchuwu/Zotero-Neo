import manifest from '../../manifest.json';
import type { BuiltinModuleRuntime } from '../core/module-runtime';
import type { MainWindow } from '../core/contracts';
import type { PreferenceStore } from '../core/preference-store';
import { LANGUAGE_PREFERENCE_KEY, type PreferencePresenceReader } from '../core/preferences';
import { ZoteroLogger } from '../platform/zotero-logger';
import { compositionOwnsKey } from '../input/composition';
import { asElement } from '../platform/dom';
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
import { MainPanelSlot, mountPanel, type PanelOpening } from '../ui/react/shells/main';
import type { NativeReactView } from '../platform/native-ui-contracts';
import type { InteractionAppearanceManager } from './interaction-appearance';
import { SettingsAdvanced } from './settings-advanced';
import { SettingsAppearance, type SettingsAppearanceState } from './settings-appearance';
import { SettingsInteraction } from './settings-interaction';
import { settingsLanguage, settingsText, type SettingsLanguage } from './settings-i18n';
import { SettingsKeybindings } from './settings-keybindings';
import { SETTINGS_RECORD_NEXT, SETTINGS_RECORDER_SCOPE } from './settings-keybindings-model';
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

// The native pickers and preferences are shared by all Main windows in the profile.
let transferOwner: HTMLElement | undefined;

interface Page {
  present(): SettingsPagePresentation;
  dispatch(command: SettingsPageCommand): void;
  dispose(): void;
}

interface Workspace extends PanelOpening {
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
  readonly #panels: MainPanelSlot<Workspace>;
  readonly #appearance: InteractionAppearanceManager;
  readonly #preferences: PreferenceStore & PreferencePresenceReader;
  readonly #modules: BuiltinModuleRuntime;
  readonly #logger = new ZoteroLogger();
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
    this.#panels = new MainPanelSlot({ window, themeRoot: (root) => theme.add(root) }, 'settings');
    this.#appearance = appearance;
    this.#preferences = preferences;
    this.#modules = modules;
  }

  get open(): boolean {
    return !!this.#panels.active;
  }
  get section(): SettingsSection {
    return this.#section;
  }
  contains(target: EventTarget | null): boolean {
    return !!target && !!this.#panels.active?.overlay.contains(target as Node);
  }
  #language(): SettingsLanguage {
    return settingsLanguage(this.#preferences, zoteroLocale());
  }

  #focus(workspace: Workspace): void {
    if (workspace.current())
      (workspace.view?.getElement(workspace.focusPart) ?? workspace.overlay).focus();
  }

  openWorkspace(focusTransfer = false): void {
    const focusPart = focusTransfer ? 'export-json' : 'heading';
    const existing = this.#panels.active;
    if (existing) {
      existing.focusPart = focusPart;
      this.#render(existing);
      this.#focus(existing);
      return;
    }
    this.#panels.open(
      (frame) => ({ ...frame, generation: 0, focusPart, composing: false, transferStatus: '' }),
      (workspace, panel) => {
        const { cleanup, current } = workspace;
        const listen = cleanup.addEventListener.bind(cleanup);
        listen(panel, 'compositionstart', () => {
          workspace.composing = true;
        });
        listen(panel, 'compositionend', () => {
          workspace.composing = false;
        });
        listen(panel, 'keydown', (event) => this.#keyDown(workspace, event as KeyboardEvent), true);
        // Let React/native defaults run, but not unrelated host commands.
        listen(panel, 'keydown', (event) => event.stopPropagation());
        cleanup.add(() => workspace.page?.controller?.dispose());
        cleanup.add(
          this.#preferences.observe(LANGUAGE_PREFERENCE_KEY, () => this.#render(workspace, true)),
        );
        this.#render(workspace);
        const model = this.#publish(workspace);
        if (!model) return;
        const zh = model.language === 'zh-CN';
        const view = mountPanel<SettingsReactModel, SettingsReactCommand>(workspace, {
          surface: 'settings',
          root: panel,
          model,
          dispatch: (command) => this.#dispatch(workspace, command),
          loadingText: zh ? '正在准备设置界面…' : 'Preparing Settings…',
          errorText: zh
            ? '无法打开设置界面。按 Escape 关闭。'
            : 'Could not load Settings. Press Escape to close.',
          onError: (error) => this.#logger.debug(`Settings renderer failed: ${String(error)}`),
        });
        if (!current()) return;
        workspace.view = view;
        panel.focus();
        void view.ready.then(
          () => this.#focus(workspace),
          () => undefined,
        );
      },
    );
  }

  close(): void {
    this.#panels.close();
  }

  #keyDown(workspace: Workspace, event: KeyboardEvent): void {
    const { overlay: panel, composing } = workspace;
    if (!workspace.current() || compositionOwnsKey(event, composing)) return;
    const { key } = event;
    if (key !== 'Tab' && key !== 'Escape') return;
    const target = asElement(event.target);
    const active = panel.ownerDocument.activeElement;
    // One literal keystroke belongs to the focused recorder, before modal navigation.
    if (target === active && target?.matches(`[${SETTINGS_RECORD_NEXT}]`)) return;
    if (key === 'Escape') {
      if (target?.closest(`[data-neo-ui-key-scope="${SETTINGS_RECORDER_SCOPE}"]`)) return;
      event.preventDefault();
      event.stopPropagation();
      if (workspace.current()) this.close();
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
      if (workspace.current()) ((event.shiftKey ? last : first) ?? panel).focus();
    }
  }

  #render(workspace: Workspace, replacePage = false): void {
    if (!workspace.current()) return;
    const language = this.#language();
    const previous = workspace.page;
    if (replacePage || !previous?.controller || previous.language !== language) {
      const section = this.#section;
      const slot: NonNullable<Workspace['page']> = { language };
      workspace.page = slot;
      ++workspace.generation;
      previous?.controller?.dispose();
      const ownsPage = () => workspace.page === slot && workspace.current();
      if (!ownsPage()) return;
      const controller = this.#pages[section](language, () => {
        if (slot.controller && ownsPage()) this.#render(workspace);
      });
      if (!ownsPage()) {
        controller.dispose();
        return;
      }
      slot.controller = controller;
      workspace.overlay.setAttribute('aria-label', settingsText(language, 'Zotero Neo Settings'));
    }
    if (workspace.view) this.#publish(workspace);
  }

  #publish(workspace: Workspace): SettingsReactModel | undefined {
    if (!workspace.current()) return;
    const page = workspace.page;
    if (!page?.controller) return;
    const { language } = page;
    const generation = ++workspace.generation;
    const model: SettingsReactModel = {
      generation,
      language,
      title: settingsText(language, 'Zotero Neo Settings'),
      closeLabel: settingsText(language, 'Close Neo Settings'),
      navigationLabel: settingsText(language, 'Settings sections'),
      helpLabel: language === 'zh-CN' ? '使用指南' : 'User guide',
      transfer: {
        exportLabel: t('settingsJSON.export', language),
        importLabel: t('settingsJSON.import', language),
        busy: transferOwner === workspace.overlay,
        status: workspace.transferStatus,
      },
      section: this.#section,
      sections: this.#sections.map((id) => ({ id, label: settingsText(language, id) })),
      page: page.controller.present(),
    };
    if (generation !== workspace.generation || !workspace.current()) return;
    workspace.view?.update(model);
    return model;
  }

  async #transferSettings(
    workspace: Workspace,
    type: 'export-json' | 'import-json',
  ): Promise<void> {
    const isCurrent = workspace.current;
    const text = (key: string) => t(`settingsJSON.${key}`, this.#language());
    if (transferOwner) {
      if (transferOwner !== workspace.overlay) {
        workspace.transferStatus = text('blocked');
        this.#publish(workspace);
      }
      return;
    }
    transferOwner = workspace.overlay;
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
    if (!workspace.current() || !command || command.generation !== workspace.generation) return;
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
