import { createRng, SeededRng } from "./prng";
import {
  ANNUAL_SEASON_MULTIPLIER,
  clamp,
  FactionDTO,
  FOOD_CONSUMPTION_PER_MANPOWER,
  getFoodProductionParams,
  getFoodSpoilageRate,
  getFoodSpoilageThreshold,
  getGranaryUpgradeCost,
  getIrrigationUpgradeCost,
  getSeasonForMonth,
  GRANARY_UPKEEP_PER_LEVEL,
  IRRIGATION_UPKEEP_PER_LEVEL,
  NewEventLogInput,
  RelationshipDTO,
  TickResult,
  WorldDTO,
  WorldSnapshot,
} from "./types";

const MAX_SOFT_MANPOWER = 3500;
const COLLAPSE_MANPOWER_THRESHOLD = 35;

/** Advances world calendar by exactly 1 month. Pure function. */
export function advanceCalendar(world: WorldDTO): WorldDTO {
  const wrapsYear = world.month >= 12;
  return {
    ...world,
    tick: world.tick + 1,
    month: wrapsYear ? 1 : world.month + 1,
    year: wrapsYear ? world.year + 1 : world.year,
  };
}

/**
 * Pure simulation step advancing the world snapshot by 1 month.
 * Does not mutate its input and performs zero I/O.
 */
export function simulateTick(input: WorldSnapshot): TickResult {
  const world = advanceCalendar(input.world);
  const factions: FactionDTO[] = input.factions.map((f) => ({ ...f }));
  const relationships: RelationshipDTO[] = input.relationships.map((r) => ({ ...r }));
  const events: NewEventLogInput[] = [];

  const rng = createRng(`${world.seed}:${world.tick}`);
  const factionById = new Map<number, FactionDTO>(factions.map((f) => [f.id, f]));

  const collapseFaction = (faction: FactionDTO): void => {
    faction.status = "FALLEN";
    faction.gold = 0;
    faction.manpower = 0;
    faction.food = 0;
    faction.irrigationLevel = 0;
    faction.granaryLevel = 0;
    for (const rel of relationships) {
      if (rel.factionAId === faction.id || rel.factionBId === faction.id) {
        rel.state = "NEUTRAL";
        rel.opinion = 0;
      }
    }
  };

  runEconomyPhase(world, factions, relationships, events, rng, collapseFaction);
  runDiplomacyPhase(world, factionById, relationships, events, rng);
  runConflictPhase(world, factionById, relationships, events, rng, collapseFaction);

  return {
    snapshot: { world, factions, relationships },
    events,
  };
}

/** Convenience helper to execute multiple sequential ticks purely in memory. */
export function simulateTicks(input: WorldSnapshot, steps: number): TickResult {
  let current = input;
  const allEvents: NewEventLogInput[] = [];

  for (let i = 0; i < steps; i++) {
    const result = simulateTick(current);
    current = result.snapshot;
    allEvents.push(...result.events);
  }

  return {
    snapshot: current,
    events: allEvents,
  };
}

