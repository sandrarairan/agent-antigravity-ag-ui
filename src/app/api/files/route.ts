import { NextRequest, NextResponse } from "next/server";

const AGENT_URL = (process.env.AGENT_URL || "http://localhost:8000").replace(
  /\/$/,
  "",
);

export async function GET(req: NextRequest) {
  const threadId = req.nextUrl.searchParams.get("thread_id") || "user-ana";
  try {
    const res = await fetch(
      `${AGENT_URL}/files?thread_id=${encodeURIComponent(threadId)}`,
      { cache: "no-store" },
    );
    if (!res.ok) {
      return NextResponse.json(
        { thread_id: threadId, workspace: "", files: [] },
        { status: res.status },
      );
    }
    const data = await res.json();
    return NextResponse.json(data);
  } catch {
    return NextResponse.json(
      { thread_id: threadId, workspace: "", files: [] },
      { status: 502 },
    );
  }
}

