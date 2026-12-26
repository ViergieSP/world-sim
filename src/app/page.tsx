import { Suspense } from "react";
import { connection } from "next/server";
import { Dashboard } from "@/components/Dashboard";
import { getWorldState } from "@/sim/engine";
import { SimStateResponse } from "@/sim/types";

async function WorldDashboard() {

  await connection();

  let initialState: SimStateResponse | null = null;
  let initialError: string | null = null;
  let initialNotInitialized = false;

  try {
    initialState = await getWorldState();
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to load world state.";
    initialError = message;
    initialNotInitialized = message.includes("not been initialized");
  }

  return (
    <Dashboard
      initialState={initialState}
      initialError={initialError}
      initialNotInitialized={initialNotInitialized}
    />
  );
}

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto flex min-h-screen max-w-2xl flex-col items-center justify-center p-6 text-center">
          <div className="w-full rounded-xl border border-zinc-800 bg-zinc-900/70 p-8 shadow-2xl">
            <p className="text-sm text-zinc-400">Loading world state...</p>
          </div>
        </main>
      }
    >
      <WorldDashboard />
    </Suspense>
  );
}