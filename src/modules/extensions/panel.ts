import { CleanupFailure, type Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import { ACTION_LABELS } from '../../input/action-labels';
import { isContextAction, unhandledAction, type ActionId } from '../../core/actions';
import type { BindingSnapshot } from '../../core/binding-types';
import type { KeyGuideLanguage } from '../../core/key-guide';
import { LocalBindingRuntime } from '../../input/local-binding-runtime';
import { nativeTokenReservation, shortcutsForAction } from '../../input/shortcut-catalog';
import { keyString } from '../../input/keys';
import { compositionOwnsKey, isCommittedInput } from '../../input/composition';
import { asElement, isEditableElement } from '../../platform/dom';
import { createExtensionAbortController } from '../../platform/extension-sources';
import { mountNativeReactView } from '../../platform/native-ui';
import type { NativeReactView } from '../../platform/native-ui-contracts';
import type { ExtensionsReactCommand, ExtensionsReactModel } from './react-model';
import { CENTERED_MONOSPACE_OVERLAY_STYLE } from '../../ui/react/shells/main';
import { fuzzyMatchScore } from '../../ui/fuzzy';
import {
  ExtensionSourceWriteError,
  extensionErrorText,
  installExtension,
  uninstallExtension,
  updateExtension,
  type ExtensionTransport,
} from './operations';
import { CURATED_EXTENSIONS, resolveCuratedExtension, resolveExtensionCandidates } from './sources';
import {
  installedPlugins,
  openPluginInfoURL,
  openPluginPreferences,
  setPluginEnabled,
  uninstallPlugin,
  ZOTERO_NEO_PLUGIN_ID,
  type InstalledPlugin,
} from './host';
import type {
  ExtensionPanelInline,
  ExtensionPanelOperation,
  PluginManagerRuntime,
} from './runtime';

const H = 'http://www.w3.org/1999/xhtml';
const CURATED_OPTIONS = ([0, 1] as const).map((language) =>
  CURATED_EXTENSIONS.map((entry) => ({
    label: entry.label,
    description: entry.description[language],
  })),
);

type PluginContext = 'plugins-input' | 'plugins-list';
type InfoLink = Extract<ExtensionsReactCommand, { type: 'link' }>['kind'];
const INFO_URL = {
  homepage: 'homepageURL',
  repository: 'repositoryURL',
  readme: 'readmeURL',
  'git-log': 'gitLogURL',
} as const satisfies Record<InfoLink, keyof InstalledPlugin>;

interface PluginManagerPanelHost {
  readonly window: MainWindow;
  readonly state: PluginManagerRuntime;
  readonly logger: Logger;
  readonly bindings: () => BindingSnapshot;
  readonly themeRoot: (root: HTMLElement) => Cleanup;
  readonly isCurrent: () => boolean;
  readonly language: () => KeyGuideLanguage;
}

export function filterInstalledPlugins(
  plugins: readonly InstalledPlugin[],
  query: string,
): InstalledPlugin[] {
  const needle = query.trim();
  if (!needle) return [...plugins];
  const matches: { plugin: InstalledPlugin; score: number }[] = [];
  for (const plugin of plugins) {
    const search =
      `${plugin.name} ${plugin.id} ${plugin.version} ${plugin.description}`.toLowerCase();
    const score = fuzzyMatchScore(search, needle);
    if (score !== null) matches.push({ plugin, score });
  }
  return matches.sort((left, right) => right.score - left.score).map(({ plugin }) => plugin);
}

export class PluginManagerPanel {
  readonly #host: PluginManagerPanelHost;
  #view: NativeReactView<ExtensionsReactModel> | null = null;

  constructor(host: PluginManagerPanelHost) {
    this.#host = host;
  }

  open(): void {
    if (!this.#host.isCurrent()) return;
    const state = this.#host.state;
    if (state.open) {
      const overlay = state.overlay;
      if (this.isOpenView(overlay)) {
        (state.sourceInput ?? overlay)?.focus();
        return;
      }
      this.close();
      if (!this.#host.isCurrent() || state.open) return;
    }
    const window = this.#host.window;
    let pendingOverlay: HTMLElement | null = null;
    try {
      const doc = window.document;
      const create = (tag: string): HTMLElement => doc.createElementNS(H, tag);
      const overlay = create('div');
      pendingOverlay = overlay;
      overlay.id = 'zv-plugin-manager';
      overlay.className = 'neo-appearance neo-extensions';
      overlay.tabIndex = -1;
      overlay.style.cssText = CENTERED_MONOSPACE_OVERLAY_STYLE;

      const root = create('div');
      overlay.append(root);
      (doc.body ?? doc.documentElement).append(overlay);

      state.open = true;
      state.loading = true;
      state.overlay = overlay;
      state.previousElement = doc.activeElement;
      const themeCleanup = this.#host.themeRoot(overlay);
      if (state.overlay !== overlay) {
        const failure = new CleanupFailure();
        failure.run(themeCleanup);
        failure.run(() => overlay.remove());
        failure.rethrow();
        return;
      }
      state.themeCleanup = themeCleanup;
      if (!this.#host.isCurrent()) {
        this.close();
        return;
      }
      const current = (): boolean => this.isOpenView(overlay);
      state.localBindings = new LocalBindingRuntime({
        bindings: this.#host.bindings,
        execute: (action) => current() && this.dispatch(action),
        schedule: (callback, delay) => window.setTimeout(callback, delay),
        clearTimer: (timer) => window.clearTimeout(timer),
      });
      const deactivate = (): void => {
        if (current()) state.localBindings?.deactivate();
      };
      const onComposition = (event: Event, active: boolean): void => {
        if (!current()) return;
        const composition = this.compositionFor(event.target);
        if (!composition) return;
        composition.active = active;
        if (active) deactivate();
      };
      const start = (event: Event): void => onComposition(event, true);
      const end = (event: Event): void => onComposition(event, false);
      const onInput = (event: Event): void => {
        if (
          !current() ||
          !state.input ||
          event.target !== state.input ||
          !isCommittedInput(event, state.composition.active)
        )
          return;
        state.query = state.input.value;
        state.selected = 0;
        this.filter();
        this.render();
        this.revealSelection(overlay);
      };
      const onFocus = (event: Event): void => {
        if (!current()) return;
        deactivate();
        // Gecko can dispatch focus before updating activeElement.
        this.render(event.target === state.input ? 'plugins-input' : 'plugins-list');
      };
      const onFocusOut = (event: Event): void => {
        if (!current()) return;
        deactivate();
        if (event.target === state.input) this.render('plugins-list');
      };
      const listeners: readonly (readonly [string, EventListener, boolean?])[] = [
        ['compositionstart', start],
        ['compositionend', end],
        ['input', onInput],
        ['focus', onFocus, true],
        ['focusout', onFocusOut],
        [
          'mousedown',
          (event) => {
            if (current() && event.target === overlay) this.close();
          },
        ],
      ];
      state.inputCleanup = () => {
        const failure = new CleanupFailure();
        for (const [type, callback, capture] of listeners)
          failure.run(() => overlay.removeEventListener(type, callback, capture));
        failure.rethrow();
      };
      for (const [type, callback, capture] of listeners)
        overlay.addEventListener(type, callback, capture);
      const view = mountNativeReactView<ExtensionsReactModel, ExtensionsReactCommand>({
        surface: 'extensions',
        root,
        model: this.model(),
        dispatch: (command) => {
          if (current()) this.dispatch(command);
        },
        isCurrent: current,
        loadingText: this.text('Preparing Plugin Manager…', '正在打开扩展管理器…'),
        errorText: this.text(
          'Could not load Plugin Manager. Press Escape to close.',
          '无法加载扩展管理器，按 Esc 关闭。',
        ),
        onError: (error) =>
          reportDiagnosticError(this.#host.logger, 'Plugin manager renderer failed', error),
      });
      if (!current()) {
        view.dispose();
        return;
      }
      this.#view = view;
      void view.ready.then(
        () => {
          if (!current()) return;
          state.input = view.getElement('input') as HTMLInputElement | null;
          state.list = view.getElement('list');
          state.details = view.getElement('details');
          state.count = view.getElement('count');
          state.footer = view.getElement('footer');
          this.syncSourceInput();
          this.revealSelection(overlay);
          if (current()) state.sourceInput?.focus();
        },
        () => undefined,
      );

      overlay.focus();
      if (current()) void this.refresh();
    } catch (error) {
      const failure = new CleanupFailure();
      if (state.overlay === pendingOverlay) failure.run(() => this.close());
      failure.run(() => pendingOverlay?.remove());
      try {
        failure.rethrow();
      } catch (cleanupError) {
        reportDiagnosticError(
          this.#host.logger,
          'Plugin manager open cleanup failed',
          cleanupError,
        );
      }
      reportDiagnosticError(this.#host.logger, 'Plugin manager open failed', error);
      throw error;
    }
  }

  /** Retires the old interaction before releasing resources that may re-enter the module. */
  close(): void {
    const state = this.#host.state;
    if (!state.open) return;
    const generation = ++state.generation;
    const { operation, localBindings, inputCleanup, themeCleanup, overlay, previousElement } =
      state;
    const view = this.#view;
    this.#view = null;
    state.open = false;
    state.operation = null;
    state.inline = null;
    state.localBindings = null;
    state.inputCleanup = null;
    state.themeCleanup = null;
    state.previousElement = null;
    state.loading = false;
    state.plugins = [];
    state.filtered = [];
    state.selected = 0;
    state.query = '';
    state.notice = '';
    state.report = [];
    state.error = '';
    state.overlay = null;
    state.list = null;
    state.details = null;
    state.count = null;
    state.input = null;
    state.sourceInput = null;
    state.footer = null;
    state.composition.active = false;
    state.sourceComposition.active = false;
    const failure = new CleanupFailure();
    failure.run(() => this.abortOperation(operation));
    failure.run(() => localBindings?.deactivate());
    failure.run(() => inputCleanup?.());
    failure.run(() => view?.dispose());
    failure.run(() => themeCleanup?.());
    failure.run(() => overlay?.remove());
    try {
      if (
        this.#host.isCurrent() &&
        state.generation === generation &&
        !state.open &&
        overlay?.ownerDocument === this.#host.window.document &&
        previousElement?.isConnected
      )
        (previousElement as HTMLElement).focus();
    } catch {}
    try {
      failure.rethrow();
    } catch (error) {
      reportDiagnosticError(this.#host.logger, 'Plugin manager cleanup failed', error);
      throw error;
    }
  }

  handleKey(event: KeyboardEvent): void {
    const state = this.#host.state;
    const overlay = state.overlay;
    if (!this.isOpenView(overlay)) return;
    let target = asElement(event.target);
    let control: Element | null = null;
    for (; target && target !== overlay; target = target.parentElement) {
      if (
        !control &&
        (target.localName === 'button' ||
          target.localName === 'summary' ||
          isEditableElement(target))
      )
        control = target;
    }
    const { localBindings, input, inline } = state;
    if (!target) return localBindings?.deactivate();
    if (
      compositionOwnsKey(event, this.compositionFor(control)?.active ?? false) ||
      event.getModifierState?.('AltGraph')
    ) {
      localBindings?.deactivate();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' && event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (inline) {
      this.handleInlineKey(event, control, inline);
      return;
    }
    if (
      this.canStop() &&
      event.key === 'Escape' &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (!control || control !== input)
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.dispatch({ type: 'stop' });
      return;
    }
    const context = control && control === input ? 'plugins-input' : 'plugins-list';
    const key = keyString(event);
    if ((control && control !== input) || (key && nativeTokenReservation(context, key))) {
      localBindings?.deactivate();
    } else {
      if (localBindings?.handle(event, context, key)) {
        event.preventDefault();
        event.stopImmediatePropagation?.();
      } else if (this.isOpenView(overlay)) {
        this.render(context);
      }
    }
    event.stopPropagation();
  }

  private compositionFor(target: EventTarget | null) {
    const state = this.#host.state;
    if (!target) return;
    if (target === state.input) return state.composition;
    if (target === state.sourceInput) return state.sourceComposition;
  }

  private dispatch(intent: ExtensionsReactCommand | ActionId): boolean {
    const state = this.#host.state;
    const overlay = state.overlay;
    if (!this.isOpenView(overlay)) return false;
    if (typeof intent !== 'string') {
      switch (intent.type) {
        case 'stop':
          this.stopOperation();
          return true;
        case 'inline-submit':
          this.submitInline();
          return true;
        case 'choose':
        case 'curated':
          this.submitInline(intent.type, intent.index);
          return true;
        case 'inline-dismiss':
          this.dismissInline();
          return true;
        case 'select':
          if (
            state.inline ||
            !Number.isInteger(intent.index) ||
            intent.index < 0 ||
            intent.index >= state.filtered.length
          )
            return false;
          state.localBindings?.deactivate();
          this.select(intent.index);
          if (this.isOpenView(overlay) && !state.inline) state.list?.focus();
          return true;
        case 'link':
          this.openPluginResource(intent.kind, false);
          return true;
      }
    }
    const action = typeof intent === 'string' ? intent : intent.action;
    if (
      state.inline ||
      (!isContextAction('plugins-list', action) && !isContextAction('plugins-input', action))
    )
      return false;
    switch (action) {
      case 'uiFocusList':
        state.overlay?.focus();
        break;
      case 'uiCancel':
        this.close();
        break;
      case 'uiSearch': {
        const { input, overlay } = state;
        input?.focus();
        if (this.isOpenView(overlay) && state.input === input) input?.select();
        break;
      }
      case 'uiNext':
        this.move(1);
        break;
      case 'uiPrevious':
        this.move(-1);
        break;
      case 'uiFirst':
        this.select(0);
        break;
      case 'uiLast':
        this.select(Math.max(0, state.filtered.length - 1));
        break;
      case 'uiPageDown':
        this.move(8);
        break;
      case 'uiPageUp':
        this.move(-8);
        break;
      case 'pluginsRefresh':
        void this.refresh();
        break;
      case 'pluginsInstall':
        this.openInline('source');
        break;
      case 'pluginsUpdate':
        void this.updateSelectedPlugin();
        break;
      case 'pluginsUpdateAll':
        void this.updateAllPlugins();
        break;
      case 'pluginsUninstall':
        this.openInline('uninstall');
        break;
      case 'pluginsEnable':
        void this.setEnabled(true);
        break;
      case 'pluginsDisable':
        void this.setEnabled(false);
        break;
      case 'pluginsPreferences':
        this.openPluginResource('settings');
        break;
      case 'pluginsHomepage':
        this.openPluginResource('homepage');
        break;
      case 'pluginsReadme':
        this.openPluginResource('readme');
        break;
      case 'pluginsGitLog':
        this.openPluginResource('git-log');
        break;
      default:
        return unhandledAction(action);
    }
    return true;
  }

  async refresh(): Promise<void> {
    const state = this.#host.state;
    const overlay = state.overlay;
    if (!this.isOpenView(overlay)) return;
    const generation = ++state.generation;
    const current = (): boolean => this.isOpenView(overlay) && state.generation === generation;
    state.loading = true;
    state.error = '';
    this.render();
    if (!current()) return;
    try {
      const plugins = await installedPlugins();
      if (!current()) return;
      const selectedID = state.filtered[state.selected]?.id;
      state.plugins = plugins;
      this.filter();
      const selectedIndex = selectedID
        ? state.filtered.findIndex((plugin) => plugin.id === selectedID)
        : -1;
      state.selected =
        selectedIndex >= 0
          ? selectedIndex
          : Math.min(state.selected, Math.max(0, state.filtered.length - 1));
    } catch (error) {
      if (current()) {
        state.error = this.text('Unable to load plugins.', '无法加载已安装的扩展。');
        reportDiagnosticError(this.#host.logger, 'Plugin manager load failed', error);
      }
    } finally {
      if (current()) {
        state.loading = false;
        this.render();
        this.revealSelection(overlay);
      }
    }
  }

  private handleInlineKey(
    event: KeyboardEvent,
    control: Element | null,
    inline: ExtensionPanelInline,
  ): void {
    const state = this.#host.state;
    state.localBindings?.deactivate();
    event.stopPropagation();
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.dispatch({ type: 'inline-dismiss' });
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      if (inline.kind === 'choose') {
        event.preventDefault();
        const selected = Math.max(
          0,
          Math.min(inline.candidates.length - 1, inline.selected + delta),
        );
        this.setInline({ ...inline, selected }, control?.localName === 'button');
      } else if (inline.kind === 'source' && !state.busy && control) {
        const { sourceInput, overlay } = state;
        if (control === sourceInput && sourceInput.value.trim()) return;
        const index =
          control === sourceInput
            ? -1
            : Number(control.getAttribute('data-neo-curated-index') ?? NaN);
        if (!Number.isInteger(index)) return;
        const next = index + delta;
        const focus =
          next < 0
            ? sourceInput
            : overlay?.querySelector<HTMLElement>(`[data-neo-curated-index="${next}"]`);
        if (focus && focus !== control) {
          event.preventDefault();
          focus.focus();
        }
      }
    } else if (event.key === 'Enter') {
      // Enter aimed at a native control, including its children, is not a panel confirmation.
      if (!event.repeat && control && control !== state.sourceInput) return;
      event.preventDefault();
      if (!event.repeat) this.dispatch({ type: 'inline-submit' });
    }
  }

  private setInline(inline: ExtensionPanelInline | null, focus = true): void {
    const state = this.#host.state;
    const overlay = state.overlay;
    if (!this.isOpenView(overlay)) return;
    state.localBindings?.deactivate();
    state.inline = inline;
    this.render();
    if (!this.isOpenView(overlay) || state.inline !== inline) return;
    this.syncSourceInput();
    this.revealSelection(overlay);
    if (focus && this.isOpenView(overlay) && state.inline === inline)
      (state.sourceInput ?? overlay)?.focus();
  }

  private openInline(kind: 'source' | 'uninstall'): void {
    const state = this.#host.state;
    if (state.busy || state.inline) return;
    if (kind === 'source') {
      this.clearNotice();
      this.setInline({ kind });
      return;
    }
    const plugin = state.filtered[state.selected];
    if (state.loading || !plugin) return;
    if (!plugin.canUninstall) {
      this.showNotice(
        plugin.id === ZOTERO_NEO_PLUGIN_ID
          ? this.text(
              'Zotero Neo cannot uninstall itself.',
              '不能在扩展管理器中卸载 Zotero Neo 自身。',
            )
          : this.text(`${plugin.name} cannot be uninstalled.`, `无法卸载 ${plugin.name}。`),
      );
      return;
    }
    this.clearNotice();
    this.setInline({ kind: 'uninstall', plugin });
  }

  private dismissInline(): void {
    const state = this.#host.state;
    if (!state.inline) return;
    if (state.inline.kind === 'source' && this.canStop()) {
      state.inline = null;
      this.stopOperation(true);
    } else this.setInline(null);
  }

  private submitInline(
    type: 'inline-submit' | 'choose' | 'curated' = 'inline-submit',
    index?: number,
  ): void {
    const state = this.#host.state;
    const inline = state.inline;
    if (!inline || state.busy || (type !== 'inline-submit' && !Number.isInteger(index))) return;
    switch (inline.kind) {
      case 'source': {
        const input = state.sourceInput;
        if (!input || type === 'choose' || state.sourceComposition.active) return;
        const value = type === 'inline-submit' ? input.value.trim() : '';
        const entry = CURATED_EXTENSIONS[index ?? 0];
        if (!value && !entry) return;
        void this.run(
          this.text('Finding install files…', '正在查找安装文件…'),
          async ({ signal, isCurrent }) => {
            const candidates = value
              ? await resolveExtensionCandidates(value, signal)
              : [await resolveCuratedExtension(entry, signal)];
            if (!isCurrent()) return;
            if (!candidates.length) {
              state.notice = this.text('No XPI files found.', '未找到 XPI 文件。');
              return;
            }
            state.notice = '';
            this.setInline(
              candidates.length === 1
                ? { kind: 'install', candidate: candidates[0] }
                : { kind: 'choose', candidates, selected: 0 },
            );
          },
          { stoppable: true, inline },
        );
        return;
      }
      case 'choose': {
        if (type === 'curated') return;
        const candidate = inline.candidates[index ?? inline.selected];
        if (candidate) this.setInline({ kind: 'install', candidate });
        return;
      }
      case 'install':
      case 'uninstall':
        if (type === 'inline-submit') this.confirm(inline);
    }
  }

  private confirm(inline: Extract<ExtensionPanelInline, { kind: 'install' | 'uninstall' }>): void {
    const state = this.#host.state;
    const installing = inline.kind === 'install';
    const { name } = installing ? inline.candidate : inline.plugin;
    void this.run(
      installing
        ? this.text(`Installing ${name}…`, `正在安装 ${name}…`)
        : this.text(`Uninstalling ${name}…`, `正在卸载 ${name}…`),
      async (transport, showing) => {
        const result = installing
          ? await installExtension(inline.candidate, transport)
          : await uninstallExtension(inline.plugin.id);
        if (!showing()) return;
        if (result) {
          state.operationNeedsRestart ||= result.pendingRestart;
          state.notice = installing
            ? this.text(`Installed ${name}.`, `已安装 ${name}。`)
            : this.text(`Uninstalled ${name}.`, `已卸载 ${name}。`);
        } else if (!transport.signal.aborted) {
          state.notice = this.text('Installation cancelled.', '已取消安装。');
        }
      },
      { inline, refresh: true, stoppable: installing, name },
    );
  }

  private async updateSelectedPlugin(): Promise<void> {
    const state = this.#host.state;
    const plugin = state.filtered[state.selected];
    if (!plugin || state.loading) return;
    const name = plugin.name;
    await this.run(
      this.text(`Checking updates for ${name}…`, `正在检查 ${name} 的更新…`),
      async (transport, showing) => {
        const result = await updateExtension(plugin, transport);
        if (!showing()) return;
        if (result && typeof result === 'object') {
          state.operationNeedsRestart ||= result.pendingRestart;
          state.notice = this.text(`Updated ${name}.`, `已更新 ${name}。`);
        } else if (transport.signal.aborted) {
          return;
        } else if (result === 'current') {
          state.notice = this.text(`No update available for ${name}.`, `${name} 已是最新版本。`);
        } else if (result === 'skipped') {
          state.notice = this.text(
            `${name} has no supported update source.`,
            `${name} 没有受支持的更新来源。`,
          );
        } else {
          state.notice = this.text('Update cancelled.', '已取消更新。');
        }
      },
      { refresh: true, stoppable: true, name },
    );
  }

  private async updateAllPlugins(): Promise<void> {
    const state = this.#host.state;
    if (state.loading || state.busy || state.inline) return;
    const plugins = state.plugins.filter(({ id }) => id !== ZOTERO_NEO_PLUGIN_ID);
    if (!plugins.length) {
      this.showNotice(
        this.text('No third-party plugins to update.', '没有可检查更新的第三方扩展。'),
      );
      return;
    }
    await this.run(
      this.text('Checking plugin updates…', '正在检查扩展更新…'),
      async (transport, showing) => {
        const updated: string[] = [];
        const current: string[] = [];
        const skipped: string[] = [];
        const errors: string[] = [];
        let failed = 0;
        for (const [index, plugin] of plugins.entries()) {
          if (!transport.isCurrent()) break;
          const name = `${plugin.name} (${index + 1}/${plugins.length})`;
          const label = `${plugin.name}（${index + 1}/${plugins.length}）`;
          this.showNotice(this.text(`Checking ${name}…`, `正在检查 ${label}…`));
          if (!transport.isCurrent()) break;
          try {
            const result = await updateExtension(plugin, {
              ...transport,
              progress: (bytes, total) => {
                if (!transport.isCurrent()) return;
                this.downloadNotice(name, bytes, total, label);
              },
            });
            if (!showing()) break;
            if (result === 'current') current.push(plugin.name);
            else if (result === 'skipped') skipped.push(plugin.name);
            else if (result) {
              state.operationNeedsRestart ||= result.pendingRestart;
              updated.push(plugin.name);
            } else if (!transport.signal.aborted) {
              failed += 1;
              errors.push(
                this.text(`${plugin.name}: update cancelled.`, `${plugin.name}：已取消更新。`),
              );
            }
          } catch (error) {
            if (!showing()) break;
            if (transport.signal.aborted && !(error instanceof ExtensionSourceWriteError)) break;
            if (error instanceof ExtensionSourceWriteError && error.change === 'install') {
              updated.push(plugin.name);
              errors.push(`${plugin.name}: ${this.operationError(error)}`);
            } else {
              failed += 1;
              const message = this.operationError(error);
              errors.push(
                this.text(
                  `${plugin.name} failed: ${message}`,
                  `${plugin.name} 更新失败：${message}`,
                ),
              );
            }
          }
        }
        if (!showing()) return;
        const report: string[] = [];
        for (const [names, english, chinese] of [
          [updated, 'Updated: ', '已更新：'],
          [current, 'Already up to date: ', '已是最新版本：'],
          [skipped, 'Skipped (no supported update source): ', '已跳过（没有受支持的更新来源）：'],
        ] as const) {
          if (names.length)
            report.push(this.text(english + names.join(', '), chinese + names.join('、')));
        }
        report.push(...errors);
        state.report = report;
        const stopped = transport.signal.aborted;
        state.notice = this.text(
          `${stopped ? 'Update check stopped' : 'Update check finished'}: ${updated.length} updated, ${current.length} current, ${skipped.length} skipped, ${failed} failed.`,
          `${stopped ? '已停止检查更新' : '更新检查已完成'}：${updated.length} 个已更新，${current.length} 个已是最新版本，${skipped.length} 个已跳过，${failed} 个失败。`,
        );
      },
      { refresh: true, stoppable: true },
    );
  }

  private async run(
    notice: string,
    action: (transport: ExtensionTransport, showing: () => boolean) => Promise<void>,
    options: {
      refresh?: boolean;
      stoppable?: boolean;
      name?: string;
      inline?: ExtensionPanelInline;
    } = {},
  ): Promise<void> {
    const state = this.#host.state;
    const overlay = state.overlay;
    const { inline = null, name } = options;
    if (!this.isOpenView(overlay) || state.busy || state.inline !== inline) return;
    const buttonFocused = overlay?.ownerDocument.activeElement?.localName === 'button';
    const operation: ExtensionPanelOperation = {
      controller: createExtensionAbortController(),
      cancel: null,
      stoppable: options.stoppable ?? false,
    };
    state.operation = operation;
    // Claim the operation before a render or focus restoration can re-enter the panel.
    if (inline && inline.kind !== 'source') {
      state.inline = null;
      this.syncSourceInput();
    }
    state.notice = notice;
    state.report = [];
    const showing = (): boolean => this.isOpenView(overlay) && state.operation === operation;
    const signal = operation.controller.signal;
    const isCurrent = (): boolean => showing() && !signal.aborted;
    const transport: ExtensionTransport = {
      signal,
      isCurrent,
      progress: (bytes, total) => {
        if (isCurrent() && name) this.downloadNotice(name, bytes, total);
      },
      registerCancel: (cancel) => {
        if (isCurrent()) operation.cancel = cancel;
        else cancel?.();
      },
    };
    const stopping = this.text('Stopping…', '正在停止…');
    try {
      this.render();
      if (isCurrent()) {
        if (inline?.kind === 'source') state.sourceInput?.focus();
        else if (buttonFocused || inline) overlay?.focus();
      }
      if (isCurrent()) await action(transport, showing);
    } catch (error) {
      if (!signal.aborted || error instanceof ExtensionSourceWriteError) {
        if (showing()) {
          const message = this.operationError(error);
          if (showing()) state.notice = message;
        } else {
          reportDiagnosticError(this.#host.logger, 'Plugin manager operation failed', error);
        }
      }
    } finally {
      if (showing()) {
        if (signal.aborted && state.notice === stopping) {
          state.notice = this.text('Operation stopped.', '操作已停止。');
        }
        operation.stoppable = false;
        operation.cancel = null;
        if (options.refresh) await this.refresh();
        if (showing()) {
          state.operation = null;
          this.render();
        }
      }
    }
  }

  private canStop(operation = this.#host.state.operation): operation is ExtensionPanelOperation {
    return !!operation?.stoppable && !operation.controller.signal.aborted;
  }

  private stopOperation(dismissed = false): void {
    const state = this.#host.state;
    const { operation, overlay } = state;
    if (!this.canStop(operation)) return;
    const restoreFocus = dismissed || overlay?.ownerDocument.activeElement?.localName === 'button';
    if (dismissed) this.syncSourceInput();
    state.notice = this.text('Stopping…', '正在停止…');
    try {
      this.abortOperation(operation);
    } catch (error) {
      reportDiagnosticError(this.#host.logger, 'Plugin manager cancellation failed', error);
    }
    if (!this.isOpenView(overlay) || state.operation !== operation) return;
    this.render();
    if (restoreFocus && this.isOpenView(overlay) && state.operation === operation) {
      (state.sourceInput ?? overlay)?.focus();
    }
  }

  private abortOperation(operation: ExtensionPanelOperation | null): void {
    if (!operation || operation.controller.signal.aborted) return;
    const cancel = operation.cancel;
    operation.cancel = null;
    operation.controller.abort();
    cancel?.();
  }

  private operationError(error: unknown): string {
    if (error instanceof ExtensionSourceWriteError) {
      this.#host.state.operationNeedsRestart ||= error.pendingRestart;
    }
    reportDiagnosticError(this.#host.logger, 'Plugin manager operation failed', error);
    return extensionErrorText(error, this.#host.language() === 'zh-CN');
  }

  private async setEnabled(enabled: boolean): Promise<void> {
    const state = this.#host.state;
    const plugin = state.filtered[state.selected];
    if (!plugin || state.busy || state.loading) return;
    const name = plugin.name;
    if (plugin.enabled === enabled) {
      this.showNotice(
        enabled
          ? this.text(`${name} is already enabled.`, `${name} 已启用。`)
          : this.text(`${name} is already disabled.`, `${name} 已停用。`),
      );
      return;
    }
    if (enabled ? !plugin.canEnable : !plugin.canDisable) {
      this.showNotice(
        !enabled && plugin.id === ZOTERO_NEO_PLUGIN_ID
          ? this.text(
              'Zotero Neo cannot disable itself from inside Plugin Manager.',
              '不能在扩展管理器中停用 Zotero Neo 自身。',
            )
          : enabled
            ? this.text(`${name} cannot be enabled.`, `无法启用 ${name}。`)
            : this.text(`${name} cannot be disabled.`, `无法停用 ${name}。`),
      );
      return;
    }
    const notice = enabled
      ? this.text(`Enabling ${name}…`, `正在启用 ${name}…`)
      : this.text(`Disabling ${name}…`, `正在停用 ${name}…`);
    await this.run(
      notice,
      async (transport) => {
        await setPluginEnabled(plugin.id, enabled);
        if (transport.isCurrent()) {
          state.notice = enabled
            ? this.text(`Enabled ${name}.`, `已启用 ${name}。`)
            : this.text(`Disabled ${name}.`, `已停用 ${name}。`);
        }
      },
      { refresh: true },
    );
  }

  private openPluginResource(kind: InfoLink | 'settings', feedback = true): void {
    const state = this.#host.state;
    const overlay = state.overlay;
    const plugin = state.filtered[state.selected];
    if (!plugin || state.busy || state.inline) return;
    const label = kind === 'git-log' ? 'git log' : kind;
    const target = kind === 'settings' ? plugin.preferencePaneID : plugin[INFO_URL[kind]];
    let notice: string;
    try {
      notice = !target
        ? `${plugin.name} has no ${kind === 'settings' ? 'registered Zotero settings pane' : `${label} link`}`
        : (kind === 'settings' ? openPluginPreferences(plugin.id) : openPluginInfoURL(target))
          ? `Opened ${label} for ${plugin.name}`
          : `Unable to open ${label} for ${plugin.name}`;
    } catch (error) {
      notice = this.operationError(error);
      feedback = true;
    }
    if (feedback && this.isOpenView(overlay)) this.showNotice(notice);
  }

  private filter(): void {
    const state = this.#host.state;
    state.filtered = filterInstalledPlugins(state.plugins, state.query);
    state.selected = Math.min(state.selected, Math.max(0, state.filtered.length - 1));
  }

  private move(amount: number): void {
    const state = this.#host.state;
    if (!state.filtered.length) return;
    this.select(state.selected + amount);
  }

  private select(index: number): void {
    const state = this.#host.state;
    state.selected = Math.max(0, Math.min(state.filtered.length - 1, index));
    const overlay = state.overlay;
    this.render();
    this.revealSelection(overlay);
  }

  private syncSourceInput(): void {
    const state = this.#host.state;
    const input = state.inline?.kind === 'source' ? this.#view?.getElement('install-input') : null;
    if (input === state.sourceInput) return;
    state.sourceInput = (input ?? null) as HTMLInputElement | null;
    state.sourceComposition.active = false;
  }

  private revealSelection(overlay: HTMLElement | null): void {
    if (!this.isOpenView(overlay)) return;
    const state = this.#host.state;
    if (state.inline?.kind === 'choose') {
      this.#view?.getElement('install-selected')?.scrollIntoView({ block: 'nearest' });
    } else if (!state.inline && !state.loading && !state.error) {
      state.list?.children[state.selected]?.scrollIntoView({ block: 'nearest' });
    }
  }

  private render(context?: PluginContext): void {
    this.#view?.update(this.model(context));
  }

  private clearNotice(): void {
    this.#host.state.notice = '';
    this.#host.state.report = [];
  }

  private showNotice(notice: string): void {
    this.#host.state.notice = notice;
    this.render();
  }

  private downloadNotice(name: string, bytes: number, total: number, label = name): void {
    const count = `${bytes}${total > 0 ? ` / ${total}` : ''}`;
    this.showNotice(
      this.text(`Downloading ${name}: ${count} bytes`, `正在下载 ${label}：${count} 字节`),
    );
  }

  private model(context?: PluginContext): ExtensionsReactModel {
    const state = this.#host.state;
    const plugin = state.filtered[state.selected];
    const bindings = this.#host.bindings();
    const language = this.#host.language();
    const actions: string[] = [];
    if (plugin) {
      const available: ActionId[] = ['pluginsUpdate'];
      if (plugin.canUninstall) available.push('pluginsUninstall');
      if (!plugin.enabled && plugin.canEnable) available.push('pluginsEnable');
      if (plugin.enabled && plugin.canDisable) available.push('pluginsDisable');
      if (plugin.preferencePaneID) available.push('pluginsPreferences');
      if (plugin.homepageURL) available.push('pluginsHomepage');
      if (plugin.readmeURL) available.push('pluginsReadme');
      if (plugin.gitLogURL) available.push('pluginsGitLog');
      for (const action of available) {
        const keys = shortcutsForAction(bindings, 'plugins-list', action);
        if (keys.length) actions.push(`${keys.join('/')} ${ACTION_LABELS[action][language]}`);
      }
    }
    const loading = state.loading && !state.plugins.length;
    const inline = state.inline;
    const enabled = !inline && !state.busy;
    const canChange = enabled && !state.loading;
    let inlineModel: ExtensionsReactModel['inline'] = null;
    switch (inline?.kind) {
      case 'source':
        inlineModel = {
          kind: 'source',
          resolving: state.busy,
          curated: CURATED_OPTIONS[language === 'zh-CN' ? 1 : 0],
        };
        break;
      case 'choose':
        inlineModel = {
          kind: 'choose',
          selected: inline.selected,
          candidates: inline.candidates.map(({ name, version, expectedVersion }) => ({
            name,
            version: version ?? expectedVersion,
          })),
        };
        break;
      case 'install': {
        const { name, url, version, expectedVersion } = inline.candidate;
        inlineModel = { kind: 'install', name, url, version: version ?? expectedVersion };
        break;
      }
      case 'uninstall':
        inlineModel = {
          kind: 'uninstall',
          name: inline.plugin.name,
          version: inline.plugin.version,
        };
        break;
    }
    return {
      chinese: language === 'zh-CN',
      plugins: state.filtered,
      selected: state.selected,
      query: state.query,
      count: state.loading
        ? this.text('Loading…', '正在加载…')
        : `${state.filtered.length}/${state.plugins.length}`,
      listMessage: loading
        ? this.text('Loading installed plugins…', '正在加载已安装的扩展…')
        : state.error
          ? state.error
          : !state.filtered.length
            ? state.query.trim()
              ? this.text('No matching plugins', '没有匹配的扩展')
              : this.text('No installed plugins', '没有已安装的扩展')
            : '',
      listStatus: loading ? 'muted' : state.error ? 'error' : 'normal',
      canStop: this.canStop(),
      canInstall: enabled,
      canUpdate: canChange && !!plugin,
      canUpdateAll: canChange && state.plugins.some(({ id }) => id !== ZOTERO_NEO_PLUGIN_ID),
      canUninstall: canChange && !!plugin?.canUninstall,
      needsRestart:
        state.operationNeedsRestart || state.plugins.some(({ pendingRestart }) => pendingRestart),
      inline: inlineModel,
      notice: state.notice,
      report: state.report,
      loading: state.loading,
      shortcuts: actions.length
        ? `${this.text('Shortcuts', '快捷键')}\n${actions.join('  ·  ')}`
        : this.text('No additional shortcuts available', '没有其他快捷键'),
      footer: this.footer(bindings, context),
    };
  }

  private footer(bindings: BindingSnapshot, context?: PluginContext): string {
    const state = this.#host.state;
    if (state.inline) {
      return state.inline.kind === 'choose'
        ? this.text('↑/↓ Select · Enter Continue · Esc Back', '↑/↓ 选择 · Enter 继续 · Esc 返回')
        : this.text('Enter Continue · Esc Back', 'Enter 继续 · Esc 返回');
    }
    const ownedContext =
      context ??
      (state.input && this.#host.window.document.activeElement === state.input
        ? 'plugins-input'
        : 'plugins-list');
    const key = (action: ActionId, preferred?: string): string | undefined => {
      const keys = shortcutsForAction(bindings, ownedContext, action);
      return preferred && keys.includes(preferred) ? preferred : keys[0];
    };
    const hint = (shortcut: string | undefined, english: string, chinese: string) =>
      shortcut ? `${shortcut} ${this.text(english, chinese)}` : '';
    if (ownedContext === 'plugins-input')
      return hint(key('uiFocusList', '<Esc>'), 'List', '返回列表');
    const move = [key('uiPrevious', 'k'), key('uiNext', 'j')].filter(Boolean).join('/');
    return [
      hint(move, 'Move', '移动'),
      hint(key('uiSearch', '/'), 'Filter', '筛选'),
      hint(key('pluginsInstall', 'i'), 'Install', '安装'),
      hint(key('uiCancel', '<Esc>'), 'Close', '关闭'),
    ]
      .filter(Boolean)
      .join(' · ');
  }

  private isOpenView(overlay: HTMLElement | null): boolean {
    const state = this.#host.state;
    return (
      this.#host.isCurrent() &&
      state.open &&
      overlay !== null &&
      state.overlay === overlay &&
      overlay.ownerDocument === this.#host.window.document &&
      overlay.isConnected
    );
  }

  private text(english: string, chinese: string): string {
    return this.#host.language() === 'zh-CN' ? chinese : english;
  }
}
