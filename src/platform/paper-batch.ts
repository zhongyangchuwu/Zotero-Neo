import type { PageInfo } from '../../packages/reader-ui/model';
import { openPdfSource } from '../toolkit/pdf-source';
import { CleanupFailure, CleanupScope } from '../core/cleanup';
import type { NeoBatchAdmission } from '../core/neo-api';
import { PaperBatchControl, type PaperBatchJob } from '../core/paper-batch-control';
import { createAbortController } from './abort-controller';
import { isDeadObject, nativeObjectIdentity } from './cross-compartment';
import {
  mountPaperBatch,
  type BatchAction,
  type BatchProblem,
  type BatchViewState,
  type PaperBatchView,
} from './paper-batch-view';
import { withPaperBatch } from './paper-engine';
import { paperModelInstalled } from './paper-model';
import { withIndexPdf } from './paper-pdf-lease';
import { quickPaper } from './paper-quick';
import { isLivePDF, PaperSourceError, verifyPaperSource } from './paper-source';
import { createPaperStorage } from './paper-storage';
import { indexChanged, rememberPaper } from './visual-catalog';
import { unregisterZoteroMenu } from './zotero-app';

const MAX_PDF_BYTES = 256 * 1024 * 1024;
type MenuKind = 'item' | 'collection';
type Scan = Parameters<Parameters<typeof withPaperBatch>[2]>[0];

interface Target {
  id: number;
  title: string;
}

interface Session {
  readonly owner: Window;
  readonly scope: CleanupScope;
  readonly control: PaperBatchControl;
  readonly data: BatchViewState;
  view?: PaperBatchView;
  targets: Target[];
}

// Zotero 11 supplies collectionTreeRows; the old singular getter warns or throws.
function selectedCollection(context: object): Zotero.Collection | undefined {
  const { collectionTreeRows: rows } = context as {
    collectionTreeRows?: { isCollection(): boolean; ref: Zotero.Collection }[];
  };
  if (rows?.length === 1 && rows[0].isCollection()) return rows[0].ref;
}

function hasPDF(item: Zotero.Item): boolean {
  return item.isRegularItem()
    ? !item.deleted && item.getAttachments().some((id) => isLivePDF(Zotero.Items.get(id)))
    : isLivePDF(item);
}

function batchTargets(items: readonly Zotero.Item[]): Target[] {
  const pdfs = new Map<number, Target>();
  function add(item: Zotero.Item | false) {
    if (!isLivePDF(item) || pdfs.has(item.id)) return;
    const title = item.parentItem?.getDisplayTitle() || item.getDisplayTitle();
    pdfs.set(item.id, { id: item.id, title });
  }
  for (const item of items) {
    if (item.deleted) continue;
    if (item.isRegularItem()) {
      for (const id of item.getAttachments()) add(Zotero.Items.get(id));
    } else add(item);
  }
  return [...pdfs.values()].sort((a, b) => a.id - b.id);
}

class ItemFailure extends Error {
  constructor(readonly problem: BatchProblem) {
    super(problem);
  }
}

/** One serial queue for both confirmed native batches and background API requests. */
export class PaperBatch {
  readonly #menus = new Map<MenuKind, string>();
  readonly #pending: { session: Session; force: boolean; showProgress: boolean }[] = [];
  readonly #scheduled = new Set<number>();
  #admitting = Promise.resolve();
  #session?: Session;
  #active?: Session;
  #running?: Promise<void>;
  #blocked = false;
  #generation = 0;

  constructor(readonly translate: (key: string) => string) {}

