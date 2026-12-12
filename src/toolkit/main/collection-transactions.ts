import { reportDiagnosticError } from '../../core/logging';
import { ZoteroLogger } from '../../platform/zotero-logger';

type TransactionCallback = (transactionID: string) => unknown;
type CallbackRegistrar = (this: unknown, type: string, callback: TransactionCallback) => unknown;

type NativeCollectionDB = {
  readonly _transactionID?: string | null;
  _commitCount: number;
  addCurrentCallback: CallbackRegistrar;
  executeTransaction<T>(
    body: () => Promise<T>,
    options: { onCommit: TransactionCallback; onRollback: TransactionCallback },
  ): Promise<T>;
};

type Recovery = (error: unknown) => void | Promise<void>;
export interface CollectionMutation {
  assertActive(): void;
  save(
    object: Zotero.Item | Zotero.Collection,
    validate: (stage: 'before' | 'saved') => void,
    options?: Zotero.DataObject.SaveOptions,
  ): Promise<void>;
  restore(callback: Recovery): void;
}

type CollectionTransactionOptions = {
  readonly onRollback?: Recovery;
  readonly onRecoveryError?: (error: unknown) => void;
  readonly reportCommittedError?: boolean;
  /** Accept a durable write even if one of its own native cache callbacks failed. */
  readonly onCommittedError?: (error: unknown) => void;
};

let mutationFinished: Promise<void> = Promise.resolve();
const logger = new ZoteroLogger();

