import { Prisma } from "@/generated/prisma/client";
import { ensureSqlitePragmas, prisma } from "@/lib/prisma";
import { generateWorldData } from "./generator";
import { generateSeed } from "./prng";
import { simulateTicks } from "./rules";
import {
  EventCategory,
  isEventCategory,
  SimStateResponse,
  toFactionStatus,
  toRelationshipState,
  WorldSnapshot,
} from "./types";

const LATEST_LOGS_LIMIT = 50;
const TRANSACTION_TIMEOUT_MS = 30_000;
const SQLITE_RETRY_MAX_ATTEMPTS = 5;
const SQLITE_RETRY_BASE_DELAY_MS = 40;
const SQLITE_RETRY_MAX_DELAY_MS = 500;

// Serialize SQLite transactions in-process to prevent SQLITE_BUSY and torn reads.
const globalForMutex = globalThis as unknown as {
  simWriteQueue: Promise<unknown> | undefined;
};

function isSqliteBusyError(error: unknown): boolean {
  const visited = new Set<unknown>();
  const stack: unknown[] = [error];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const record = current as {
      code?: unknown;
      originalCode?: unknown;
      kind?: unknown;
      message?: unknown;
      originalMessage?: unknown;
      cause?: unknown;
      meta?: unknown;
    };

    if (
      record.code === "P2034" ||
      record.kind === "TransactionWriteConflict" ||
      (typeof record.code === "string" && record.code.startsWith("SQLITE_BUSY")) ||
      (typeof record.originalCode === "string" &&
        record.originalCode.startsWith("SQLITE_BUSY"))
    ) {
      return true;
    }

    for (const text of [record.message, record.originalMessage]) {
      if (typeof text === "string") {
        const lower = text.toLowerCase();
        if (
          lower.includes("sqlite_busy") ||
          lower.includes("database is locked") ||
          lower.includes("database table is locked")
        ) {
          return true;
        }
      }
    }

    if (record.cause) {
      stack.push(record.cause);
    }
    if (record.meta && typeof record.meta === "object") {
      const driverAdapterError = (
        record.meta as { driverAdapterError?: unknown }
      ).driverAdapterError;
      if (driverAdapterError) {
        stack.push(driverAdapterError);
      }
    }
  }

  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withSqliteRetry<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (!isSqliteBusyError(error) || attempt >= SQLITE_RETRY_MAX_ATTEMPTS) {
        throw error;
      }
      const cap = Math.min(
        SQLITE_RETRY_MAX_DELAY_MS,
        SQLITE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
      );
      const delayMs = Math.round(cap * (0.5 + Math.random() * 0.5));
      await sleep(delayMs);
    }
  }
}


function withDbLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = globalForMutex.simWriteQueue ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() =>
      withSqliteRetry(async () => {
        await ensureSqlitePragmas();
        return task();
      })
    );
  globalForMutex.simWriteQueue = next.catch(() => undefined);
  return next;
}

async function loadSnapshot(tx: Prisma.TransactionClient): Promise<WorldSnapshot> {
  const world = await tx.world.findFirst({ orderBy: { id: "asc" } });
  if (!world) {
    throw new Error("World has not been initialized. Run the seed script or Reset World.");
  }

  const factions = await tx.faction.findMany({ orderBy: { id: "asc" } });
  const relationships = await tx.relationship.findMany({
    orderBy: [{ factionAId: "asc" }, { factionBId: "asc" }],
  });

  return {
    world: {
      id: world.id,
      tick: world.tick,
      year: world.year,
      month: world.month,
      seed: world.seed,
    },
    factions: factions.map((f) => ({
      id: f.id,
      name: f.name,
      gold: f.gold,
      manpower: f.manpower,
      food: f.food,
      aggression: f.aggression,
      status: toFactionStatus(f.status),
      irrigationLevel: f.irrigationLevel,
      granaryLevel: f.granaryLevel,
    })),
    relationships: relationships.map((r) => ({
      id: r.id,
      factionAId: r.factionAId,
      factionBId: r.factionBId,
      opinion: r.opinion,
      state: toRelationshipState(r.state),
    })),
  };
}

async function queryLatestLogs(
  tx: Prisma.TransactionClient,
  category?: EventCategory
) {
  const rows = await tx.eventLog.findMany({
    where: category ? { category } : undefined,
    orderBy: [{ year: "desc" }, { month: "desc" }, { id: "desc" }],
    take: LATEST_LOGS_LIMIT,
  });

  return rows.map((row) => ({
    id: row.id,
    year: row.year,
    month: row.month,
    category: isEventCategory(row.category) ? row.category : "ECONOMY",
    summary: row.summary,
    createdAt: row.createdAt.toISOString(),
  }));
}