  register(pluginID: string): void {
    if (!Zotero.MenuManager) return;
    for (const kind of ['item', 'collection'] as const) {
      if (this.#menus.has(kind)) continue;
      const menu = Zotero.MenuManager.registerMenu({
        menuID: `neo-paper-batch-${kind}`,
        pluginID,
        target: `main/library/${kind}`,
        menus: [
          {
            menuType: 'menuitem',
            onShowing: (_, context) => {
              const { menuElem } = context;
              if (!menuElem) return;
              const visible =
                kind === 'item' ? !!context.items?.some(hasPDF) : !!selectedCollection(context);
              menuElem.setAttribute('data-neo-paper-batch-menu', kind);
              menuElem.setAttribute(
                'label',
                this.translate(
                  kind === 'item' ? 'paperBatch.menuItem' : 'paperBatch.menuCollection',
                ),
              );
              context.setVisible(visible);
              context.setEnabled(
                !this.#blocked && !this.#active && this.#session?.data.state !== 'confirm',
              );
            },
            onCommand: (_, context) => {
              const window = context.menuElem?.ownerDocument.defaultView;
              if (
                !window ||
                this.#blocked ||
                !this.#menus.has(kind) ||
                this.#active ||
                this.#session?.data.state === 'confirm'
              )
                return;
              const owner = nativeObjectIdentity<Window>(window);
              if (isDeadObject(owner) || owner.closed) return;
              if (kind === 'item') {
                const targets = batchTargets(context.items ?? []);
                if (targets.length) this.#open(owner, targets);
              } else {
                const collection = selectedCollection(context);
                if (collection)
                  this.#open(owner, batchTargets(collection.getChildItems(false, false)));
              }
            },
          },
        ],
      });
      if (menu) this.#menus.set(kind, menu);
    }
  }

  enqueue(
    owner: Window,
    attachmentIDs: readonly number[],
    force: boolean,
    assertOpen: () => void,
    showProgress = false,
  ): Promise<NeoBatchAdmission> {
    if (this.#blocked) return Promise.resolve({ queued: 0, skipped: attachmentIDs.length });
    const generation = this.#generation;
    const check = () => {
      assertOpen();
      if (generation !== this.#generation) throw new Error('Paper batch admission cancelled');
    };
    // Limit file hashing/cache admission to one request at a time, independent of the scan.
    const admission = this.#admitting.then(() =>
      this.#admit(owner, attachmentIDs, force, check, showProgress),
    );
    this.#admitting = admission.then(
      () => {},
      () => {},
    );
    return admission;
  }

  async #admit(
    owner: Window,
    attachmentIDs: readonly number[],
    force: boolean,
    assertOpen: () => void,
    showProgress: boolean,
  ): Promise<NeoBatchAdmission> {
    const targets: Target[] = [];
    assertOpen();
    const mode = (await paperModelInstalled()) ? 'precise' : 'quick';
    assertOpen();
    try {
      for (const id of attachmentIDs) {
        if (this.#scheduled.has(id)) continue;
        const item = await Zotero.Items.getAsync(id);
        assertOpen();
        if (!isLivePDF(item)) continue;
        try {
          const { hash } = await verifyPaperSource(item, assertOpen, MAX_PDF_BYTES);
          if (!force && (await createPaperStorage(owner, hash).hasCurrentIndex(mode))) {
            assertOpen();
            continue;
          }
        } catch {
          assertOpen();
          continue;
        }
        assertOpen();
        // A manually confirmed batch may have claimed this ID during file IO.
        if (this.#scheduled.has(id) || !isLivePDF(item)) continue;
        const title = item.parentItem?.getDisplayTitle() || item.getDisplayTitle();
        this.#scheduled.add(id);
        targets.push({ id, title });
      }
      if (targets.length)
        this.#schedule(this.#createSession(owner, targets, 'queued'), force, showProgress);
    } catch (error) {
      for (const { id } of targets) this.#scheduled.delete(id);
      throw error;
    }
    return { queued: targets.length, skipped: attachmentIDs.length - targets.length };
  }

  #schedule(session: Session, force: boolean, showProgress = false): void {
    session.data.state = 'queued';
    this.#pending.push({ session, force, showProgress });
    this.#render(session);
    this.#pump();
  }

  #pump(): void {
    if (this.#blocked || this.#active) return;
    const next = this.#pending.shift();
    if (!next) return;
    this.#active = next.session;
    const run = this.#run(next.session, next.force, next.showProgress);
    this.#running = run;
    const retire = () => {
      if (this.#running === run) this.#running = undefined;
    };
    void run.then(retire, retire);
  }

  #open(owner: Window, targets: Target[]): void {
    const parent = owner.document.getElementById('appcontent');
    if (!parent) return;
    this.#mount(parent, this.#createSession(owner, targets, 'confirm'));
  }

  #mount(parent: Element, session: Session): void {
    this.#retire();
    this.#session = session;
    try {
      session.view = mountPaperBatch(parent, session.scope, this.translate, (action, force) =>
        this.#act(session, action, force),
      );
      this.#render(session);
    } catch (error) {
      this.#retire();
      throw error;
    }
  }

  #createSession(owner: Window, targets: Target[], state: 'confirm' | 'queued'): Session {
    const scope = new CleanupScope();
    const session: Session = {
      owner,
      scope,
      control: new PaperBatchControl(createAbortController),
      targets,
      data: {
        state,
        phase: 'preparing',
        total: targets.length,
        position: 0,
        title: '',
        page: 0,
        pages: 0,
        indexed: 0,
        skipped: 0,
        failed: 0,
        canSkip: false,
      },
    };
    scope.add(() => this.#cancel(session));
    try {
      scope.addEventListener(owner, 'unload', (event) => {
        if (!event.target) return;
        const target = nativeObjectIdentity(event.target);
        if (target === owner || target === nativeObjectIdentity(owner.document)) this.close(owner);
      });
    } catch (error) {
      scope.dispose();
      throw error;
    }
    return session;
  }

