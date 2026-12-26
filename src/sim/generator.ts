import { createRng } from "./prng";
import {
  clamp,
  GeneratedFactionInput,
  GeneratedRelationshipInput,
  GeneratedWorldData,
} from "./types";

const NAME_PREFIXES = [
  "Auren",
  "Cael",
  "Drak",
  "Eld",
  "Hal",
  "Iron",
  "Kal",
  "Mor",
  "Oth",
  "Sol",
  "Thorn",
  "Vael",
  "Ver",
  "Zar",
] as const;

const NAME_ROOTS = [
  "burg",
  "dor",
  "gard",
  "helm",
  "hold",
  "march",
  "mire",
  "or",
  "reach",
  "spire",
  "vale",
  "watch",
] as const;

const POLITY_TITLES = [
  "Dominion",
  "Compact",
  "Covenant",
  "League",
  "Syndicate",
  "Directorate",
  "Wardens",
  "Sovereignty",
  "Concord",
  "Republic",
] as const;

/**
 * Pure procedural generator producing 5 distinct factions with varied resources,
 * balanced aggression profiles, and pairwise starting relationships.
 */
export function generateWorldData(seed: string, factionCount = 5): GeneratedWorldData {
  const rng = createRng(`world-gen:${seed}`);
  const usedNames = new Set<string>();
  const factions: GeneratedFactionInput[] = [];

  // Spread aggression archetypes across factions so worlds have both doves and hawks.
  const archetypeBands: readonly [number, number][] = [
    [0.18, 0.34],
    [0.32, 0.48],
    [0.45, 0.62],
    [0.62, 0.78],
    [0.76, 0.94],
  ];

  const shuffledBands = [...archetypeBands];
  for (let i = shuffledBands.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    const tmp = shuffledBands[i];
    shuffledBands[i] = shuffledBands[j];
    shuffledBands[j] = tmp;
  }

  for (let i = 0; i < factionCount; i++) {
    let name = "";
    let attempts = 0;
    while (!name || usedNames.has(name)) {
      attempts++;
      const core = `${rng.pick(NAME_PREFIXES)}${rng.pick(NAME_ROOTS)}`;
      const title = rng.pick(POLITY_TITLES);
      name = attempts > 25 ? `${core} ${title} ${i + 1}` : `${core} ${title}`;
    }
    usedNames.add(name);

    const band = shuffledBands[i % shuffledBands.length] ?? [0.25, 0.85];
    const aggression = Number(clamp(rng.range(band[0], band[1]), 0.05, 0.95).toFixed(2));

    factions.push({
      name,
      gold: rng.int(350, 950),
      manpower: rng.int(750, 1450),
      food: rng.int(650, 1250),
      aggression,
      status: "ACTIVE",
      irrigationLevel: 0,
      granaryLevel: 0,
    });
  }

  const relationships: GeneratedRelationshipInput[] = [];
  let hasEarlyRivalry = false;

  for (let i = 0; i < factions.length; i++) {
    for (let j = i + 1; j < factions.length; j++) {
      const a = factions[i];
      const b = factions[j];
      const avgAgg = (a.aggression + b.aggression) / 2;

      // Higher mutual aggression nudges starting opinion colder.
      const baseOpinion = Math.round(rng.range(-48, 56) - (avgAgg - 0.5) * 32);
      const opinion = clamp(baseOpinion, -80, 80);
      if (opinion <= -32) {
        hasEarlyRivalry = true;
      }

      relationships.push({
        indexA: i,
        indexB: j,
        opinion,
        state: "NEUTRAL",
      });
    }
  }

  // Guarantee at least one simmering rivalry so Year 1–3 exhibits emergent conflict.
  if (!hasEarlyRivalry && relationships.length > 0) {
    let highestAggIdx = 0;
    let highestAggScore = -1;
    relationships.forEach((rel, idx) => {
      const score = factions[rel.indexA].aggression + factions[rel.indexB].aggression;
      if (score > highestAggScore) {
        highestAggScore = score;
        highestAggIdx = idx;
      }
    });
    relationships[highestAggIdx].opinion = -rng.int(36, 52);
  }

  return {
    seed,
    factions,
    relationships,
    initialEvent: {
      year: 1,
      month: 1,
      category: "DIPLOMACY",
      summary: `A new chronicle began under seed "${seed}". ${factions.length} ${factions.length === 1 ? "power" : "powers"} staked ${factions.length === 1 ? "its claim" : "their claims"} across the realm.`,
    },
  };
}