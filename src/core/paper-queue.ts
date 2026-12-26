/** Only one ORT arena at a time. A waiting tab must not retain PDF bytes or weights. */
export class PaperQueue {
  readonly #waiting = new Set<() => void>();
  #busy = false;

  async run<T>(signal: AbortSignal, queued: () => void, task: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.#busy) {
      const turn = Promise.withResolvers<void>();
      const cancel = () => {
        if (this.#waiting.delete(turn.resolve)) turn.reject(signal.reason);
      };
      this.#waiting.add(turn.resolve);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        queued();
        await turn.promise;
      } finally {
        this.#waiting.delete(turn.resolve);
        signal.removeEventListener('abort', cancel);
      }
    }
    this.#busy = true;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = this.#waiting.values().next().value;
      if (next) {
        this.#waiting.delete(next);
        next();
      } else this.#busy = false;
    }
  }
}
