import { NextRequest, NextResponse } from "next/server";
import { advanceTicks } from "@/sim/engine";
import { EventCategory, isEventCategory } from "@/sim/types";

export async function POST(request: NextRequest) {
  try {
    let steps = 1;
    let category: EventCategory | undefined;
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
      if ("category" in parsed) {
        const candidate = (parsed as { category: unknown }).category;
        if (candidate !== undefined) {
          if (typeof candidate !== "string") {
            return NextResponse.json(
              { error: "category must be a string." },
              { status: 400 }
            );
          }
          if (candidate !== "ALL") {
            if (!isEventCategory(candidate)) {
              return NextResponse.json(
                { error: `Invalid category filter: "${candidate}".` },
                { status: 400 }
              );
            }
            category = candidate;
          }
        }
      }
    }

    const result = await advanceTicks(steps, category);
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