function runEconomyPhase(
  world: WorldDTO,
  factions: FactionDTO[],
  relationships: RelationshipDTO[],
  events: NewEventLogInput[],
  rng: SeededRng,
  collapseFaction: (faction: FactionDTO) => void
): void {
  const season = getSeasonForMonth(world.month);
  // Snapshot start-of-tick wars so famine collapses earlier in the loop
  // cannot switch a later opponent to peacetime upkeep in the same month.
  const factionsAtWar = new Set<number>();
  for (const rel of relationships) {
    if (rel.state === "WAR") {
      factionsAtWar.add(rel.factionAId);
      factionsAtWar.add(rel.factionBId);
    }
  }

  for (const faction of factions) {
    if (faction.status !== "ACTIVE") {
      continue;
    }

    // Weather roll influences regional agrarian output.
    const weatherRoll = rng.next();
    let weatherMult = rng.range(0.88, 1.14);
    if (weatherRoll < 0.035) {
      weatherMult = 0.55;
      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `A harsh drought struck ${faction.name}'s farmlands during ${season.name}, slashing harvests.`,
      });
    } else if (weatherRoll > 0.96) {
      weatherMult = 1.45;
      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `${faction.name} celebrated a bumper ${season.name} harvest across its heartlands.`,
      });
    }

    const { baseFood, perManpower } = getFoodProductionParams(faction.irrigationLevel);
    const expectedMonthlyProd =
      (baseFood + faction.manpower * perManpower) * ANNUAL_SEASON_MULTIPLIER;

    // Base agrarian floor prevents spiraling permanently from a bad month.
    const foodProduced = Math.round(
      (baseFood + faction.manpower * perManpower) * season.foodMultiplier * weatherMult
    );
    const foodConsumed = Math.ceil(faction.manpower * FOOD_CONSUMPTION_PER_MANPOWER);
    const preSpoilageFood = faction.food + foodProduced - foodConsumed;
    const spoilageThreshold = getFoodSpoilageThreshold(faction.granaryLevel);
    const spoilageRate = getFoodSpoilageRate(faction.granaryLevel);
    const spoilage =
      preSpoilageFood > spoilageThreshold
        ? Math.floor((preSpoilageFood - spoilageThreshold) * spoilageRate)
        : 0;
    const netFood = preSpoilageFood - spoilage;

    if (netFood <= 0) {
      faction.food = 0;
      const lossRate = 0.07 + rng.range(0, 0.04);
      const starvationLoss = Math.max(25, Math.ceil(faction.manpower * lossRate));
      faction.manpower = Math.max(0, faction.manpower - starvationLoss);
      faction.gold = Math.max(0, faction.gold - Math.round(starvationLoss * 0.35));

      if (faction.manpower === 0) {
        collapseFaction(faction);
        events.push({
          year: world.year,
          month: world.month,
          category: "COLLAPSE",
          summary: `${faction.name} collapsed into ruin after a devastating ${season.name} famine.`,
        });
        continue;
      }

      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `Famine swept ${faction.name} (${season.name}): ${starvationLoss} manpower lost to starvation.`,
      });
    } else {
      faction.food = netFood;

      // Grow only when reserves are deep and annualized output covers consumption.
      if (
        faction.food > foodConsumed * 3 &&
        expectedMonthlyProd >= foodConsumed * 1.02
      ) {
        const growthRate = faction.manpower >= MAX_SOFT_MANPOWER ? 0.002 : 0.015;
        const growth = Math.max(5, Math.round(faction.manpower * growthRate * rng.range(0.7, 1.3)));
        faction.manpower += growth;
      }
    }

    // Gold generation, military upkeep, and infrastructure maintenance.
    let windfall = 0;
    if (rng.next() < 0.03) {
      windfall = rng.int(65, 165);
      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `Trade caravans brought a prosperous boom (+${windfall} gold) to ${faction.name}.`,
      });
    }

    const taxIncome = Math.round(28 + faction.manpower * 0.052 * rng.range(0.85, 1.18)) + windfall;
    const isAtWar = factionsAtWar.has(faction.id);
    const militaryUpkeepRate = isAtWar ? 0.068 : 0.034;
    const militaryUpkeep = Math.ceil(faction.manpower * militaryUpkeepRate);
    const infraUpkeep =
      faction.irrigationLevel * IRRIGATION_UPKEEP_PER_LEVEL +
      faction.granaryLevel * GRANARY_UPKEEP_PER_LEVEL;
    const upkeep = militaryUpkeep + infraUpkeep;
    const nextGold = faction.gold + taxIncome - upkeep;

    if (nextGold < 0) {
      faction.gold = 0;
      const desertions = Math.min(faction.manpower - 1, Math.round(faction.manpower * 0.015));
      if (desertions > 0) {
        faction.manpower -= desertions;
        if (rng.next() < 0.25) {
          events.push({
            year: world.year,
            month: world.month,
            category: "ECONOMY",
            summary: `${faction.name}'s treasury ran dry; ${desertions} unpaid ${desertions === 1 ? "troop" : "troops"} deserted.`,
          });
        }
      }

      if (
        (faction.irrigationLevel > 0 || faction.granaryLevel > 0) &&
        rng.next() < 0.08
      ) {
        if (faction.granaryLevel >= faction.irrigationLevel && faction.granaryLevel > 0) {
          faction.granaryLevel -= 1;
          events.push({
            year: world.year,
            month: world.month,
            category: "ECONOMY",
            summary: `With an empty treasury, ${faction.name}'s granaries fell into disrepair (Lv ${faction.granaryLevel}).`,
          });
        } else {
          faction.irrigationLevel -= 1;
          events.push({
            year: world.year,
            month: world.month,
            category: "ECONOMY",
            summary: `With an empty treasury, ${faction.name}'s irrigation works fell into disrepair (Lv ${faction.irrigationLevel}).`,
          });
        }
      }
    } else {
      faction.gold = nextGold;
    }

    // Autonomous investment: diminishing returns + fiscal sustainability replace any hard cap.
    const { baseFood: currentBaseFood, perManpower: currentPerManpower } =
      getFoodProductionParams(faction.irrigationLevel);
    const currentSpoilageThreshold = getFoodSpoilageThreshold(
      faction.granaryLevel
    );
    const currentInfraUpkeep =
      faction.irrigationLevel * IRRIGATION_UPKEEP_PER_LEVEL +
      faction.granaryLevel * GRANARY_UPKEEP_PER_LEVEL;
    const currentUpkeep =
      Math.ceil(faction.manpower * militaryUpkeepRate) + currentInfraUpkeep;
    const currentFoodConsumed = Math.ceil(
      faction.manpower * FOOD_CONSUMPTION_PER_MANPOWER
    );
    const currentExpectedMonthlyProd =
      (currentBaseFood + faction.manpower * currentPerManpower) *
      ANNUAL_SEASON_MULTIPLIER;
    // Exclude rare trade windfalls (3%/mo) so permanent upkeep relies on recurring taxes.
    const expectedTaxIncome = 28 + faction.manpower * 0.052 * 1.015;
    const expectedMilitaryUpkeep = Math.ceil(faction.manpower * 0.034);
    const expectedPeaceSurplus =
      expectedTaxIncome - expectedMilitaryUpkeep - currentInfraUpkeep;

    const hasStructuralDeficit =
      currentExpectedMonthlyProd < currentFoodConsumed * 1.15;
    const emergencyIrrigation = faction.food === 0 && hasStructuralDeficit;
    const standardUpkeepReserve = currentUpkeep * 6;
    const irrigationUpkeepReserve = emergencyIrrigation
      ? currentUpkeep * 3
      : standardUpkeepReserve;
    const irrigationCost = getIrrigationUpgradeCost(faction.irrigationLevel);
    const granaryCost = getGranaryUpgradeCost(faction.granaryLevel);

    const acuteDeficit =
      faction.food < currentFoodConsumed * 2 ||
      currentExpectedMonthlyProd < currentFoodConsumed * 1.05;
    const wantsIrrigation =
      faction.food < currentFoodConsumed * 2.5 || hasStructuralDeficit;
    const significantSpoilage =
      spoilage > Math.max(5, Math.floor(currentFoodConsumed * 0.02));
    const wantsGranary =
      significantSpoilage ||
      (!acuteDeficit &&
        (faction.food >= currentSpoilageThreshold * 0.85 ||
          currentSpoilageThreshold < currentFoodConsumed * 4));
    
    const minIrrigationSurplus = emergencyIrrigation
      ? IRRIGATION_UPKEEP_PER_LEVEL
      : IRRIGATION_UPKEEP_PER_LEVEL + 5;
    const canAffordIrrigation =
      faction.gold >= irrigationCost + irrigationUpkeepReserve &&
      expectedPeaceSurplus >= minIrrigationSurplus;
    const canAffordGranary =
      faction.gold >= granaryCost + standardUpkeepReserve &&
      expectedPeaceSurplus >= GRANARY_UPKEEP_PER_LEVEL + 5;

    let upgrade: "IRRIGATION" | "GRANARY" | null = null;
    if (wantsIrrigation && canAffordIrrigation && wantsGranary && canAffordGranary) {
      if (acuteDeficit) {
        upgrade = "IRRIGATION";
      } else if (significantSpoilage || faction.granaryLevel < faction.irrigationLevel) {
        upgrade = "GRANARY";
      } else {
        upgrade = "IRRIGATION";
      }
    } else if (wantsIrrigation && canAffordIrrigation) {
      upgrade = "IRRIGATION";
    } else if (wantsGranary && canAffordGranary) {
      upgrade = "GRANARY";
    }

    if (upgrade === "IRRIGATION") {
      faction.gold -= irrigationCost;
      faction.irrigationLevel += 1;
      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `${faction.name} invested ${irrigationCost} gold to expand irrigation works (Lv ${faction.irrigationLevel}).`,
      });
    } else if (upgrade === "GRANARY") {
      faction.gold -= granaryCost;
      faction.granaryLevel += 1;
      const nextThreshold = getFoodSpoilageThreshold(faction.granaryLevel);
      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `${faction.name} invested ${granaryCost} gold to reinforce granaries (Lv ${faction.granaryLevel}, spoilage threshold ${nextThreshold}).`,
      });
    }
  }
}

