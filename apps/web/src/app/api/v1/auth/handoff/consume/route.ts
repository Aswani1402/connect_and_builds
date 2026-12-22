import { NextRequest, NextResponse } from "next/server";
import { consumeAuthHandoff } from "@/lib/google-oauth";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({} as any));
    const payload = await consumeAuthHandoff(body?.code);
    if (!payload) {
      return NextResponse.json(
        { detail: "Invalid or expired sign-in handoff. Please sign in again." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(payload, {
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  } catch {
    return NextResponse.json(
      { detail: "Sign-in handoff could not be completed. Please sign in again." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
}
