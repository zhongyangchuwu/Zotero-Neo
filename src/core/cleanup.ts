export type Cleanup = () => void;

/** Finishes a multi-owner retirement before propagating its first failure unchanged. */
export class CleanupFailure {
  #failed = false;
  #error: unknown;

  run(cleanup: Cleanup): void {
    try {
      cleanup();
    } catch (error) {
      this.record(error);
    }
  }

  record(error: unknown): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#error = error;
  }

  rethrow(): void {
    if (this.#failed) throw this.#error;
  }
}

export class CleanupScope {
  readonly #cleanups: Cleanup[] = [];
  #disposed = false;

  add(cleanup: Cleanup): Cleanup {
    if (this.#disposed) {
      cleanup();
      return cleanup;
    }
    this.#cleanups.push(cleanup);
    return cleanup;
  }

  addEventListener(
    target: EventTarget,
    type: string,
    listener: EventListener,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (this.#disposed) return;
    const remove = () => target.removeEventListener(type, listener, options);
    try {
      target.addEventListener(type, listener, options);
    } catch (error) {
      // A host adapter can register the listener and then throw.
      try {
        remove();
      } catch {}
      throw error;
    }
    this.add(remove);
  }

  addTimeout(cancel: () => void): void {
    this.add(cancel);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (let index = this.#cleanups.length - 1; index >= 0; index -= 1) {
      try {
        this.#cleanups[index]();
      } catch {
        // Cleanup is best-effort; remaining resources must still be released.
      }
    }
    this.#cleanups.length = 0;
  }

  get disposed(): boolean {
    return this.#disposed;
  }
}
