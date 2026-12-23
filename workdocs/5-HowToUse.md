### How to Use

```bash
npm install
npm run build:prod
npm run browser:install
cp myluz.config.example.json myluz.config.json
npm run myluz:start -- --config ./myluz.config.json --env-file .env.secret
# With this package installed in the Decaf CLI environment:
decaf scheduler myluz --help
# Standalone executable:
decaf-scheduler myluz --help
```

Native trays and notifications use `@decaf-ts/for-os`. Decaf overrides ensure one
version per package. Its normal postinstall
configures the native addon; run `npm run os:install` to require or repair setup.
A graphical desktop is required for the browser and tray.

This candidate requires companion package releases before a clean registry
installation; see the [release prerequisites](https://github.com/decaf-ts/web-scenario-scheduler/blob/master/workdocs/tutorials/For%20Developers.md#release-prerequisites).

#### Run a scenario file

The CLI imports a local `StoryboardScenario` definition from
`@decaf-ts/for-testing/ui` and delegates execution to `StoryboardRunner.runScenario`.
Compile TypeScript before passing it to the CLI. `.js`, `.mjs`, and `.cjs` follow
Node's ESM/CommonJS rules, including relative imports and top-level await.

```bash
decaf-scheduler run ./scenarios/example.js --custom-option value
decaf-scheduler ./scenarios/example.js --custom-option value
decaf scheduler run ./scenarios/example.js --custom-option value
decaf-scheduler run ./lib/esm/scenarios/luz/index.js --config ./myluz.config.json
```

Export the definition as `default`, `storyboard`, or `scenario`. CommonJS can
use `module.exports = definition` or `exports.storyboard = definition`.
TypeScript's compiled `exports.default` is supported. Arbitrary runner functions
are not accepted. Arguments after the filename reach tasks as `context.args`;
an optional leading `--` separator is removed. Import and execution failures
produce a nonzero exit status.

```ts
import type { StoryboardScenario } from "@decaf-ts/for-testing/ui";

const storyboard: StoryboardScenario<{ checks: number }> = {
  id: "example", section: "Examples", title: "Repeat checks", route: "",
  flow: {
    initial: "check",
    state: () => ({ checks: 0 }),
    tasks: { check: ({ state, args }) => { state.checks++; console.log(args); } },
    conditions: { again: ({ state }) => state.checks < 3 },
    states: {
      check: {
        actions: [{ type: "task", name: "check" }],
        transitions: [{ when: "again", to: "check" }, { to: null }],
      },
    },
  },
};
export default storyboard;
```

The optional `flow` adds named states, ordered conditional transitions, shared
state, named tasks, and error transitions (`onError`). A transition to `null`
finishes the workflow. Optional `stopWhen` names a condition checked before
every state/action. `initialize` and `finalize` manage resources; `finalize`
runs on success, failure, and cancellation. `runScenario(file, args, signal)` and
the shared runner accept an `AbortSignal`. Tasks can use `context.signal` for
cooperative cancellation. Browser actions use the supplied `context.page`; the
workflow runner never creates, clears, or closes a browser context itself.
Tasks can also run without a browser, Jest, or Playwright Test. The original
screenshot/guide runner continues to use `runWithPage` for definitions without
`flow`.

All Luz-specific code is in `src/scenarios/luz/`: `scenario.ts` is the Storyboard
state graph and `index.ts` exports it. `session.ts` implements browser and tray
operations, while `command.ts` parses Luz options. The graph describes initial
login and manual verification waiting, search and approval, booking confirmation,
earlier-date cutoff updates, read-only keep-alive visits, and repeated searches.
The same persistent session is reused until Quit or cancellation. Bounded DOM
settling and selector polling remain implementation details of the adapter.

The package exports `@decaf-ts/scheduler/scenarios/luz` (with `scenarios/myluz`
as an alias), and retains `decaf-scheduler myluz` as a shortcut. The loader APIs
are exported from `@decaf-ts/scheduler/cli`.

This package pins `@decaf-ts/for-testing` **1.4.0** (the release that provides
`StoryboardRunner.runScenario` and the `StoryboardFlow` surface under
`@decaf-ts/for-testing/ui`). Keep that dependency aligned when updating the
companion package; local verification uses the companion package's built output.

#### MyLuz appointment watcher

Luz notifications request **60 seconds** by default. Set `notificationTimeoutMs`
in the JSON config to adjust the duration; `0` requests no expiry. The native
service still controls presentation. A live Plasma test confirmed a 60.1-second
notification lifetime with the 60-second setting.

Notifications rely on `@decaf-ts/for-os` (declared as `^1.0.0`), which carries
the current native notification/tray fixes. Re-run `npm run os:install` after
changing the installed `for-os` version so the native addon matches the JS layer.

The live portal uses two query steps. The watcher fills hospital, specialty,
consultation, doctor and insurer, then clicks **Continuar**. The portal initially
selects its first available appointment date. The watcher reads that date from
Pikaday's `data-pika-*` attributes and checks the requested interval. It never
changes the calendar month or selects another day. An initial date outside the
interval means wait and query again. Optional time bounds apply to the slots on
that displayed day.

A confirmed booking becomes the exclusive cutoff for subsequent attempts,
including bookings approved manually. Equal or later dates are rejected. With
`--recursive`, the first in-range date is approved automatically and subsequent
attempts can only book strictly earlier dates after confirmation. An initial
`--before` is optional, and can represent an appointment you already have.

Set `browserVisibility` in JSON or override it with
`--browser-visibility when-needed|always|manual`:

- `when-needed` (default): start minimized, show for CAPTCHA/MFA or required
  manual sign-in, then minimize after verification completes.
- `always`: start visible and leave visibility under your control.
- `manual`: start minimized and open only through a notification or tray Open.

Notification clicks and tray **Open MyLuz** restore/focus the browser in every
mode. An explicit Open stays visible during ordinary work; automatic minimization
occurs when an automatically raised verification step finishes. Minimizing a window
you opened explicitly returns subsequent steps to the background. Routine actions
use background input even after Open, so switching to another application does
not let the watcher reclaim focus.

Visibility is enforced before and after each browser action and navigation. Background
steps use native dropdown change handlers and DOM activation without desktop
pointer input: Chromium restores minimized windows for ordinary Playwright
pointer clicks. Select2 receives its normal selection/change events with
`noFocus`, and dependent filters wait for the preceding requests to finish.
Page scripts cannot raise the window themselves. Verification and explicit Open
restore normal visible browser interaction. Closing the managed browser stops
the watcher; minimizing it lets the loop continue.


`decaf scheduler myluz` runs its browser steps through `@decaf-ts/for-testing/ui`'s scenario action engine in a visible Chromium profile. With the default when-needed visibility, it stays minimized during searches and session-continuity navigation, comes forward for verification, and minimizes again after verification. On Linux, activating a desktop notification or choosing **Open MyLuz** from the tray restores and focuses the browser; on other platforms, use the tray menu to open it. It identifies the current page before acting and reuses an existing MyLuz tab in its persistent profile, so a restart can resume at login, MFA, the booking form, or results. It signs in using credentials from environment variables, waits for you to complete MFA in the browser, and opens **Marcar** (the booking route; **Agenda** is the existing-appointments list). It searches using configured filters on a loop (minimum interval: five minutes). The example config enables `keepAlive` visits to configured read-only account pages every minute. It rotates through those pages until the next query is due, then restores the appointment or exam search form and searches again. Page navigation is allowed to settle before the watcher reads controls or starts another search. When a matching available result appears, Linux desktop notifications offer **Accept appointment** and **See appointment** actions; activating the notification opens the browser, and the tray menu provides the same actions on every supported platform. **Accept appointment** clicks the configured booking button. Review the browser confirmation after the click. A session timeout pauses the watcher and sends a desktop notification so you can sign in again. The Rust tray addon sends OS notifications for confirmation required, human verification required, blocked/rate-limited access, and available appointments.

Copy `myluz.config.example.json` to `myluz.config.json`, then configure the visible selectors and values for hospital, specialty, consultation, doctor, insurance, date interval, and optional time interval. Defaults are Hospital da Luz Lisboa, Ortopedia, the portal’s exact consultation label `Consulta de Ortopedia - Ombro e Cotovelo`, Eduardo Carpinteiro, Multicare, and December 2026. The example config includes the observed Select2 fields, Continue/Back controls, Pikaday selected day, and schedule card selectors. Exam and final booking/confirmation selectors still require verification against those portal screens. Date text inputs are optional when the portal exposes the Pikaday calendar. Set `bookingKind` to `exam` and configure `search.exam`, `selectors.examSearch`, and `selectors.exam` to use the portal's exam booking flow. The default navigation selector opens **Marcar**. Each configured dropdown value must exactly match one available option before the watcher selects it; unmatched or ambiguous values stop the search. Between dependent dropdowns, the watcher waits for the chosen label and refreshed options to settle. Store `MYLUZ_USERNAME` and `MYLUZ_PASSWORD` in `.env.secret` (the default env file) or another dotenv file; credentials are not stored in the JSON config. Shell environment variables override values from the file:

```bash
npm run browser:install
npm run os:install
npm run build:prod
decaf scheduler myluz --config ./myluz.config.json --env-file .env.secret
# Or specify a separate file: --env-file ~/.config/myluz/credentials.env
# Only consider dates before the cutoff (exclusive):
decaf scheduler myluz --before 2026-12-31
# Repeatedly book a found date, then tighten the cutoff to that date and search earlier.
decaf scheduler myluz --recursive
# Or start with an existing appointment as an exclusive cutoff:
decaf scheduler myluz --before 2026-12-31 --recursive
# Use the configured exam workflow instead of appointments:
decaf scheduler myluz --kind exam
```

`--recursive` requires verified selected-date and booking-confirmation selectors; it can start from the configured interval without `--before`. It submits a found booking automatically, advances the exclusive cutoff only after the portal's confirmation is visible, and leaves prior bookings unchanged. Configure the portal's response cadence responsibly; the watcher enforces a five-minute minimum and stops on access-denied, CAPTCHA, or rate-limit signals. It does not attempt to disguise automation or bypass site protections.

The watcher uses ordinary visible browser behavior, preserves the site's normal session storage, and never attempts to hide automation, bypass bot checks, or create random browsing activity. Interactive human-verification challenges require manual completion in the visible browser; the watcher holds the session open and resumes only after the page changes. It stops on HTTP 403/429 or the configured blocked-page selector instead of retrying. Outside `--recursive`, the tray's accepted booking action is the only automated action that submits a booking. Both modes wait for confirmation before narrowing the cutoff. Recursive mode submits each progressively earlier slot after the configured result action and proceeds only after the configured confirmation selector appears; verify every booking in the browser.

#### Validation

```bash
npm run test:unit -- --runInBand
npm run prepare-it-tests
npm run build:prod
npm run coverage
npm run docs
npm run check:package
```

These automated checks run headless against local browser fixtures with dummy
credentials and simulated CAPTCHA/MFA. They reject requests outside the fixture
origin and use a fake native tray; CI needs no MyLuz credentials or human input.
`npm run prepare-release` runs the full lint, typecheck, production build, tests,
coverage, documentation, and package audit. Compiled tests require a build first.

Desktop checks are separate and opt-in: `npm run tray:integration -- --smoke`.
The desktop smoke check creates and updates the real tray, dispatches a native
notification, and disposes its resources. Run `npm run tray:integration` without
`--smoke` to manually verify notification and menu action delivery. The per-action
timeout defaults to 90 seconds; override `SCHEDULER_TRAY_TEST_TIMEOUT_MS` to change it.
Notification buttons are Linux-only; macOS and Windows use the tray menu.
Private `myluz.config.json` and `.env.secret` files are ignored by Git and excluded
from the published package. Credentials remain in the environment or dotenv file.

#### FAQ and known issues

- **`npm run myluz:start` cannot find the CLI.** Run `npm run build:prod` first; the start
  scripts execute `lib/cjs/bin/cli.cjs`, not TypeScript sources.
- **No browser window appears.** The default `browserVisibility` is `when-needed`, so the
  browser starts minimized and only comes forward for CAPTCHA/MFA/manual sign-in or tray
  **Open MyLuz**. Use `--browser-visibility always` to keep it visible.
- **Credentials not picked up.** Provide `MYLUZ_USERNAME` / `MYLUZ_PASSWORD` in the env file
  passed with `--env-file` (default `.env.secret`) or directly in the shell; shell variables
  override the file. Credentials are never read from `myluz.config.json`.
- **Search does not start or selectors stop.** Each configured dropdown value must match a
  single available option exactly; configure hospital, specialty, consultation, doctor,
  insurance, date/time interval and selectors for the live portal. Exam and final
  booking/confirmation selectors still need verification against those portal screens.
- **Minimum interval.** The watcher enforces a five-minute minimum between searches and stops
  on 403/429 or a blocked-page selector; it does not bypass CAPTCHA/MFA.
- **`decaf scheduler` vs `decaf-scheduler`.** The standalone binary is `decaf-scheduler`
  (`lib/cjs/bin/cli.cjs`); `decaf scheduler` is the CLI module loaded by the Decaf CLI. Both
  expose `run <scenario>` (default), `myluz`, and the scenario shortcuts in `src/cli/cli-module.ts`.
- **Native tray/notifications missing on Linux.** A graphical desktop is required; run
  `npm run os:install` to build/repair the native addon. Desktop verification is opt-in via
  `npm run tray:integration -- --smoke`.
