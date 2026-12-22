import { NextRequest, NextResponse } from "next/server";
import {
  createGoogleOAuthState,
  getGoogleRedirectUri,
  googleStateCookieOptions,
  sanitizeGoogleNextPath,
  tryGetGoogleOAuthOrigin,
  GOOGLE_STATE_COOKIE_NAME,
} from "@/lib/google-oauth";
import { googleOAuthMissingConfigMessage, readGoogleOAuthConfig } from "@/lib/google-oauth-config";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const config = readGoogleOAuthConfig();

  if (!config.configured || !config.clientId || !config.clientSecret) {
    return NextResponse.json(
      {
        configured: false,
        missing_variables: config.missingVariables,
        legacy_client_id: config.legacyClientId,
        message: googleOAuthMissingConfigMessage(config.missingVariables),
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const originResolution = tryGetGoogleOAuthOrigin(request);
  if ("error" in originResolution) {
    return NextResponse.json(
      {
        configured: false,
        origin_configured: false,
        missing_variables: [],
        legacy_client_id: config.legacyClientId,
        message: originResolution.error,
      },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const role = request.nextUrl.searchParams.get("role") === "vendor" ? "vendor" : "builder";
  const next = sanitizeGoogleNextPath(request.nextUrl.searchParams.get("next"));
  const redirectUri = getGoogleRedirectUri(request);
  // OAuth state cookies are host-only. If the browser is on a different
  // alias, preview or loopback origin, navigate back to the existing auth
  // page on the canonical host BEFORE creating a state cookie there.
  // browser_origin is merely a UI hint; destination is always server-configured.
  const browserOrigin = request.nextUrl.searchParams.get("browser_origin") || new URL(request.url).origin;
  if (browserOrigin !== originResolution.origin) {
    const authUrl = new URL("/auth", originResolution.origin);
    authUrl.searchParams.set("role", role);
    authUrl.searchParams.set("mode", request.nextUrl.searchParams.get("mode") === "register" ? "register" : "login");
    if (next) authUrl.searchParams.set("next", next);
    authUrl.searchParams.set("google_origin_redirect", "1");
    return NextResponse.json(
      { configured: true, origin_redirect: true, redirect_uri: redirectUri, url: authUrl.toString() },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }
  const state = createGoogleOAuthState(role, next);

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    state,
    prompt: "select_account",
  });

  const response = NextResponse.json(
    {
      configured: true,
      legacy_client_id: config.legacyClientId,
      redirect_uri: redirectUri,
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
  response.cookies.set(GOOGLE_STATE_COOKIE_NAME, state, googleStateCookieOptions(request));
  return response;
}
