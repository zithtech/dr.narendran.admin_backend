/**
 * Announces that a login account was changed or deleted, so that whatever holds
 * on to its identity (live chat connections) can check it again. Call
 * notifyAccountChange after every write to an account's role or status;
 * accessRelay.ts passes it on to the other processes.
 */

/** Where a change was made: in this process, or in another one that announced it. */
export type ChangeSource = 'local' | 'remote';

type Listener = (accountId: string, source: ChangeSource) => void;

const listeners = new Set<Listener>();

/** Returns a function that removes the listener. */
export function onAccountChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyAccountChange(accountId: string, source: ChangeSource = 'local'): void {
  for (const listener of listeners) {
    try {
      listener(accountId, source);
    } catch {
      // A listener must never fail the account change that triggered it.
    }
  }
}
