import { createRng, SeededRng } from "./prng";
import {
  ALLY_FOOD_AID_MIN_RESERVE_FLOOR,
  ALLY_FOOD_AID_MIN_RESERVE_MULT,
  ANNUAL_SEASON_MULTIPLIER,
  clamp,
  FactionDTO,
  FOOD_CONSUMPTION_PER_MANPOWER,
  getAllyCoordinationMultiplier,
  getAllyTradeIncome,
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
  RelationshipState,
  TickResult,
  WorldDTO,
  WorldSnapshot,
} from "./types";

const MAX_SOFT_MANPOWER = 3500;
const COLLAPSE_MANPOWER_THRESHOLD = 35;

interface EconomyFoodPlan {
  faction: FactionDTO;
  foodConsumed: number;
  expectedMonthlyProd: number;
  spoilage: number;
  preReliefNetFood: number;
  netFood: number;
}

function makePairKey(idA: number, idB: number): string {
  return idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
}

function shiftOpinionIntoRegime(
  opinion: number,
  penalty: number,
  anchor: number,
  slopeAboveAnchor: number
): number {
  const shifted =
    opinion <= anchor
      ? opinion - penalty
      : anchor - penalty + Math.round((opinion - anchor) * slopeAboveAnchor);
  return clamp(shifted, -100, 100);
}

function addAdjacency(map: Map<number, number[]>, fromId: number, toId: number): void {
  const existing = map.get(fromId);
  if (existing) {
    if (!existing.includes(toId)) {
      existing.push(toId);
    }
  } else {
    map.set(fromId, [toId]);
  }
}

