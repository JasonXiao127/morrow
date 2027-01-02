import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api, apiErrorMessage, isApiError } from "@/api";
import { currentPushSubscriptionEndpoint } from "@/lib/push";
import { setupStatusQueryOptions } from "@/lib/query";
import { prepareFreshSession } from "@/lib/session";
import { AuthLayout } from "./AuthLayout";

function nextPathFromLocation(): string {
  const candidate = new URLSearchParams(window.location.search).get("next");
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//")) {
    return "/today";
  }
  // `/\evil.example` is treated as a protocol-relative URL by some browsers.
  if (candidate.startsWith("/\\")) return "/today";
  try {
    const resolved = new URL(candidate, window.location.origin);
    if (resolved.origin !== window.location.origin) return "/today";
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return "/today";
  }
}

export function LoginPage() {
  const navigate = useNavigate();
  const setupStatus = useQuery(setupStatusQueryOptions);
  const [username, setUsername] = useState("owner");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    setError(null);
    if (!password) {
      setError("Enter your password.");
      return;
    }

    setSubmitting(true);
    try {
      // Read the browser push endpoint before /login rotates the cookie. The
      // login route releases the previous account's matching server binding
      // while its session still authenticates the request (only on a
      // successful cross-account login; failed and same-account logins keep
      // the active binding untouched). A successful login also passes the
      // returned user id so prepareFreshSession can drop the old local
      // endpoint and re-register under the new account.
      const releasePushEndpoint = await currentPushSubscriptionEndpoint();
      const loginResult = await api.login({
        username: username.trim() || "owner",
        password,
        ...(releasePushEndpoint ? { releasePushEndpoint } : {}),
      });
      const nextUserId =
        typeof loginResult?.user?.id === "string" &&
        loginResult.user.id !== ""
          ? loginResult.user.id
          : null;
      await prepareFreshSession({ nextUserId });
      toast.success("Signed in.");
      // Stay in the SPA; direct /today reloads still need the server's SPA
      // fallback (M0 infra) or an active service worker.
      void navigate({ href: nextPathFromLocation(), replace: true });
    } catch (submitError) {
      if (isApiError(submitError) && submitError.status === 401) {
        setError("That password didn’t match. Try again.");
      } else {
        setError(apiErrorMessage(submitError));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout>
      <div>
        <p className="label-caps">Morrow</p>
        <h1 className="serif mt-2 text-28 md:text-[2rem] md:leading-[2.25rem]">
          Welcome back.
        </h1>
        <p className="mt-2 text-13 leading-relaxed text-muted">
          Your reminders kept their place.
        </p>
      </div>

      <form
        className="mt-7 space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="login-username" className="field-label">
            Username
          </label>
          <input
            id="login-username"
            className="input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
        </div>
        <div>
          <label htmlFor="login-password" className="field-label">
            Password
          </label>
          <div className="relative">
            <input
              id="login-password"
              type={showPassword ? "text" : "password"}
              className="input pr-12"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "login-error" : undefined}
            />
            <button
              type="button"
              className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center text-muted hover:text-ink"
              onClick={() => setShowPassword((visible) => !visible)}
              aria-label={showPassword ? "Hide password" : "Show password"}
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {error ? (
          <div
            id="login-error"
            role="alert"
            className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 text-13 text-danger"
          >
            {error}
          </div>
        ) : null}

        <button
          type="submit"
          className="btn btn-primary w-full"
          disabled={submitting}
          aria-busy={submitting}
        >
          {submitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Signing in…
            </>
          ) : (
            "Sign in"
          )}
        </button>
      </form>

      <p className="safe-bottom mt-4 text-left text-12 leading-relaxed text-muted">
        There is no password reset email. The instance operator can reset your
        password on the server with the reset-password CLI — see{" "}
        <code className="mono">docs/RUNBOOK.md</code>.
      </p>

      {setupStatus.data?.setupRequired === true ? (
        <>
          <div className="mt-6 flex items-center gap-3">
            <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
            <span className="text-12 text-faint">First time here?</span>
            <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
          </div>

          <p className="mt-5 text-center text-13 text-muted">
            Set up Morrow with the one-time token.{" "}
            <Link
              to="/setup"
              className="font-medium text-accent underline underline-offset-2"
            >
              Open setup
            </Link>
          </p>
        </>
      ) : null}
    </AuthLayout>
  );
}
