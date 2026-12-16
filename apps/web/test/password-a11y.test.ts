// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P3: password fields expose their error state to AT. These pages
 * need router/query/api shells to mount (login, purge dialog, share
 * dialog), so — following the app-keyboard source-pin precedent —
 * the wiring is pinned by source: `aria-invalid` while an error is
 * present, `aria-describedby` at the existing error element's id.
 */
function readSrc(relative: string): string {
  const candidates = [
    resolve(process.cwd(), "src", relative),
    resolve(process.cwd(), "apps/web/src", relative),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  expect(found, `${relative} not found from process.cwd()`).toBeTruthy();
  return readFileSync(found!, "utf8");
}

describe("password fields announce their errors (P3)", () => {
  it("login password is invalid + described by the login error", () => {
    const source = readSrc("pages/LoginPage.tsx");
    expect(source).toContain('id="login-error"');
    expect(source).toContain('aria-invalid={error ? true : undefined}');
    expect(source).toContain(
      'aria-describedby={error ? "login-error" : undefined}',
    );
  });

  it("login page states the operator reset path (no reset email)", () => {
    const source = readSrc("pages/LoginPage.tsx");
    expect(source).toContain("no password reset email");
    expect(source).toContain("instance operator can reset");
    expect(source).toContain("reset-password CLI");
    expect(source).toContain("RUNBOOK");
  });

  it("purge step-up password is invalid + described by its error", () => {
    const source = readSrc("pages/RecentlyDeletedPage.tsx");
    expect(source).toContain('id="purge-error"');
    expect(source).toContain('aria-invalid={error ? true : undefined}');
    expect(source).toContain(
      'aria-describedby={error ? "purge-error" : undefined}',
    );
  });

  it("list share step-up password is invalid + described by its error", () => {
    const source = readSrc("pages/ListPage.tsx");
    expect(source).toContain('id="list-share-error"');
    expect(source).toContain(
      "aria-invalid={shareError ? true : undefined}",
    );
    expect(source).toContain(
      'aria-describedby={shareError ? "list-share-error" : undefined}',
    );
  });
});
