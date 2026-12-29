import type { StoryboardAction, StoryboardPage } from "@decaf-ts/for-testing/ui";
import type { AppointmentConfig } from "./config";
import type { AppointmentTray, AppointmentTrayAction } from "./tray";
import type { BrowserVisibilityController } from "./browser-visibility";
import type { MyLuzPageState } from "./page-state";
import type { LuzSession, MyLuzRunOptions } from "./session-types";
import type { LuzSessionState } from "./session-state";
import type { LuzSessionTimers } from "./session-timers";
import {
  isConfiguredSelector,
  selectedCalendarDate,
  visible,
  type BrowserPage,
} from "./session-actions";
import { isDateInWindow } from "./calendar";
import { isBeforeDate } from "./date-window";
import { OptionsNotReadyError } from "./options";

/** Collaborators and browser callbacks wired into the Luz session controller. */
export interface LuzSessionControllerDependencies {
  /** Shared session state. */
  machine: LuzSessionState;
  /** Session timers. */
  timers: LuzSessionTimers;
  /** Loaded appointment configuration. */
  config: AppointmentConfig;
  /** Run overrides. */
  options: MyLuzRunOptions;
  /** Active booking flow. */
  bookingKind: "appointment" | "exam";
  /** Tray used to expose controls and status. */
  tray: AppointmentTray;
  /** Browser visibility controller. */
  visibility: BrowserVisibilityController;
  /** Open browser page. */
  page: BrowserPage;
  /** Optional abort signal. */
  signal?: AbortSignal;
  /** Reads the current selectors. */
  getSelectors(): AppointmentConfig["selectors"];
  /** Closes the browser and tray. */
  close: () => Promise<void>;
  /** Abort-aware sleep helper. */
  sleep: (ms: number) => Promise<void>;
  /** Classifies the current portal page. */
  identifyPage: () => Promise<MyLuzPageState>;
  /** Re-verifies the live session is still authenticated. */
  verifySession: () => Promise<void>;
  /** Stops the session for a site block. */
  stopForSiteBlock: () => never;
  /** Runs one portal search pass. */
  searchOnce: () => Promise<boolean>;
  /** Returns to the appointment search flow. */
  returnToAppointmentFlow: () => Promise<void>;
  /** Visits the keep-alive page. */
  visitKeepAlivePage: () => Promise<void>;
  /** Runs a storyboard action on the page. */
  runScenarioAction: (page: BrowserPage, action: StoryboardAction) => Promise<void>;
  /** Drains pending tray actions. */
  takeActions: () => AppointmentTrayAction[];
  /** Checks the portal authentication state. */
  isAuthenticated: () => Promise<boolean>;
  /** Signs in to the portal. */
  login: () => Promise<void>;
  /** Advances a sign-in attempt. */
  signInTick: () => Promise<void>;
  /** Prepares the search form. */
  prepareSearch: () => Promise<void>;
}

/**
 * Builds the {@link LuzSession} facade over the session state, timers and
 * browser operations supplied in `deps`.
 * @param deps session collaborators and callbacks
 * @returns the live session controller
 */
