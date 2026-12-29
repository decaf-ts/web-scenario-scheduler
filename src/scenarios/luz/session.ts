import { firstAvailablePortalDate } from "./calendar";
import { BrowserVisibilityController } from "./browser-visibility";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { mkdir, stat } from "node:fs/promises";
import {
  type StoryboardAction,
  type StoryboardPage,
} from "@decaf-ts/for-testing/ui";
import { applyLuzAction, preventAutomaticWindowFocus } from "./browser-actions";
import { loadAppointmentConfig } from "./config";
import {
  isBeforeDate,
  parseIsoDate,
} from "./date-window";
import { readAppointmentEnvFile } from "./env-file";
import {
  exactOptionIndexes,
  OptionsNotReadyError,
  waitForExactOption,
} from "./options";
import { waitForSettledPageState } from "./page-settle";
import {
  classifyMyLuzPage,
  hasHumanVerificationPrompt,
  type MyLuzPageState,
} from "./page-state";
import { createAppointmentTray, type AppointmentTrayAction } from "./tray";
import {
  confirmationVisible,
  isConfiguredSelector,
  selectedCalendarDate,
  visible,
  visibleControlMetadata,
  recordLoginAttempt,
  type BrowserPage,
} from "./session-actions";
import type { LuzSession, MyLuzRunOptions } from "./session-types";
import { createLuzSessionState } from "./session-state";
import { createLuzSessionTimers } from "./session-timers";
import { createLuzSessionController } from "./session-controller";

export type { LuzSession, MyLuzRunOptions } from "./session-types";

/**
 * Opens a Luz portal browser session and wires the appointment watcher,
 * tray controls, visibility handling and session controller.
 * @param configFile appointment config JSON path
 * @param envFile dotenv file providing the portal credentials
 * @param options command-line run overrides
 * @param signal optional abort signal
 * @returns the live appointment session
 */
