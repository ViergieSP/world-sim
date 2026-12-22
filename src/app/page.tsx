import { Dashboard } from "@/components/Dashboard";
import { getWorldState } from "@/sim/engine";
import { SimStateResponse } from "@/sim/types";

export default async function HomePage() {
  let initialState: SimStateResponse | null = null;
  let initialError: string | null = null;

  try {
    initialState = await getWorldState();
  } catch (error) {
    initialError =
      error instanceof Error ? error.message : "Database is not initialized.";
  }

  return <Dashboard initialState={initialState} initialError={initialError} />;
}