export function createLuzSessionController(
  deps: LuzSessionControllerDependencies
): LuzSession {
  const {
    machine,
    timers,
    config,
    options,
    bookingKind,
    tray,
    visibility,
    page,
    signal,
    getSelectors,
    close,
    sleep,
    identifyPage,
    verifySession,
    stopForSiteBlock,
    searchOnce,
    returnToAppointmentFlow,
    visitKeepAlivePage,
    runScenarioAction,
    takeActions,
    isAuthenticated,
    login,
    signInTick,
    prepareSearch,
  } = deps;

  return {
    page: page as unknown as StoryboardPage,
    running: () => !machine.quitRequested,
    authenticated: async () =>
      (await identifyPage()) !== "human-verification" &&
      (await isAuthenticated()),
    login,
    signInTick,
    prepareSearch,
    beginCycle() {
      takeActions();
      machine.searchRequested = false;
      machine.acceptRequested = false;
    },
    async search() {
      if (machine.quitRequested) return false;
      const found = await searchOnce();
      timers.resetTransientRetryDelay();
      if (found && options.recursive) machine.acceptRequested = true;
      return found;
    },
    async pollApproval() {
      await verifySession();
      const received = takeActions();
      if (received.includes("search")) machine.searchRequested = true;
      if (received.includes("accept")) machine.acceptRequested = true;
    },
    accepted: () => machine.acceptRequested,
    hasCandidate: () => machine.candidateIndex !== undefined,
    searchRequested: () => machine.searchRequested,
    discardCandidate() {
      tray.setAcceptEnabled(false);
      tray.setOpenText("Open MyLuz");
      machine.candidateIndex = undefined;
    },
    async book() {
      await verifySession();
      signal?.throwIfAborted();
      if (machine.quitRequested) return;
      if (machine.candidateIndex === undefined)
        throw new Error("No appointment candidate is selected.");
      if (!isConfiguredSelector(getSelectors().bookButton))
        throw new Error(
          "Configure selectors.bookButton for the verified final booking action before approving a booking."
        );
      const currentDate = await selectedCalendarDate(
        page!,
        getSelectors().selectedDate
      );
      if (
        !machine.candidateDate ||
        currentDate !== machine.candidateDate ||
        !isDateInWindow(machine.candidateDate, {
          fromDate: config.search.fromDate,
          toDate: config.search.toDate,
          before: machine.beforeDate,
        })
      ) {
        throw new Error(
          "The available date changed or no longer improves the confirmed booking; booking was not submitted."
        );
      }
      if (!isConfiguredSelector(getSelectors().bookingConfirmation))
        throw new Error(
          "Configure selectors.bookingConfirmation so a confirmed booking can set the next date cutoff."
        );
      machine.bookedDate = machine.candidateDate;
      await runScenarioAction(page!, {
        type: "click",
        selector: `${getSelectors().resultCard} >> nth=${machine.candidateIndex} >> ${getSelectors().bookButton}`,
      });
      tray.setAcceptEnabled(false);
      tray.setOpenText("Open MyLuz");
      machine.candidateIndex = undefined;
      timers.armConfirmation();
      if (!options.recursive) {
        tray.setStatus("Booking action submitted — check the browser");
        tray.notify(
          `MyLuz ${bookingKind} booking action submitted`,
          "Verify the booking confirmation in the browser."
        );
      }
    },
    recursive: () => Boolean(options.recursive),
    async confirmed() {
      await verifySession();
      const state = await identifyPage();
      if (state === "confirmation" || state === "human-verification")
        timers.armConfirmation();
      return (
        isConfiguredSelector(getSelectors().bookingConfirmation) &&
        (await visible(page!, getSelectors().bookingConfirmation))
      );
    },
    confirmationPending: () => timers.confirmationPending(),
    tightenCutoff() {
      if (!machine.bookedDate || !isBeforeDate(machine.bookedDate, machine.beforeDate)) {
        throw new Error(
          "The confirmed booking has no verified earlier date; recursive cutoff was not advanced."
        );
      }
      machine.beforeDate = machine.bookedDate;
      tray.setStatus(
        `Booked ${machine.bookedDate}; searching for an earlier ${bookingKind}`
      );
      tray.notify(
        `MyLuz ${bookingKind} booked`,
        `The portal confirmed ${machine.bookedDate}. Searching earlier; existing bookings are left unchanged.`
      );
    },
    returnToSearch: returnToAppointmentFlow,
    beginWait() {
      timers.beginWait(config.intervalMs);
    },
    pollWait() {
      if (takeActions().includes("search")) machine.searchRequested = true;
    },
    waiting: () => timers.waiting(machine.searchRequested),
    keepAliveDue: () =>
      config.keepAlive.enabled &&
      config.keepAlive.pages.length > 0 &&
      timers.keepAliveDue(),
    async visitKeepAlive() {
      await visitKeepAlivePage();
      timers.markKeepAlive(config.keepAlive.intervalMs);
    },
    waitTick: () => sleep(500),
    async recover(failure) {
      const message =
        failure instanceof Error ? failure.message : String(failure);
      const recoveredState = await identifyPage().catch(
        () => "unknown" as MyLuzPageState
      );
      console.error(
        `MyLuz cycle paused at page state "${recoveredState}": ${message}`
      );
      if (machine.siteBlocked || recoveredState === "blocked") stopForSiteBlock();
      if (
        failure instanceof OptionsNotReadyError ||
        /select2-drop-mask.*intercepts pointer events/i.test(message)
      ) {
        const retryDelay = timers.nextTransientRetryDelay();
        tray.setStatus(
          `A filter is refreshing — retrying in ${Math.round(retryDelay / 1000)}s`
        );
        await sleep(retryDelay);
        await returnToAppointmentFlow();
        return "retry";
      }
      if (/execution context was destroyed|navigation/i.test(message)) {
        await sleep(1500);
        const settled = await identifyPage().catch(
          () => "unknown" as MyLuzPageState
        );
        if (["appointment-form", "results", "home"].includes(settled))
          return "retry";
      }
      if (
        ["login", "confirmation", "human-verification"].includes(recoveredState)
      ) {
        machine.candidateIndex = undefined;
        machine.candidateDate = undefined;
        tray.setAcceptEnabled(false);
        tray.setOpenText("Open MyLuz");
        await visibility.requireAttention(
          recoveredState === "confirmation" ||
            recoveredState === "human-verification"
            ? recoveredState
            : "login"
        );
        return "sign-in";
      }
      tray.setStatus(`Paused on ${recoveredState} — use tray Search to retry`);
      tray.notify(
        "MyLuz search paused",
        `Review the browser, then choose Search now to retry. ${message.slice(0, 180)}`
      );
      return "paused";
    },
    async pollPause() {
      await verifySession();
      if (takeActions().includes("search")) machine.searchRequested = true;
    },
    reportFatal(error) {
      console.error(
        `MyLuz watcher paused after an error: ${error instanceof Error ? error.message : String(error)}`
      );
      tray.setStatus("Paused after an error — browser remains open");
      tray.notify(
        "MyLuz watcher paused",
        "Review the CLI output and choose Quit from the tray when ready."
      );
      process.exitCode = 1;
    },
    close,
  };
}
