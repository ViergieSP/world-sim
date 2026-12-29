"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EVENT_CATEGORIES,
  EventCategory,
  getAllyCoordinationMultiplier,
  getAllyTradeIncome,
  getFoodSpoilageThreshold,
  getSeasonForMonth,
  SimStateResponse,
} from "@/sim/types";

type CategoryFilter = "ALL" | EventCategory;

interface DashboardProps {
  initialState: SimStateResponse | null;
  initialError: string | null;
  initialNotInitialized: boolean;
}

const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const CATEGORY_STYLES: Record<EventCategory, string> = {
  ECONOMY: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  DIPLOMACY: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  WAR: "border-rose-500/30 bg-rose-500/10 text-rose-300",
  COLLAPSE: "border-amber-500/30 bg-amber-500/15 text-amber-300",
};

const RELATION_STYLES: Record<string, string> = {
  WAR: "border-rose-500/40 bg-rose-950/40 text-rose-300",
  ALLIED: "border-sky-500/40 bg-sky-950/40 text-sky-300",
  NEUTRAL: "border-zinc-800 bg-zinc-900/70 text-zinc-400",
};
const NUMBER_FORMAT = new Intl.NumberFormat("en-US");

function formatNumber(value: number): string {
  return NUMBER_FORMAT.format(value);
}

function formatCompactNumber(value: number): string {
  if (value >= 999_950) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return formatNumber(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function readJsonResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown = null;

  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      const statusLabel = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
      throw new Error(
        res.ok
          ? "Server returned an invalid JSON response."
          : `Request failed (${statusLabel}).`
      );
    }
  }

  if (!res.ok) {
    const serverError =
      data &&
      typeof data === "object" &&
      "error" in data &&
      typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : null;
    const statusLabel = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
    throw new Error(serverError ?? `Request failed (${statusLabel}).`);
  }

  if (!data || typeof data !== "object") {
    throw new Error("Server returned an empty or unexpected response.");
  }

  return data as T;
}

function formatDateTag(year: number, month: number): string {
  return `Y${String(year).padStart(3, "0")}·M${String(month).padStart(2, "0")}`;
}