async function persistTicksTransaction(
  tx: Prisma.TransactionClient,
  steps: number,
  category?: EventCategory
): Promise<{ state: SimStateResponse; eventsGenerated: number }> {
  const initialSnapshot = await loadSnapshot(tx);
  const { snapshot, events } = simulateTicks(initialSnapshot, steps);

  await tx.world.update({
    where: { id: snapshot.world.id },
    data: {
      tick: snapshot.world.tick,
      year: snapshot.world.year,
      month: snapshot.world.month,
    },
  });

  // Only update records that actually changed to minimize SQLite writes.
  const prevFactions = new Map(initialSnapshot.factions.map((f) => [f.id, f]));
  for (const faction of snapshot.factions) {
    const prev = prevFactions.get(faction.id);
    if (
      !prev ||
      prev.gold !== faction.gold ||
      prev.manpower !== faction.manpower ||
      prev.food !== faction.food ||
      prev.status !== faction.status ||
      prev.irrigationLevel !== faction.irrigationLevel ||
      prev.granaryLevel !== faction.granaryLevel
    ) {
      await tx.faction.update({
        where: { id: faction.id },
        data: {
          gold: faction.gold,
          manpower: faction.manpower,
          food: faction.food,
          status: faction.status,
          irrigationLevel: faction.irrigationLevel,
          granaryLevel: faction.granaryLevel,
        },
      });
    }
  }

  const prevRels = new Map(initialSnapshot.relationships.map((r) => [r.id, r]));
  for (const rel of snapshot.relationships) {
    const prev = prevRels.get(rel.id);
    if (!prev || prev.opinion !== rel.opinion || prev.state !== rel.state) {
      await tx.relationship.update({
        where: { id: rel.id },
        data: {
          opinion: rel.opinion,
          state: rel.state,
        },
      });
    }
  }

  if (events.length > 0) {
    await tx.eventLog.createMany({
      data: events.map((event) => ({
        year: event.year,
        month: event.month,
        category: event.category,
        summary: event.summary,
      })),
    });
  }

  const eventLogs = await queryLatestLogs(tx, category);

  return {
    state: {
      world: snapshot.world,
      factions: snapshot.factions,
      relationships: snapshot.relationships,
      eventLogs,
    },
    eventsGenerated: events.length,
  };
}

/** Atomically advances the world by exactly 1 month inside a Prisma transaction. */
export async function advanceTick(category?: EventCategory): Promise<SimStateResponse> {
  const result = await advanceTicks(1, category);
  return result.state;
}

/** Atomically advances the world by N months inside a single Prisma transaction. */
export async function advanceTicks(
  steps = 1,
  category?: EventCategory
): Promise<{ state: SimStateResponse; ticksProcessed: number; eventsGenerated: number }> {
  if (!Number.isInteger(steps) || steps < 1 || steps > 1200) {
    throw new RangeError("steps must be an integer between 1 and 1200.");
  }

  return withDbLock(async () => {
    const result = await prisma.$transaction(
      (tx) => persistTicksTransaction(tx, steps, category),
      { timeout: TRANSACTION_TIMEOUT_MS }
    );

    return {
      ...result,
      ticksProcessed: steps,
    };
  });
}

/** Reads the current world snapshot and latest 50 event logs (optionally filtered). */
export async function getWorldState(category?: EventCategory): Promise<SimStateResponse> {
  return withDbLock(() =>
    prisma.$transaction(
      async (tx) => {
        const snapshot = await loadSnapshot(tx);
        const eventLogs = await queryLatestLogs(tx, category);

        return {
          world: snapshot.world,
          factions: snapshot.factions,
          relationships: snapshot.relationships,
          eventLogs,
        };
      },
      { timeout: TRANSACTION_TIMEOUT_MS }
    )
  );
}

/** Atomically wipes and regenerates the entire world from a new or provided seed. */
export async function resetWorld(seed?: string): Promise<SimStateResponse> {
  const chosenSeed = seed?.trim() || generateSeed();
  const data = generateWorldData(chosenSeed, 5);

  return withDbLock(async () => {
    return prisma.$transaction(
      async (tx) => {
        await tx.eventLog.deleteMany();
        await tx.relationship.deleteMany();
        await tx.faction.deleteMany();
        await tx.world.deleteMany();

        const world = await tx.world.create({
          data: {
            tick: 0,
            year: 1,
            month: 1,
            seed: data.seed,
          },
        });

        const createdFactions = [];
        for (const faction of data.factions) {
          const row = await tx.faction.create({ data: faction });
          createdFactions.push(row);
        }

        const createdRelationships = [];
        for (const rel of data.relationships) {
          const id1 = createdFactions[rel.indexA].id;
          const id2 = createdFactions[rel.indexB].id;
          // Enforce canonical ordering (factionAId < factionBId) for uniqueness.
          const [factionAId, factionBId] = id1 < id2 ? [id1, id2] : [id2, id1];

          const row = await tx.relationship.create({
            data: {
              factionAId,
              factionBId,
              opinion: rel.opinion,
              state: rel.state,
            },
          });
          createdRelationships.push(row);
        }

        await tx.eventLog.create({
          data: data.initialEvent,
        });

        const eventLogs = await queryLatestLogs(tx);

        return {
          world: {
            id: world.id,
            tick: world.tick,
            year: world.year,
            month: world.month,
            seed: world.seed,
          },
          factions: createdFactions.map((f) => ({
            id: f.id,
            name: f.name,
            gold: f.gold,
            manpower: f.manpower,
            food: f.food,
            aggression: f.aggression,
            status: toFactionStatus(f.status),
            irrigationLevel: f.irrigationLevel,
            granaryLevel: f.granaryLevel,
          })),
          relationships: createdRelationships.map((r) => ({
            id: r.id,
            factionAId: r.factionAId,
            factionBId: r.factionBId,
            opinion: r.opinion,
            state: toRelationshipState(r.state),
          })),
          eventLogs,
        };
      },
      { timeout: TRANSACTION_TIMEOUT_MS }
    );
  });
}