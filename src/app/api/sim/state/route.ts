import { NextRequest, NextResponse } from "next/server";
import { getWorldState } from "@/sim/engine";
import { isEventCategory } from "@/sim/types";

export async function GET(request: NextRequest) {
  try {
    const rawCategory = request.nextUrl.searchParams.get("category");
    const category =
      rawCategory !== null && rawCategory !== "ALL" && isEventCategory(rawCategory)
        ? rawCategory
        : undefined;

    if (rawCategory !== null && rawCategory !== "ALL" && !category) {
      return NextResponse.json(
        { error: `Invalid category filter: "${rawCategory}".` },
        { status: 400 }
      );
    }

    const state = await getWorldState(category);
    return NextResponse.json(state);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load world state.";
    const status = message.includes("not been initialized") ? 404 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}