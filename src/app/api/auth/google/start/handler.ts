import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";

import { getClientIp, rateLimit } from "@/lib/rateLimit";
import { publicOrigin } from "@/lib/publicOrigin";

const GOOGLE_AUTHORIZATION_ENDPOINT =
  "https://accounts.google.com/o/oauth2/v2/auth";

function getGoogleRedirectUri(request: NextRequest, envValue?: string) {
  // publicOrigin applies the trusted-proxy rule; raw x-forwarded-host
  // would let a caller choose the OAuth redirect host.
  return envValue?.trim() || `${publicOrigin(request)}/api/auth/google/callback`;
}

export async function GET(request: NextRequest) {
  const {
    GOOGLE_CLIENT_ID,
    GOOGLE_REDIRECT_URI,
    GOOGLE_SCOPES,
  } = process.env as Record<string, string | undefined>;

  if (!GOOGLE_CLIENT_ID) {
    return NextResponse.json(
      { error: "Google sign-in is not set up on this server yet. Use your email and password instead." },
      { status: 503 }
    );
  }

  const rl = await rateLimit(`auth:google-start:ip:${getClientIp(request)}`, { windowMs: 60_000, max: 60 });
  if (!rl.ok) {
    return NextResponse.json(
      { error: "Too many requests", retryAfterMs: rl.retryAfterMs },
      { status: 429 }
    );
  }

  const state = crypto.randomBytes(24).toString("hex");
  // PKCE (RFC 7636): the verifier stays in an httpOnly cookie; only its
  // S256 challenge travels to Google, so an intercepted code is useless
  // without the verifier.
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const scope = GOOGLE_SCOPES || "openid email profile";
  const redirectUri = getGoogleRedirectUri(request, GOOGLE_REDIRECT_URI);

  const url = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);
  url.searchParams.set("client_id", GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");

  // Set state cookie manually on redirect response
  const res = NextResponse.redirect(url.toString());
  res.cookies.set("google_oauth_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 10, // 10 min
  });
  res.cookies.set("google_oauth_verifier", codeVerifier, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 10, // 10 min
  });

  return res;
}

