// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ApiError, apiErrorMessage, normalizeAttachment } from "@/api";

function problem(code?: string, detail?: string) {
  return { code, detail } as const;
}

describe("apiErrorMessage", () => {
  it("separates a wrong password from an expired session", () => {
    expect(
      apiErrorMessage(new ApiError(401, problem("invalid_credentials"), "")),
    ).toBe("That password didn't match.");
    expect(
      apiErrorMessage(new ApiError(401, problem("step_up_failed"), "")),
    ).toBe("That password didn't match.");
    expect(
      apiErrorMessage(new ApiError(401, problem("unauthorized"), "")),
    ).toBe("Your session ended. Sign in again.");
    expect(apiErrorMessage(new ApiError(401, null, ""))).toBe(
      "Your session ended. Sign in again.",
    );
  });

  it("surfaces owner-actionable detail for hermes_* 5xx errors only", () => {
    const missing =
      "Hermes direct_llm needs HERMES_LLM_API_KEY (or OPENAI_API_KEY) in the server environment or SECRETS_DIR/hermes_llm_api_key.";
    expect(
      apiErrorMessage(
        new ApiError(503, problem("hermes_config_missing", missing), ""),
      ),
    ).toBe(missing);
    expect(
      apiErrorMessage(
        new ApiError(
          502,
          problem("hermes_upstream_error", "Hermes gateway is unreachable."),
          "",
        ),
      ),
    ).toBe("Hermes gateway is unreachable.");
    // No detail to surface: keep the generic mask even for hermes_* codes.
    expect(
      apiErrorMessage(new ApiError(503, problem("hermes_config_missing"), "")),
    ).toBe("Morrow hit a problem. Your data is safe; try again.");
  });

  it("keeps the generic mask for non-hermes 5xx errors", () => {
    expect(
      apiErrorMessage(
        new ApiError(503, problem("service_unavailable", "internal detail"), ""),
      ),
    ).toBe("Morrow hit a problem. Your data is safe; try again.");
    expect(
      apiErrorMessage(new ApiError(500, problem(undefined, "exploded"), "")),
    ).toBe("Morrow hit a problem. Your data is safe; try again.");
    expect(apiErrorMessage(new ApiError(502, null, ""))).toBe(
      "Morrow hit a problem. Your data is safe; try again.",
    );
  });
});

describe("normalizeAttachment url allowlist", () => {
  const base = { id: "att-1", taskId: "task-1", filename: "file.txt" };

  it("keeps relative server urls and absolute http(s) urls", () => {
    expect(
      normalizeAttachment({ ...base, url: "/api/attachments/att-1/download" })
        .url,
    ).toBe("/api/attachments/att-1/download");
    expect(
      normalizeAttachment({ ...base, url: "https://cdn.example/f.txt" }).url,
    ).toBe("https://cdn.example/f.txt");
    expect(
      normalizeAttachment({ ...base, url: "http://cdn.example/f.txt" }).url,
    ).toBe("http://cdn.example/f.txt");
  });

  it("drops non-http(s)/non-relative urls to null", () => {
    for (const url of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "blob:https://example.com/123",
      "//evil.example/steal",
      "/\\evil.example/steal",
      "vbscript:msgbox",
    ]) {
      expect(normalizeAttachment({ ...base, url }).url).toBeNull();
    }
  });

  it("falls back to the download path when the url is missing", () => {
    expect(normalizeAttachment(base).url).toBe(
      "/api/attachments/att-1/download",
    );
  });
});
