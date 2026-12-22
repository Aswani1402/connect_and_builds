import { NextResponse } from "next/server";

/**
 * Legacy endpoint disabled.
 *
 * This route previously decoded a client-supplied Google credential without verifying its
 * signature and could elevate an arbitrary assertion for an existing admin email to the
 * platform administrator role. The supported flow is the server-side OAuth code exchange at
 * `/api/v1/auth/google/start` -> `/api/auth/callback/google`.
 */
export async function POST() {
  return NextResponse.json(
    { detail: "This endpoint is deprecated. Use the OAuth start/callback flow." },
    { status: 410 }
  );
}
