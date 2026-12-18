// @vitest-environment jsdom
/**
 * /login can be opened while a valid session cookie is still present. A failed
 * credential attempt must leave the active session (and its push binding)
 * untouched; only a successful login may prepare the fresh session, and that
 * preparation must not unconditionally unsubscribe the browser subscription.
 */
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  navigate: vi.fn(),
  prepareFreshSession: vi.fn(async () => undefined),
  unsubscribeFromPush: vi.fn(async () => false),
  currentPushSubscriptionEndpoint: vi.fn(
    async (): Promise<string | null> => null,
  ),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ children, ...props }: { children?: ReactNode }) => (
    <a {...props}>{children}</a>
  ),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { setupRequired: false, tokenRequired: true } }),
}));

vi.mock("@/lib/query", () => ({
  setupStatusQueryOptions: {},
}));

vi.mock("@/lib/session", () => ({
  prepareFreshSession: mocks.prepareFreshSession,
}));

vi.mock("@/lib/push", () => ({
  unsubscribeFromPush: mocks.unsubscribeFromPush,
  currentPushSubscriptionEndpoint: mocks.currentPushSubscriptionEndpoint,
}));

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    api: { ...actual.api, login: mocks.login },
  };
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/pages/AuthLayout", () => ({
  AuthLayout: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
}));

import { ApiError } from "@/api";
import { LoginPage } from "@/pages/LoginPage";

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    value: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
    writable: true,
  });
  mocks.login.mockReset();
  mocks.navigate.mockReset();
  mocks.prepareFreshSession.mockClear();
  mocks.unsubscribeFromPush.mockClear();
  mocks.currentPushSubscriptionEndpoint.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
});

function submitCredentials(password = "wrong-password") {
  render(<LoginPage />);
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: password },
  });
  fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));
}

describe("login push safety", () => {
  it("does not release the active push subscription when credentials fail", async () => {
    mocks.login.mockRejectedValueOnce(
      new ApiError(
        401,
        { code: "invalid_credentials", detail: "Invalid credentials." },
        "Invalid credentials.",
      ),
    );

    submitCredentials();

    expect(
      await screen.findByText(/That password didn’t match/),
    ).toBeTruthy();
    expect(mocks.login).toHaveBeenCalledTimes(1);
    expect(mocks.unsubscribeFromPush).not.toHaveBeenCalled();
    expect(mocks.prepareFreshSession).not.toHaveBeenCalled();
  });

  it("validates login before preparing a fresh session", async () => {
    const order: string[] = [];
    mocks.login.mockImplementationOnce(async () => {
      order.push("login");
    });
    mocks.prepareFreshSession.mockImplementationOnce(async () => {
      order.push("prepare");
    });

    submitCredentials("right-password");

    await waitFor(() => {
      expect(mocks.prepareFreshSession).toHaveBeenCalledTimes(1);
    });
    expect(order).toEqual(["login", "prepare"]);
    expect(mocks.unsubscribeFromPush).not.toHaveBeenCalled();
  });

  it("passes the successful login's account id to prepareFreshSession", async () => {
    mocks.login.mockResolvedValueOnce({ user: { id: "user-b" } });

    submitCredentials("right-password");

    await waitFor(() => {
      expect(mocks.prepareFreshSession).toHaveBeenCalledWith({
        nextUserId: "user-b",
      });
    });
    expect(mocks.unsubscribeFromPush).not.toHaveBeenCalled();
  });

  it("sends the held browser push endpoint with login before the cookie rotates", async () => {
    const order: string[] = [];
    mocks.currentPushSubscriptionEndpoint.mockImplementationOnce(async () => {
      order.push("endpoint");
      return "https://fcm.googleapis.com/fcm/send/login-push-e1";
    });
    mocks.login.mockImplementationOnce(async () => {
      order.push("login");
      return { user: { id: "user-b" } };
    });
    mocks.prepareFreshSession.mockImplementationOnce(async () => {
      order.push("prepare");
    });

    submitCredentials("right-password");

    await waitFor(() => {
      expect(mocks.prepareFreshSession).toHaveBeenCalledTimes(1);
    });
    expect(order).toEqual(["endpoint", "login", "prepare"]);
    expect(mocks.login).toHaveBeenCalledWith({
      username: "owner",
      password: "right-password",
      releasePushEndpoint: "https://fcm.googleapis.com/fcm/send/login-push-e1",
    });
    expect(mocks.unsubscribeFromPush).not.toHaveBeenCalled();
  });

  it("omits the release endpoint when the browser holds no push subscription", async () => {
    mocks.login.mockResolvedValueOnce({ user: { id: "user-b" } });

    submitCredentials("right-password");

    await waitFor(() => {
      expect(mocks.prepareFreshSession).toHaveBeenCalledTimes(1);
    });
    expect(mocks.login).toHaveBeenCalledWith({
      username: "owner",
      password: "right-password",
    });
  });
});