  #act(session: Session, action: BatchAction, force: boolean): void {
    if (session !== this.#session) return;
    const { control, data } = session;
    const scheduled =
      this.#active === session || this.#pending.some((pending) => pending.session === session);
    switch (action) {
      case 'start':
        if (this.#blocked || data.state !== 'confirm' || !data.total) return;
        session.targets = session.targets.filter((target) => {
          if (this.#scheduled.has(target.id)) return false;
          this.#scheduled.add(target.id);
          return true;
        });
        data.skipped += data.total - session.targets.length;
        data.total = session.targets.length;
        if (data.total) this.#schedule(session, force);
        else {
          data.state = 'completed';
          this.#render(session);
        }
        return;
      case 'close':
        if (!scheduled) this.#retire();
        return;
      case 'pause':
        if (scheduled) control.pause();
        break;
      case 'resume':
        if (scheduled) control.resume();
        break;
      case 'skip':
        if (scheduled) control.skip();
        break;
      case 'cancel':
        if (scheduled) this.#cancel(session);
        break;
    }
    this.#render(session);
  }

  #render(session: Session): void {
    if (!session.view || isDeadObject(session.owner) || session.owner.closed) return;
    const { control, data } = session;
    data.canSkip = control.canSkip;
    if (this.#active === session || this.#pending.some((pending) => pending.session === session)) {
      data.state = control.signal.aborted
        ? 'cancelling'
        : control.paused
          ? 'paused'
          : data.position
            ? 'running'
            : 'queued';
    }
    session.view.render(data);
  }

  async #run(session: Session, force: boolean, showProgress: boolean): Promise<void> {
    const { owner, control, data } = session;
    let draining: Promise<void> | undefined;
    try {
      // An explicit user command can display progress without a second
      // confirmation. Never displace a pending native confirmation or batch.
      if (
        showProgress &&
        this.#session?.data.state !== 'confirm' &&
        this.#session?.data.state !== 'queued'
      ) {
        const parent = owner.document.getElementById('appcontent');
        if (parent) this.#mount(parent, session);
      }
      const mode = (await paperModelInstalled()) ? 'precise' : 'quick';
      control.signal.throwIfAborted();
      const perform = (scan: Scan) => {
        draining = this.#drain(session, scan, force, mode);
        return draining;
      };
      if (mode === 'precise') await withPaperBatch(owner, control.signal, perform);
      else await perform((job) => this.#quick(owner, job));
      data.state = control.signal.aborted ? 'cancelled' : 'completed';
    } catch {
      // Engine admission is released on abort, even if local IO is still
      // settling. Keep the native queue exclusive until its work drains.
      await draining?.catch(() => {});
      data.state = control.signal.aborted ? 'cancelled' : 'failed';
    } finally {
      this.#active = undefined;
      this.#releaseTargets(session);
      try {
        if (this.#session !== session) session.scope.dispose();
        this.#render(session);
      } finally {
        this.#pump();
      }
    }
  }

  #quick(owner: Window, job: Parameters<Scan>[0]): ReturnType<Scan> {
    const { hash, signal } = job;
    return withIndexPdf(signal, async () => {
      const source = await openPdfSource(
        async () => {
          const bytes = await job.read();
          const digest = await owner.crypto.subtle.digest('SHA-256', bytes);
          if (
            Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('') !==
            hash
          )
            throw new ItemFailure('changed');
          return bytes;
        },
        signal,
        owner,
        { useWasm: false },
      );
      const pages: PageInfo[] = [];
      try {
        const index = await quickPaper({
          hash,
          signal,
          progress: job.progress,
          source: {
            pageCount: source.pageCount,
            async readQuickPage(number, check, needPainting) {
              await job.checkpoint();
              return source.readQuickPage(number, check, needPainting);
            },
          },
          onPage: (page) => pages.push({ ...page, box: [...page.box] }),
        });
        return { index, pages };
      } finally {
        await source.destroy();
      }
    });
  }

  async #drain(
    session: Session,
    scan: Scan,
    force: boolean,
    mode: 'quick' | 'precise',
  ): Promise<void> {
    const { control, data } = session;
    for (const target of session.targets) {
      const outcome = await control.runDocument((job) => {
        data.position += 1;
        data.title = target.title;
        data.phase = 'preparing';
        data.page = 0;
        data.pages = 0;
        data.result = undefined;
        this.#render(session);
        return this.#index(session, target, job, scan, force, mode);
      });
      if (outcome.type === 'done') {
        data.result = outcome.value;
        if (outcome.value === 'indexed') data.indexed += 1;
        else data.skipped += 1;
      } else if (outcome.type === 'skipped') {
        data.result = 'skipped';
        data.skipped += 1;
      } else {
        data.result = 'error';
        data.failed += 1;
        const problem = outcome.error instanceof ItemFailure ? outcome.error.problem : 'scanFailed';
        session.view?.showError(target.title, problem, data.failed);
      }
      this.#render(session);
      if (data.result === 'indexed') await indexChanged(control.signal);
    }
  }