function runDiplomacyPhase(
  world: WorldDTO,
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[],
  events: NewEventLogInput[],
  rng: SeededRng
): void {
  for (const rel of relationships) {
    const a = factionById.get(rel.factionAId);
    const b = factionById.get(rel.factionBId);

    if (!a || !b || a.status !== "ACTIVE" || b.status !== "ACTIVE") {
      rel.state = "NEUTRAL";
      continue;
    }

    const avgAgg = (a.aggression + b.aggression) / 2;
    let delta = 0;
    let diplomaticEventKind: "FRICTION" | "ACCORD" | "DISPUTE" | null = null;

    if (rel.state === "WAR") {
      delta = Math.round(rng.range(-5, -1));
    } else if (rel.state === "ALLIED") {
      delta = Math.round(rng.range(-1, 2) - (avgAgg > 0.56 ? 1 : 0));

      const envy =
        (a.food === 0 && b.food > 500) || (b.food === 0 && a.food > 500);
      if (envy) {
        delta -= 2;
      }

      if (rng.next() < 0.025) {
        const penalty = rng.int(10, 20);
        delta -= penalty;
        diplomaticEventKind = "DISPUTE";
      }
    } else {
      // Neutral baseline drift from aggression & resource envy.
      if (avgAgg > 0.56) {
        delta -= rng.int(0, 2);
      } else if (avgAgg < 0.42) {
        delta += rng.int(0, 2);
      }

      const envy =
        (a.food === 0 && b.food > 500) || (b.food === 0 && a.food > 500);
      if (envy) {
        delta -= 2;
      }

      // Gentle mean reversion at extremes so relationships remain dynamic over centuries.
      if (rel.opinion < -75) delta += 1;
      if (rel.opinion > 75) delta -= 1;

      const eventRoll = rng.next();
      if (eventRoll < 0.04) {
        const penalty = rng.int(7, 15);
        delta -= penalty;
        diplomaticEventKind = "FRICTION";
      } else if (eventRoll > 0.96) {
        const bonus = rng.int(7, 15);
        delta += bonus;
        diplomaticEventKind = "ACCORD";
      }
    }

    const prevOpinion = rel.opinion;
    rel.opinion = clamp(rel.opinion + delta, -100, 100);
    const actualDelta = rel.opinion - prevOpinion;

    if (diplomaticEventKind) {
      const deltaLabel =
        actualDelta === 0
          ? "opinion unchanged"
          : `${actualDelta > 0 ? `+${actualDelta}` : actualDelta} opinion`;

      if (diplomaticEventKind === "FRICTION") {
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `Border friction between ${a.name} and ${b.name} soured relations (${deltaLabel}).`,
        });
      } else if (diplomaticEventKind === "ACCORD") {
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `Envoys from ${a.name} and ${b.name} signed a merchant accord (${deltaLabel}).`,
        });
      } else {
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `A bitter dispute strained the alliance between ${a.name} and ${b.name} (${deltaLabel}).`,
        });
      }
    }

    // State transitions.
    if (rel.state === "NEUTRAL") {
      const warEligible = rel.opinion <= -35 || (avgAgg >= 0.72 && rel.opinion <= -20);
      const allyEligible = rel.opinion >= 50 && avgAgg <= 0.68;

      if (warEligible) {
        const hostility = Math.max(0, (-rel.opinion - 15) / 85);
        const desperationBonus = a.food === 0 || b.food === 0 ? 0.08 : 0;
        const warChance = clamp(0.04 + avgAgg * 0.14 * hostility + desperationBonus, 0, 0.32);

        if (rng.next() < warChance) {
          rel.state = "WAR";
          rel.opinion = clamp(rel.opinion - 12, -100, 100);
          const aScore = a.aggression + (a.food === 0 ? 0.2 : 0) + rng.range(0, 0.1);
          const bScore = b.aggression + (b.food === 0 ? 0.2 : 0) + rng.range(0, 0.1);
          const aggressor = aScore >= bScore ? a : b;
          const defender = aggressor.id === a.id ? b : a;
          events.push({
            year: world.year,
            month: world.month,
            category: "WAR",
            summary: `${aggressor.name} declared war on ${defender.name} (opinion ${rel.opinion})!`,
          });
        }
      } else if (allyEligible) {
        const allyChance = 0.08 + ((rel.opinion - 50) / 50) * 0.12;
        if (rng.next() < allyChance) {
          rel.state = "ALLIED";
          rel.opinion = clamp(rel.opinion + 10, -100, 100);
          events.push({
            year: world.year,
            month: world.month,
            category: "DIPLOMACY",
            summary: `${a.name} and ${b.name} forged a formal defensive alliance.`,
          });
        }
      }
    } else if (rel.state === "ALLIED") {
      if (rel.opinion < 25) {
        rel.state = "NEUTRAL";
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `The alliance between ${a.name} and ${b.name} dissolved amid rising distrust.`,
        });
      }
    } else if (rel.state === "WAR") {
      const exhaustedA = a.manpower < 300 || a.gold === 0;
      const exhaustedB = b.manpower < 300 || b.gold === 0;
      const basePeace = exhaustedA && exhaustedB ? 0.22 : exhaustedA || exhaustedB ? 0.1 : 0.025;
      const peaceChance = basePeace * (1.2 - avgAgg * 0.6);

      if (rng.next() < peaceChance) {
        rel.state = "NEUTRAL";
        rel.opinion = clamp(rel.opinion + 28, -100, 100);
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `${a.name} and ${b.name} signed a truce, ending their conflict.`,
        });
      }
    }
  }
}

