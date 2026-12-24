import { NextResponse } from "next/server";
import type { HandlesRequest, HandlesResponse } from "@/lib/patent-ledger/types";
import { resolveKeys } from "@/lib/patent-ledger/keys";
import { findHandles } from "@/lib/patent-ledger/handles";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/patent-ledger/handles
 * Body: HandlesRequest. "Fast / broad" social-handle leads for one inventor: a real GitHub
 * user search plus ready-made x-ray searches and same-username pivot links. No API key is
 * required (GitHub works unauthenticated); a server GITHUB_TOKEN only raises the rate limit.
 */
export async function POST(request: Request) {
  let body: HandlesRequest;
  try {
    body = (await request.json()) as HandlesRequest;
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }
  const inv = body?.inventor;
  if (!inv || !inv.lastName?.trim()) {
    return NextResponse.json({ error: "`inventor.lastName` is required." }, { status: 400 });
  }

  const keys = resolveKeys(request);
  const result = await findHandles(body, keys);
  return NextResponse.json(result satisfies HandlesResponse);
}
