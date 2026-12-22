import { NextRequest, NextResponse } from "next/server";
import { AuthOtpError, sendAuthOtp } from "@/lib/auth-otp";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({} as any));
    const forwarded = request.headers.get("x-forwarded-for");
    const ip = forwarded ? forwarded.split(",")[0].trim().slice(0, 64) : null;
    const purpose =
      body?.purpose === "phone_verification" ? "phone_verification" : "registration";
    const result = await sendAuthOtp({ phoneRaw: body?.phone, purpose, ip });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error: any) {
    if (error instanceof AuthOtpError) {
      return NextResponse.json(
        { detail: error.message, ...(error.remainingAttempts !== undefined ? { remaining_attempts: error.remainingAttempts } : {}) },
        { status: error.status }
      );
    }
    return NextResponse.json({ detail: "OTP send failed. Please try again." }, { status: 500 });
  }
}
