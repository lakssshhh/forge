import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    INNGEST_DEV: process.env.INNGEST_DEV,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    GEMINI_API_KEY_EXISTS: !!process.env.GEMINI_API_KEY,
  });
}