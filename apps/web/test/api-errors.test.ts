// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ApiError, apiErrorMessage } from "@/api";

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
});
