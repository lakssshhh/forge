import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    INNGEST_DEV: process.env.INNGEST_DEV,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    HUGGING_FACE_API_KEY_EXISTS: !!process.env.HUGGING_FACE_API_KEY,
    OPENROUTER_API_KEY_EXISTS: !!process.env.OPENROUTER_API_KEY,
  });
}