import type {
  HistoryDecision,
  NativeHardNavigationReceipt,
  NavigationAttempt,
  NavigationCompletion,
  NavigationExecution,
  NavigationIntent,
  NavigationLocation,
  NavigationOperation,
  NavigationOutcome,
  NavigationPort,
  NavigationResult,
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
const IDLE = Promise.resolve();
const alwaysCurrent = (): boolean => true;

/** Owns admission, scheduling and commits for one Main window's history. */
export class NavigationCoordinator implements NavigationPort {
  readonly #history: NavigationHistoryState;
  readonly #host: NavigationCoordinatorHost;
  #inline?: PromiseWithResolvers<void>;
  #serialTail?: Promise<void>;
  #disposed = false;

  constructor(history: NavigationHistoryState, host: NavigationCoordinatorHost) {
    this.#history = history;
    this.#host = host;
  }

  get pending(): Promise<void> | undefined {
    return this.#serialTail ?? this.#inline?.promise;
  }

  execute(intent: NavigationIntent, operation: NavigationOperation): NavigationExecution {
    const policy = resolveHistoryPolicy(intent);
    const admitted = operation.admission !== 'motion' || policy.kind !== 'ignore';
    const epoch = admitted ? this.#supersede() : this.#history.revision;
    const attempt = this.#attempt(policy, epoch, intent.isCurrent);
    if (operation.dispatch === 'serial-navigation')
      return this.#enqueue(attempt, () =>
        this.#execute(attempt, operation, intent.destinationTrail),
      );

    const result = this.#execute(attempt, operation, intent.destinationTrail);
    if (admitted && 'then' in result && this.#live(epoch)) {
      const fence = (this.#inline = Promise.withResolvers<void>());
      const release = () => {
        if (this.#inline === fence) this.#inline = undefined;
        fence.resolve();
      };
      void result.then(release, release);
    }
    return { isCurrent: attempt.isCurrent, result };
  }

  traverse(action: TraversalAction, start: StartNavigationTraversal): NavigationExecution {
    const attempt = this.#attempt(TRAVERSE, this.#history.revision);
    return this.#enqueue(attempt, async () => {
      // Back/Forward starts from the location committed by an in-flight inline jump.
      if (this.#inline && this.#live(attempt.epoch)) await this.#inline.promise;
      if (!attempt.isCurrent()) return STALE;
      return this.#complete(
        attempt,
        () => start(attempt),
        (outcome) => {
          if (!attempt.isCurrent()) return STALE;
          if (outcome.kind === 'completed') {
            if (
              outcome.isDestinationCurrent &&
              (!outcome.isDestinationCurrent() || !attempt.isCurrent())
            )
              return STALE;
            this.#history.refresh(outcome.departure ?? null);
            if (outcome.readerRemap)
              this.#history.remapReaderTab(outcome.readerRemap.location, outcome.readerRemap.tabID);
            this.#history.move(outcome.targetIndex);
            this.#host.onTraversalCommitted(action);
            return {
              kind: 'completed',
              evidence: 'managed-final',
              targetIndex: outcome.targetIndex,
              recorded: false,
            };
          }
          return this.#unrecorded(outcome);
        },
      );
    });
  }

  observeNativeHard(receipt: NativeHardNavigationReceipt): void {
    if (!this.#current(this.#history.revision, () => receipt.isCurrent())) return;
    if (this.#history.append(receipt.source, receipt.destination)) this.#supersede();
  }

  #live(epoch: number): boolean {
    return !this.#disposed && this.#history.revision === epoch;
  }

  // Either native ownership probe can synchronously admit a newer navigation.
  #current(epoch: number, ownerIsCurrent: () => boolean): boolean {
    return this.#live(epoch) && this.#host.isCurrent() && ownerIsCurrent() && this.#live(epoch);
  }

  dispose(): void {
    this.#disposed = true;
    this.#inline?.resolve();
  }

  #attempt(
    policy: HistoryDecision,
    epoch: number,
    ownerIsCurrent = alwaysCurrent,
  ): NavigationAttempt {
    return { epoch, policy, isCurrent: () => this.#current(epoch, ownerIsCurrent) };
  }

  #enqueue(
    attempt: NavigationAttempt,
    run: () => NavigationResult | Promise<NavigationResult>,
  ): NavigationExecution {
    const result = (this.#serialTail ?? IDLE).then(run);
    const release = () => {
      if (this.#serialTail === tail) this.#serialTail = undefined;
    };
    const tail = result.then(release, release);
    this.#serialTail = tail;
    return { isCurrent: attempt.isCurrent, result };
  }

  #execute(
    attempt: NavigationAttempt,
    operation: NavigationOperation,
    destinationTrail: NavigationIntent['destinationTrail'],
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
        if (!destination) return this.#unrecorded(outcome);
        if (!destinationTrail)
          return { ...outcome, recorded: this.#history.append(source, destination) };
        const { pageIndex, ...detail } = destinationTrail;
        const trail =
          pageIndex !== undefined &&
          destination.kind === 'reader' &&
          destination.position?.pageIndex !== pageIndex
            ? { ...detail, pageIndex }
            : detail;
        return {
          ...outcome,
          recorded: this.#history.append(source, { ...destination, trail }),
        };
      },
    );
  }

  #complete<Outcome extends NavigationOutcome>(
    attempt: NavigationAttempt,
    start: () => NavigationCompletion<Outcome>,
    finish: (outcome: Outcome) => NavigationResult,
  ): NavigationResult | Promise<NavigationResult> {
    let completion: NavigationCompletion<Outcome>;
    const fail = (error: unknown) =>
      attempt.isCurrent() ? this.#unrecorded({ kind: 'failed', error }) : STALE;
    try {
      completion = start();
    } catch (error) {
      return fail(error);
    }
    return 'then' in completion ? completion.then(finish, fail) : finish(completion);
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

  // Only the current epoch can commit. A dropped Reader callback must not block future Back.
  #supersede(): number {
    this.#inline?.resolve();
    this.#inline = undefined;
    return this.#history.invalidate();
  }
}
