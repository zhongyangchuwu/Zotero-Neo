import { CleanupScope, type Cleanup } from '../core/cleanup';
import type { ReaderSidebarSectionDefinition } from '../core/ecosystem-reader';
import { reportDiagnosticError, type Logger } from '../core/logging';
import { isDeadObject, listenToNativeEvent } from '../platform/cross-compartment';
import { readerPrimaryWindow, readerWindow } from '../toolkit/reader/host';
import { readerSidebarSectionAnchor } from '../toolkit/reader/sidebar';
import type { ReaderRuntime } from './types';

interface MountedSection {
  readonly element: HTMLElement;
  release?: Cleanup;
}

interface SidebarSurface {
  readonly window: Window;
  readonly anchor: HTMLElement;
  readonly primaryDocument: Document;
  readonly itemID: number | undefined;
  readonly root: HTMLElement;
  readonly lifetime: CleanupScope;
  readonly mounted: Map<ReaderSidebarSectionDefinition, MountedSection>;
}

export interface ReaderSidebarLifetime {
  sync(): void;
  dispose(): void;
}

export class ReaderSidebarSections {
  readonly #definitions = new Map<string, ReaderSidebarSectionDefinition>();
  readonly #readers = new Set<() => void>();

  constructor(readonly logger: Logger) {}

  register(definition: ReaderSidebarSectionDefinition): Cleanup {
    const id = definition.id.trim();
    const title = definition.title.trim();
    if (!id || !title || typeof definition.mount !== 'function')
      throw new Error('Sidebar section requires id, title, and mount');
    if (this.#definitions.has(id)) throw new Error(`Sidebar section already registered: ${id}`);
    const stored = { id, title, mount: definition.mount };
    this.#definitions.set(id, stored);
    this.#changed();
    return () => {
      if (this.#definitions.get(id) !== stored) return;
      this.#definitions.delete(id);
      this.#changed();
    };
  }

  clear(): void {
    this.#definitions.clear();
    this.#changed();
  }

  attach(reader: ReaderRuntime, isCurrent: () => boolean): ReaderSidebarLifetime {
    let surface: SidebarSurface | undefined;
    const hidden = new WeakSet<Document>();
    let live = true;
    let changed = false;
    let syncing = false;
    const retire = () => {
      const previous = surface;
      surface = undefined;
      if (!previous) return;
      previous.lifetime.dispose();
      for (const [definition, section] of previous.mounted) this.#unmount(definition, section);
      if (!isDeadObject(previous.root)) previous.root.remove();
    };
    const sync = () => {
      changed = true;
      if (syncing) return;
      syncing = true;
      try {
        while (changed) {
          changed = false;
          if (!live || !this.#definitions.size || !isCurrent()) {
            retire();
            continue;
          }
          const window = readerWindow(reader);
          const primary = readerPrimaryWindow(reader);
          const primaryDocument =
            primary && !isDeadObject(primary) && !primary.closed ? primary.document : undefined;
          const anchor =
            window && !isDeadObject(window) && !window.closed
              ? readerSidebarSectionAnchor(window)
              : null;
          const itemID = reader.itemID;
          if (
            surface &&
            (surface.window !== window ||
              surface.anchor !== anchor ||
              surface.primaryDocument !== primaryDocument ||
              surface.itemID !== itemID ||
              hidden.has(surface.primaryDocument) ||
              hidden.has(surface.anchor.ownerDocument) ||
              !surface.root.isConnected)
          ) {
            retire();
            changed = true;
            continue;
          }
          // A disposer may replace the surface or retire the whole Reader.
          if (
            changed ||
            !live ||
            !window ||
            !anchor ||
            !primary ||
            !primaryDocument ||
            hidden.has(primaryDocument) ||
            hidden.has(anchor.ownerDocument)
          )
            continue;
          if (!surface) {
            const root = anchor.ownerDocument.createElement('div');
            root.className = 'neo-reader-sections';
            root.style.cssText = 'flex: 0 0 auto; max-height: 35%; overflow-y: auto;';
            const lifetime = new CleanupScope();
            const attached: SidebarSurface = {
              window,
              anchor,
              primaryDocument,
              itemID,
              root,
              lifetime,
              mounted: new Map(),
            };
            surface = attached;
            const hide: EventListener = (event) => {
              if (surface !== attached || ('persisted' in event && event.persisted)) return;
              if (event.target === primaryDocument) hidden.add(primaryDocument);
              else if (event.target === anchor.ownerDocument) hidden.add(anchor.ownerDocument);
              else return;
              sync();
            };
            if (typeof window.addEventListener === 'function')
              listenToNativeEvent(lifetime, window, 'pagehide', hide);
            if (primary !== window && typeof primary.addEventListener === 'function')
              listenToNativeEvent(lifetime, primary, 'pagehide', hide);
            anchor.before(root);
          }
          const target = surface;
          for (const [definition, section] of target.mounted) {
            if (this.#definitions.get(definition.id) === definition) continue;
            target.mounted.delete(definition);
            this.#unmount(definition, section);
          }
          for (const definition of this.#definitions.values()) {
            if (changed || !live || !isCurrent()) break;
            if (!target.mounted.has(definition)) this.#mount(reader, target, definition);
          }
        }
      } catch (error) {
        reportDiagnosticError(this.logger, 'Reader sidebar attachment failed', error);
      } finally {
        syncing = false;
      }
    };
    this.#readers.add(sync);
    return {
      sync,
      dispose: () => {
        if (!live) return;
        live = false;
        this.#readers.delete(sync);
        sync();
      },
    };
  }

  #mount(
    reader: ReaderRuntime,
    surface: SidebarSurface,
    definition: ReaderSidebarSectionDefinition,
  ): void {
    const { root: host, window } = surface;
    const document = host.ownerDocument;
    const element = document.createElement('details');
    element.dataset.neoReaderSection = definition.id;
    element.open = true;
    const summary = document.createElement('summary');
    summary.textContent = definition.title;
    const root = document.createElement('div');
    element.append(summary, root);
    const mounted: MountedSection = { element };
    surface.mounted.set(definition, mounted);
    try {
      host.append(element);
      const release = definition.mount({ reader, window, root });
      if (typeof release === 'function') mounted.release = release;
    } catch (error) {
      if (!isDeadObject(element)) element.remove();
      reportDiagnosticError(this.logger, `Reader sidebar section ${definition.id} failed`, error);
    }
  }

  #unmount(definition: ReaderSidebarSectionDefinition, section: MountedSection): void {
    try {
      section.release?.();
    } catch (error) {
      reportDiagnosticError(
        this.logger,
        `Reader sidebar section ${definition.id} cleanup failed`,
        error,
      );
    } finally {
      if (!isDeadObject(section.element)) section.element.remove();
    }
  }

  #changed(): void {
    for (const sync of this.#readers) sync();
  }
}