function runConflictPhase(
  world: WorldDTO,
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[],
  events: NewEventLogInput[],
  rng: SeededRng,
  collapseFaction: (faction: FactionDTO) => void
): void {
  for (const rel of relationships) {
    if (rel.state !== "WAR") {
      continue;
    }

    const a = factionById.get(rel.factionAId);
    const b = factionById.get(rel.factionBId);

    // A faction may have already collapsed during an earlier clash this same tick.
    if (!a || !b || a.status !== "ACTIVE" || b.status !== "ACTIVE") {
      rel.state = "NEUTRAL";
      continue;
    }

    const moraleA = (a.gold === 0 ? 0.78 : 1.0) * (a.food === 0 ? 0.75 : 1.0);
    const moraleB = (b.gold === 0 ? 0.78 : 1.0) * (b.food === 0 ? 0.75 : 1.0);
    const powerA = a.manpower * moraleA * rng.range(0.75, 1.25);
    const powerB = b.manpower * moraleB * rng.range(0.75, 1.25);

    const aWon = powerA >= powerB;
    const winner = aWon ? a : b;
    const loser = aWon ? b : a;
    const winnerPower = aWon ? powerA : powerB;
    const loserPower = aWon ? powerB : powerA;

    const dominance = clamp(winnerPower / Math.max(1, loserPower), 1, 2.0);
    const rawLoserLoss = Math.max(
      28,
      Math.round(loser.manpower * clamp(0.065 * dominance, 0.06, 0.18) * rng.range(0.85, 1.2))
    );
    const rawWinnerLoss = Math.max(
      12,
      Math.round(winner.manpower * clamp(0.055 / dominance, 0.025, 0.08) * rng.range(0.85, 1.2))
    );

    const nextLoserManpower = loser.manpower - rawLoserLoss;
    const nextWinnerManpower = winner.manpower - rawWinnerLoss;

    const actualLoserLoss =
      nextLoserManpower < COLLAPSE_MANPOWER_THRESHOLD ? loser.manpower : rawLoserLoss;
    const actualWinnerLoss =
      nextWinnerManpower < COLLAPSE_MANPOWER_THRESHOLD ? winner.manpower : rawWinnerLoss;

    loser.manpower = Math.max(0, loser.manpower - actualLoserLoss);
    winner.manpower = Math.max(0, winner.manpower - actualWinnerLoss);

    // Campaign gold burn on both sides.
    winner.gold = Math.max(0, winner.gold - Math.round(actualWinnerLoss * 0.18));
    loser.gold = Math.max(0, loser.gold - Math.round(actualLoserLoss * 0.22));

    const winnerAlive = winner.manpower > 0;
    const loserAlive = loser.manpower > 0;

    if (!loserAlive && winnerAlive) {
      const spoilsGold = loser.gold;
      const spoilsFood = loser.food;
      winner.gold += spoilsGold;
      winner.food += spoilsFood;
      collapseFaction(loser);

      events.push({
        year: world.year,
        month: world.month,
        category: "COLLAPSE",
        summary: `${loser.name} fell to ${winner.name} in decisive battle; spoils seized: ${spoilsGold} gold, ${spoilsFood} food.`,
      });
    } else if (!winnerAlive && loserAlive) {
      const spoilsGold = winner.gold;
      const spoilsFood = winner.food;
      loser.gold += spoilsGold;
      loser.food += spoilsFood;
      collapseFaction(winner);

      events.push({
        year: world.year,
        month: world.month,
        category: "COLLAPSE",
        summary: `${winner.name} collapsed from catastrophic losses despite winning the field against ${loser.name}; ${loser.name} survived and seized ${spoilsGold} gold, ${spoilsFood} food.`,
      });
    } else if (!winnerAlive && !loserAlive) {
      collapseFaction(winner);
      collapseFaction(loser);

      events.push({
        year: world.year,
        month: world.month,
        category: "COLLAPSE",
        summary: `Mutual annihilation: both ${winner.name} and ${loser.name} were wiped out in battle.`,
      });
    } else {
      const lootGold = Math.round(loser.gold * rng.range(0.1, 0.24));
      const lootFood = Math.round(loser.food * rng.range(0.08, 0.18));
      loser.gold = Math.max(0, loser.gold - lootGold);
      loser.food = Math.max(0, loser.food - lootFood);
      winner.gold += lootGold;
      winner.food += lootFood;

      events.push({
        year: world.year,
        month: world.month,
        category: "WAR",
        summary: `${winner.name} bested ${loser.name} (losses: ${actualWinnerLoss} vs ${actualLoserLoss}), looting ${lootGold} gold and ${lootFood} food.`,
      });
    }
  }
}