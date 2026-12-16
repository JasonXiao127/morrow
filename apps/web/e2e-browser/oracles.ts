/**
 * Shared deterministic browser oracles (Phase 5A).
 *
 * These are installed automatically by the worker fixtures after every test so
 * a green test cannot hide a console error, an uncaught rejection, a 5xx, an
 * ErrorBoundary render, or mobile horizontal overflow. The per-test
 * `expectedStatuses` allowlist covers deliberate 4xx checks.
 */
import {
  expect,
  type ConsoleMessage,
  type Page,
  type TestInfo,
} from "@playwright/test";

export const DEFAULT_EXPECTED_STATUSES = [401, 403, 404, 412, 413, 428];

// A deliberate browser offline toggle aborts in-flight fetches/SSE. Chromium
// reports those as `net::ERR_*` console errors, which are expected browser
// noise rather than application errors. Specs bracket the toggle with these
// helpers; every other console error still fails the oracle.
let offlineWindowDepth = 0;

export function beginOfflineWindow(): void {
  offlineWindowDepth += 1;
}

export function endOfflineWindow(): void {
  offlineWindowDepth = Math.max(0, offlineWindowDepth - 1);
}

export interface OracleOptions {
  expectedStatuses: number[];
}

function expectedStatusFromConsole(text: string): number | null {
  const match = /status of (\d{3})/i.exec(text);
  return match ? Number.parseInt(match[1] as string, 10) : null;
}

// Push refresh/resync probes `GET /api/push/vapid-public-key` to learn the
// server config (`checkPushServerConfig` in lib/push.ts). On an unconfigured
// server that probe intentionally returns 503 `push_not_configured`, so
// Chromium logs a repeated 503 console error (and a 503 response) for a
// healthy, expected request. Allowlist ONLY that exact path + 503 pair;
// every other console error and every other 5xx still fails the oracle.
const VAPID_PUBLIC_KEY_PATH = "/api/push/vapid-public-key";

function urlHasPath(url: string, path: string): boolean {
  try {
    return new URL(url).pathname === path;
  } catch {
    return url.includes(path);
  }
}

function isExpectedVapid503(url: string, status: number | null): boolean {
  return status === 503 && urlHasPath(url, VAPID_PUBLIC_KEY_PATH);
}

export function installOracles(
  page: Page,
  testInfo: TestInfo,
  options: OracleOptions,
): () => Promise<void> {
  const expected = new Set(options.expectedStatuses);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];
  const unexpectedStatuses: string[] = [];

  const onConsole = (message: ConsoleMessage): void => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (offlineWindowDepth > 0 && /net::ERR_/.test(text)) return;
    const status = expectedStatusFromConsole(text);
    // Chromium logs a console error for a deliberate 4xx fetch. The allowlist
    // is exactly for those checks; real JS errors still fail.
    if (status !== null && expected.has(status)) return;
    const location = message.location().url;
    // Expected unconfigured-push probe (see VAPID_PUBLIC_KEY_PATH above):
    // Chromium reports the resource URL in the console location; fall back
    // to the text only when no location was reported.
    if (isExpectedVapid503(location, status)) return;
    if (!location && isExpectedVapid503(text, status)) return;
    consoleErrors.push(location ? `${text} (${location})` : text);
  };
  const onPageError = (error: Error): void => {
    pageErrors.push(error.message);
  };
  const onResponse = (response: {
    status: () => number;
    url: () => string;
  }): void => {
    const status = response.status();
    if (status >= 500) {
      // Same expected probe as the console allowlist above: 503 from the
      // vapid-public-key endpoint is the unconfigured-server signal, not a
      // server error. All other 5xx responses still fail.
      if (isExpectedVapid503(response.url(), status)) return;
      serverErrors.push(`${status} ${response.url()}`);
      return;
    }
    if (status >= 400 && !expected.has(status)) {
      unexpectedStatuses.push(`${status} ${response.url()}`);
    }
  };
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("response", onResponse);

  return async (): Promise<void> => {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
    page.off("response", onResponse);

    // The ErrorBoundary renders this fixed title; a blank page is caught by
    // the navigation assertions in the specs themselves.
    if (page.url() && page.url() !== "about:blank") {
      const boundary = page.getByText("This page slipped away.", {
        exact: false,
      });
      if ((await boundary.count()) > 0) {
        throw new Error("React ErrorBoundary rendered during the test");
      }
      if (testInfo.project.name === "mobile") {
        const overflow = await page.evaluate(() => {
          const main = document.querySelector("#main");
          const element = main ?? document.documentElement;
          return {
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
          };
        });
        if (overflow.scrollWidth > overflow.clientWidth + 1) {
          throw new Error(
            `mobile horizontal overflow: ${overflow.scrollWidth} > ${overflow.clientWidth}`,
          );
        }
      }
    }

    expect(consoleErrors, "console.error output").toEqual([]);
    expect(pageErrors, "uncaught page errors").toEqual([]);
    expect(serverErrors, "5xx responses").toEqual([]);
    expect(unexpectedStatuses, "unexpected 4xx responses").toEqual([]);
  };
}

/**
 * API-vs-UI parity for one task: the server copy and the rendered row/heading
 * agree on title. Call after a mutation settles.
 */
export async function expectApiUiTaskParity(
  page: Page,
  taskId: string,
): Promise<void> {
  const response = await page.request.get(`/api/tasks/${taskId}`);
  expect(response.ok()).toBe(true);
  const task = (await response.json()) as { title: string; status: string };
  const row = page.locator(`[data-task-id="${taskId}"]`);
  if ((await row.count()) > 0) {
    await expect(row.first()).toContainText(task.title);
    return;
  }
  await expect(page.getByText(task.title, { exact: false }).first()).toBeVisible();
}
