import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { resetWorld } from "../src/sim/engine";

async function main() {
  const force = process.argv.includes("--force");
  const existingWorld = await prisma.world.findFirst();

  if (existingWorld && !force) {
    console.log(
      `World #${existingWorld.id} already exists (seed: "${existingWorld.seed}", Y${existingWorld.year} M${existingWorld.month}). Pass --force to overwrite.`
    );
    return;
  }

  const seedArg = process.argv.find((arg) => arg.startsWith("--seed="));
  const seed = seedArg
    ? seedArg.slice("--seed=".length).trim().slice(0, 64)
    : "aether-chronicle-01";

  const snapshot = await resetWorld(seed);

  console.log(
    `Initialized World #${snapshot.world.id} (seed: "${snapshot.world.seed}") with ${snapshot.factions.length} factions and ${snapshot.relationships.length} relationships.`
  );
  for (const faction of snapshot.factions) {
    console.log(
      `  - ${faction.name} | Gold: ${faction.gold}, Manpower: ${faction.manpower}, Food: ${faction.food}, Aggression: ${faction.aggression.toFixed(2)}`
    );
  }
}

main()
  .catch((error) => {
    console.error("Seed failed:", error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });