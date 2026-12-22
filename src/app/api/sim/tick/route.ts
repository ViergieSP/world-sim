import { NextRequest, NextResponse } from "next/server";
import { advanceTicks } from "@/sim/engine";

export async function POST(request: NextRequest) {
  try {
    let steps = 1;
    const rawBody = await request.text();

    if (rawBody.trim().length > 0) {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json(
          { error: "Request body must be a JSON object." },
          { status: 400 }
        );
      }
      if ("steps" in parsed) {
        const candidate = (parsed as { steps: unknown }).steps;
        if (typeof candidate !== "number" || !Number.isInteger(candidate)) {
          return NextResponse.json(
            { error: "steps must be an integer between 1 and 1200." },
            { status: 400 }
          );
        }
        steps = candidate;
      }
    }

    const result = await advanceTicks(steps);
    return NextResponse.json({
      ...result.state,
      ticksProcessed: result.ticksProcessed,
      eventsGenerated: result.eventsGenerated,
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }
    if (error instanceof RangeError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const message = error instanceof Error ? error.message : "Simulation tick failed.";
    const status = message.includes("not been initialized") ? 404 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}