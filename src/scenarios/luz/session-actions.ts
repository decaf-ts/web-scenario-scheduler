import { isLuzMfaRoute } from "./page-state";
import { selectedPortalDate } from "./calendar";
import { parsePortalCalendarDate } from "./date-window";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Minimal browser page surface used by the session action helpers. */
type BrowserPage = {
  goto(
    url: string,
    options?: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
    }
  ): Promise<unknown>;
  url(): string;
  bringToFront(): Promise<void>;
  locator(selector: string): any;
  waitForLoadState?(
    state: "domcontentloaded" | "networkidle",
    options?: { timeout?: number }
  ): Promise<unknown>;
  on?(event: string, listener: (event: any) => void): void;
};

/** Reports whether a selector matches at least one visible element. */
async function visible(page: BrowserPage, selector: string): Promise<boolean> {
  try {
    const locator = page.locator(selector);
    return (await locator.count()) > 0 && (await locator.first().isVisible());
  } catch {
    return false;
  }
}

/** Whether a selector is non-empty and not a `REPLACE_WITH_` placeholder. */
function isConfiguredSelector(selector: string): boolean {
  return Boolean(selector.trim()) && !selector.startsWith("REPLACE_WITH_");
}

/** Detects whether a confirmation or one-time-code prompt is on the page. */
async function confirmationVisible(
  page: BrowserPage,
  selector: string
): Promise<boolean> {
  if (isLuzMfaRoute(page.url())) return true;
  if (isConfiguredSelector(selector) && (await visible(page, selector)))
    return true;
  const genericCodeFields = [
    'input[autocomplete="one-time-code"]',
    'input[id*="otp" i]',
    'input[name*="otp" i]',
    'input[id*="code" i]',
    'input[name*="code" i]',
    'input[placeholder*="código" i]',
    'input[placeholder*="code" i]',
  ].join(",");
  if (await visible(page, genericCodeFields)) return true;
  const bodyText = await page
    .locator("body")
    .innerText()
    .catch(() => "");
  return /(?:c[oó]digo|code).{0,60}(?:sms|confirma|verifica|seguran)|(?:sms|confirma|verifica|seguran).{0,60}(?:c[oó]digo|code)/i.test(
    bodyText
  );
}

/** Reads the normalized date currently selected in the portal calendar. */
async function selectedCalendarDate(
  page: BrowserPage,
  selector: string
): Promise<string | undefined> {
  if (await page.locator(".pika-table").count())
    return selectedPortalDate(page);
  const bodyText = await page
    .locator("body")
    .innerText()
    .catch(() => "");
  if (isConfiguredSelector(selector) && (await visible(page, selector))) {
    const label = await page
      .locator(selector)
      .first()
      .innerText()
      .catch(() => "");
    const parsed = parsePortalCalendarDate(label, bodyText);
    if (parsed) return parsed;
  }
  const selectedLabels = await page
    .locator(
      '[aria-current="date"],[aria-selected="true"],[aria-pressed="true"],[data-selected="true"],.ui-datepicker-current-day,.selected-date'
    )
    .evaluateAll(
      (
        elements: Array<{ innerText?: string; textContent?: string | null }>
      ) => [
        ...new Set(
          elements
            .map((element) =>
              (element.innerText ?? element.textContent ?? "").trim()
            )
            .filter((label) => /^\d{1,2}$/.test(label))
        ),
      ]
    )
    .catch(() => [] as string[]);
  if (selectedLabels.length !== 1) return undefined;
  return parsePortalCalendarDate(selectedLabels[0], bodyText);
}

/** Logs visible control labels and selectors without reading their entered values. */
async function visibleControlMetadata(
  page: BrowserPage
): Promise<Array<Record<string, string | undefined>>> {
  return page
    .locator("input,select,textarea,button,a,[role=button]")
    .evaluateAll(
      (
        elements: Array<{
          tagName: string;
          id: string;
          getAttribute(name: string): string | null;
          innerText?: string;
          labels?: Array<{ innerText: string }>;
          getBoundingClientRect(): { width: number; height: number };
        }>
      ) =>
        elements
          .filter((element) => {
            const bounds = element.getBoundingClientRect();
            return bounds.width > 0 && bounds.height > 0;
          })
          .map((element) => ({
            tag: element.tagName.toLowerCase(),
            type: element.getAttribute("type") ?? undefined,
            id: element.id || undefined,
            name: element.getAttribute("name") ?? undefined,
            placeholder: element.getAttribute("placeholder") ?? undefined,
            ariaLabel: element.getAttribute("aria-label") ?? undefined,
            label:
              Array.from(element.labels ?? [])
                .map((label) => label.innerText.trim())
                .filter(Boolean)
                .join(" ") || undefined,
            text: !["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName)
              ? (element.innerText ?? "")
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 80)
              : undefined,
          }))
          .filter(
            (element) =>
              element.tag !== "a" ||
              /agenda|consulta|marcar|hor[aá]rio|appointment|book/i.test(
                element.text ?? ""
              )
          )
    );
}

/**
 * Records a login attempt for the profile and rejects a fourth submission
 * within fifteen minutes.
 */
async function recordLoginAttempt(profileDir: string): Promise<void> {
  const file = join(profileDir, "login-attempts.json");
  const cutoff = Date.now() - 15 * 60_000;
  let attempts: number[] = [];
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (Array.isArray(parsed))
      attempts = parsed.filter(
        (value): value is number => typeof value === "number" && value > cutoff
      );
  } catch {
    // A missing or unreadable history starts conservatively with no known attempts.
  }
  if (attempts.length >= 3) {
    const retryAt = new Date(
      Math.min(...attempts) + 15 * 60_000
    ).toLocaleTimeString();
    throw new Error(
      `Stopped before another MyLuz login submission: this profile has used 3 login attempts in 15 minutes. Try again after ${retryAt}.`
    );
  }
  attempts.push(Date.now());
  await writeFile(file, JSON.stringify(attempts), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export { visible, isConfiguredSelector, confirmationVisible, selectedCalendarDate, visibleControlMetadata, recordLoginAttempt };
export type { BrowserPage };
