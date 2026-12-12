import { CleanupFailure, CleanupScope, type Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import { ACTION_LABELS } from '../../input/action-labels';
import { isContextAction, type ActionFor, type ActionId } from '../../core/actions';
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
import {
  EXTENSION_LINKS,
  type ExtensionsReactCommand,
  type ExtensionsReactModel,
} from './react-model';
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
import {
  CURATED_EXTENSIONS,
  resolveCuratedExtension,
  resolveExtensionCandidates,
  type ExtensionCandidate,
} from './sources';
import {
  installedPlugins,
  openPluginInfoURL,
  openPluginPreferences,
  setPluginEnabled,
  ZOTERO_NEO_PLUGIN_ID,
  type InstalledPlugin,
} from './host';
type ExtensionPanelInline =
  | { readonly kind: 'source' }
  | {
      readonly kind: 'choose';
      readonly candidates: readonly ExtensionCandidate[];
      readonly selected: number;
    }
  | { readonly kind: 'install'; readonly candidate: ExtensionCandidate }
  | { readonly kind: 'uninstall'; readonly plugin: InstalledPlugin };

interface ExtensionPanelOperation {
  readonly controller: AbortController;
  // Undefined permits aborting a lookup; null means Stop is unavailable.
  cancel?: (() => void) | null;
}

type OperationOutcome =
  | string
  | ExtensionPanelInline
  | { readonly notice: string; readonly report: string[] };

/** One opening. Only the restart receipt belongs to the longer-lived window. */
class PanelState {
  readonly cleanup = new CleanupScope();
  overlay: HTMLElement | null = null;
  previousElement: Element | null = null;
  view?: NativeReactView<ExtensionsReactModel>;
  localBindings: LocalBindingRuntime | null = null;
  composing: EventTarget | null = null;
  load: symbol | string = '';
  operation: ExtensionPanelOperation | null = null;
  inline: ExtensionPanelInline | null = null;
  notice = '';
  report: string[] = [];
  plugins: InstalledPlugin[] = [];
  #matches?: InstalledPlugin[];
  selected = 0;
  query = '';

  get busy(): boolean {
    return this.operation !== null;
  }

  get ready(): boolean {
    return !this.busy && !this.inline;
  }

  get canChange(): boolean {
    return this.ready && !this.loading;
  }

  get stoppable(): ExtensionPanelOperation | null {
    const operation = this.operation;
    return operation && operation.cancel !== null ? operation : null;
  }

  get loading(): boolean {
    return typeof this.load === 'symbol';
  }

  get error(): string {
    return typeof this.load === 'string' ? this.load : '';
  }

  get input(): HTMLInputElement | null {
    return (this.view?.getElement('input') ?? null) as HTMLInputElement | null;
  }

  get sourceInput(): HTMLInputElement | null {
    return this.inline?.kind === 'source'
      ? ((this.view?.getElement('install-input') ?? null) as HTMLInputElement | null)
      : null;
  }

  get list(): HTMLElement | null {
    return this.view?.getElement('list') ?? null;
  }

  get filtered(): readonly InstalledPlugin[] {
    return this.#matches ?? this.plugins;
  }

  get plugin(): InstalledPlugin | undefined {
    return this.filtered[this.selected];
  }

  setResults(plugins: InstalledPlugin[], query: string, preserveSelection = false): void {
    const selectedID = preserveSelection ? this.plugin?.id : undefined;
    this.plugins = plugins;
    this.query = query;
    this.#matches = query.trim() ? filterInstalledPlugins(plugins, query) : undefined;
    const index = selectedID ? this.filtered.findIndex(({ id }) => id === selectedID) : -1;
    this.select(index >= 0 ? index : preserveSelection ? this.selected : 0);
  }

  select(index: number): void {
    this.selected = Math.max(0, Math.min(this.filtered.length - 1, index));
  }
}

const H = 'http://www.w3.org/1999/xhtml';
const CURATED_OPTIONS = ([0, 1] as const).map((language) =>
  CURATED_EXTENSIONS.map(({ label, description }) => ({
    label,
    description: description[language],
  })),
);
const ENABLE_FEEDBACK = ['Enabling', 'Enabled', '启用'] as const;
const DISABLE_FEEDBACK = ['Disabling', 'Disabled', '停用'] as const;

type PluginContext = 'plugins-input' | 'plugins-list';
type InfoLink = Extract<ExtensionsReactCommand, { type: 'link' }>['kind'];

interface PluginManagerPanelHost {
  readonly window: MainWindow;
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
  #state = new PanelState();
  #needsRestart = false;

  get state(): Readonly<PanelState> {
    return this.#state;
  }
  get isOpen(): boolean {
    return this.isOpenView(this.#state);
  }

  constructor(host: PluginManagerPanelHost) {
    this.#host = host;
  }

  open(): void {
    if (!this.#host.isCurrent()) return;
    if (this.isOpen) {
      const { overlay, sourceInput } = this.#state;
      (sourceInput ?? overlay)?.focus();
      return;
    }
    if (this.#state.overlay) this.close();
    if (!this.#host.isCurrent() || this.#state.overlay) return;
    const { window } = this.#host;
    const state = this.#state;
    const { cleanup } = state;
    try {
      const doc = window.document;
      const create = (tag: string): HTMLElement => doc.createElementNS(H, tag);
      const overlay = create('div');
      state.overlay = overlay;
      state.load = Symbol();
      state.previousElement = doc.activeElement;
      const current = () => this.isOpenView(state);
      overlay.id = 'zv-plugin-manager';
      overlay.className = 'neo-appearance neo-extensions';
      overlay.tabIndex = -1;
      overlay.style.cssText = CENTERED_MONOSPACE_OVERLAY_STYLE;

      const root = create('div');
      overlay.append(root);
      try {
        (doc.body ?? doc.documentElement).append(overlay);
      } finally {
        cleanup.add(() => overlay.remove());
      }
      if (!current()) return;
      cleanup.add(this.#host.themeRoot(overlay));
      if (!current()) return;
      const bindings = new LocalBindingRuntime({
        bindings: this.#host.bindings,
        execute: (action) => current() && this.dispatchAction(state, action),
        schedule: (callback, delay) => window.setTimeout(callback, delay),
        clearTimer: (timer) => window.clearTimeout(timer),
      });
      state.localBindings = bindings;
      cleanup.add(() => bindings.deactivate());
      const listen = cleanup.addEventListener.bind(cleanup, overlay);
      listen('compositionstart', ({ target }) => {
        if (!current() || !target || (target !== state.input && target !== state.sourceInput))
          return;
        state.composing = target;
        bindings.deactivate();
      });
      listen('compositionend', ({ target }) => {
        if (state.composing === target) state.composing = null;
      });
      const onFocus = (event: Event, leaving = false): void => {
        if (!current()) return;
        bindings.deactivate();
        const inFilter = event.target === state.input;
        // Gecko can dispatch focus before updating activeElement.
        if (!leaving || inFilter)
          this.render(state, inFilter && !leaving ? 'plugins-input' : 'plugins-list');
      };
      listen('input', (event) => {
        if (!current()) return;
        const input = state.input;
        if (!input || event.target !== input || !isCommittedInput(event, state.composing === input))
          return;
        state.setResults(state.plugins, input.value);
        this.render(state, 'selection');
      });
      listen('focus', (event) => onFocus(event), true);
      listen('focusout', (event) => onFocus(event, true));
      listen('mousedown', (event) => {
        if (current() && event.target === overlay) this.close();
      });
      if (!current()) return;
      const view = mountNativeReactView<ExtensionsReactModel, ExtensionsReactCommand>({
        surface: 'extensions',
        root,
        model: this.model(state),
        dispatch: (command) => {
          if (current()) this.dispatchCommand(state, command);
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
      cleanup.add(() => view.dispose());
      if (!current()) return;
      state.view = view;
      void view.ready.then(
        () => {
          this.revealSelection(state);
          if (current()) state.sourceInput?.focus();
        },
        () => undefined,
      );

      overlay.focus();
      if (current()) void this.load(state);
    } catch (error) {
      try {
        if (this.#state === state) this.close();
      } catch (cleanupError) {
        reportDiagnosticError(
          this.#host.logger,
          'Plugin manager open cleanup failed',
          cleanupError,
        );
      }
      reportDiagnosticError(this.#host.logger, 'Plugin manager open failed', error);
      throw error;
    } finally {
      if (this.#state === state && !this.isOpen) this.close();
    }
  }

  /** Retires the old interaction before releasing resources that may re-enter the module. */
  close(): void {
    const { overlay, previousElement, cleanup, stoppable } = this.#state;
    if (!overlay) return;
    const idle = (this.#state = new PanelState());
    const failure = new CleanupFailure();
    if (stoppable) failure.run(() => this.abortOperation(stoppable));
    cleanup.dispose(failure);
    try {
      if (
        this.#host.isCurrent() &&
        this.#state === idle &&
        overlay.ownerDocument === this.#host.window.document &&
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
    const state = this.#state;
    if (!this.isOpenView(state)) return;
    const { overlay } = state;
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
    event.stopPropagation();
    if (
      compositionOwnsKey(event, control !== null && state.composing === control) ||
      event.getModifierState?.('AltGraph')
    ) {
      localBindings?.deactivate();
      return;
    }
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
    if (
      event.key === 'Escape' &&
      (event.repeat || (plain && (inline || (state.stoppable && (!control || control !== input)))))
    ) {
      event.preventDefault();
      if (!event.repeat) {
        if (inline) this.dismissInline(state);
        else this.stopOperation(state);
      }
      return;
    }
    if (inline) {
      localBindings?.deactivate();
      if (plain) this.handleInlineKey(state, event, control, inline);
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
      } else if (this.isOpenView(state)) {
        this.render(state, context);
      }
    }
  }

  private dispatchCommand(state: PanelState, command: ExtensionsReactCommand): void {
    switch (command.type) {
      case 'action':
        return void this.dispatchAction(state, command.action);
      case 'link':
        return this.openPluginResource(state, command.kind, false);
      case 'stop':
        return this.stopOperation(state);
      case 'inline-submit':
        return this.submitInline(state);
      case 'inline-dismiss':
        return this.dismissInline(state);
      case 'choose':
      case 'curated':
        if (
          state.inline?.kind === (command.type === 'choose' ? 'choose' : 'source') &&
          Number.isInteger(command.index)
        )
          this.submitInline(state, command.index);
        return;
      case 'select':
        if (!state.inline && Number.isInteger(command.index) && state.filtered[command.index]) {
          state.localBindings?.deactivate();
          this.select(state, command.index);
          if (this.isOpenView(state) && !state.inline) state.list?.focus();
        }
    }
  }

  static readonly #actions: Record<
    ActionFor<PluginContext>,
    (panel: PluginManagerPanel, state: PanelState) => void
  > = {
    uiFocusList: (_panel, state) => state.overlay?.focus(),
    uiCancel: (panel) => panel.close(),
    uiSearch: (panel, state) => {
      const { input } = state;
      input?.focus();
      if (panel.isOpenView(state) && state.input === input) input?.select();
    },
    uiNext: (panel, state) => panel.select(state, state.selected + 1),
    uiPrevious: (panel, state) => panel.select(state, state.selected - 1),
    uiFirst: (panel, state) => panel.select(state, 0),
    uiLast: (panel, state) => panel.select(state, state.filtered.length - 1),
    uiPageDown: (panel, state) => panel.select(state, state.selected + 8),
    uiPageUp: (panel, state) => panel.select(state, state.selected - 8),
    pluginsRefresh: (panel, state) => void panel.load(state),
    pluginsInstall: (panel, state) => {
      if (state.ready) panel.setInline(state, { kind: 'source' });
    },
    pluginsUpdate: (panel, state) => panel.checkUpdates(state, false),
    pluginsUpdateAll: (panel, state) => panel.checkUpdates(state, true),
    pluginsUninstall: (panel, state) => panel.requestUninstall(state),
    pluginsEnable: (panel, state) => panel.setEnabled(state, true),
    pluginsDisable: (panel, state) => panel.setEnabled(state, false),
    pluginsPreferences: (panel, state) => panel.openPluginResource(state, 'settings'),
    pluginsHomepage: (panel, state) => panel.openPluginResource(state, 'homepage'),
    pluginsReadme: (panel, state) => panel.openPluginResource(state, 'readme'),
    pluginsGitLog: (panel, state) => panel.openPluginResource(state, 'git-log'),
  };

  private dispatchAction(state: PanelState, action: ActionId): boolean {
    if (
      state.inline ||
      (!isContextAction('plugins-list', action) && !isContextAction('plugins-input', action))
    )
      return false;
    PluginManagerPanel.#actions[action](this, state);
    return true;
  }

  async refresh(): Promise<void> {
    return this.load(this.#state);
  }

  private async load(state: PanelState, finishOperation = false): Promise<void> {
    if (!this.isOpenView(state)) return;
    const load = (state.load = Symbol());
    const current = () => this.isOpenView(state) && state.load === load;
    let failure = '';
    try {
      this.render(state);
      if (!current()) return;
      const plugins = await installedPlugins();
      if (!current()) return;
      state.setResults(plugins, state.query, true);
    } catch (error) {
      if (!current()) return;
      failure = this.text('Unable to load plugins.', '无法加载已安装的扩展。');
      reportDiagnosticError(this.#host.logger, 'Plugin manager load failed', error);
    } finally {
      if (finishOperation) state.operation = null;
      if (current()) {
        state.load = failure;
        this.render(state, 'selection');
      } else if (finishOperation && this.isOpenView(state)) this.render(state);
    }
  }

  private handleInlineKey(
    state: PanelState,
    event: KeyboardEvent,
    control: Element | null,
    inline: ExtensionPanelInline,
  ): void {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      if (inline.kind === 'choose') {
        event.preventDefault();
        const selected = Math.max(
          0,
          Math.min(inline.candidates.length - 1, inline.selected + delta),
        );
        this.setInline(state, { ...inline, selected }, control?.localName === 'button');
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
      if (!event.repeat) this.submitInline(state);
    }
  }

  private setInline(state: PanelState, inline: ExtensionPanelInline | null, focus = true): void {
    state.localBindings?.deactivate();
    if (state.composing && state.composing === state.sourceInput) state.composing = null;
    if (!state.inline && inline) {
      state.notice = '';
      state.report = [];
    }
    state.inline = inline;
    this.render(state, 'selection');
    if (focus && this.isOpenView(state) && state.inline === inline)
      (state.sourceInput ?? state.overlay)?.focus();
  }

  private requestUninstall(state: PanelState): void {
    const plugin = state.plugin;
    if (!state.canChange || !plugin) return;
    if (plugin.canUninstall) this.setInline(state, { kind: 'uninstall', plugin });
    else
      this.showNotice(
        state,
        plugin.id === ZOTERO_NEO_PLUGIN_ID
          ? this.text(
              'Zotero Neo cannot uninstall itself.',
              '不能在扩展管理器中卸载 Zotero Neo 自身。',
            )
          : this.text(`${plugin.name} cannot be uninstalled.`, `无法卸载 ${plugin.name}。`),
      );
  }

  private dismissInline(state: PanelState): void {
    if (!state.inline) return;
    if (state.inline.kind === 'source' && state.stoppable) this.stopOperation(state, true);
    else this.setInline(state, null);
  }

  private submitInline(state: PanelState, index?: number): void {
    const { inline } = state;
    if (!inline || state.busy) return;
    if (inline.kind === 'source') {
      const input = state.sourceInput;
      if (!input || state.composing === input) return;
      const value = index === undefined ? input.value.trim() : '';
      const entry = CURATED_EXTENSIONS[index ?? 0];
      if (!value && !entry) return;
      void this.run(
        state,
        inline,
        this.text('Finding install files…', '正在查找安装文件…'),
        async (next) => {
          const { signal } = next();
          const candidates = value
            ? await resolveExtensionCandidates(value, signal)
            : [await resolveCuratedExtension(entry, signal)];
          if (!candidates.length) return this.text('No XPI files found.', '未找到 XPI 文件。');
          return candidates.length === 1
            ? { kind: 'install', candidate: candidates[0] }
            : { kind: 'choose', candidates, selected: 0 };
        },
      );
      return;
    }
    if (inline.kind === 'choose') {
      const candidate = inline.candidates[index ?? inline.selected];
      if (candidate) this.setInline(state, { kind: 'install', candidate });
      return;
    }
    const installing = inline.kind === 'install';
    const { name } = installing ? inline.candidate : inline.plugin;
    void this.run(
      state,
      inline,
      installing
        ? this.text(`Installing ${name}…`, `正在安装 ${name}…`)
        : this.text(`Uninstalling ${name}…`, `正在卸载 ${name}…`),
      async (next) => {
        const transport = next(name);
        const result = this.recordRestart(
          await (installing
            ? installExtension(inline.candidate, transport)
            : uninstallExtension(inline.plugin.id)),
        );
        if (!result)
          return transport.signal.aborted
            ? undefined
            : this.text('Installation cancelled.', '已取消安装。');
        return installing
          ? this.text(`Installed ${name}.`, `已安装 ${name}。`)
          : this.text(`Uninstalled ${name}.`, `已卸载 ${name}。`);
      },
      installing ? 'single' : 'locked',
    );
  }

  private checkUpdates(state: PanelState, all: boolean): void {
    if (!state.canChange) return;
    const selected = all ? undefined : state.plugin;
    if (!all && !selected) return;
    const plugins = selected
      ? [selected]
      : state.plugins.filter(({ id }) => id !== ZOTERO_NEO_PLUGIN_ID);
    if (!plugins.length) {
      this.showNotice(
        state,
        this.text('No third-party plugins to update.', '没有可检查更新的第三方扩展。'),
      );
      return;
    }
    void this.run(
      state,
      null,
      selected
        ? this.text(`Checking updates for ${selected.name}…`, `正在检查 ${selected.name} 的更新…`)
        : this.text('Checking plugin updates…', '正在检查扩展更新…'),
      async (next, signal) => {
        const tally = all
          ? {
              updated: [] as string[],
              current: [] as string[],
              skipped: [] as string[],
              errors: [] as string[],
              failed: 0,
            }
          : null;
        for (const [index, plugin] of plugins.entries()) {
          const { name } = plugin;
          const transport = next(name, all ? `${index + 1}/${plugins.length}` : undefined);
          if (!transport.isCurrent()) break;
          try {
            const result = this.recordRestart(await updateExtension(plugin, transport));
            if (!this.isOpenView(state)) return;
            if (!tally) {
              if (typeof result === 'object' && result)
                return this.text(`Updated ${name}.`, `已更新 ${name}。`);
              if (transport.signal.aborted) return;
              if (result === 'current')
                return this.text(`No update available for ${name}.`, `${name} 已是最新版本。`);
              if (result === 'skipped')
                return this.text(
                  `${name} has no supported update source.`,
                  `${name} 没有受支持的更新来源。`,
                );
              return this.text('Update cancelled.', '已取消更新。');
            }
            if (result) tally[typeof result === 'string' ? result : 'updated'].push(name);
            else if (!transport.signal.aborted) {
              tally.failed += 1;
              tally.errors.push(this.text(`${name}: update cancelled.`, `${name}：已取消更新。`));
            }
          } catch (error) {
            if (!tally) throw error;
            if (!this.isOpenView(state)) {
              if (error instanceof ExtensionSourceWriteError) this.recordRestart(error);
              return;
            }
            if (transport.signal.aborted && !(error instanceof ExtensionSourceWriteError)) break;
            const message = this.operationError(error);
            if (error instanceof ExtensionSourceWriteError && error.change === 'install') {
              tally.updated.push(name);
              tally.errors.push(`${name}: ${message}`);
            } else {
              tally.failed += 1;
              tally.errors.push(
                this.text(`${name} failed: ${message}`, `${name} 更新失败：${message}`),
              );
            }
          }
        }
        if (!tally) return;
        const { updated, current, skipped, failed, errors } = tally;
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
        const stopped = signal.aborted;
        return {
          report,
          notice: this.text(
            `${stopped ? 'Update check stopped' : 'Update check finished'}: ${updated.length} updated, ${current.length} current, ${skipped.length} skipped, ${failed} failed.`,
            `${stopped ? '已停止检查更新' : '更新检查已完成'}：${updated.length} 个已更新，${current.length} 个已是最新版本，${skipped.length} 个已跳过，${failed} 个失败。`,
          ),
        };
      },
      all ? 'batch' : 'single',
    );
  }

  private async run(
    state: PanelState,
    inline: ExtensionPanelInline | null,
    notice: string,
    action: (
      next: (name?: string, fraction?: string) => ExtensionTransport,
      signal: AbortSignal,
    ) => Promise<OperationOutcome | undefined>,
    cancellation: 'locked' | 'single' | 'batch' = 'single',
  ): Promise<void> {
    if (!this.isOpenView(state) || state.busy || state.inline !== inline) return;
    const { overlay } = state;
    const resolving = inline?.kind === 'source';
    const buttonFocused = overlay.ownerDocument.activeElement?.localName === 'button';
    const operation: ExtensionPanelOperation = {
      controller: createExtensionAbortController(),
      cancel: cancellation === 'locked' ? null : undefined,
    };
    // Claim the operation before a render or focus restoration can re-enter the panel.
    state.operation = operation;
    if (!resolving) state.inline = null;
    state.notice = notice;
    state.report = [];
    const showing = () => this.isOpenView(state) && state.operation === operation;
    const signal = operation.controller.signal;
    const isCurrent = () => showing() && !signal.aborted;
    let step: ExtensionTransport | undefined;
    const next = (name = '', fraction?: string): ExtensionTransport => {
      const title = fraction ? `${name} (${fraction})` : name;
      const label = fraction ? `${name}（${fraction}）` : name;
      const current = () => isCurrent() && step === transport;
      const transport: ExtensionTransport = {
        signal,
        isCurrent: current,
        progress: (bytes, total) => {
          if (!name || !current()) return;
          const count = `${bytes}${total > 0 ? ` / ${total}` : ''}`;
          this.showNotice(
            state,
            this.text(`Downloading ${title}: ${count} bytes`, `正在下载 ${label}：${count} 字节`),
          );
        },
        registerCancel: (cancel) => {
          if (!current()) {
            cancel?.();
            return;
          }
          operation.cancel = cancel ?? (cancellation === 'batch' ? undefined : null);
          if (!cancel && cancellation === 'single') {
            // Do not render on the native approval callback's stack.
            void Promise.resolve().then(() => {
              if (!showing()) return;
              const stop = state.view?.getElement('operation-stop');
              const restoreFocus = stop && overlay.ownerDocument.activeElement === stop;
              this.render(state);
              if (
                restoreFocus &&
                showing() &&
                !overlay.contains(overlay.ownerDocument.activeElement)
              )
                overlay.focus();
            });
          }
        },
      };
      if (isCurrent()) {
        step = transport;
        if (fraction) {
          operation.cancel = undefined;
          this.showNotice(state, this.text(`Checking ${title}…`, `正在检查 ${label}…`));
        }
      }
      return transport;
    };
    let outcome: OperationOutcome | undefined;
    try {
      this.render(state);
      if (isCurrent()) {
        if (resolving) state.sourceInput?.focus();
        else if (buttonFocused || inline) overlay.focus();
      }
      if (isCurrent()) outcome = await action(next, signal);
    } catch (error) {
      if (!signal.aborted || error instanceof ExtensionSourceWriteError)
        outcome = this.operationError(error);
    } finally {
      if (showing()) {
        step = undefined;
        operation.cancel = null;
        if (resolving) state.operation = null;
        if (typeof outcome === 'object' && 'kind' in outcome) {
          state.notice = '';
          this.setInline(state, outcome);
        } else {
          if (typeof outcome === 'object') {
            state.notice = outcome.notice;
            state.report = outcome.report;
          } else if (outcome !== undefined) state.notice = outcome;
          else if (signal.aborted) state.notice = this.text('Operation stopped.', '操作已停止。');
          if (resolving) this.render(state);
          else await this.load(state, true);
        }
      }
    }
  }

  private stopOperation(state: PanelState, dismissed = false): void {
    const operation = state.stoppable;
    if (!operation) return;
    const restoreFocus =
      dismissed || state.overlay?.ownerDocument.activeElement?.localName === 'button';
    // A lookup cannot mutate the host. Invalidate it now even if it ignores abort.
    const lookup = state.inline?.kind === 'source';
    const retained = lookup ? null : operation;
    const inline = dismissed ? null : state.inline;
    if (dismissed && state.composing === state.sourceInput) state.composing = null;
    state.operation = retained;
    state.inline = inline;
    state.notice = lookup
      ? this.text('Operation stopped.', '操作已停止。')
      : this.text('Stopping…', '正在停止…');
    try {
      this.abortOperation(operation);
    } catch (error) {
      reportDiagnosticError(this.#host.logger, 'Plugin manager cancellation failed', error);
    }
    const current = () =>
      this.isOpenView(state) && state.operation === retained && state.inline === inline;
    if (!current()) return;
    this.render(state);
    if (restoreFocus && current()) (state.sourceInput ?? state.overlay)?.focus();
  }

  private abortOperation(operation: ExtensionPanelOperation): void {
    const cancel = operation.cancel;
    operation.cancel = null;
    operation.controller.abort();
    if (typeof cancel === 'function') cancel();
  }

  // A native mutation receipt outlives the opening that requested it.
  private recordRestart<T extends { readonly pendingRestart: boolean } | string | null>(
    result: T,
  ): T {
    this.#needsRestart ||= typeof result === 'object' && !!result?.pendingRestart;
    return result;
  }

  private operationError(error: unknown): string {
    if (error instanceof ExtensionSourceWriteError) this.recordRestart(error);
    reportDiagnosticError(this.#host.logger, 'Plugin manager operation failed', error);
    return extensionErrorText(error, this.#host.language() === 'zh-CN');
  }

  private setEnabled(state: PanelState, enabled: boolean): void {
    const plugin = state.plugin;
    if (!plugin || !state.canChange) return;
    const { name } = plugin;
    const [working, done, label] = enabled ? ENABLE_FEEDBACK : DISABLE_FEEDBACK;
    if (plugin.enabled === enabled) {
      this.showNotice(
        state,
        this.text(`${name} is already ${done.toLowerCase()}.`, `${name} 已${label}。`),
      );
      return;
    }
    if (!(enabled ? plugin.canEnable : plugin.canDisable)) {
      this.showNotice(
        state,
        !enabled && plugin.id === ZOTERO_NEO_PLUGIN_ID
          ? this.text(
              'Zotero Neo cannot disable itself from inside Plugin Manager.',
              '不能在扩展管理器中停用 Zotero Neo 自身。',
            )
          : this.text(`${name} cannot be ${done.toLowerCase()}.`, `无法${label} ${name}。`),
      );
      return;
    }
    void this.run(
      state,
      null,
      this.text(`${working} ${name}…`, `正在${label} ${name}…`),
      async () => {
        await setPluginEnabled(plugin.id, enabled);
        return this.text(`${done} ${name}.`, `已${label} ${name}。`);
      },
      'locked',
    );
  }

  private openPluginResource(
    state: PanelState,
    kind: InfoLink | 'settings',
    feedback = true,
  ): void {
    const plugin = state.plugin;
    if (!plugin || !state.ready) return;
    const label = kind === 'git-log' ? 'git log' : kind;
    const link = EXTENSION_LINKS.find(([resource]) => resource === kind);
    const target = link
      ? plugin[link[2]]
      : kind === 'settings'
        ? plugin.preferencePaneID
        : undefined;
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
    if (feedback && this.isOpenView(state) && state.ready) this.showNotice(state, notice);
  }

  private select(state: PanelState, index: number): void {
    state.select(index);
    this.render(state, 'selection');
  }

  private revealSelection(state: PanelState): void {
    if (!this.isOpenView(state)) return;
    if (state.inline?.kind === 'choose') {
      state.view?.getElement('install-selected')?.scrollIntoView({ block: 'nearest' });
    } else if (!state.inline && !state.loading && !state.error) {
      state.list?.children[state.selected]?.scrollIntoView({ block: 'nearest' });
    }
  }

  private render(state: PanelState, target?: PluginContext | 'selection'): void {
    state.view?.update(this.model(state, target === 'selection' ? undefined : target));
    if (target === 'selection') this.revealSelection(state);
  }

  private showNotice(state: PanelState, notice: string): void {
    state.notice = notice;
    this.render(state);
  }

  private model(state: PanelState, context?: PluginContext): ExtensionsReactModel {
    const plugin = state.plugin;
    const bindings = this.#host.bindings();
    const language = this.#host.language();
    const actions: string[] = [];
    if (plugin) {
      const available: ActionId[] = ['pluginsUpdate'];
      if (plugin.canUninstall) available.push('pluginsUninstall');
      if (!plugin.enabled && plugin.canEnable) available.push('pluginsEnable');
      if (plugin.enabled && plugin.canDisable) available.push('pluginsDisable');
      if (plugin.preferencePaneID) available.push('pluginsPreferences');
      for (const [, , field, action] of EXTENSION_LINKS) {
        if (action && plugin[field]) available.push(action);
      }
      for (const action of available) {
        const keys = shortcutsForAction(bindings, 'plugins-list', action);
        if (keys.length) actions.push(`${keys.join('/')} ${ACTION_LABELS[action][language]}`);
      }
    }
    const loading = state.loading && !state.plugins.length;
    const inline = state.inline;
    let inlineModel: ExtensionsReactModel['inline'] = null;
    if (inline?.kind === 'source') {
      inlineModel = {
        kind: inline.kind,
        resolving: state.busy,
        curated: CURATED_OPTIONS[language === 'zh-CN' ? 1 : 0],
      };
    } else if (inline?.kind === 'choose') {
      inlineModel = {
        kind: inline.kind,
        selected: inline.selected,
        candidates: inline.candidates.map(({ name, version, expectedVersion }) => ({
          name,
          version: version ?? expectedVersion,
        })),
      };
    } else if (inline?.kind === 'install') {
      const { name, url, version, expectedVersion } = inline.candidate;
      inlineModel = { kind: inline.kind, name, url, version: version ?? expectedVersion };
    } else if (inline) {
      const { name, version } = inline.plugin;
      inlineModel = { kind: inline.kind, name, version };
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
      canStop: !!state.stoppable,
      canInstall: state.ready,
      canUpdate: state.canChange && !!plugin,
      canUpdateAll: state.canChange && state.plugins.some(({ id }) => id !== ZOTERO_NEO_PLUGIN_ID),
      canUninstall: state.canChange && !!plugin?.canUninstall,
      needsRestart:
        this.#needsRestart || state.plugins.some(({ pendingRestart }) => pendingRestart),
      inline: inlineModel,
      notice: state.notice,
      report: state.report,
      loading: state.loading,
      shortcuts: actions.length
        ? `${this.text('Shortcuts', '快捷键')}\n${actions.join('  ·  ')}`
        : this.text('No additional shortcuts available', '没有其他快捷键'),
      footer: this.footer(state, bindings, context),
    };
  }

  private footer(state: PanelState, bindings: BindingSnapshot, context?: PluginContext): string {
    if (state.inline) {
      return state.inline.kind === 'choose'
        ? this.text('↑/↓ Select · Enter Continue · Esc Back', '↑/↓ 选择 · Enter 继续 · Esc 返回')
        : this.text('Enter Continue · Esc Back', 'Enter 继续 · Esc 返回');
    }
    const input = context ? null : state.input;
    const ownedContext =
      context ??
      (input && input.ownerDocument.activeElement === input ? 'plugins-input' : 'plugins-list');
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

  private isOpenView(state: PanelState): state is PanelState & { overlay: HTMLElement } {
    const { overlay } = state;
    return (
      this.#host.isCurrent() &&
      this.#state === state &&
      overlay !== null &&
      overlay.ownerDocument === this.#host.window.document &&
      overlay.isConnected
    );
  }

  private text(english: string, chinese: string): string {
    return this.#host.language() === 'zh-CN' ? chinese : english;
  }
}
