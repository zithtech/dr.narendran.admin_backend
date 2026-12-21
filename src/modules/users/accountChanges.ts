/**
 * Announces that a login account was changed or deleted in this process, so that
 * whatever holds on to its identity (live chat connections) can check it again.
 */
type Listener = (accountId: string) => void;

const listeners = new Set<Listener>();

/** Returns a function that removes the listener. */
export function onAccountChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyAccountChange(accountId: string): void {
  for (const listener of listeners) {
    try {
      listener(accountId);
    } catch {
      // A listener must never fail the account change that triggered it.
    }
  }
}