/** Serialize SQL, owned native callback dispatch, and cache recovery. */
export function executeCollectionTransaction<T>(
  body: (mutation: CollectionMutation) => Promise<T>,
  options: CollectionTransactionOptions = {},
): Promise<T> {
  const result = mutationFinished.then(() => executeOwnedTransaction(body, options));
  mutationFinished = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** This write follows SQL COMMIT and precedes release of the native transaction ID. */
function observeSQLCommit(db: NativeCollectionDB, committed: () => void): () => boolean {
  const own = Object.getOwnPropertyDescriptor(db, '_commitCount');
  let descriptor = own;
  for (let proto = Object.getPrototypeOf(db) as object | null; !descriptor && proto; ) {
    descriptor = Object.getOwnPropertyDescriptor(proto, '_commitCount');
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  let value = db._commitCount;
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value === Number.MAX_SAFE_INTEGER ||
    (own && !own.configurable) ||
    (descriptor && ('value' in descriptor ? !descriptor.writable : !descriptor.set))
  )
    throw new Error('Native collection transaction SQL outcome observation is unavailable');

  let active = true;
  let written = false;
  const get = function (this: unknown): number {
    return descriptor?.get ? (descriptor.get.call(this) as number) : value;
  };
  const set = function (this: unknown, next: number): void {
    if (active && this === db && Number.isSafeInteger(next) && next === get.call(this) + 1)
      committed();
    if (descriptor?.set) descriptor.set.call(this, next);
    else value = next;
    written = true;
  };
  Object.defineProperty(db, '_commitCount', {
    configurable: true,
    enumerable: descriptor?.enumerable ?? true,
    get,
    set,
  });
  return () => {
    active = false;
    const current = Object.getOwnPropertyDescriptor(db, '_commitCount');
    if (current?.get !== get || current.set !== set) return false;
    if (own) Object.defineProperty(db, '_commitCount', 'value' in own ? { ...own, value } : own);
    else if (written && !descriptor?.set)
      Object.defineProperty(db, '_commitCount', {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      });
    else Reflect.deleteProperty(db, '_commitCount');
    return true;
  };
}

/** Keep synchronous native callbacks in order without yielding between them. */
function drain(callbacks: readonly TransactionCallback[], owner: string): void | Promise<void> {
  let index = 0;
  function advance(): void | Promise<void> {
    while (index < callbacks.length) {
      const callback = callbacks[index++]!;
      const result = callback(owner) as PromiseLike<unknown> | null | undefined;
      if (result && typeof result.then === 'function') return Promise.resolve(result).then(advance);
    }
  }
  return advance();
}

async function executeOwnedTransaction<T>(
  body: (mutation: CollectionMutation) => Promise<T>,
  options: CollectionTransactionOptions,
): Promise<T> {
  const db = Zotero.DB as unknown as NativeCollectionDB;
  const callbacks = { commit: [] as TransactionCallback[], rollback: [] as TransactionCallback[] };
  type Receipt = { value: T };
  let owner = '';
  let phase: 'waiting' | 'body' | 'closed' = 'waiting';
  let prepared: Receipt | undefined;
  let committed = false;
  let stopObserving: (() => boolean) | undefined;
  let recovery: Recovery[] | undefined;
  let dispatched = false;
  let tail: Promise<void> | undefined;
  let callbackFailure: { error: unknown } | undefined;

  function dispatchCommit(): void | Promise<void> {
    if (!committed || dispatched) return;
    dispatched = true;
    try {
      tail = drain(callbacks.commit, owner) || undefined;
      // A different native drainer can receive this promise, or ignore it.
      void tail?.catch((error: unknown) => {
        callbackFailure = { error };
      });
      return tail;
    } catch (error) {
      callbackFailure = { error };
      throw error;
    }
  }

  function assertActive(): void {
    if (phase !== 'body' || owner !== db._transactionID)
      throw new Error('Native collection transaction is no longer active');
  }

  let returned: Receipt | undefined;
  let failure: { error: unknown } | undefined;
  let observed = true;
  try {
    // Native also calls the rollback hook for failures after the actual SQL commit.
    returned = await db.executeTransaction(enter, {
      onCommit: dispatchCommit,
      onRollback: async () => {
        // This path is already unwinding another error. Keep that cause;
        // dispatchCommit records our independent cache failure for settlement.
        try {
          await dispatchCommit();
        } catch {}
      },
    });
  } catch (error) {
    failure = { error };
  } finally {
    phase = 'closed';
    observed = stopObserving?.() ?? true;
  }

  // A replacement observer can hide the increment. A successful native return
  // of the exact body receipt still attests commit; a rejection cannot attest rollback.
  if (!observed && !failure && prepared && returned === prepared) committed = true;
  try {
    if (committed) await (tail ?? dispatchCommit());
    else if (observed) await drain(callbacks.rollback, owner);
  } catch {
    // Native errors take precedence over owned callback failures.
  }
  callbacks.commit.length = callbacks.rollback.length = 0;

  if (committed) {
    if (!prepared)
      throw new Error('Native SQL committed without a completed collection mutation', {
        cause: failure?.error,
      });
    const problem = failure ?? callbackFailure;
    if (problem) {
      if (!options.reportCommittedError) throw problem.error;
      reportDiagnosticError(
        logger,
        'Collection SQL committed; native callback failed',
        problem.error,
      );
      if (callbackFailure) {
        if (callbackFailure.error !== problem.error)
          reportDiagnosticError(
            logger,
            'Collection owned commit callback failed',
            callbackFailure.error,
          );
        if (!options.onCommittedError) throw problem.error;
        options.onCommittedError(problem.error);
      }
    }
    return prepared.value;
  }
  if (!observed) {
    throw new Error('Native collection transaction SQL outcome was lost', {
      cause: failure?.error,
    });
  }
  const error = failure
    ? failure.error
    : new Error(
        owner
          ? 'Native collection transaction did not commit'
          : 'Native collection transaction body was not entered',
      );
  if (options.onRollback) (recovery ??= []).push(options.onRollback);
  if (recovery) {
    const results = await Promise.allSettled(recovery.map(async (restore) => restore(error)));
    const errors: unknown[] = [];
    for (const result of results) {
      if (result.status !== 'rejected') continue;
      if (options.onRecoveryError) options.onRecoveryError(result.reason);
      else errors.push(result.reason);
    }
    if (errors.length)
      throw new AggregateError([error, ...errors], 'Collection rollback state restoration failed', {
        cause: error,
      });
  }
  throw error;

  async function enter(): Promise<Receipt> {
    if (phase !== 'waiting')
      throw new Error('Native collection transaction body was already entered');
    phase = 'body';
    const id = db._transactionID;
    if (typeof id !== 'string' || !id)
      throw new Error('Native collection transaction identity is unavailable');
    owner = id;
    stopObserving = observeSQLCommit(db, () => {
      if (db._transactionID === owner) committed = true;
    });
    const previous = db.addCurrentCallback;
    if (typeof previous !== 'function')
      throw new Error('Native collection transaction callback registration is unavailable');
    const descriptor = Object.getOwnPropertyDescriptor(db, 'addCurrentCallback');
    const capture: CallbackRegistrar = function (type, registered) {
      if (
        phase === 'body' &&
        this === db &&
        db._transactionID === owner &&
        (type === 'commit' || type === 'rollback')
      ) {
        if (typeof registered !== 'function')
          throw new TypeError('Invalid native collection transaction callback');
        callbacks[type].push(registered);
        return;
      }
      return previous.call(this, type, registered);
    };
    try {
      db.addCurrentCallback = capture;
      if (db.addCurrentCallback !== capture)
        throw new Error('Native collection transaction callback registration is unavailable');
      assertActive();
      const value = await body({
        assertActive,
        async save(object, validate, options) {
          validate('before');
          assertActive();
          if ((await object.save(options)) !== true)
            throw new Error('Native save did not write a change');
          validate('saved');
        },
        restore(restore) {
          assertActive();
          (recovery ??= []).push(restore);
        },
      });
      assertActive();
      return (prepared = { value });
    } finally {
      phase = 'closed';
      if (db.addCurrentCallback === capture) {
        if (descriptor) Object.defineProperty(db, 'addCurrentCallback', descriptor);
        else Reflect.deleteProperty(db, 'addCurrentCallback');
      }
    }
  }
}
