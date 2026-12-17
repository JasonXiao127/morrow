// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { authApi } from "@/api";

function stepUpProblem() {
  return {
    ok: false,
    status: 401,
    headers: new Headers({ "content-type": "application/problem+json" }),
    json: async () => ({
      type: "about:blank",
      title: "Unauthorized",
      status: 401,
      detail: "Step-up failed.",
      code: "step_up_failed",
    }),
  };
}

describe("step-up auth errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a wrong step-up password inline instead of expiring the session", async () => {
    const expired = vi.fn();
    window.addEventListener("morrow:session-expired", expired);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stepUpProblem()));

    await expect(authApi.stepUp("wrong-password")).rejects.toMatchObject({
      status: 401,
      code: "step_up_failed",
    });
    expect(expired).not.toHaveBeenCalled();
    window.removeEventListener("morrow:session-expired", expired);
  });

  it("expires the session for an unauthorized 401 during step-up", async () => {
    const expired = vi.fn();
    window.addEventListener("morrow:session-expired", expired);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        headers: new Headers({ "content-type": "application/problem+json" }),
        json: async () => ({
          type: "about:blank",
          title: "Unauthorized",
          status: 401,
          detail: "Authentication required.",
          code: "unauthorized",
        }),
      }),
    );
    try {
      await expect(authApi.stepUp("pw")).rejects.toMatchObject({
        status: 401,
        code: "unauthorized",
      });
      expect(expired).toHaveBeenCalled();
    } finally {
      window.removeEventListener("morrow:session-expired", expired);
    }
  });

  it("does not expire the session for a wrong current password on change-password", async () => {
    const expired = vi.fn();
    window.addEventListener("morrow:session-expired", expired);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stepUpProblem()));

    await expect(
      authApi.changePassword("wrong-password", "a-new-password-123"),
    ).rejects.toMatchObject({ status: 401, code: "step_up_failed" });
    expect(expired).not.toHaveBeenCalled();
    window.removeEventListener("morrow:session-expired", expired);
  });
});
