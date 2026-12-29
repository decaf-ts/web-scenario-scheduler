import type { StoryboardPage } from "@decaf-ts/for-testing/ui";
import type { BrowserVisibility } from "./browser-visibility";

/** Live appointment session interface exposed by {@link createLuzSession}. */
export interface LuzSession {
  /** Storyboard page of the open browser session. */
  page: StoryboardPage;
  /** Whether the session has not been asked to quit. */
  running(): boolean;
  /** Whether the portal is authenticated and not on human verification. */
  authenticated(): Promise<boolean>;
  /** Signs in with the configured credentials. */
  login(): Promise<void>;
  /** Advances a pending sign-in attempt. */
  signInTick(): Promise<void>;
  /** Navigates to and prepares the search form. */
  prepareSearch(): Promise<void>;
  /** Clears per-cycle requests and tray actions. */
  beginCycle(): void;
  /** Runs one search pass and returns whether a candidate was found. */
  search(): Promise<boolean>;
  /** Polls/auth-checks and consumes tray actions while a loop is paused. */
  pollApproval(): Promise<void>;
  /** Whether the user requested accepting a candidate. */
  accepted(): boolean;
  /** Whether a booking candidate is selected. */
  hasCandidate(): boolean;
  /** Whether a fresh search was requested. */
  searchRequested(): boolean;
  /** Clears the currently selected candidate. */
  discardCandidate(): void;
  /** Submits the selected candidate booking after verifying it. */
  book(): Promise<void>;
  /** Whether recursive booking mode is enabled. */
  recursive(): boolean;
  /** Checks whether the last booking reached its confirmation state. */
  confirmed(): Promise<boolean>;
  /** Whether a submitted booking is awaiting confirmation. */
  confirmationPending(): boolean;
  /** Tightens the next cutoff to the booked date. */
  tightenCutoff(): void;
  /** Returns the browser to the appointment flow. */
  returnToSearch(): Promise<void>;
  /** Starts a wait window. */
  beginWait(): void;
  /** Polls while waiting for the next search window. */
  pollWait(): void;
  /** Whether the session is inside an active wait window. */
  waiting(): boolean;
  /** Whether the periodic keep-alive visit is due. */
  keepAliveDue(): boolean;
  /** Visits the keep-alive page to preserve the portal session. */
  visitKeepAlive(): Promise<void>;
  /** Advances one wait-window tick. */
  waitTick(): Promise<void>;
  /** Recovers from an error with the required next action. */
  recover(error: unknown): Promise<"retry" | "sign-in" | "paused">;
  /** Handles tray actions while paused. */
  pollPause(): Promise<void>;
  /** Records fatal evidence and pauses the session. */
  reportFatal(error: unknown): void;
  /** Closes the browser context and tray. */
  close(): Promise<void>;
}

/** Command-line run overrides for {@link createLuzSession}. */
export type MyLuzRunOptions = {
  /** Latest acceptable booking date (YYYY-MM-DD). */
  before?: string;
  /** Keep booking later dates after a successful booking. */
  recursive?: boolean;
  /** Browser visibility mode override. */
  browserVisibility?: BrowserVisibility;
  /** Booking flow override. */
  kind?: "appointment" | "exam";
};
