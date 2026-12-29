/** Retry, confirmation and wait-window timers of a Luz session. */
export interface LuzSessionTimers {
  /** Resets the transient retry delay back to its initial value. */
  resetTransientRetryDelay(): void;
  /** Returns the current retry delay and backs off for the next failure. */
  nextTransientRetryDelay(): number;
  /** Starts the two-minute confirmation window. */
  armConfirmation(): void;
  /** Whether the confirmation window is still open. */
  confirmationPending(): boolean;
  /** Starts a wait window of the given interval. */
  beginWait(intervalMs: number): void;
  /** Whether the session is waiting and has not requested a search. */
  waiting(searchRequested: boolean): boolean;
  /** Whether the periodic keep-alive visit is due. */
  keepAliveDue(): boolean;
  /** Schedules the next keep-alive visit. */
  markKeepAlive(intervalMs: number): void;
}

/**
 * Creates the retry, confirmation and wait-window timers.
 * @returns a fresh timer state
 */
export function createLuzSessionTimers(): LuzSessionTimers {
  let transientRetryDelayMs = 10_000;
  let confirmationDeadline = 0;
  let wakeAt = 0;
  let nextKeepAliveAt = 0;

  return {
    resetTransientRetryDelay() {
      transientRetryDelayMs = 10_000;
    },
    nextTransientRetryDelay() {
      const retryDelay = transientRetryDelayMs;
      transientRetryDelayMs = Math.min(300_000, transientRetryDelayMs * 2);
      return retryDelay;
    },
    armConfirmation() {
      confirmationDeadline = Date.now() + 60_000;
    },
    confirmationPending() {
      return Date.now() < confirmationDeadline;
    },
    beginWait(intervalMs: number) {
      wakeAt = Date.now() + intervalMs;
      nextKeepAliveAt = Date.now();
    },
    waiting(searchRequested: boolean) {
      return !searchRequested && Date.now() < wakeAt;
    },
    keepAliveDue() {
      return Date.now() >= nextKeepAliveAt;
    },
    markKeepAlive(intervalMs: number) {
      nextKeepAliveAt = Date.now() + intervalMs;
    },
  };
}