export async function createLuzSession(
  configFile: string,
  envFile: string,
  options: MyLuzRunOptions = {},
  signal?: AbortSignal
): Promise<LuzSession> {
  const sleep = (ms: number) => delay(ms, undefined, { signal });
  let config = await loadAppointmentConfig(configFile);
  const bookingKind = options.kind ?? config.bookingKind;
  const beforeDate = options.before;
  if (beforeDate && !parseIsoDate(beforeDate))
    throw new Error("--before must be a valid YYYY-MM-DD date.");
  if (
    bookingKind === "exam" &&
    !isConfiguredSelector(config.selectors.examSearch)
  ) {
    throw new Error(
      "Exam mode requires selectors.examSearch to point to the portal's exam-booking route."
    );
  }
  if (bookingKind === "exam" && !config.search.exam) {
    throw new Error(
      "Exam mode requires search.exam to match an existing portal option."
    );
  }
  if (beforeDate && !isConfiguredSelector(config.selectors.selectedDate)) {
    throw new Error(
      "--before requires selectors.selectedDate so the calendar date can be verified; Pikaday bounds are applied on the availability page."
    );
  }
  if (
    options.recursive &&
    (!isConfiguredSelector(config.selectors.bookingConfirmation) ||
      !isConfiguredSelector(config.selectors.selectedDate))
  ) {
    throw new Error(
      "--recursive requires configured selectors.selectedDate and selectors.bookingConfirmation so dates and completed bookings can be verified."
    );
  }
  const environment = {
    ...(await readAppointmentEnvFile(envFile)),
    ...process.env,
  };
  const username = environment[config.usernameEnv];
  const password = environment[config.passwordEnv];
  if (!username || !password)
    throw new Error(
      `Set both ${config.usernameEnv} and ${config.passwordEnv} in the environment before starting.`
    );

  let page: BrowserPage | undefined;
  let setBrowserWindowState:
    ((state: "normal" | "minimized") => Promise<void>) | undefined;
  let readBrowserWindowState: (() => Promise<string>) | undefined;
  const machine = createLuzSessionState({
    beforeDate,
    filterRequests: new Set<unknown>(),
    filterActivityAt: Date.now(),
  });
  const actions: AppointmentTrayAction[] = [];
  const tray = await createAppointmentTray(
    (action) => {
      actions.push(action);
      if (action === "accept") machine.acceptRequested = true;
      if (action === "search") machine.searchRequested = true;
      if (action === "quit") machine.quitRequested = true;
      if (action === "open") void visibility.open();
    },
    { notificationTimeoutMs: config.notificationTimeoutMs }
  );
  if (!tray.available) {
    tray.close();
    throw new Error(
      "The system tray is required for appointment approval. Build it with: npm run os:install"
    );
  }
  const preserveBrowserOnTermination = () => {
    tray.setStatus("Termination requested — browser kept open");
    tray.notify(
      "MyLuz browser kept open",
      "A shutdown request was received. The watcher is paused so you can preserve the current sign-in step; choose Quit in the tray when ready."
    );
  };
  process.on("SIGTERM", preserveBrowserOnTermination);
  let context: any;

  let selectors = config.selectors;
  const searchRouteSelector = () =>
    bookingKind === "exam" ? selectors.examSearch : selectors.search;
  const takeActions = () => actions.splice(0, actions.length);
  const visibility = new BrowserVisibilityController(
    options.browserVisibility ?? config.browserVisibility,
    {
      async show() {
        try {
          await setBrowserWindowState?.("normal");
        } catch (error) {
          console.warn(`Could not restore the MyLuz window: ${String(error)}`);
        }
        try {
          await page?.bringToFront();
        } catch (error) {
          console.warn(`Could not focus the MyLuz browser: ${String(error)}`);
        }
      },
      async isMinimized() {
        try {
          return (await readBrowserWindowState?.()) === "minimized";
        } catch {
          return false;
        }
      },
      async hide() {
        try {
          await setBrowserWindowState?.("minimized");
        } catch (error) {
          console.warn(`Could not minimize the MyLuz window: ${String(error)}`);
        }
      },
    }
  );
  // Apply policy around each input/action, including the individual selections inside a query.
  const runScenarioAction = async (
    browserPage: BrowserPage,
    action: StoryboardAction
  ): Promise<void> => {
    await applyLuzAction(
      browserPage as unknown as StoryboardPage,
      action,
      visibility
    );
  };
  const navigate = async (
    browserPage: BrowserPage,
    url: string
  ): Promise<void> => {
    await visibility.background(async () => {
      await browserPage.goto(url, { waitUntil: "domcontentloaded" });
    })();
  };
  const waitForPageToSettle = async () =>
    waitForSettledPageState({
      readState: () => identifyPage(),
      waitForDomContentLoaded: () =>
        page!.waitForLoadState?.("domcontentloaded", { timeout: 3_000 }) ??
        Promise.resolve(),
      isTransient: (state) => state === "unknown",
    });
  const loginFormVisible = async (): Promise<boolean> =>
    (await visible(page!, selectors.username)) &&
    (await visible(page!, selectors.password));
  const isAuthenticated = async (): Promise<boolean> =>
    !(await loginFormVisible()) &&
    !(await confirmationVisible(page!, selectors.confirmationScreen)) &&
    ((isConfiguredSelector(selectors.authenticated) &&
      (await visible(page!, selectors.authenticated))) ||
      (await visible(page!, selectors.hospital)) ||
      (await visible(page!, selectors.doctor)) ||
      (await visible(page!, selectors.exam)));
  machine.signInWaitingSince = Date.now();
  machine.signInNotified = false;
  const signInTick = async (): Promise<void> => {
    await verifyNotBlocked();
    takeActions();
    const state = await identifyPage().catch(() => "unknown" as MyLuzPageState);
    if (state === "blocked") stopForSiteBlock();
    if (state === "human-verification") {
      tray.setStatus(
        "Human verification required — complete it in the browser"
      );
      if (!machine.signInNotified)
        tray.notify(
          "MyLuz verification required",
          "Complete the visible challenge manually in Chrome. The browser will stay open."
        );
      machine.signInNotified = true;
    } else if (!machine.signInNotified && state === "confirmation") {
      machine.signInNotified = true;
      tray.notify(
        "MyLuz confirmation needed",
        "Enter the confirmation code and continue in the visible browser."
      );
    }
    if (!machine.signInNotified && Date.now() - machine.signInWaitingSince > 10_000) {
      machine.signInNotified = true;
      tray.notify(
        "MyLuz sign-in",
        "Finish sign-in in the visible browser. The browser will stay open while waiting."
      );
    }
  };
  const stopForSiteBlock = (): never => {
    tray.setStatus("Site requested that automation stop");
    tray.notify(
      "MyLuz watcher stopped",
      "The site returned an access-denied or rate-limit response, or displayed its configured blocked screen. Review it in the browser; the watcher will not retry."
    );
    throw new Error(
      "MyLuz denied or rate-limited automated access; stopping without retry."
    );
  };
  const verifyNotBlocked = async () => {
    if (machine.siteBlocked || (await visible(page!, selectors.blocked)))
      stopForSiteBlock();
  };
  const handleLogout = async (): Promise<void> => {
    machine.candidateIndex = undefined;
    tray.setOpenText("Open MyLuz");
    tray.setAcceptEnabled(false);
    tray.setStatus("Logged out — sign in again in the browser");
    tray.notify(
      "MyLuz sign-in required",
      "The session ended. Sign in again in the visible browser, then choose Search now in the tray menu."
    );
    await visibility.requireAttention("login");
    machine.signInWaitingSince = Date.now();
    machine.signInNotified = false;
    throw new Error("MyLuz session requires sign-in.");
  };
  const verifySession = async () => {
    await verifyNotBlocked();
    if (
      (await visible(page!, selectors.loggedOut)) ||
      (await loginFormVisible())
    )
      await handleLogout();
  };
  const identifyPage = async (): Promise<MyLuzPageState> => {
    await verifyNotBlocked();
    const bodyText = await page!
      .locator("body")
      .innerText()
      .catch(() => "");
    const pageTitle = (await (page as any).title?.().catch(() => "")) ?? "";
    const cards = isConfiguredSelector(selectors.resultCard)
      ? page!.locator(selectors.resultCard)
      : undefined;
    const results = Boolean(cards && (await cards.count()) > 0);
    const appointmentForm = [
      selectors.hospital,
      selectors.specialty,
      selectors.consultation,
      selectors.doctor,
      selectors.exam,
    ].some((selector) => isConfiguredSelector(selector))
      ? await Promise.all(
          [
            selectors.hospital,
            selectors.specialty,
            selectors.consultation,
            selectors.doctor,
            selectors.exam,
          ]
            .filter(isConfiguredSelector)
            .map((selector) => visible(page!, selector))
        ).then((values) => values.some(Boolean))
      : false;
    const authenticated =
      isConfiguredSelector(selectors.authenticated) &&
      (await visible(page!, selectors.authenticated));
    const blocked =
      (await visible(page!, selectors.blocked)) ||
      /access denied|acesso negado|too many requests|muitas tentativas/i.test(
        bodyText
      );
    const challengeControls = [
      'iframe[src*="captcha" i]',
      'iframe[title*="captcha" i]',
      'iframe[src*="challenge" i]',
      'iframe[title*="challenge" i]',
      'iframe[src*="arkose" i]',
      '[id*="captcha" i]',
      '[class*="captcha" i]',
      "[data-sitekey]",
      '[id*="challenge" i]',
      '[class*="challenge" i]',
      ".h-captcha",
      ".g-recaptcha",
      '[aria-label*="verification" i]',
    ].join(",");
    const humanVerification =
      (await visible(page!, challengeControls)) ||
      hasHumanVerificationPrompt(bodyText);
    const state = classifyMyLuzPage({
      url: (page as any).url?.() ?? "",
      title: pageTitle,
      bodyText,
      loginForm: await loginFormVisible(),
      confirmation: await confirmationVisible(
        page!,
        selectors.confirmationScreen
      ),
      humanVerification,
      loggedOut: await visible(page!, selectors.loggedOut),
      blocked,
      appointmentForm,
      results,
      authenticated,
    });
    if (state === "confirmation" || state === "human-verification") {
      await visibility.requireAttention(state);
    } else if (["home", "appointment-form", "results"].includes(state)) {
      await visibility.clearAttention();
    }
    return state;
  };
  const open = async (): Promise<void> => {
    await mkdir(config.profileDir, { recursive: true });
    context = await chromium.launchPersistentContext(config.profileDir, {
      headless: false,
      viewport: { width: 1365, height: 900 },
      args:
        (options.browserVisibility ?? config.browserVisibility) === "always"
          ? []
          : ["--start-minimized"],
      ...(environment.MYLUZ_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: environment.MYLUZ_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    });
    if ((options.browserVisibility ?? config.browserVisibility) !== "always")
      await context.addInitScript(preventAutomaticWindowFocus);
    // Persistent contexts may still have a live MyLuz tab. Reuse it so a
    // confirmation prompt or in-progress signed-in flow is never discarded.
    const existingPages = context.pages() as BrowserPage[];
    const browserPage = (existingPages.find((candidate: any) => {
      try {
        return (
          new URL(candidate.url()).hostname === new URL(config.url).hostname
        );
      } catch {
        return false;
      }
    }) ??
      existingPages[0] ??
      (await context.newPage())) as BrowserPage;
    page = browserPage;
    browserPage.on?.("close", () => {
      machine.quitRequested = true;
    });
    if ((options.browserVisibility ?? config.browserVisibility) !== "always")
      await (browserPage as unknown as StoryboardPage).evaluate(
        preventAutomaticWindowFocus
      );
    try {
      const devtools = await context.newCDPSession(browserPage);
      const { windowId } = await devtools.send("Browser.getWindowForTarget");
      readBrowserWindowState = async () =>
        (await devtools.send("Browser.getWindowBounds", { windowId })).bounds
          .windowState;
      setBrowserWindowState = async (state) => {
        await devtools.send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: state },
        });
      };
    } catch (error) {
      console.warn(
        `Could not minimize the background MyLuz browser: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    await visibility.initialize();
    const portalOrigin = new URL(config.url).origin;
    browserPage.on?.("request", (request: any) => {
      if (
        ["document", "xhr", "fetch"].includes(request.resourceType()) &&
        new URL(request.url()).origin === portalOrigin
      ) {
        machine.filterRequests.add(request);
        machine.filterActivityAt = Date.now();
      }
    });
    const finishFilterRequest = (request: unknown) => {
      if (machine.filterRequests.delete(request)) machine.filterActivityAt = Date.now();
    };
    browserPage.on?.("requestfinished", finishFilterRequest);
    browserPage.on?.("requestfailed", finishFilterRequest);
    browserPage.on?.("response", (response) => {
      if (response.status() === 403 || response.status() === 429)
        machine.siteBlocked = true;
    });
    const currentUrl = (browserPage as any).url?.() ?? "about:blank";
    if (
      currentUrl === "about:blank" ||
      (() => {
        try {
          return new URL(currentUrl).hostname !== new URL(config.url).hostname;
        } catch {
          return true;
        }
      })()
    ) {
      await navigate(browserPage, config.url);
    }
    const necessaryCookiesButton =
      'input[type="submit"][value="Aceitar estritamente necessários"]';
    if (await visible(browserPage, necessaryCookiesButton)) {
      await runScenarioAction(browserPage, {
        type: "click",
        selector: necessaryCookiesButton,
      });
    }
    const pageState = await identifyPage();
    console.log(
      `MyLuz page detected at startup: ${pageState} (${(browserPage as any).url?.() ?? "unknown URL"})`
    );
    if (pageState === "blocked") stopForSiteBlock();
  };

  const login = async (): Promise<void> => {
    signal?.throwIfAborted();
    if (machine.quitRequested) return;
    const pageState = await identifyPage();
    if (
      pageState === "login" ||
      pageState === "confirmation" ||
      pageState === "human-verification" ||
      !(await isAuthenticated())
    ) {
      if (pageState !== "human-verification" && (await loginFormVisible())) {
        await recordLoginAttempt(config.profileDir);
        await runScenarioAction(page!, {
          type: "fill",
          selector: selectors.username,
          value: username,
        });
        await runScenarioAction(page!, {
          type: "fill",
          selector: selectors.password,
          value: password,
        });
        const credentialsReady =
          (await page!.locator(selectors.username).inputValue()) === username &&
          (await page!.locator(selectors.password).inputValue()) === password;
        if (!credentialsReady)
          throw new Error(
            "MyLuz login fields did not retain the configured credentials; login was not submitted."
          );
        await runScenarioAction(page!, {
          type: "click",
          selector: selectors.submitLogin,
        });
        const transitionDeadline = Date.now() + 20_000;
        let submittedState: MyLuzPageState = "login";
        while (Date.now() < transitionDeadline) {
          submittedState = await identifyPage();
          if (submittedState !== "login") break;
          await sleep(500);
        }
        console.log(
          `MyLuz login submission finished at page state: ${submittedState}`
        );
        if (submittedState === "human-verification") {
          tray.setStatus(
            "Human verification required — complete it in the browser"
          );
          tray.notify(
            "MyLuz verification required",
            "Complete the visible verification challenge manually in Chrome. The watcher will not bypass it and will keep this browser open."
          );
        } else if (submittedState === "login") {
          await visibility.requireAttention("login");
          tray.setStatus("Login form remains open — sign-in not confirmed");
          tray.notify(
            "MyLuz login not confirmed",
            "The login form is still visible after submission. Check for an on-page validation message or verification step; credentials will not be resubmitted automatically."
          );
        }
      }
      tray.setStatus("Complete MyLuz confirmation in the browser");
    }
  };

  const prepareSearch = async (): Promise<void> => {
    const pageState = await identifyPage();
    if (pageState === "blocked") stopForSiteBlock();
    tray.setStatus("Signed in — checking appointments");
    tray.notify(
      "MyLuz watcher ready",
      "Sign-in is complete. The configured search will run at its stated interval."
    );
    if (
      pageState !== "appointment-form" &&
      pageState !== "results" &&
      isConfiguredSelector(selectors.search) &&
      (await visible(page!, selectors.search))
    ) {
      await runScenarioAction(page!, {
        type: "click",
        selector: selectors.search,
      });
      await sleep(1200);
    }
    const requiredSearchSelectors = () => [
      ...(bookingKind === "appointment" && config.search.doctor
        ? ["doctor"]
        : []),
      ...(bookingKind === "exam" && config.search.exam ? ["exam"] : []),
      ...(config.search.hospital ? ["hospital"] : []),
      ...(bookingKind === "appointment" && config.search.specialty
        ? ["specialty"]
        : []),
      ...(bookingKind === "appointment" && config.search.consultation
        ? ["consultation"]
        : []),
      ...(bookingKind === "appointment" && config.search.subSpecialty
        ? ["subSpecialty"]
        : []),
      ...(config.search.insurance ? ["insurance"] : []),

      "submitSearch",
    ];
    const findUnconfiguredSelectors = () =>
      requiredSearchSelectors().filter(
        (key) =>
          !isConfiguredSelector((selectors as Record<string, string>)[key])
      );
    let unconfigured = findUnconfiguredSelectors();
    if (unconfigured.length) {
      const controls = await visibleControlMetadata(page!);
      console.log(
        `MyLuz appointment selectors need configuration (${unconfigured.join(", ")}). Visible control metadata (field values omitted):\n${JSON.stringify(controls, null, 2)}`
      );
      tray.notify(
        "MyLuz signed in",
        "The browser session is ready, but the appointment-page selectors need configuration. Check the CLI output; your session profile is retained."
      );
      tray.setStatus(
        "Signed in — update selectors in config; browser session stays open"
      );
      let configMtime = (await stat(configFile)).mtimeMs;
      while (!machine.quitRequested && unconfigured.length) {
        await verifySession();
        await sleep(1000);
        try {
          const nextMtime = (await stat(configFile)).mtimeMs;
          if (nextMtime === configMtime) continue;
          configMtime = nextMtime;
          const next = await loadAppointmentConfig(configFile);
          config = {
            ...config,
            intervalMs: next.intervalMs,
            keepAlive: next.keepAlive,
            search: next.search,
          };
          selectors = next.selectors;
          unconfigured = findUnconfiguredSelectors();
        } catch {
          // The operator may be midway through saving the JSON config.
        }
      }
      if (machine.quitRequested) return;
      if (
        isConfiguredSelector(selectors.search) &&
        !(await visible(page!, selectors.doctor)) &&
        (await visible(page!, selectors.search))
      ) {
        await runScenarioAction(page!, {
          type: "click",
          selector: selectors.search,
        });
        await sleep(1200);
      }
    }
  };

  const fillIfConfigured = async (
    selector: string,
    value: string | undefined
  ) => {
    if (
      value === undefined ||
      !isConfiguredSelector(selector) ||
      !(await visible(page!, selector))
    )
      return;
    const field = page!.locator(selector);
    const tagName = await field.evaluate((element: { tagName: string }) =>
      element.tagName.toLowerCase()
    );
    if (tagName === "select")
      await runScenarioAction(page!, {
        type: "select",
        selector,
        label: value,
      });
    else await runScenarioAction(page!, { type: "fill", selector, value });
  };
  const dismissSelect2Overlay = async (): Promise<void> => {
    if (!(await visible(page!, "#select2-drop-mask"))) return;
    await runScenarioAction(page!, {
      type: "press",
      selector: "body",
      key: "Escape",
    }).catch(() => undefined);
    for (
      let attempt = 0;
      attempt < 30 && (await visible(page!, "#select2-drop-mask"));
      attempt++
    )
      await sleep(100);
  };
  const selectExactOption = async (
    selector: string,
    value: string | undefined,
    fieldName: string
  ) => {
    if (value === undefined || !isConfiguredSelector(selector)) return;
    const waitForFilterRefresh = async () => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < 10_000) {
        if (
          !machine.filterRequests.size &&
          Date.now() - Math.max(startedAt, machine.filterActivityAt) >= 500
        )
          return;
        await sleep(50);
      }
      throw new OptionsNotReadyError(fieldName);
    };
    // A previous document's networkidle state does not describe later postbacks.
    // Let the previous filter's requests finish before selecting its dependent.
    await waitForFilterRefresh();
    await dismissSelect2Overlay();
    const field = page!.locator(selector);
    if (!(await field.count())) throw new OptionsNotReadyError(fieldName);
    const tagName = await field.evaluate((element: { tagName: string }) =>
      element.tagName.toLowerCase()
    );
    if (tagName !== "select" && !(await visible(page!, selector)))
      throw new OptionsNotReadyError(fieldName);
    let select2Container: any;
    if (tagName === "select") {
      const readOptions = () =>
        field
          .locator("option")
          .evaluateAll((elements: Array<{ textContent: string | null }>) =>
            elements
              .map((element) =>
                (element.textContent ?? "").replace(/\s+/g, " ").trim()
              )
              .filter(Boolean)
          );
      const exactIndex = await waitForExactOption(
        readOptions,
        value,
        fieldName
      );
      const nativeClass =
        (await field.getAttribute("class").catch(() => "")) ?? "";
      if (
        !/\bselect-hide\b/.test(nativeClass) ||
        visibility.mode !== "always"
      ) {
        const options = await readOptions();
        await runScenarioAction(page!, {
          type: "select",
          selector,
          label: options[exactIndex],
        });
        await waitForFilterRefresh();
        const selectedLabels: string[] = await field
          .locator("option:checked")
          .evaluateAll((elements: Array<{ textContent: string | null }>) =>
            elements.map((element) => element.textContent ?? "")
          );
        if (
          selectedLabels.length !== 1 ||
          exactOptionIndexes(selectedLabels, value).length !== 1
        )
          throw new Error(
            `The ${fieldName} control did not retain the requested option after refreshing.`
          );
        const id = await field.getAttribute("id");
        if (id && /\bselect-hide\b/.test(nativeClass)) {
          const chosen = page!.locator(`#s2id_${id} .select2-chosen`);
          if (
            (await chosen.count()) &&
            exactOptionIndexes([await chosen.innerText()], value).length !== 1
          )
            throw new Error(
              `The ${fieldName} widget did not retain the requested option after refreshing.`
            );
        }
        return;
      }
      const nativeId = await field.getAttribute("id");
      if (!nativeId)
        throw new Error(
          `The hidden Select2 control for ${fieldName} has no stable native id.`
        );
      const containerSelector = `#s2id_${nativeId}`;
      select2Container = page!.locator(containerSelector);
      const choice = select2Container.locator("a.select2-choice").first();
      if ((await choice.count()) === 0 || !(await choice.isVisible())) {
        throw new Error(
          `The visible Select2 control for ${fieldName} could not be found from native selector "${selector}".`
        );
      }
      await runScenarioAction(page!, {
        type: "click",
        selector: `${containerSelector} >> a.select2-choice`,
      });
      const searchInput = page!
        .locator(".select2-drop-active input.select2-input")
        .last();
      if ((await searchInput.count()) > 0 && (await searchInput.isVisible())) {
        await runScenarioAction(page!, {
          type: "fill",
          selector: ".select2-drop-active input.select2-input >> nth=-1",
          value,
        });
      }
    } else {
      const fieldClass =
        (await field.getAttribute("class").catch(() => "")) ?? "";
      if (/\bselect2-focusser\b/.test(fieldClass)) {
        select2Container = field.locator(
          "xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' select2-container ')][1]"
        );
        const choice = select2Container.locator("a.select2-choice").first();
        if ((await choice.count()) === 0 || !(await choice.isVisible())) {
          throw new Error(
            `The visible Select2 control for ${fieldName} could not be found from selector "${selector}".`
          );
        }
        await runScenarioAction(page!, {
          type: "click",
          selector: `${selector} >> xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' select2-container ')][1] >> a.select2-choice`,
        });
        const searchInput = page!
          .locator(".select2-drop-active input.select2-input")
          .last();
        if (
          (await searchInput.count()) > 0 &&
          (await searchInput.isVisible())
        ) {
          await runScenarioAction(page!, {
            type: "fill",
            selector: ".select2-drop-active input.select2-input >> nth=-1",
            value,
          });
        } else {
          await runScenarioAction(page!, { type: "fill", selector, value });
        }
      } else {
        await runScenarioAction(page!, { type: "click", selector });
        await runScenarioAction(page!, { type: "fill", selector, value });
      }
    }
    const optionSelectorCandidates = [
      ".select2-drop-active .select2-result-selectable",
      ".select2-drop-active .select2-results__option",
      '.select2-drop-active [role="option"]',
      '.select2-drop-active [data-selectable="true"]',
      ".select2-drop-active .autocomplete-suggestion",
      ".select2-result-selectable",
      ".select2-results__option",
      '[role="option"]',
      '[data-selectable="true"]',
      ".autocomplete-suggestion",
    ];
    let optionsSelector = optionSelectorCandidates[0];
    let options = page!.locator(optionsSelector);
    for (const candidate of optionSelectorCandidates) {
      const candidateOptions = page!.locator(candidate);
      if ((await candidateOptions.count()) > 0) {
        optionsSelector = candidate;
        options = candidateOptions;
        break;
      }
    }
    let visibleOptions: Array<{ index: number; text: string }> = [];
    let previousOptionSet = "";
    let stableForMs = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      visibleOptions = await options.evaluateAll(
        (
          elements: Array<{
            textContent: string | null;
            getBoundingClientRect(): { width: number; height: number };
            ownerDocument: {
              defaultView?: {
                getComputedStyle(element: unknown): {
                  display: string;
                  visibility: string;
                  opacity: string;
                };
              };
            };
          }>
        ) =>
          elements.flatMap((element, index) => {
            const bounds = element.getBoundingClientRect();
            const style =
              element.ownerDocument.defaultView?.getComputedStyle(element);
            const text = (element.textContent ?? "")
              .replace(/\s+/g, " ")
              .trim();
            return bounds.width > 0 &&
              bounds.height > 0 &&
              style?.display !== "none" &&
              style?.visibility === "visible" &&
              Number(style.opacity) > 0 &&
              text
              ? [{ index, text }]
              : [];
          })
      );
      const currentOptionSet = JSON.stringify(
        visibleOptions.map((option) => option.text)
      );
      stableForMs =
        currentOptionSet === previousOptionSet ? stableForMs + 100 : 0;
      previousOptionSet = currentOptionSet;
      if (
        stableForMs >= 1200 &&
        visibleOptions.some(
          (option) => exactOptionIndexes([option.text], value).length > 0
        )
      )
        break;
      await sleep(100);
    }
    const exact = visibleOptions.filter(
      (option) => exactOptionIndexes([option.text], value).length > 0
    );
    if (!visibleOptions.length) throw new OptionsNotReadyError(fieldName);
    if (exact.length !== 1) {
      const reason =
        exact.length > 1
          ? "matches multiple visible options"
          : "does not match an existing visible option";
      throw new Error(
        `The ${fieldName} value "${value}" ${reason}. Visible options: ${visibleOptions
          .map((option) => option.text)
          .slice(0, 30)
          .join(" | ")}`
      );
    }
    await runScenarioAction(page!, {
      type: "click",
      selector: optionsSelector,
      // Re-resolve by label: Select2 can replace/reorder results after filtering.
      text: new RegExp(
        `^\\s*${exact[0].text
          .split(/\s+/)
          .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("\\s+")}\\s*$`,
        "i"
      ),
    });
    await waitForFilterRefresh();
    if (select2Container) {
      const chosen = select2Container.locator(".select2-chosen").first();
      let selectedLabel = "";
      let selectedSince: number | undefined;
      for (let attempt = 0; attempt < 50; attempt++) {
        selectedLabel = await chosen.innerText().catch(() => "");
        if (exactOptionIndexes([selectedLabel], value).length === 1) {
          selectedSince ??= Date.now();
          if (Date.now() - selectedSince >= 1200) break;
        } else selectedSince = undefined;
        await sleep(100);
      }
      if (
        selectedSince === undefined ||
        Date.now() - selectedSince < 1200 ||
        exactOptionIndexes([selectedLabel], value).length !== 1
      ) {
        throw new Error(
          `The ${fieldName} control did not settle on the exact option "${value}" after selection.`
        );
      }
    }
    // The portal repopulates dependent filters asynchronously after each selection.
    await sleep(100);
  };
  const searchOnce = async (): Promise<boolean> => {
    await verifySession();
    const inspectResults = async (): Promise<boolean> => {
      if (await page!.locator(".pika-table").count()) {
        const selected = await firstAvailablePortalDate(page!, {
          fromDate: config.search.fromDate,
          toDate: config.search.toDate,
          before: machine.beforeDate,
        });
        if (!selected) {
          machine.candidateIndex = undefined;
          machine.candidateDate = undefined;
          tray.setAcceptEnabled(false);
          tray.setStatus(
            "First available date is outside the requested interval — waiting for next check"
          );
          console.log(
            "MyLuz query completed: the portal's first available date is outside the requested interval; calendar unchanged."
          );
          return false;
        }
      }
      for (const key of [
        "resultCard",
        "resultAvailable",
        "resultDescription",
      ] as const) {
        if (!isConfiguredSelector(selectors[key]))
          throw new Error(
            `Configure selectors.${key} for the availability screen.`
          );
      }
      const date = await selectedCalendarDate(page!, selectors.selectedDate);
      if (!date) {
        throw new Error(
          "Could not verify the portal's first available date; configure selectors.selectedDate."
        );
      }
      if (
        date &&
        ((machine.beforeDate && !isBeforeDate(date, machine.beforeDate)) ||
          (config.search.fromDate && date < config.search.fromDate) ||
          (config.search.toDate && date > config.search.toDate))
      ) {
        machine.candidateIndex = undefined;
        machine.candidateDate = undefined;
        tray.setAcceptEnabled(false);
        tray.setStatus(
          `Calendar date ${date} is outside the configured search window`
        );
        return false;
      }
      const cards = page!.locator(selectors.resultCard);
      const count = await cards.count();
      for (let index = 0; index < count; index++) {
        const card = cards.nth(index);
        const available = card.locator(selectors.resultAvailable);
        if (
          (await available.count()) === 0 ||
          !(await available.first().isVisible())
        )
          continue;
        if (config.search.fromTime || config.search.toTime) {
          const text = await card.innerText();
          const time = text.match(/\b(?:[01]\d|2[0-3]):[0-5]\d\b/)?.[0];
          if (!time)
            throw new Error(
              "Could not verify the slot time against the configured time window."
            );
          if (
            (config.search.fromTime && time < config.search.fromTime) ||
            (config.search.toTime && time > config.search.toTime)
          )
            continue;
        }
        machine.candidateIndex = index;
        machine.candidateDate = date;
        const detail = await card
          .locator(selectors.resultDescription)
          .innerText()
          .catch(() => "An appointment is available.");
        tray.setOpenText("See appointment");
        tray.setAcceptEnabled(true, `Accept ${bookingKind}`);
        tray.setStatus(
          `${bookingKind === "exam" ? "Exam" : "Appointment"} available — accept in the tray menu`
        );
        tray.notifyAppointment(
          `MyLuz ${bookingKind} available`,
          `${date ? `${date}: ` : ""}${detail.slice(0, 220)}. Choose See to review it or Accept to submit the booking.`
        );
        return true;
      }
      machine.candidateIndex = undefined;
      tray.setOpenText("Open MyLuz");
      tray.setAcceptEnabled(false);
      tray.setStatus("No appointment found — waiting for next check");
      return false;
    };
    const currentState = await identifyPage();
    if (currentState === "blocked") stopForSiteBlock();
    if (currentState === "human-verification") {
      tray.setStatus(
        "Human verification required — complete it in the browser"
      );
      tray.notify(
        "MyLuz verification required",
        "Complete the visible verification challenge manually in Chrome. The watcher will not bypass it and will keep this browser open."
      );
      throw new Error("MyLuz session requires human verification.");
    }
    if (currentState === "results") return inspectResults();
    if (
      isConfiguredSelector(searchRouteSelector()) &&
      currentState !== "appointment-form" &&
      (await visible(page!, searchRouteSelector()))
    ) {
      await runScenarioAction(page!, {
        type: "click",
        selector: searchRouteSelector(),
      });
    }
    await selectExactOption(
      selectors.hospital,
      config.search.hospital,
      "hospital"
    );
    if (bookingKind === "appointment") {
      await selectExactOption(
        selectors.specialty,
        config.search.specialty,
        "specialty"
      );
      await selectExactOption(
        selectors.consultation,
        config.search.consultation,
        "consultation"
      );
      await selectExactOption(
        selectors.subSpecialty,
        config.search.subSpecialty,
        "sub-specialty"
      );
      await selectExactOption(selectors.doctor, config.search.doctor, "doctor");
    } else {
      await selectExactOption(selectors.exam, config.search.exam, "exam");
    }
    await selectExactOption(
      selectors.insurance,
      config.search.insurance,
      "insurance"
    );
    await fillIfConfigured(selectors.fromDate, config.search.fromDate);
    const requestedToDate =
      machine.beforeDate && (!config.search.toDate || machine.beforeDate < config.search.toDate)
        ? machine.beforeDate
        : config.search.toDate;
    await fillIfConfigured(selectors.toDate, requestedToDate);
    await fillIfConfigured(selectors.fromTime, config.search.fromTime);
    await fillIfConfigured(selectors.toTime, config.search.toTime);
    await runScenarioAction(page!, {
      type: "click",
      selector: selectors.submitSearch,
    });
    await waitForPageToSettle();
    const postSubmitControls = await visibleControlMetadata(page!);
    console.log(
      `MyLuz visible controls after continuing the appointment form (values omitted):\n${JSON.stringify(postSubmitControls, null, 2)}`
    );
    await runScenarioAction(page!, {
      type: "waitForSelector",
      selector: selectors.searchResults,
      state: "visible",
      timeout: 30_000,
    });
    await verifySession();
    return inspectResults();
  };
  let keepAlivePageIndex = 0;
  const visitKeepAlivePage = async (): Promise<void> => {
    const pages = config.keepAlive.pages;
    if (!config.keepAlive.enabled || pages.length === 0) return;
    await verifySession();
    // Configured selectors are useful on the booking page, but portal navigation
    // changes between account pages. Discover the same read-only destinations
    // from the currently rendered page on every visit so the rotation can keep
    // moving instead of silently getting stuck on an obsolete selector.
    const safeDestination =
      /in[ií]cio|minha sa[uú]de|hist[oó]rico|faturas|pagamentos|profissionais|unidades|especialidades|guia de sa[uú]de|gest[aã]o de conta/i;
    const unsafeRoute =
      /logout|logoff|sair|marcar|agendar|booking|appointment|reserv|cancel|confirm|submit|delete|remover/i;
    await dismissSelect2Overlay();
    const currentUrl = new URL(page!.url());
    const candidates: Array<{
      index: number;
      href: string;
      label: string;
      visible: boolean;
    }> = await page!.locator("a[href]").evaluateAll(
      (
        elements: Array<{
          href: string;
          innerText?: string;
          textContent?: string | null;
          getClientRects(): { length: number };
        }>
      ) =>
        elements.map((element, index) => ({
          index,
          href: element.href,
          label: (element.innerText ?? element.textContent ?? "")
            .replace(/\s+/g, " ")
            .trim(),
          visible: element.getClientRects().length > 0,
        }))
    );
    const configuredIndexes = new Map<number, string>();
    for (const configured of pages) {
      if (!(await visible(page!, configured.selector))) continue;
      const index = await page!
        .locator(configured.selector)
        .first()
        .evaluate(
          (element: {
            closest(
              selector: string
            ): { getAttribute(name: string): string | null } | null;
            ownerDocument: {
              querySelectorAll(selector: string): ArrayLike<unknown>;
            };
          }) => {
            const anchor = element.closest("a[href]");
            if (!anchor) return -1;
            return Array.from(
              element.ownerDocument.querySelectorAll("a[href]")
            ).indexOf(anchor);
          }
        );
      if (index >= 0) configuredIndexes.set(index, configured.name);
    }
    const destinations = candidates.filter((candidate) => {
      const explicitlyConfigured = configuredIndexes.has(candidate.index);
      if (
        !candidate.visible ||
        !candidate.label ||
        (!explicitlyConfigured && !safeDestination.test(candidate.label)) ||
        unsafeRoute.test(candidate.href)
      )
        return false;
      try {
        const target = new URL(candidate.href);
        return (
          target.origin === currentUrl.origin &&
          target.pathname.startsWith("/MYLUZ/") &&
          (target.pathname !== currentUrl.pathname ||
            target.search !== currentUrl.search)
        );
      } catch {
        return false;
      }
    });
    if (destinations.length === 0) {
      tray.setStatus(
        "Session open — no other read-only page link is available here"
      );
      console.warn(
        "No different configured read-only MyLuz destination is visible; staying on the current page until the next keep-alive tick."
      );
      return;
    }
    const destination = destinations[keepAlivePageIndex % destinations.length];
    keepAlivePageIndex = (keepAlivePageIndex + 1) % destinations.length;
    const configuredName = configuredIndexes.get(destination.index);
    const destinationName = configuredName ?? destination.label;
    tray.setStatus(`Session continuity: opening ${destinationName}`);
    await runScenarioAction(page!, {
      type: "click",
      selector: `a[href] >> nth=${destination.index}`,
    });
    await waitForPageToSettle();
    await verifySession();
    const state = await identifyPage();
    if (state === "blocked") stopForSiteBlock();
    if (state === "human-verification") {
      tray.notify(
        "MyLuz verification required",
        "Complete the visible challenge manually. The browser will stay open."
      );
      throw new Error("MyLuz session requires human verification.");
    }
    console.log(
      `Session-continuity view: ${destinationName} (${state}); continuing the scheduled wait before the next search.`
    );
  };
  const returnToAppointmentFlow = async (): Promise<void> => {
    let state = await identifyPage().catch(() => "unknown" as MyLuzPageState);
    if (state === "appointment-form") {
      await dismissSelect2Overlay();
      return;
    }
    if (
      state === "results" &&
      isConfiguredSelector(selectors.backToSearch) &&
      (await visible(page!, selectors.backToSearch))
    ) {
      await runScenarioAction(page!, {
        type: "click",
        selector: selectors.backToSearch,
      });
      await waitForPageToSettle();
    } else {
      if (!(await visible(page!, searchRouteSelector()))) {
        await navigate(page!, config.url);
        await waitForPageToSettle();
      }
      if (
        isConfiguredSelector(searchRouteSelector()) &&
        (await visible(page!, searchRouteSelector()))
      ) {
        await runScenarioAction(page!, {
          type: "click",
          selector: searchRouteSelector(),
        });
        await waitForPageToSettle();
      }
    }
    const deadline = Date.now() + 30_000;
    while (!machine.quitRequested && Date.now() < deadline) {
      await verifySession();
      state = await identifyPage().catch(() => "unknown" as MyLuzPageState);
      if (state === "appointment-form") {
        console.log(
          "Returned to the appointment search form for the scheduled recheck."
        );
        return;
      }
      if (state === "human-verification") {
        tray.notify(
          "MyLuz verification required",
          "Complete the visible challenge manually in the browser; the watcher will wait without retrying login."
        );
      }
      await sleep(500);
    }
    if (!machine.quitRequested)
      throw new Error(
        `Could not return to the appointment search form from page state "${state}".`
      );
  };

  const timers = createLuzSessionTimers();
  const onAbort = () => {
    machine.quitRequested = true;
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const close = async () => {
    signal?.removeEventListener("abort", onAbort);
    process.off("SIGTERM", preserveBrowserOnTermination);
    try {
      tray.close();
    } finally {
      if (context) await context.close();
    }
  };
  try {
    signal?.throwIfAborted();
    await open();
  } catch (error) {
    await close();
    throw error;
  }
  const session = createLuzSessionController({
    machine,
    timers,
    config,
    options,
    bookingKind,
    tray,
    visibility,
    page: page!,
    signal,
    getSelectors: () => selectors,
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
  });
  return {
    ...session,
    prepareSearch: visibility.background(session.prepareSearch),
    search: visibility.background(session.search),
    book: visibility.background(session.book),
    confirmed: visibility.background(session.confirmed),
    returnToSearch: visibility.background(session.returnToSearch),
    visitKeepAlive: visibility.background(session.visitKeepAlive),
    waitTick: visibility.background(session.waitTick),
  };
}
