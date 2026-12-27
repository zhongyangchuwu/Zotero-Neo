import type { Cleanup } from '../core/cleanup';
import type { ReaderOverlayOwnerDefinition } from '../core/ecosystem-reader';
import { reportDiagnosticError, type Logger } from '../core/logging';
import { leaseReaderInternalLinks } from '../toolkit/reader/document-source';
import type { ReaderRuntime } from './types';

type OverlayHit = (pageIndex: number, x: number, y: number) => boolean;
const FIGURE_OWNER = 'neo.figures';

export interface ReaderOverlayPresentation {
  registerFigures(owns: OverlayHit): Cleanup;
  dispose(): void;
}

/** External owners span Reader sessions; the built-in owner belongs to one displayed PDF. */
export class ReaderOverlayBroker {
  readonly #owners = new Map<string, ReaderOverlayOwnerDefinition>();
  readonly #views = new Set<() => void>();
  #ordered: readonly ReaderOverlayOwnerDefinition[] = [];

  constructor(readonly logger: Logger) {}

  register(definition: ReaderOverlayOwnerDefinition): Cleanup {
    const { priority, owns } = definition;
    const id = definition.id.trim();
    if (!id || !Number.isFinite(priority) || typeof owns !== 'function')
      throw new Error('Overlay owner requires id, finite priority, and owns');
    if (id === FIGURE_OWNER || this.#owners.has(id))
      throw new Error(`Overlay owner already registered: ${id}`);
    const owner = { id, priority, owns };
    this.#owners.set(id, owner);
    this.#changed();
    return () => {
      if (this.#owners.get(id) !== owner) return;
      this.#owners.delete(id);
      this.#changed();
    };
  }

  clear(): void {
    this.#owners.clear();
    this.#changed();
  }

  attach(reader: ReaderRuntime, window: Window, current: () => boolean): ReaderOverlayPresentation {
    let figures: ReaderOverlayOwnerDefinition | undefined;
    let release: Cleanup | undefined;
    let ordered: readonly ReaderOverlayOwnerDefinition[] = [];
    const owns: OverlayHit = (pageIndex, x, y) => {
      if (!current()) return false;
      for (const owner of ordered) {
        if (owner !== figures && this.#owners.get(owner.id) !== owner) continue;
        let hit = false;
        try {
          hit = owner.owns({ reader, window, pageIndex, x, y });
        } catch {
          // An extension predicate cannot break native link handling.
        }
        if (!current() || !this.#views.has(sync)) return false;
        if (hit === true && (owner === figures || this.#owners.get(owner.id) === owner))
          return true;
      }
      return false;
    };
    const retire = () => {
      const dispose = release;
      release = undefined;
      try {
        dispose?.();
      } catch (error) {
        reportDiagnosticError(this.logger, 'Reader overlay release failed', error);
      }
    };
    const sync = () => {
      ordered = figures ? orderOwners([...this.#ordered, figures]) : this.#ordered;
      if (!ordered.length || !current()) {
        retire();
      } else if (!release) {
        try {
          const acquired = leaseReaderInternalLinks(window, owns);
          if (this.#views.has(sync) && ordered.length && current()) release = acquired;
          else acquired?.();
        } catch (error) {
          reportDiagnosticError(this.logger, 'Reader overlay attachment failed', error);
        }
      }
    };
    this.#views.add(sync);
    sync();
    return {
      registerFigures: (owns) => {
        if (!this.#views.has(sync) || !current()) throw new Error('Reader view retired');
        const owner: ReaderOverlayOwnerDefinition = {
          id: FIGURE_OWNER,
          priority: 0,
          owns: ({ pageIndex, x, y }) => owns(pageIndex, x, y),
        };
        figures = owner;
        sync();
        return () => {
          if (figures !== owner) return;
          figures = undefined;
          sync();
        };
      },
      dispose: () => {
        if (!this.#views.delete(sync)) return;
        ordered = [];
        figures = undefined;
        retire();
      },
    };
  }

  #changed(): void {
    this.#ordered = orderOwners([...this.#owners.values()]);
    for (const sync of this.#views) sync();
  }
}

function orderOwners(owners: ReaderOverlayOwnerDefinition[]): ReaderOverlayOwnerDefinition[] {
  return owners.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
}
