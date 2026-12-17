"use client";

import * as React from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import {
  loginRequest,
  RETRYING_MESSAGE,
} from "@/lib/loginRequest";

export default function LoginPageContent() {
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");

  const [isLoading, setIsLoading] = React.useState(false);
  const [resendState, setResendState] = React.useState<"" | "sending" | "sent">("");

  // Resend the verification link for a pending signup. The endpoint
  // answers the same generic success either way (it must not reveal
  // which emails signed up), so the copy here stays generic too.
  const handleResend = async () => {
    if (!email.trim() || resendState === "sending") return;
    setResendState("sending");
    try {
      await fetch("/api/auth/resend-verification", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
    } catch {
      // Same generic message: a network failure must not look like a
      // verdict on whether the account exists.
    }
    setResendState("sent");
  };
  const [isRetrying, setIsRetrying] = React.useState(false);
  const [error, setError] = React.useState("");

  const router = useRouter();


  const searchParams = useSearchParams();
  const isVerified = searchParams.get("verified") === "1";
  const isReset = searchParams.get("reset") === "1";
  // Where the user was going before the login wall. Only a same-origin
  // relative path is accepted — anything else falls back to /dashboard, so
  // a crafted ?redirect= can never send the user to another site.
  const redirectParam = searchParams.get("redirect") || "";
  // Reject backslashes too: "/\evil.example" is treated as a
  // protocol-relative URL by browsers, so it would leave the site.
  const redirectTarget =
    redirectParam.startsWith("/") &&
    !redirectParam.startsWith("//") &&
    !redirectParam.includes("\\") &&
    redirectParam !== "/login"
      ? redirectParam
      : "/dashboard";

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setIsRetrying(false);
    setError("");

    // loginRequest retries exactly once when fetch itself throws (a
    // dropped connection) and reports the retry via onRetry so the form
    // can show a plain-words retrying state. HTTP errors (401/403/429)
    // are never retried and their server message is shown as before.
    const result = await loginRequest(email, password, fetch, () => {
      setIsRetrying(true);
    });
    setIsRetrying(false);

    if (!result.ok) {
      setError(result.error || "Login failed");
      setIsLoading(false);
      return;
    }

    router.push(redirectTarget);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--bg)] px-4 py-12 font-sans text-[var(--text)]">
      <div className="w-full max-w-[420px]">
        <div className="panel">
          <Link href="/" className="mb-8 flex items-center gap-3 text-[var(--text)] hover:no-underline">
            <Image
              src="/logo1.png"
              alt="AgentFlow"
              width={36}
              height={36}
              className="h-9 w-9 rounded-[4px]"
            />
            <span className="text-lg font-semibold tracking-[-0.01em]">AgentFlow</span>
          </Link>

          <h1 className="mb-1 text-2xl font-semibold tracking-[-0.015em]">Welcome back</h1>
          <p className="mb-6 text-sm text-[var(--muted)]">
            Log in to your workspace.
          </p>

          {error && (
            <div className="notice notice-danger mb-4" role="alert">
              {error}
            </div>
          )}

          {isRetrying && !error && (
            <div className="notice mb-4" role="status">
              {RETRYING_MESSAGE}
            </div>
          )}

          {(isVerified || isReset) && (
            <div className="notice mb-4" style={{ borderLeftColor: "var(--accent)" }}>
              {isReset
                ? "Password reset successfully. Please sign in with your new password."
                : "Email verified successfully. Please sign in."}
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <Input
              label="Email Address"
              type="email"
              autoComplete="email"
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />

            <Input
              label="Password"
              type="password"
              autoComplete="current-password"
              placeholder="Enter password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              showPasswordToggle
              helperText="For best security, use a strong password."
            />

            <div className="flex justify-end -mt-3">
              <Link href="/forgot-password" className="text-xs font-semibold">
                Forgot Password?
              </Link>
            </div>
            <Button type="submit" className="w-full justify-center" isLoading={isLoading}>
              Sign In
            </Button>
          </form>

          <div className="mt-4 space-y-3">
            <p className="text-center text-xs text-[var(--muted)]">
              Signed up but never verified?{" "}
              <button
                type="button"
                onClick={handleResend}
                disabled={!email.trim() || resendState === "sending"}
                className="font-semibold text-[var(--text)] underline underline-offset-2 disabled:opacity-50"
              >
                {resendState === "sending" ? "Sending…" : "Resend verification email"}
              </button>
            </p>
            {resendState === "sent" && (
              <p className="text-center text-xs text-[var(--muted)]" role="status">
                If a pending signup exists for that email, a new verification link is on its way.
              </p>
            )}
          </div>

          <p className="mt-6 text-center text-xs text-[var(--muted)]">
            Don&apos;t have an account?{" "}
            <Link href="/signup" className="font-semibold text-[var(--text)]">
              Sign up
            </Link>
          </p>
        </div>

      </div>
    </div>
  );
}