function addSetMember(map: Map<number, Set<number>>, key: number, value: number): void {
  const existing = map.get(key);
  if (existing) {
    existing.add(value);
  } else {
    map.set(key, new Set([value]));
  }
}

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
  const relByPair = new Map<string, RelationshipDTO>(
    relationships.map((r) => [makePairKey(r.factionAId, r.factionBId), r])
  );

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

  runEconomyPhase(
    world,
    factions,
    factionById,
    relationships,
    relByPair,
    events,
    rng,
    collapseFaction
  );
  runDiplomacyPhase(world, factionById, relationships, relByPair, events, rng);
  runConflictPhase(world, factionById, relationships, relByPair, events, rng, collapseFaction);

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
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[],
  relByPair: Map<string, RelationshipDTO>,
  events: NewEventLogInput[],
  rng: SeededRng,
  collapseFaction: (faction: FactionDTO) => void
): void {
  const season = getSeasonForMonth(world.month);
  // Snapshot start-of-tick wars and alliances so famine collapses earlier in the
  // loop cannot alter upkeep or trade for other factions in the same month.
  const factionsAtWar = new Set<number>();
  const activeAllies = new Map<number, number[]>();

  for (const rel of relationships) {
    const a = factionById.get(rel.factionAId);
    const b = factionById.get(rel.factionBId);
    if (!a || !b || a.status !== "ACTIVE" || b.status !== "ACTIVE") {
      continue;
    }
    if (rel.state === "WAR") {
      factionsAtWar.add(rel.factionAId);
      factionsAtWar.add(rel.factionBId);
    } else if (rel.state === "ALLIED") {
      addAdjacency(activeAllies, a.id, b.id);
      addAdjacency(activeAllies, b.id, a.id);
    }
  }
  for (const allyIds of activeAllies.values()) {
    allyIds.sort((a, b) => a - b);
  }

  // Pass 1: Compute weather, harvests, consumption, and spoilage before relief.
  const foodPlans: EconomyFoodPlan[] = [];
  const foodPlanById = new Map<number, EconomyFoodPlan>();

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

    const plan: EconomyFoodPlan = {
      faction,
      foodConsumed,
      expectedMonthlyProd,
      spoilage,
      preReliefNetFood: netFood,
      netFood,
    };
    foodPlans.push(plan);
    foodPlanById.set(faction.id, plan);
  }

  // Compute mutual trade income from healthy (non-starving) allied pairs before relief
  // so recipients of emergency food aid do not simultaneously collect a trade bonus.
  const allyTradeIncomeById = new Map<number, number>();
  for (const plan of foodPlans) {
    if (plan.preReliefNetFood <= 0) {
      continue;
    }
    const allyIds = activeAllies.get(plan.faction.id);
    if (!allyIds) {
      continue;
    }
    let healthyAllies = 0;
    for (const allyId of allyIds) {
      const allyPlan = foodPlanById.get(allyId);
      if (allyPlan && allyPlan.preReliefNetFood > 0) {
        healthyAllies += 1;
      }
    }
    if (healthyAllies > 0) {
      allyTradeIncomeById.set(plan.faction.id, getAllyTradeIncome(healthyAllies));
    }
  }

  // Pass 2: Emergency allied food relief (strictly conserving, all-or-nothing famine prevention).
  const starvingPlans = foodPlans
    .filter((plan) => plan.netFood <= 0)
    .sort((a, b) => a.faction.id - b.faction.id);

  for (const recipientPlan of starvingPlans) {
    const recipient = recipientPlan.faction;
    const allyIds = activeAllies.get(recipient.id);
    if (!allyIds) {
      continue;
    }

    const minNeededToPreventFamine = -recipientPlan.netFood + 1;
    const targetRelief =
      -recipientPlan.netFood + Math.max(1, Math.ceil(recipientPlan.foodConsumed * 0.5));

    const eligibleDonors: Array<{
      donorPlan: EconomyFoodPlan;
      rel: RelationshipDTO;
      cap: number;
    }> = [];

    for (const allyId of allyIds) {
      const donorPlan = foodPlanById.get(allyId);
      const rel = relByPair.get(makePairKey(recipient.id, allyId));
      if (!donorPlan || !rel || rel.state !== "ALLIED") {
        continue;
      }
      const donorSafeFloor = Math.max(
        ALLY_FOOD_AID_MIN_RESERVE_FLOOR,
        donorPlan.foodConsumed * ALLY_FOOD_AID_MIN_RESERVE_MULT
      );
      const donorSurplus = Math.floor(donorPlan.netFood - donorSafeFloor);
      if (donorSurplus > 0) {
        eligibleDonors.push({ donorPlan, rel, cap: donorSurplus });
      }
    }

    eligibleDonors.sort(
      (a, b) => b.cap - a.cap || a.donorPlan.faction.id - b.donorPlan.faction.id
    );

    const totalAvailable = eligibleDonors.reduce((sum, donor) => sum + donor.cap, 0);
    // Avoid transferring grain that still cannot lift the ally out of famine.
    if (totalAvailable < minNeededToPreventFamine) {
      continue;
    }

    let remaining = Math.min(targetRelief, totalAvailable);
    for (const { donorPlan, rel, cap } of eligibleDonors) {
      if (remaining <= 0) {
        break;
      }
      const sent = Math.min(cap, remaining);
      donorPlan.netFood -= sent;
      recipientPlan.netFood += sent;
      remaining -= sent;

      const opinionGain = sent >= 20 ? 2 : 1;
      rel.opinion = clamp(rel.opinion + opinionGain, -100, 100);
      events.push({
        year: world.year,
        month: world.month,
        category: "ECONOMY",
        summary: `${donorPlan.faction.name} sent ${sent} food in emergency relief to ally ${recipient.name}.`,
      });
    }
  }

  // Pass 3: Resolve famine/collapse, growth, treasury, upkeep, and autonomous investments.
  for (const plan of foodPlans) {
    const { faction, foodConsumed, expectedMonthlyProd, spoilage } = plan;

    if (plan.netFood <= 0) {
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
      faction.food = plan.netFood;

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

    // Gold generation, allied trade, military upkeep, and infrastructure maintenance.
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

    const tradeBonus = allyTradeIncomeById.get(faction.id) ?? 0;
    const taxIncome =
      Math.round(28 + faction.manpower * 0.052 * rng.range(0.85, 1.18)) +
      windfall +
      tradeBonus;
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
    // Exclude rare trade windfalls and temporary alliance trade so permanent upkeep relies on core taxes.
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

function getPotentialDefenderManpower(
  defenderId: number,
  aggressorId: number,
  factionById: Map<number, FactionDTO>,
  settledAllies: Map<number, number[]>,
  settledWarEnemies: Map<number, Set<number>>,
  trucesThisTick: Set<string>,
  settledRels: Map<string, { state: RelationshipState; opinion: number }>
): number {
  const allyIds = settledAllies.get(defenderId);
  if (!allyIds) {
    return 0;
  }

  const aggressorEnemies = settledWarEnemies.get(aggressorId);
  let total = 0;

  for (const allyId of allyIds) {
    if (allyId === aggressorId || allyId === defenderId) {
      continue;
    }
    const ally = factionById.get(allyId);
    if (!ally || ally.status !== "ACTIVE") {
      continue;
    }
    if (aggressorEnemies?.has(allyId)) {
      continue;
    }
    if (trucesThisTick.has(makePairKey(aggressorId, allyId))) {
      continue;
    }
    const relDefAlly = settledRels.get(makePairKey(defenderId, allyId));
    const relAggAlly = settledRels.get(makePairKey(aggressorId, allyId));
    if (!relDefAlly || relDefAlly.state !== "ALLIED") {
      continue;
    }
    if (relAggAlly?.state === "WAR") {
      continue;
    }
    if (relAggAlly?.state === "ALLIED") {
      const allyExhausted =
        ally.manpower < 180 || (ally.food === 0 && ally.gold === 0);
      if (allyExhausted || relDefAlly.opinion < relAggAlly.opinion) {
        continue;
      }
    }
    total += ally.manpower;
  }

  return total;
}

function countActiveWars(
  factionId: number,
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[]
): number {
  let wars = 0;
  for (const rel of relationships) {
    if (rel.state !== "WAR") {
      continue;
    }
    if (rel.factionAId === factionId || rel.factionBId === factionId) {
      const otherId = rel.factionAId === factionId ? rel.factionBId : rel.factionAId;
      const other = factionById.get(otherId);
      if (other && other.status === "ACTIVE") {
        wars += 1;
      }
    }
  }
  return wars;
}

function runDiplomacyPhase(
  world: WorldDTO,
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[],
  relByPair: Map<string, RelationshipDTO>,
  events: NewEventLogInput[],
  rng: SeededRng
): void {
  const warEnemiesStartOfTick = new Map<number, Set<number>>();

  for (const rel of relationships) {
    const a = factionById.get(rel.factionAId);
    const b = factionById.get(rel.factionBId);
    if (!a || !b || a.status !== "ACTIVE" || b.status !== "ACTIVE") {
      continue;
    }
    if (rel.state === "WAR") {
      addSetMember(warEnemiesStartOfTick, a.id, b.id);
      addSetMember(warEnemiesStartOfTick, b.id, a.id);
    }
  }

  const warCandidates: Array<{
    rel: RelationshipDTO;
    a: FactionDTO;
    b: FactionDTO;
    avgAgg: number;
  }> = [];
  const trucesThisTick = new Set<string>();

  // Pass 1: Opinion drift, alliance formation/dissolution, and truces settle first
  // so war-declaration deterrence sees an order-independent diplomatic graph.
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

      // Fighting a common active enemy strengthens allied cohesion.
      const aEnemies = warEnemiesStartOfTick.get(a.id);
      const bEnemies = warEnemiesStartOfTick.get(b.id);
      if (aEnemies && bEnemies) {
        for (const enemyId of aEnemies) {
          if (bEnemies.has(enemyId)) {
            delta += 1;
            break;
          }
        }
      }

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

    if (rel.state === "NEUTRAL") {
      const warEligible = rel.opinion <= -35 || (avgAgg >= 0.72 && rel.opinion <= -20);
      const allyEligible = rel.opinion >= 50 && avgAgg <= 0.68;

      if (warEligible) {
        warCandidates.push({ rel, a, b, avgAgg });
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
        trucesThisTick.add(makePairKey(rel.factionAId, rel.factionBId));
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `${a.name} and ${b.name} signed a truce, ending their conflict.`,
        });
      }
    }
  }

  // Pass 2: Snapshot settled diplomatic state before evaluating war declarations.
  const settledAllies = new Map<number, number[]>();
  const settledWarEnemies = new Map<number, Set<number>>();
  const settledRels = new Map<string, { state: RelationshipState; opinion: number }>();

  for (const rel of relationships) {
    const a = factionById.get(rel.factionAId);
    const b = factionById.get(rel.factionBId);
    if (!a || !b || a.status !== "ACTIVE" || b.status !== "ACTIVE") {
      continue;
    }
    settledRels.set(makePairKey(a.id, b.id), {
      state: rel.state,
      opinion: rel.opinion,
    });
    if (rel.state === "ALLIED") {
      addAdjacency(settledAllies, a.id, b.id);
      addAdjacency(settledAllies, b.id, a.id);
    } else if (rel.state === "WAR") {
      addSetMember(settledWarEnemies, a.id, b.id);
      addSetMember(settledWarEnemies, b.id, a.id);
    }
  }

  const newWars: Array<{
    aggressor: FactionDTO;
    defender: FactionDTO;
    rel: RelationshipDTO;
  }> = [];

  for (const { rel, a, b, avgAgg } of warCandidates) {
    const hostility = Math.max(0, (-rel.opinion - 15) / 85);
    const desperationBonus = a.food === 0 || b.food === 0 ? 0.08 : 0;
    const aScore = a.aggression + (a.food === 0 ? 0.2 : 0) + rng.range(0, 0.1);
    const bScore = b.aggression + (b.food === 0 ? 0.2 : 0) + rng.range(0, 0.1);
    const aggressor = aScore >= bScore ? a : b;
    const defender = aggressor.id === a.id ? b : a;

    const defenderAlliesManpower = getPotentialDefenderManpower(
      defender.id,
      aggressor.id,
      factionById,
      settledAllies,
      settledWarEnemies,
      trucesThisTick,
      settledRels
    );
    const deterrenceRatio = defenderAlliesManpower / Math.max(1, aggressor.manpower);
    const deterrenceMult =
      defenderAlliesManpower > 0 ? 1 / (1 + deterrenceRatio * 0.35) : 1;

    const warChance = clamp(
      (0.04 + avgAgg * 0.14 * hostility + desperationBonus) * deterrenceMult,
      0,
      0.32
    );

    if (rng.next() < warChance) {
      rel.state = "WAR";
      rel.opinion = clamp(rel.opinion - 12, -100, 100);
      newWars.push({ aggressor, defender, rel });
      events.push({
        year: world.year,
        month: world.month,
        category: "WAR",
        summary: `${aggressor.name} declared war on ${defender.name} (opinion ${rel.opinion})!`,
      });
    }
  }

  // Pass 3: Post-loop defensive call to arms (does not chain-call allies of allies).
  const sortedNewWars = [...newWars].sort(
    (w1, w2) => w1.defender.id - w2.defender.id || w1.aggressor.id - w2.aggressor.id
  );
  const newAggressorIds = new Set(sortedNewWars.map((w) => w.aggressor.id));

  // Sub-pass 3A: Resolve conflicted alliances first against frozen pre-call opinions
  // so an ally breaking with a same-tick aggressor cannot also defend that aggressor in 3B.
  const preConflictedOpinion = new Map<string, number>();
  for (const rel of relationships) {
    preConflictedOpinion.set(makePairKey(rel.factionAId, rel.factionBId), rel.opinion);
  }

  interface ConflictedCall {
    aggressor: FactionDTO;
    defender: FactionDTO;
    ally: FactionDTO;
    relDefAlly: RelationshipDTO;
    relAggAlly: RelationshipDTO;
    preDefOpinion: number;
    preAggOpinion: number;
  }

  const conflictedCalls: ConflictedCall[] = [];

  for (const { aggressor, defender, rel: relAggDef } of sortedNewWars) {
    if (
      aggressor.status !== "ACTIVE" ||
      defender.status !== "ACTIVE" ||
      relAggDef.state !== "WAR"
    ) {
      continue;
    }

    for (const rel of relationships) {
      if (rel.state !== "ALLIED") {
        continue;
      }
      let allyId: number | null = null;
      if (rel.factionAId === defender.id) {
        allyId = rel.factionBId;
      } else if (rel.factionBId === defender.id) {
        allyId = rel.factionAId;
      }
      if (allyId === null || allyId === aggressor.id || allyId === defender.id) {
        continue;
      }
      const ally = factionById.get(allyId);
      if (!ally || ally.status !== "ACTIVE") {
        continue;
      }
      const relDefAlly = relByPair.get(makePairKey(defender.id, allyId));
      const relAggAlly = relByPair.get(makePairKey(aggressor.id, allyId));
      if (
        !relDefAlly ||
        relDefAlly.state !== "ALLIED" ||
        !relAggAlly ||
        relAggAlly.state !== "ALLIED"
      ) {
        continue;
      }

      conflictedCalls.push({
        aggressor,
        defender,
        ally,
        relDefAlly,
        relAggAlly,
        preDefOpinion:
          preConflictedOpinion.get(makePairKey(defender.id, allyId)) ??
          relDefAlly.opinion,
        preAggOpinion:
          preConflictedOpinion.get(makePairKey(aggressor.id, allyId)) ??
          relAggAlly.opinion,
      });
    }
  }

  conflictedCalls.sort(
    (c1, c2) =>
      Math.max(c2.preDefOpinion, c2.preAggOpinion) -
        Math.max(c1.preDefOpinion, c1.preAggOpinion) ||
      c2.preDefOpinion - c1.preDefOpinion ||
      (newAggressorIds.has(c1.defender.id) ? 1 : 0) -
        (newAggressorIds.has(c2.defender.id) ? 1 : 0) ||
      c1.defender.id - c2.defender.id ||
      c1.aggressor.id - c2.aggressor.id ||
      c1.ally.id - c2.ally.id
  );

  for (const {
    aggressor,
    defender,
    ally,
    relDefAlly,
    relAggAlly,
    preDefOpinion,
    preAggOpinion,
  } of conflictedCalls) {
    if (relDefAlly.state !== "ALLIED" || relAggAlly.state !== "ALLIED") {
      continue;
    }

    const allyExhausted =
      ally.manpower < 180 || (ally.food === 0 && ally.gold === 0);
    const sidesWithDefender = !allyExhausted && preDefOpinion >= preAggOpinion;

    if (sidesWithDefender) {
      relAggAlly.state = "WAR";
      relAggAlly.opinion = shiftOpinionIntoRegime(relAggAlly.opinion, 30, 0, 0.25);
      relDefAlly.opinion = clamp(relDefAlly.opinion + 12, -100, 100);
      events.push({
        year: world.year,
        month: world.month,
        category: "WAR",
        summary: `${ally.name} broke its alliance with ${aggressor.name} to defend ${defender.name} against the aggression (opinion ${relAggAlly.opinion})!`,
      });
    } else {
      relDefAlly.state = "NEUTRAL";
      relDefAlly.opinion = shiftOpinionIntoRegime(relDefAlly.opinion, 25, 25, 0.25);
      relAggAlly.opinion = clamp(relAggAlly.opinion - 10, -100, 100);
      events.push({
        year: world.year,
        month: world.month,
        category: "DIPLOMACY",
        summary: `Caught between two allies, ${ally.name} refused to defend ${defender.name} against ${aggressor.name}, ending their alliance (opinion ${relDefAlly.opinion}).`,
      });
      if (relAggAlly.opinion < 25) {
        relAggAlly.state = "NEUTRAL";
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `The alliance between ${ally.name} and ${aggressor.name} dissolved amid rising distrust.`,
        });
      }
    }
  }

  // Sub-pass 3B: Evaluate remaining defensive calls against a frozen post-3A snapshot,
  // then commit refusals before war entries.
  const pre3BOpinion = new Map<string, number>();
  const pre3BActiveWars = new Map<number, number>();
  for (const rel of relationships) {
    pre3BOpinion.set(makePairKey(rel.factionAId, rel.factionBId), rel.opinion);
  }
  for (const faction of factionById.values()) {
    if (faction.status === "ACTIVE") {
      pre3BActiveWars.set(
        faction.id,
        countActiveWars(faction.id, factionById, relationships)
      );
    }
  }

  interface CallDecision {
    aggressor: FactionDTO;
    defender: FactionDTO;
    ally: FactionDTO;
    relDefAlly: RelationshipDTO;
    relAggAlly: RelationshipDTO;
    honored: boolean;
  }

  const callDecisions: CallDecision[] = [];
  const alliesEnteringWarAgainst = new Set<string>();

  for (const { aggressor, defender, rel: relAggDef } of sortedNewWars) {
    if (
      aggressor.status !== "ACTIVE" ||
      defender.status !== "ACTIVE" ||
      relAggDef.state !== "WAR"
    ) {
      continue;
    }

    const allyIds: number[] = [];
    for (const rel of relationships) {
      if (rel.state !== "ALLIED") {
        continue;
      }
      if (rel.factionAId === defender.id) {
        allyIds.push(rel.factionBId);
      } else if (rel.factionBId === defender.id) {
        allyIds.push(rel.factionAId);
      }
    }
    allyIds.sort((a, b) => a - b);

    for (const allyId of allyIds) {
      if (allyId === aggressor.id || allyId === defender.id) {
        continue;
      }
      const ally = factionById.get(allyId);
      if (!ally || ally.status !== "ACTIVE") {
        continue;
      }

      const relDefAlly = relByPair.get(makePairKey(defender.id, allyId));
      const relAggAlly = relByPair.get(makePairKey(aggressor.id, allyId));
      if (!relDefAlly || relDefAlly.state !== "ALLIED" || !relAggAlly) {
        continue;
      }
      if (relAggAlly.state !== "NEUTRAL") {
        continue;
      }

      if (trucesThisTick.has(makePairKey(aggressor.id, ally.id))) {
        events.push({
          year: world.year,
          month: world.month,
          category: "DIPLOMACY",
          summary: `${ally.name} abstained from ${defender.name}'s defense against ${aggressor.name} due to its freshly signed truce.`,
        });
        continue;
      }

      const defOp =
        pre3BOpinion.get(makePairKey(defender.id, allyId)) ?? relDefAlly.opinion;
      const aggOp =
        pre3BOpinion.get(makePairKey(aggressor.id, allyId)) ?? relAggAlly.opinion;
      const allyActiveWars = pre3BActiveWars.get(ally.id) ?? 0;
      const allyExhausted =
        ally.manpower < 180 || (ally.food === 0 && ally.gold === 0);

      let honorChance = allyExhausted ? 0.25 : 0.78;
      if (!allyExhausted) {
        honorChance += (defOp - 25) / 150;
        if (aggOp > 25) {
          honorChance -= ((aggOp - 25) / 75) * 0.25;
        }
        if (ally.manpower < 300 || ally.food === 0 || ally.gold === 0) {
          honorChance -= 0.18;
        }
        honorChance -= Math.min(0.3, allyActiveWars * 0.15);
      }
      honorChance = clamp(honorChance, 0.15, 0.95);

      const honored = rng.next() < honorChance;
      if (honored) {
        alliesEnteringWarAgainst.add(`${ally.id}:${aggressor.id}`);
      }
      callDecisions.push({
        aggressor,
        defender,
        ally,
        relDefAlly,
        relAggAlly,
        honored,
      });
    }
  }

  for (const decision of callDecisions) {
    if (decision.honored) {
      continue;
    }
    const { aggressor, defender, ally, relDefAlly } = decision;
    if (alliesEnteringWarAgainst.has(`${ally.id}:${aggressor.id}`)) {
      continue;
    }
    if (relDefAlly.state !== "ALLIED") {
      continue;
    }
    relDefAlly.state = "NEUTRAL";
    relDefAlly.opinion = shiftOpinionIntoRegime(relDefAlly.opinion, 30, 25, 0.25);
    events.push({
      year: world.year,
      month: world.month,
      category: "DIPLOMACY",
      summary: `${ally.name} refused ${defender.name}'s call to arms against ${aggressor.name}, shattering their alliance (opinion ${relDefAlly.opinion}).`,
    });
  }

  for (const decision of callDecisions) {
    if (!decision.honored) {
      continue;
    }
    const { aggressor, defender, ally, relDefAlly, relAggAlly } = decision;
    if (relDefAlly.state !== "ALLIED" || relAggAlly.state !== "NEUTRAL") {
      continue;
    }
    relAggAlly.state = "WAR";
    relAggAlly.opinion = shiftOpinionIntoRegime(relAggAlly.opinion, 15, 0, 0.13);
    relDefAlly.opinion = clamp(relDefAlly.opinion + 10, -100, 100);
    events.push({
      year: world.year,
      month: world.month,
      category: "WAR",
      summary: `${ally.name} honored its defensive alliance with ${defender.name} and declared war on ${aggressor.name} (opinion ${relAggAlly.opinion})!`,
    });
  }
}

