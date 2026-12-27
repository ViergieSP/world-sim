# Aether — World Simulator

A deterministic, headless faction world simulator and observer console built with Next.js (App Router), React, TypeScript, Tailwind CSS, Prisma 7, and SQLite.

Worlds evolve month by month through pure simulation rules (economy, diplomacy, conflict, and collapse), persisted atomically in SQLite and observed through a live dashboard and JSON API.

## Tech Stack

- **Framework:** Next.js `16.5.3` (App Router, Turbopack, `cacheComponents: true`)
- **UI:** React `19.3.1`, Tailwind CSS `4.3.3`
- **Database:** SQLite via `better-sqlite3` and `@prisma/adapter-better-sqlite3`
- **ORM:** Prisma `7.10.1` (`prisma-client` generator → `src/generated/prisma`)
- **Tooling:** TypeScript `5`, `tsx`, `dotenv`, ESLint `10`

## Getting Started

### 1. Install dependencies

```bash
npm install
```

`postinstall` automatically runs `prisma generate` to emit the Prisma client into `src/generated/prisma`.

### 2. Configure the database (optional)

By default, both `prisma.config.ts` and `src/lib/prisma.ts` fall back to:

```env
DATABASE_URL="file:./dev.db"
```

To use a different SQLite file path, create a `.env` file (gitignored) with your own `DATABASE_URL`.

### 3. Push the schema and seed the world

```bash
npx prisma db push
npx prisma db seed
```

`dev.db` and its SQLite sidecar files (`-journal`, `-shm`, `-wal`) are gitignored, so fresh clones start clean after pushing and seeding.

After pulling schema changes onto an existing local database, re-run:

```bash
npx prisma db push
npx prisma generate
```

You can also invoke the seed script directly or pass flags:

```bash
# Overwrite an existing world with the default seed ("aether-chronicle-01")
npx prisma db seed -- --force

# Overwrite with a custom seed
npx tsx prisma/seed.ts --force --seed=my-world-01
```

### 4. Run the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Scripts

| Command         | Description                                    |
| --------------- | ---------------------------------------------- |
| `npm run dev`   | Start the Next.js development server           |
| `npm run build` | Build for production                           |
| `npm run start` | Start the production server                    |
| `npm run lint`  | Run ESLint (ignores `src/generated/prisma/**`) |

## API Reference

### `GET /api/sim/state`

Returns the current `world`, `factions`, `relationships`, and the latest 50 `eventLogs`.

- Optional query parameter: `?category=ALL|ECONOMY|DIPLOMACY|WAR|COLLAPSE`
- Responses: `200 OK`, `400 Bad Request` (invalid category), `404 Not Found` (world not initialized)

### `POST /api/sim/tick`

Advances the simulation atomically inside a single Prisma transaction.

- Optional JSON body: `{ "steps": 1, "category": "ALL" }` (`steps`: integer between `1` and `1200`, defaults to `1`; `category`: optional `"ALL" | "ECONOMY" | "DIPLOMACY" | "WAR" | "COLLAPSE"`, defaults to `"ALL"`)
- Returns the updated state plus `ticksProcessed` and `eventsGenerated`
- Responses: `200 OK`, `400 Bad Request` (invalid JSON, non-object body, invalid `steps` or `category`), `404 Not Found` (world not initialized)

### `POST /api/sim/reset`

Wipes and regenerates the world with 5 factions and pairwise bilateral relationships.

- Optional JSON body: `{ "seed": "custom-seed" }` (must be a string; trimmed and capped at 64 chars; generates a random seed if omitted or blank)
- Responses: `200 OK`, `400 Bad Request` (invalid JSON, non-object body, non-string `seed`)

## Simulation Overview

Simulation logic lives in pure functions under `src/sim/` driven by a deterministic Mulberry32 PRNG keyed to `${world.seed}:${world.tick}`:

- **Economy (`runEconomyPhase`):** Seasonal food multipliers (Winter/Spring/Summer/Autumn), droughts and bumper harvests, granary-scaled storage spoilage, mutual allied trade income (diminishing returns, healthy non-starving pairs only), post-harvest allied emergency food relief (surplus-safe and famine-averting), starvation losses and collapse, sustainable population growth (gated on reserves and annualized net output), tax income, military and infrastructure upkeep (higher military upkeep during war), trade windfalls, bankruptcy desertions and infrastructure disrepair, and autonomous irrigation/granary investments with uncapped diminishing returns.
- **Diplomacy (`runDiplomacyPhase`):** Aggression-weighted opinion drift, starvation envy, mean reversion at extremes, border friction, merchant accords, formal defensive alliances (with common-enemy cohesion, war-declaration deterrence, disputes, dissolution below `25` opinion, and post-loop call to arms handling conflicted alliances and fresh truces without recursive chaining), war declarations, and truces.
- **Conflict (`runConflictPhase`):** Morale penalties when starving or broke, allied joint-front combat coordination bonuses (asymptotic diminishing returns), randomized combat power, spoils looting, collapse below the manpower threshold (`35`), pyrrhic collapses, and mutual annihilation.

Database reads and writes in `src/sim/engine.ts` run inside Prisma transactions and are serialized in-process with `withDbLock` to avoid `SQLITE_BUSY` errors and torn reads.

## Project Structure

```text
prisma/
  schema.prisma        # World, Faction, Relationship, and EventLog models
  seed.ts              # CLI seed script (supports --force and --seed=<value>)
prisma.config.ts       # Prisma 7 CLI config (schema, seed, DATABASE_URL fallback)
src/
  app/
    api/sim/
      reset/route.ts   # POST /api/sim/reset
      state/route.ts   # GET  /api/sim/state
      tick/route.ts    # POST /api/sim/tick
    page.tsx           # Dynamic SSR entry (<Suspense> + connection())
  components/
    Dashboard.tsx      # Interactive observer console and Chronicle Feed
  lib/
    prisma.ts          # Singleton PrismaClient with better-sqlite3 adapter
  sim/
    engine.ts          # Transactional persistence and in-process DB lock
    generator.ts       # Procedural faction and relationship generator
    prng.ts            # FNV-1a hashing, Mulberry32 PRNG, seed generator
    rules.ts           # Pure tick simulation (economy, diplomacy, conflict)
    types.ts           # Shared DTOs, constants, season profiles, type guards
```

## Notes

- `src/app/page.tsx` uses `<Suspense>` and `await connection()` before querying SQLite so production builds with `cacheComponents: true` render fresh world state on every request instead of serving a prerendered snapshot.
- In production, run `npm run build && npm run start` after `npx prisma db push && npx prisma db seed`.