function ResourceBar({
  value,
  max,
  colorClass,
  label,
  warning,
  title,
}: {
  value: number;
  max: number;
  colorClass: string;
  label: string;
  warning?: boolean;
  title?: string;
}) {
  const pct = Math.min(100, Math.round((value / Math.max(1, max)) * 100));

  return (
    <div className="min-w-[104px]" title={title ?? formatNumber(value)}>
      <div className="mb-1 flex items-center justify-between gap-2 text-xs">
        <span className={warning ? "font-medium text-rose-400" : "text-zinc-400"}>
          {label}
        </span>
        <span className={`font-mono tabular-nums ${warning ? "text-rose-300" : "text-zinc-200"}`}>
          {formatCompactNumber(value)}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colorClass}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function Dashboard({
  initialState,
  initialError,
  initialNotInitialized,
}: DashboardProps) {
  const [state, setState] = useState<SimStateResponse | null>(initialState);
  const [error, setError] = useState<string | null>(initialError);
  const [notInitialized, setNotInitialized] = useState(initialNotInitialized);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("ALL");
  const [confirmReset, setConfirmReset] = useState(false);
  const filterAbortRef = useRef<AbortController | null>(null);
  const filterReqIdRef = useRef(0);
  const mutationInFlightRef = useRef(false);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);

  const cancelPendingFilterFetch = useCallback(() => {
    filterAbortRef.current?.abort();
    filterAbortRef.current = null;
    filterReqIdRef.current += 1;
  }, []);

  useEffect(() => {
    return () => {
      filterAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!confirmReset) return;

    const timeoutId = window.setTimeout(() => {
      setConfirmReset(false);
    }, 4000);

    const handlePointerDown = (event: PointerEvent) => {
      if (
        resetButtonRef.current &&
        event.target instanceof Node &&
        resetButtonRef.current.contains(event.target)
      ) {
        return;
      }
      setConfirmReset(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConfirmReset(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      window.clearTimeout(timeoutId);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [confirmReset]);

  const fetchFilteredState = useCallback(async (filter: CategoryFilter): Promise<boolean> => {
    filterAbortRef.current?.abort();
    const controller = new AbortController();
    filterAbortRef.current = controller;
    const reqId = ++filterReqIdRef.current;

    const query = filter === "ALL" ? "" : `?category=${encodeURIComponent(filter)}`;
    try {
      const res = await fetch(`/api/sim/state${query}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      const data = await readJsonResponse<SimStateResponse>(res);
      if (reqId !== filterReqIdRef.current) {
        return false;
      }
      setState(data);
      return true;
    } catch (err) {
      if (isAbortError(err) || reqId !== filterReqIdRef.current) {
        return false;
      }
      throw err;
    } finally {
      if (filterAbortRef.current === controller) {
        filterAbortRef.current = null;
      }
    }
  }, []);

  const handleAdvance = async (steps: number, label: string) => {
    if (mutationInFlightRef.current) return;
    mutationInFlightRef.current = true;
    setBusyAction(label);
    setError(null);
    setConfirmReset(false);

    try {
      cancelPendingFilterFetch();
      const res = await fetch("/api/sim/tick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          categoryFilter === "ALL" ? { steps } : { steps, category: categoryFilter }
        ),
      });
      const data = await readJsonResponse<SimStateResponse>(res);
      setState({
        world: data.world,
        factions: data.factions,
        relationships: data.relationships,
        eventLogs: data.eventLogs,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to advance simulation.");
    } finally {
      mutationInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleReset = async () => {
    if (mutationInFlightRef.current) return;
    if (state && !confirmReset) {
      setConfirmReset(true);
      return;
    }

    mutationInFlightRef.current = true;
    setBusyAction("reset");
    setError(null);
    setConfirmReset(false);

    try {
      cancelPendingFilterFetch();
      const res = await fetch("/api/sim/reset", { method: "POST" });
      const data = await readJsonResponse<SimStateResponse>(res);
      setNotInitialized(false);
      setCategoryFilter("ALL");
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset world.");
    } finally {
      mutationInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleRetry = async () => {
    if (mutationInFlightRef.current) return;
    mutationInFlightRef.current = true;
    setBusyAction("retry");

    try {
      cancelPendingFilterFetch();
      const res = await fetch("/api/sim/state", { cache: "no-store" });
      const data = await readJsonResponse<SimStateResponse>(res);
      setError(null);
      setNotInitialized(false);
      setState(data);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to load world state.";
      if (message.includes("not been initialized")) {
        setNotInitialized(true);
      }
      setError(message);
    } finally {
      mutationInFlightRef.current = false;
      setBusyAction(null);
    }
  };

  const handleCategoryChange = async (next: CategoryFilter) => {
    if (mutationInFlightRef.current) return;
    setError(null);
    setConfirmReset(false);
    try {
      const applied = await fetchFilteredState(next);
      if (applied) {
        setCategoryFilter(next);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to filter events.");
    }
  };

  const metrics = useMemo(() => {
    if (!state) return null;

    const activeFactions = state.factions.filter((f) => f.status === "ACTIVE");
    const factionById = new Map(state.factions.map((f) => [f.id, f]));
    const activeWars = state.relationships.filter((r) => {
      if (r.state !== "WAR") return false;
      const a = factionById.get(r.factionAId);
      const b = factionById.get(r.factionBId);
      return a?.status === "ACTIVE" && b?.status === "ACTIVE";
    });
    const activeAlliances = state.relationships.filter((r) => {
      if (r.state !== "ALLIED") return false;
      const a = factionById.get(r.factionAId);
      const b = factionById.get(r.factionBId);
      return a?.status === "ACTIVE" && b?.status === "ACTIVE";
    });
    const totalManpower = activeFactions.reduce((sum, f) => sum + f.manpower, 0);

    const warFactionIds = new Set<number>();
    for (const rel of activeWars) {
      warFactionIds.add(rel.factionAId);
      warFactionIds.add(rel.factionBId);
    }

    const allyCountByFactionId = new Map<number, number>();
    const healthyAllyCountByFactionId = new Map<number, number>();
    for (const rel of activeAlliances) {
      const a = factionById.get(rel.factionAId);
      const b = factionById.get(rel.factionBId);
      if (!a || !b) continue;
      allyCountByFactionId.set(a.id, (allyCountByFactionId.get(a.id) ?? 0) + 1);
      allyCountByFactionId.set(b.id, (allyCountByFactionId.get(b.id) ?? 0) + 1);
      if (a.food > 0 && b.food > 0) {
        healthyAllyCountByFactionId.set(
          a.id,
          (healthyAllyCountByFactionId.get(a.id) ?? 0) + 1
        );
        healthyAllyCountByFactionId.set(
          b.id,
          (healthyAllyCountByFactionId.get(b.id) ?? 0) + 1
        );
      }
    }

    const maxManpower = Math.max(1500, ...state.factions.map((f) => f.manpower));
    const maxGold = Math.max(1200, ...state.factions.map((f) => f.gold));
    const maxFood = Math.max(1400, ...state.factions.map((f) => f.food));

    return {
      activeCount: activeFactions.length,
      totalCount: state.factions.length,
      warCount: activeWars.length,
      allianceCount: activeAlliances.length,
      totalManpower,
      warFactionIds,
      allyCountByFactionId,
      healthyAllyCountByFactionId,
      maxManpower,
      maxGold,
      maxFood,
    };
  }, [state]);

  const factionDisplayById = useMemo(() => {
    const factions = state?.factions ?? [];
    const shortCounts = new Map<string, number>();

    for (const faction of factions) {
      const shortName = faction.name.split(" ")[0] ?? faction.name;
      shortCounts.set(shortName, (shortCounts.get(shortName) ?? 0) + 1);
    }

    return new Map(
      factions.map((faction) => {
        const shortName = faction.name.split(" ")[0] ?? faction.name;
        const label =
          (shortCounts.get(shortName) ?? 0) > 1 ? faction.name : shortName;
        return [
          faction.id,
          {
            label,
            fullName: faction.name,
            isFallen: faction.status === "FALLEN",
          },
        ];
      })
    );
  }, [state]);

  if (!state) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col items-center justify-center p-6 text-center">
        <div className="w-full rounded-xl border border-zinc-800 bg-zinc-900/70 p-8 shadow-2xl">
          <h1 className="text-xl font-semibold text-zinc-100">
            {notInitialized ? "World Not Initialized" : "Unable to Load World State"}
          </h1>
          <p className="mt-2 text-sm text-zinc-400">
            {error ??
              (notInitialized
                ? "No world record was found in the SQLite database."
                : "Failed to load world state from the SQLite database.")}
          </p>
          <button
            onClick={notInitialized ? handleReset : handleRetry}
            disabled={busyAction !== null}
            className="mt-6 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
          >
            {notInitialized
              ? busyAction === "reset"
                ? "Generating World..."
                : "Initialize New World"
              : busyAction === "retry"
                ? "Retrying..."
                : "Retry"}
          </button>
        </div>
      </main>
    );
  }

  const season = getSeasonForMonth(state.world.month);
  const monthLabel = MONTH_LABELS[(state.world.month - 1) % 12] ?? "Jan";
  const isBusy = busyAction !== null;

  return (
    <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      {/* Header & Simulation Controls */}
      <header className="flex flex-col gap-5 rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-5 backdrop-blur lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]" />
            <h1 className="text-lg font-semibold tracking-tight text-zinc-50">
              Aether World Simulator
            </h1>
            <span className="rounded border border-zinc-700/80 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
              seed: {state.world.seed}
            </span>
          </div>

          <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <p className="font-mono text-2xl font-semibold tabular-nums text-zinc-100">
              Year {state.world.year}{" "}
              <span className="text-zinc-500">/</span> Month {state.world.month}{" "}
              <span className="text-base font-normal text-zinc-400">({monthLabel})</span>
            </p>
            <span className="rounded-full border border-zinc-700 bg-zinc-800/80 px-2.5 py-0.5 text-xs font-medium text-zinc-300">
              {season.name}
            </span>
            <span className="font-mono text-xs tabular-nums text-zinc-500">
              Tick #{formatNumber(state.world.tick)}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => handleAdvance(1, "1m")}
            disabled={isBusy}
            className="rounded-lg border border-zinc-700 bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busyAction === "1m" ? "Ticking..." : "+1 Month"}
          </button>
          <button
            onClick={() => handleAdvance(12, "1y")}
            disabled={isBusy}
            className="rounded-lg border border-indigo-500/40 bg-indigo-600/20 px-3.5 py-2 text-xs font-medium text-indigo-200 transition hover:bg-indigo-600/30 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busyAction === "1y" ? "Simulating..." : "+1 Year"}
          </button>
          <button
            onClick={() => handleAdvance(120, "10y")}
            disabled={isBusy}
            className="rounded-lg border border-indigo-400/50 bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busyAction === "10y" ? "Simulating..." : "+10 Years"}
          </button>
          <button
            ref={resetButtonRef}
            onClick={handleReset}
            onBlur={() => setConfirmReset(false)}
            disabled={isBusy}
            className={`ml-1 rounded-lg border px-3.5 py-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
              confirmReset
                ? "border-rose-500 bg-rose-600 text-white hover:bg-rose-500"
                : "border-rose-500/30 bg-rose-950/30 text-rose-300 hover:bg-rose-950/60"
            }`}
          >
            {busyAction === "reset"
              ? "Resetting..."
              : confirmReset
                ? "Confirm Reset?"
                : "Reset World"}
          </button>
        </div>
      </header>

      {error && (
        <div className="mt-4 rounded-lg border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* World Summary KPIs */}
      {metrics && (
        <section className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500">
              Active Factions
            </div>
            <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-zinc-100">
              {metrics.activeCount}
              <span className="text-sm font-normal text-zinc-500">
                {" "}
                / {metrics.totalCount}
              </span>
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500">
              Active Wars
            </div>
            <div
              className={`mt-1 font-mono text-xl font-semibold tabular-nums ${
                metrics.warCount > 0 ? "text-rose-400" : "text-zinc-300"
              }`}
            >
              {metrics.warCount}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500">
              Alliances
            </div>
            <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-sky-400">
              {metrics.allianceCount}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-4 py-3">
            <div className="text-[11px] uppercase tracking-wider text-zinc-500">
              Total Manpower
            </div>
            <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-emerald-400">
              {formatNumber(metrics.totalManpower)}
            </div>
          </div>
        </section>
      )}

      {metrics && metrics.activeCount <= 1 && (
        <div className="mt-4 rounded-lg border border-amber-500/40 bg-amber-950/30 px-4 py-2.5 text-sm text-amber-200">
          {metrics.activeCount === 1
            ? "A single power holds hegemony over the realm. Reset World to begin a new chronicle."
            : "Every faction has fallen. The realm lies silent. Reset World to begin a new chronicle."}
        </div>
      )}

      {/* Main Content Grid */}
      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Left Column: Factions Table + Diplomatic Relations */}
        <div className="space-y-5 xl:col-span-7">
          <section className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/50">
            <div className="flex items-center justify-between border-b border-zinc-800/80 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-zinc-100">Factions</h2>
              <span className="text-xs text-zinc-500">Live Resource Telemetry</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-zinc-800/80 bg-zinc-950/40 text-[11px] uppercase tracking-wider text-zinc-500">
                  <tr>
                    <th className="px-5 py-2.5 font-medium">Faction</th>
                    <th className="px-3 py-2.5 font-medium">Status</th>
                    <th className="px-3 py-2.5 font-medium">Aggression</th>
                    <th className="px-3 py-2.5 font-medium">Manpower</th>
                    <th className="px-3 py-2.5 font-medium">Gold</th>
                    <th className="px-5 py-2.5 font-medium">Food</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {state.factions.map((faction) => {
                    const isFallen = faction.status === "FALLEN";
                    const isStarving = !isFallen && faction.food === 0;
                    const isAtWar =
                      !isFallen && (metrics?.warFactionIds.has(faction.id) ?? false);
                    const aggPct = Math.round(faction.aggression * 100);
                    const spoilageThreshold = getFoodSpoilageThreshold(faction.granaryLevel);
                    const allyCount = isFallen
                      ? 0
                      : (metrics?.allyCountByFactionId.get(faction.id) ?? 0);
                    const healthyAllyCount = isFallen
                      ? 0
                      : (metrics?.healthyAllyCountByFactionId.get(faction.id) ?? 0);
                    const allyTradeGold = getAllyTradeIncome(healthyAllyCount);
                    const maxJointBonusPct = Math.round(
                      (getAllyCoordinationMultiplier(allyCount) - 1) * 100
                    );
                    const combatBonusLabel =
                      allyCount === 1
                        ? `+${maxJointBonusPct}% power in joint wars`
                        : `up to +${maxJointBonusPct}% power in joint wars`;

                    return (
                      <tr
                        key={faction.id}
                        className={`transition hover:bg-zinc-800/30 ${
                          isFallen ? "opacity-55" : ""
                        }`}
                      >
                        <td className="whitespace-nowrap px-5 py-3.5">
                          <div className="flex items-center gap-2 font-medium text-zinc-100">
                            {isAtWar && (
                              <span
                                title="At War"
                                className="inline-block h-2 w-2 rounded-full bg-rose-500 animate-pulse"
                              />
                            )}
                            <span className={isFallen ? "line-through text-zinc-400" : ""}>
                              {faction.name}
                            </span>
                          </div>

                          {(faction.irrigationLevel > 0 ||
                            faction.granaryLevel > 0 ||
                            allyCount > 0) && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {faction.irrigationLevel > 0 && (
                                <span
                                  title="Irrigation level"
                                  className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300"
                                >
                                  Irr L{faction.irrigationLevel}
                                </span>
                              )}
                              {faction.granaryLevel > 0 && (
                                <span
                                  title={`Granary level (spoilage threshold ${formatNumber(spoilageThreshold)})`}
                                  className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300"
                                >
                                  Grn L{faction.granaryLevel}
                                </span>
                              )}
                              {allyCount > 0 && (
                                <span
                                  title={
                                    allyTradeGold > 0
                                      ? `${allyCount} defensive ${allyCount === 1 ? "ally" : "allies"} (+${allyTradeGold} gold/mo trade, famine relief, ${combatBonusLabel})`
                                      : `${allyCount} defensive ${allyCount === 1 ? "ally" : "allies"} (trade paused during famine, famine relief, ${combatBonusLabel})`
                                  }
                                  className="rounded border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300"
                                >
                                  Ally ×{allyCount}
                                  {allyTradeGold > 0 ? ` +${allyTradeGold}g` : ""}
                                </span>
                              )}
                            </div>
                          )}

                          {isStarving && (
                            <span className="mt-0.5 inline-block text-[10px] font-medium uppercase tracking-wider text-rose-400">
                              Starving
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3.5">
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                              isFallen
                                ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                            }`}
                          >
                            {faction.status}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3.5">
                          <div className="w-20">
                            <div className="mb-1 flex justify-between font-mono text-[11px] tabular-nums text-zinc-300">
                              <span>{faction.aggression.toFixed(2)}</span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                              <div
                                className={`h-full rounded-full ${
                                  faction.aggression >= 0.7
                                    ? "bg-rose-500"
                                    : faction.aggression >= 0.45
                                      ? "bg-amber-400"
                                      : "bg-sky-400"
                                }`}
                                style={{ width: `${aggPct}%` }}
                              />
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3.5">
                          <ResourceBar
                            value={faction.manpower}
                            max={metrics?.maxManpower ?? 1500}
                            colorClass={isFallen ? "bg-zinc-700" : "bg-indigo-500"}
                            label="Troops"
                          />
                        </td>
                        <td className="px-3 py-3.5">
                          <ResourceBar
                            value={faction.gold}
                            max={metrics?.maxGold ?? 1200}
                            colorClass={isFallen ? "bg-zinc-700" : "bg-amber-400"}
                            label="Gold"
                          />
                        </td>
                        <td className="px-5 py-3.5">
                          <ResourceBar
                            value={faction.food}
                            max={metrics?.maxFood ?? 1400}
                            colorClass={
                              isFallen
                                ? "bg-zinc-700"
                                : isStarving
                                  ? "bg-rose-500"
                                  : "bg-emerald-400"
                            }
                            label="Food"
                            warning={isStarving}
                            title={
                              isFallen
                                ? "0 food"
                                : `${formatNumber(faction.food)} food (spoilage threshold ${formatNumber(spoilageThreshold)})`
                            }
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Diplomatic Relations Overview */}
          <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">Diplomatic Ledger</h2>
              <span className="text-xs text-zinc-500">
                {state.relationships.length} bilateral pacts
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {state.relationships.map((rel) => {
                const displayA = factionDisplayById.get(rel.factionAId) ?? {
                  label: `#${rel.factionAId}`,
                  fullName: `#${rel.factionAId}`,
                  isFallen: false,
                };
                const displayB = factionDisplayById.get(rel.factionBId) ?? {
                  label: `#${rel.factionBId}`,
                  fullName: `#${rel.factionBId}`,
                  isFallen: false,
                };
                const hasFallen = displayA.isFallen || displayB.isFallen;
                const titleA = displayA.isFallen
                  ? `${displayA.fullName} (Fallen)`
                  : displayA.fullName;
                const titleB = displayB.isFallen
                  ? `${displayB.fullName} (Fallen)`
                  : displayB.fullName;

                return (
                  <div
                    key={rel.id}
                    className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs ${
                      hasFallen
                        ? `${RELATION_STYLES.NEUTRAL} opacity-55`
                        : (RELATION_STYLES[rel.state] ?? RELATION_STYLES.NEUTRAL)
                    }`}
                  >
                    <div
                      className="truncate text-zinc-200"
                      title={
                        !hasFallen && rel.state === "ALLIED"
                          ? `${titleA} ↔ ${titleB} — Defensive alliance (trade, famine relief, mutual defense)`
                          : `${titleA} ↔ ${titleB}`
                      }
                    >
                      <span
                        className={
                          displayA.isFallen ? "line-through text-zinc-500" : undefined
                        }
                      >
                        {displayA.label}
                      </span>
                      <span className="mx-1.5 text-zinc-500">↔</span>
                      <span
                        className={
                          displayB.isFallen ? "line-through text-zinc-500" : undefined
                        }
                      >
                        {displayB.label}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                      <span
                        className={
                          hasFallen
                            ? "text-zinc-500"
                            : rel.opinion > 0
                              ? "text-emerald-300"
                              : rel.opinion < 0
                                ? "text-rose-300"
                                : "text-zinc-400"
                        }
                      >
                        {hasFallen
                          ? "—"
                          : rel.opinion > 0
                            ? `+${rel.opinion}`
                            : rel.opinion}
                      </span>
                      <span className="rounded border border-current/25 px-1.5 py-0.5 text-[10px] font-semibold">
                        {hasFallen ? "FALLEN" : rel.state}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>

        {/* Right Column: Filterable Chronological EventLog Feed */}
        <section className="flex h-[580px] flex-col overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/50 xl:col-span-5">
          <div className="border-b border-zinc-800/80 px-5 py-3.5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">Chronicle Feed</h2>
              <span className="font-mono text-xs text-zinc-500">
                Latest {state.eventLogs.length}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              {(["ALL", ...EVENT_CATEGORIES] as const).map((cat) => {
                const active = categoryFilter === cat;
                return (
                  <button
                    key={cat}
                    onClick={() => handleCategoryChange(cat)}
                    disabled={isBusy}
                    className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                      active
                        ? "border-indigo-400/60 bg-indigo-500/20 text-indigo-200"
                        : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                    }`}
                  >
                    {cat}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-4 py-3">
            {state.eventLogs.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-zinc-500">
                No {categoryFilter === "ALL" ? "" : `${categoryFilter.toLowerCase()} `}events
                recorded yet.
              </div>
            ) : (
              <ol className="space-y-2">
                {state.eventLogs.map((entry) => (
                  <li
                    key={entry.id}
                    className="rounded-lg border border-zinc-800/70 bg-zinc-950/50 px-3.5 py-2.5 transition hover:border-zinc-700"
                  >
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span
                        className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${CATEGORY_STYLES[entry.category]}`}
                      >
                        {entry.category}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-zinc-500">
                        {formatDateTag(entry.year, entry.month)}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-zinc-300">{entry.summary}</p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}