  async #index(
    session: Session,
    target: Target,
    job: PaperBatchJob,
    scan: Scan,
    force: boolean,
    mode: 'quick' | 'precise',
  ) {
    const { signal, checkpoint, beginCommit } = job;
    const { owner, data } = session;
    let problem: BatchProblem = 'unreadable';
    try {
      const item = await Zotero.Items.getAsync(target.id);
      await checkpoint();
      const { path, size, hash } = await verifyPaperSource(item, checkpoint, MAX_PDF_BYTES);

      problem = 'storageFailed';
      const storage = createPaperStorage(owner, hash);
      const cached = !force && (await storage.hasCurrentIndex(mode));
      await checkpoint();
      problem = 'scanFailed';
      const detected = cached
        ? undefined
        : await scan({
            hash,
            read: async () => {
              try {
                await checkpoint();
                const bytes = (await IOUtils.read(path, {
                  // Gecko reserves maxBytes even for a small attachment.
                  maxBytes: (size ?? MAX_PDF_BYTES) + 1,
                })) as Uint8Array<ArrayBuffer>;
                if (bytes.length > MAX_PDF_BYTES) throw new ItemFailure('tooLarge');
                // The raster worker verifies the hash of the transferred bytes before parsing.
                if (size !== undefined && bytes.length !== size) throw new ItemFailure('changed');
                await checkpoint();
                return bytes;
              } catch (error) {
                signal.throwIfAborted();
                throw error instanceof ItemFailure ? error : new ItemFailure('unreadable');
              }
            },
            signal,
            progress: (update) => {
              if (signal.aborted) return;
              data.phase = update.phase;
              data.page = update.page;
              data.pages = update.totalPages;
              this.#render(session);
            },
            checkpoint,
          });
      await beginCommit();
      problem = 'storageFailed';
      data.phase = 'saving';
      this.#render(session);
      if (detected) await storage.write(`index.${hash}.json`, detected.index, signal);
      signal.throwIfAborted();
      await rememberPaper(owner, hash, target.id, detected?.pages, signal);
      return cached ? 'cached' : 'indexed';
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PaperSourceError) throw new ItemFailure(error.problem);
      throw error instanceof ItemFailure ? error : new ItemFailure(problem);
    }
  }

  /** Stop admissions and wait through local IO and engine teardown before deleting model files. */
  async withAdmissionStopped(run: () => Promise<void>): Promise<void> {
    if (this.#blocked) throw new Error('Paper batch is already suspended');
    this.#blocked = true;
    this.#generation++;
    try {
      while (this.#pending.length) this.#pending[0].session.scope.dispose();
      this.#active?.control.cancel();
      await Promise.all([this.#admitting, this.#running]);
      await run();
    } finally {
      this.#blocked = false;
    }
  }

  close(owner: Window): void {
    const identity = nativeObjectIdentity(owner);
    if (this.#session?.owner === identity) this.#retire();
    for (let i = this.#pending.length - 1; i >= 0; i--) {
      const { session } = this.#pending[i];
      if (session.owner === identity) session.scope.dispose();
    }
    if (this.#active?.owner === identity) this.#active.scope.dispose();
  }

  #releaseTargets(session: Session): void {
    for (const { id } of session.targets) this.#scheduled.delete(id);
    session.targets = [];
  }

  #cancel(session: Session): void {
    session.control.cancel();
    const waiting = this.#pending.findIndex((pending) => pending.session === session);
    if (waiting < 0) return;
    this.#pending.splice(waiting, 1);
    this.#releaseTargets(session);
    session.data.state = 'cancelled';
  }

  #retire(): void {
    const session = this.#session;
    if (!session) return;
    this.#session = undefined;
    session.view = undefined;
    session.scope.dispose();
  }

  destroy(): void {
    this.#retire();
    while (this.#pending.length) this.#pending[0].session.scope.dispose();
    this.#active?.scope.dispose();
    const failure = new CleanupFailure();
    for (const menu of this.#menus.values()) {
      failure.run(() => unregisterZoteroMenu(menu));
    }
    this.#menus.clear();
    failure.rethrow();
  }
}
