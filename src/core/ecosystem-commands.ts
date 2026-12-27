import type { BindingContext, BindingSnapshot, KeyToken } from './binding-types';

export interface EcosystemCommandContext {
  readonly window: Window;
  readonly surface: string;
  readonly count: number;
}

export interface EcosystemCommandDefinition {
  readonly id: string;
  readonly title: string;
  readonly surfaces: readonly string[];
  readonly defaultBinding?: string;
  isAvailable?(context: EcosystemCommandContext): boolean;
  run(context: EcosystemCommandContext): void | Promise<void>;
}

type CommandSurfaceContext = Omit<EcosystemCommandContext, 'count'>;

export interface EcosystemCommandApi {
  /** Registers the latest definition for a namespaced command until its disposer runs. */
  registerCommand(definition: EcosystemCommandDefinition): () => void;
  /** True only for a usable binding on an attached surface, optionally in one exact owner. */
  isBindingClaimed(commandId: string, owner?: Window): boolean;
  /** Subscribe after changes to registrations, keymap preferences, or attached owners. */
  onHandoverChange(listener: () => void): () => void;
  /** Opts a window into routing for a surface; does not install a keyboard listener. */
  attachCommandSurface(surface: string, owner: Window): () => void;
  /** Call after local handling. A true result means this event was consumed. */
  dispatchKey(event: KeyboardEvent, context: CommandSurfaceContext): boolean;
}

export interface EcosystemPaletteCommand {
  readonly id: string;
  readonly title: string;
  readonly binding: string | null;
  /** Executes only the registration that supplied this row, if still available. */
  run(): boolean;
}

export interface EcosystemOwnedBindings {
  readonly bindings: BindingSnapshot;
  readonly mode: BindingContext;
  readonly prefix?: readonly KeyToken[];
}

export interface EcosystemCommands extends EcosystemCommandApi {
  attachOwnedSurface(
    surface: string,
    owner: Window,
    bindings: () => EcosystemOwnedBindings | null,
  ): () => void;
  dispatchKey(event: KeyboardEvent, context: CommandSurfaceContext, count?: number): boolean;
  resetSurface(context: CommandSurfaceContext): void;
  paletteCommands(context: EcosystemCommandContext): readonly EcosystemPaletteCommand[];
  dispose(): void;
}
