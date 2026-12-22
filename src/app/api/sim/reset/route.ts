import { NextRequest, NextResponse } from "next/server";
import { resetWorld } from "@/sim/engine";

export async function POST(request: NextRequest) {
  try {
    let seed: string | undefined;
    const rawBody = await request.text();

    if (rawBody.trim().length > 0) {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json(
          { error: "Request body must be a JSON object." },
          { status: 400 }
        );
      }
      if ("seed" in parsed) {
        const candidate = (parsed as { seed: unknown }).seed;
        if (candidate !== undefined && typeof candidate !== "string") {
          return NextResponse.json(
            { error: "seed must be a string." },
            { status: 400 }
          );
        }
        if (typeof candidate === "string") {
          seed = candidate.trim().slice(0, 64);
        }
      }
    }

    const state = await resetWorld(seed);
    return NextResponse.json(state);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }
    const message = error instanceof Error ? error.message : "World reset failed.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}