export interface PaperBatchJob {
  readonly signal: AbortSignal;
  checkpoint(): Promise<void>;
  beginCommit(): Promise<void>;
}

type Outcome<T> =
  | { type: 'done'; value: T }
  | { type: 'skipped' }
  | { type: 'failed'; error: unknown };

/** Queue pause survives a skipped document; cancellation wakes all pending checkpoints. */
export class PaperBatchControl {
  readonly #lifetime: AbortController;
  #current?: AbortController;
  #saving = false;
  #paused = false;
  readonly #wakes = new Set<() => void>();

  constructor(readonly createController: () => AbortController) {
    this.#lifetime = createController();
  }

  get signal(): AbortSignal {
    return this.#lifetime.signal;
  }

  get paused(): boolean {
    return this.#paused;
  }

  get canSkip(): boolean {
    return !this.signal.aborted && !this.#saving && this.#current?.signal.aborted === false;
  }

  pause(): void {
    if (!this.signal.aborted && !this.#saving) this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
    for (const wake of this.#wakes) wake();
  }

  skip(): void {
    if (this.canSkip) this.#current?.abort();
  }

  cancel(): void {
    this.#lifetime.abort();
    this.resume();
  }

  async #checkpoint(signal: AbortSignal): Promise<void> {
    while (this.#paused) {
      signal.throwIfAborted();
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => {
        this.#wakes.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      this.#wakes.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      await promise;
    }
    signal.throwIfAborted();
  }

  async runDocument<T>(run: (job: PaperBatchJob) => Promise<T>): Promise<Outcome<T>> {
    while (this.#paused) await this.#checkpoint(this.signal);
    this.signal.throwIfAborted();
    const item = this.createController();
    this.#current = item;
    const abort = () => item.abort(this.signal.reason);
    this.signal.addEventListener('abort', abort, { once: true });
    const { signal } = item;
    try {
      const value = await run({
        signal,
        checkpoint: () => this.#checkpoint(signal),
        // Skip applies before publication starts, not during the atomic replace.
        beginCommit: async () => {
          while (this.#paused) await this.#checkpoint(signal);
          signal.throwIfAborted();
          this.#saving = true;
        },
      });
      return { type: 'done', value };
    } catch (error) {
      this.signal.throwIfAborted();
      return signal.aborted ? { type: 'skipped' } : { type: 'failed', error };
    } finally {
      this.signal.removeEventListener('abort', abort);
      this.#current = undefined;
      this.#saving = false;
    }
  }
}
