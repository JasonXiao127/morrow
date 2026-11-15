// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamAssistant } from "@/api";

describe("assistant stream session expiry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("dispatches morrow:session-expired on a 401", async () => {
    const expired = vi.fn();
    window.addEventListener("morrow:session-expired", expired);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        body: null,
      }),
    );
    await expect(
      streamAssistant("conv-1", { onEvent: () => undefined }),
    ).rejects.toThrow(/stream failed/i);
    expect(expired).toHaveBeenCalledTimes(1);
    window.removeEventListener("morrow:session-expired", expired);
  });
});
