/** Mutable state shared by the Luz appointment session controller. */
export interface LuzSessionState {
  /** Latest acceptable booking date. */
  beforeDate: string | undefined;
  /** Whether the user requested a booking. */
  acceptRequested: boolean;
  /** Whether a new search was requested. */
  searchRequested: boolean;
  /** Whether the session should stop. */
  quitRequested: boolean;
  /** Index of the selected candidate in the result list. */
  candidateIndex: number | undefined;
  /** Date of the selected candidate. */
  candidateDate: string | undefined;
  /** Whether the portal currently blocks the session. */
  siteBlocked: boolean;
  /** When sign-in waiting began, in epoch milliseconds. */
  signInWaitingSince: number;
  /** Whether the sign-in wait notification was sent. */
  signInNotified: boolean;
  /** Pending results-filter requests. */
  filterRequests: Set<unknown>;
  /** Last filter activity timestamp, in epoch milliseconds. */
  filterActivityAt: number;
  /** Date of the last confirmed booking. */
  bookedDate: string | undefined;
}

/**
 * Creates the initial session state.
 * @param initial optional preconfigured cutoff, filter requests and activity timestamp
 * @returns the initialized state
 */
export function createLuzSessionState(initial: {
  beforeDate?: string;
  filterRequests?: Set<unknown>;
  filterActivityAt?: number;
} = {}): LuzSessionState {
  return {
    beforeDate: initial.beforeDate,
    acceptRequested: undefined as unknown as boolean,
    searchRequested: undefined as unknown as boolean,
    quitRequested: false,
    candidateIndex: undefined,
    candidateDate: undefined,
    siteBlocked: false,
    signInWaitingSince: 0,
    signInNotified: false,
    filterRequests: initial.filterRequests ?? new Set<unknown>(),
    filterActivityAt: initial.filterActivityAt ?? Date.now(),
    bookedDate: undefined,
  };
}
