import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    status: "healthy",
    platform: "Connect and Build",
    environment: process.env.NODE_ENV || "production",
    timestamp: new Date().toISOString(),
  });
}
