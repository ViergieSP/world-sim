import { PrismaClient } from "@/generated/prisma/client";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  sqliteInitPromise: Promise<void> | undefined;
};

function createPrismaClient(): PrismaClient {
  const adapter = new PrismaBetterSqlite3({
    url: process.env.DATABASE_URL?.trim() || "file:./dev.db",
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/**
 * Configures SQLite for cross-process concurrency (busy timeout + WAL mode).
 * Must run outside a transaction because SQLite forbids changing journal_mode
 * inside an active transaction.
 */
export function ensureSqlitePragmas(): Promise<void> {
  if (globalForPrisma.sqliteInitPromise) {
    return globalForPrisma.sqliteInitPromise;
  }

  const initPromise = (async () => {
    await prisma.$queryRawUnsafe(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    await prisma.$queryRawUnsafe("PRAGMA journal_mode = WAL");
  })();

  globalForPrisma.sqliteInitPromise = initPromise;
  initPromise.catch(() => {
    if (globalForPrisma.sqliteInitPromise === initPromise) {
      globalForPrisma.sqliteInitPromise = undefined;
    }
  });

  return initPromise;
}