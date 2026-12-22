import { NextRequest, NextResponse } from "next/server";
import { AuthOtpError, verifyAuthOtp } from "@/lib/auth-otp";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({} as any));
    const purpose =
      body?.purpose === "phone_verification" ? "phone_verification" : "registration";
    const result = await verifyAuthOtp({
      phoneRaw: body?.phone,
      code: body?.code,
      purpose,
    });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error: any) {
    if (error instanceof AuthOtpError) {
      return NextResponse.json(
        {
          detail: error.message,
          ...(error.remainingAttempts !== undefined
            ? { remaining_attempts: error.remainingAttempts }
            : {}),
        },
        { status: error.status }
      );
    }
    return NextResponse.json({ detail: "OTP verification failed." }, { status: 500 });
  }
}
