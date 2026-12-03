import type {
  HistoryDecision,
  NativeHardNavigationReceipt,
  NavigationAttempt,
  NavigationCause,
  NavigationCompletion,
  NavigationExecution,
  NavigationIntent,
  NavigationLocation,
  NavigationOperation,
  NavigationOutcome,
  NavigationPort,
  NavigationResult,
  NavigationSurface,
  StartNavigationTraversal,
  TraversalAction,
} from '../core/navigation';
import type { NavigationHistoryState } from './history';
import { resolveHistoryPolicy } from './history-policy';

interface NavigationCoordinatorHost {
  capture(
    operation: NavigationOperation,
    phase: 'source' | 'destination',
  ): NavigationLocation | null;
  isCurrent(): boolean;
  onError(error: unknown): void;
  onTraversalCommitted(action: TraversalAction): void;
}

const STALE = Object.freeze({ kind: 'stale', recorded: false } as const);
const TRAVERSE: HistoryDecision = { kind: 'traverse' };
const alwaysCurrent = (): boolean => true;

/** Owns admission, scheduling and commits for one Main window's history. */
export class NavigationCoordinator {
  readonly #history: NavigationHistoryState;
  readonly #host: NavigationCoordinatorHost;
  readonly #completionFences = new Set<Promise<unknown>>();
  #serialTail: Promise<void> = Promise.resolve();
  #nextID = 0;
  #disposed = false;

  constructor(history: NavigationHistoryState, host: NavigationCoordinatorHost) {
    this.#history = history;
    this.#host = host;
  }

  execute(intent: NavigationIntent, operation: NavigationOperation): NavigationExecution {
    const policy = resolveHistoryPolicy(intent);
    const admitted = operation.admission !== 'motion' || policy.kind !== 'ignore';
    const epoch = admitted ? this.#history.invalidate() : this.#history.revision;
    const cause: NavigationCause =
      intent.kind === 'action'
        ? { kind: 'action', action: intent.action }
        : { kind: 'event', event: intent.event };
    const attempt = this.#attempt(cause, intent.surface, policy, epoch, intent.isCurrent);
    if (operation.dispatch === 'serial-navigation')
      return this.#enqueue(attempt, () => this.#execute(attempt, operation));

    const result = this.#execute(attempt, operation);
    if ('then' in result) {
      if (admitted) this.#addFence(result);
      return { isCurrent: attempt.isCurrent, pending: true, result };
    }
    return { isCurrent: attempt.isCurrent, pending: false, result };
  }

  traverse(
    action: TraversalAction,
    surface: NavigationSurface,
    start: StartNavigationTraversal,
  ): NavigationExecution {
    const attempt = this.#attempt(
      { kind: 'action', action },
      surface,
      TRAVERSE,
      this.#history.revision,
    );
    return this.#enqueue(attempt, async () => {
      // Back/Forward starts from the location committed by an in-flight inline jump.
      await Promise.all(this.#completionFences);
      if (!attempt.isCurrent()) return STALE;
      return this.#complete(
        attempt,
        () => start(attempt),
        (outcome) => {
          if (!attempt.isCurrent()) return STALE;
          if (outcome.kind === 'completed') {
            this.#history.move(outcome.targetIndex);
            this.#host.onTraversalCommitted(action);
          }
          return this.#unrecorded(outcome);
        },
      );
    });
  }

  observeNativeHard(receipt: NativeHardNavigationReceipt): void {
    if (this.#disposed || !this.#host.isCurrent() || !receipt.isCurrent()) return;
    if (this.#history.append(receipt.source, receipt.destination)) this.#history.invalidate();
  }

  port(): NavigationPort {
    return {
      execute: (intent, operation) => this.execute(intent, operation),
      observeNativeHard: (receipt) => this.observeNativeHard(receipt),
    };
  }

  dispose(): void {
    this.#disposed = true;
  }

  #attempt(
    cause: NavigationCause,
    surface: NavigationSurface,
    policy: HistoryDecision,
    epoch: number,
    ownerIsCurrent = alwaysCurrent,
  ): NavigationAttempt {
    return {
      token: Object.freeze({ id: ++this.#nextID, epoch, cause: Object.freeze(cause), surface }),
      policy,
      isCurrent: () =>
        !this.#disposed &&
        this.#history.revision === epoch &&
        this.#host.isCurrent() &&
        ownerIsCurrent(),
    };
  }

  #enqueue(
    attempt: NavigationAttempt,
    run: () => NavigationResult | Promise<NavigationResult>,
  ): NavigationExecution {
    const result = this.#serialTail.then(run);
    this.#serialTail = result.then(
      () => undefined,
      () => undefined,
    );
    return { isCurrent: attempt.isCurrent, pending: true, result };
  }

  #execute(
    attempt: NavigationAttempt,
    operation: NavigationOperation,
  ): NavigationResult | Promise<NavigationResult> {
    if (!attempt.isCurrent()) return STALE;
    const { policy } = attempt;
    let source: NavigationLocation | null = null;
    if (policy.kind === 'record') {
      source = this.#capture(operation, 'source');
      if (!attempt.isCurrent()) return STALE;
    }

    return this.#complete(
      attempt,
      () => operation.start(attempt),
      (outcome) => {
        if (!attempt.isCurrent()) return STALE;
        if (
          outcome.kind !== 'completed' ||
          policy.kind !== 'record' ||
          outcome.evidence !== policy.evidence ||
          !source
        )
          return this.#unrecorded(outcome);

        const supplied = outcome.destination;
        const destination = supplied ?? this.#capture(operation, 'destination');
        if (!supplied && !attempt.isCurrent()) return STALE;
        return { ...outcome, recorded: !!destination && this.#history.append(source, destination) };
      },
    );
  }

  #complete<Outcome>(
    attempt: NavigationAttempt,
    start: () => NavigationCompletion<Outcome>,
    finish: (outcome: Outcome) => NavigationResult,
  ): NavigationResult | Promise<NavigationResult> {
    let completion: NavigationCompletion<Outcome>;
    try {
      completion = start();
    } catch (error) {
      return this.#unrecorded({ kind: 'failed', error });
    }
    return completion.kind === 'immediate'
      ? finish(completion.outcome)
      : completion.settled.then(finish, (error: unknown) =>
          attempt.isCurrent() ? this.#unrecorded({ kind: 'failed', error }) : STALE,
        );
  }

  #unrecorded(outcome: NavigationOutcome): NavigationResult {
    if (outcome.kind === 'failed') this.#host.onError(outcome.error);
    return { ...outcome, recorded: false };
  }

  #capture(
    operation: NavigationOperation,
    phase: 'source' | 'destination',
  ): NavigationLocation | null {
    return operation.capture ? operation.capture() : this.#host.capture(operation, phase);
  }

  #addFence(promise: Promise<unknown>): void {
    this.#completionFences.add(promise);
    void promise.then(
      () => this.#completionFences.delete(promise),
      () => this.#completionFences.delete(promise),
    );
  }
}