function countCoBelligerentAllies(
  factionId: number,
  enemyId: number,
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[],
  relByPair: Map<string, RelationshipDTO>
): number {
  const counted = new Set<number>();

  for (const rel of relationships) {
    if (rel.state !== "ALLIED") {
      continue;
    }
    let allyId: number | null = null;
    if (rel.factionAId === factionId) {
      allyId = rel.factionBId;
    } else if (rel.factionBId === factionId) {
      allyId = rel.factionAId;
    }
    if (
      allyId === null ||
      allyId === enemyId ||
      allyId === factionId ||
      counted.has(allyId)
    ) {
      continue;
    }
    const ally = factionById.get(allyId);
    if (!ally || ally.status !== "ACTIVE") {
      continue;
    }
    const relWithEnemy = relByPair.get(makePairKey(allyId, enemyId));
    if (relWithEnemy?.state === "WAR") {
      counted.add(allyId);
    }
  }

  return counted.size;
}

function runConflictPhase(
  world: WorldDTO,
  factionById: Map<number, FactionDTO>,
  relationships: RelationshipDTO[],
  relByPair: Map<string, RelationshipDTO>,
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
    const alliesA = countCoBelligerentAllies(a.id, b.id, factionById, relationships, relByPair);
    const alliesB = countCoBelligerentAllies(b.id, a.id, factionById, relationships, relByPair);
    const coordA = getAllyCoordinationMultiplier(alliesA);
    const coordB = getAllyCoordinationMultiplier(alliesB);
    const powerA = a.manpower * moraleA * coordA * rng.range(0.75, 1.25);
    const powerB = b.manpower * moraleB * coordB * rng.range(0.75, 1.25);

    const aWon = powerA >= powerB;
    const winner = aWon ? a : b;
    const loser = aWon ? b : a;
    const winnerPower = aWon ? powerA : powerB;
    const loserPower = aWon ? powerB : powerA;
    const winnerAllies = aWon ? alliesA : alliesB;
    const alliedNote =
      winnerAllies > 0
        ? ` with support from ${winnerAllies} ${winnerAllies === 1 ? "ally" : "allies"}`
        : "";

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
        summary: `${loser.name} fell to ${winner.name}${alliedNote} in decisive battle; spoils seized: ${spoilsGold} gold, ${spoilsFood} food.`,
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
        summary: `${winner.name} collapsed from catastrophic losses despite winning the field${alliedNote} against ${loser.name}; ${loser.name} survived and seized ${spoilsGold} gold, ${spoilsFood} food.`,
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
        summary: `${winner.name} bested ${loser.name}${alliedNote} (losses: ${actualWinnerLoss} vs ${actualLoserLoss}), looting ${lootGold} gold and ${lootFood} food.`,
      });
    }
  }
}