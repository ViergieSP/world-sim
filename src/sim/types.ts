export type FactionStatus = "ACTIVE" | "FALLEN";
export type RelationshipState = "NEUTRAL" | "ALLIED" | "WAR";
export type EventCategory = "ECONOMY" | "DIPLOMACY" | "WAR" | "COLLAPSE";

export const EVENT_CATEGORIES: readonly EventCategory[] = [
  "ECONOMY",
  "DIPLOMACY",
  "WAR",
  "COLLAPSE",
] as const;

export const SEASON_NAMES = ["Winter", "Spring", "Summer", "Autumn"] as const;
export type SeasonName = (typeof SEASON_NAMES)[number];

export interface WorldDTO {
  id: number;
  tick: number;
  year: number;
  month: number;
  seed: string;
}

export interface FactionDTO {
  id: number;
  name: string;
  gold: number;
  manpower: number;
  food: number;
  aggression: number;
  status: FactionStatus;
  irrigationLevel: number;
  granaryLevel: number;
}

export interface RelationshipDTO {
  id: number;
  factionAId: number;
  factionBId: number;
  opinion: number;
  state: RelationshipState;
}

export interface EventLogDTO {
  id: number;
  year: number;
  month: number;
  category: EventCategory;
  summary: string;
  createdAt: string;
}

export interface NewEventLogInput {
  year: number;
  month: number;
  category: EventCategory;
  summary: string;
}

export interface WorldSnapshot {
  world: WorldDTO;
  factions: FactionDTO[];
  relationships: RelationshipDTO[];
}

export interface TickResult {
  snapshot: WorldSnapshot;
  events: NewEventLogInput[];
}

export interface GeneratedFactionInput {
  name: string;
  gold: number;
  manpower: number;
  food: number;
  aggression: number;
  status: FactionStatus;
  irrigationLevel: number;
  granaryLevel: number;
}

export interface GeneratedRelationshipInput {
  indexA: number;
  indexB: number;
  opinion: number;
  state: RelationshipState;
}

export interface GeneratedWorldData {
  seed: string;
  factions: GeneratedFactionInput[];
  relationships: GeneratedRelationshipInput[];
  initialEvent: NewEventLogInput;
}

export interface SimStateResponse {
  world: WorldDTO;
  factions: FactionDTO[];
  relationships: RelationshipDTO[];
  eventLogs: EventLogDTO[];
}

export interface SeasonProfile {
  name: SeasonName;
  foodMultiplier: number;
}

export function getSeasonForMonth(month: number): SeasonProfile {
  if (month >= 3 && month <= 5) {
    return { name: "Spring", foodMultiplier: 1.12 };
  }
  if (month >= 6 && month <= 8) {
    return { name: "Summer", foodMultiplier: 1.05 };
  }
  if (month >= 9 && month <= 11) {
    return { name: "Autumn", foodMultiplier: 1.38 };
  }
  return { name: "Winter", foodMultiplier: 0.52 };
}

export function isEventCategory(value: string): value is EventCategory {
  return EVENT_CATEGORIES.includes(value as EventCategory);
}

export function toFactionStatus(value: string): FactionStatus {
  return value === "FALLEN" ? "FALLEN" : "ACTIVE";
}

export function toRelationshipState(value: string): RelationshipState {
  if (value === "WAR" || value === "ALLIED") {
    return value;
  }
  return "NEUTRAL";
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export const FOOD_CONSUMPTION_PER_MANPOWER = 0.12;
export const FOOD_SPOILAGE_THRESHOLD = 600;
export const FOOD_SPOILAGE_RATE = 0.035;
export const IRRIGATION_UPKEEP_PER_LEVEL = 6;
export const GRANARY_UPKEEP_PER_LEVEL = 3;
// Mean of Spring (1.12), Summer (1.05), Autumn (1.38), Winter (0.52).
export const ANNUAL_SEASON_MULTIPLIER = 1.0175;

const IRRIGATION_EFF_HEADROOM = 0.028; // perManpower asymptote: 0.072 + 0.028 = 0.100
const IRRIGATION_EFF_HALF_LIFE = 8;
const MIN_SPOILAGE_RATE = 0.008;

export function getFoodProductionParams(irrigationLevel: number): {
  baseFood: number;
  perManpower: number;
} {
  const lv = Math.max(0, irrigationLevel);
  return {
    baseFood: 68 + 28 * Math.log1p(lv),
    perManpower: 0.072 + IRRIGATION_EFF_HEADROOM * (lv / (lv + IRRIGATION_EFF_HALF_LIFE)),
  };
}

export function getFoodSpoilageThreshold(granaryLevel: number): number {
  const lv = Math.max(0, granaryLevel);
  return FOOD_SPOILAGE_THRESHOLD + Math.round(700 * Math.log1p(lv));
}

export function getFoodSpoilageRate(granaryLevel: number): number {
  const lv = Math.max(0, granaryLevel);
  return MIN_SPOILAGE_RATE + (FOOD_SPOILAGE_RATE - MIN_SPOILAGE_RATE) * (6 / (lv + 6));
}

export function getIrrigationUpgradeCost(currentLevel: number): number {
  const lv = Math.max(0, currentLevel);
  return Math.round(350 + 250 * lv + 90 * lv * lv);
}

export function getGranaryUpgradeCost(currentLevel: number): number {
  const lv = Math.max(0, currentLevel);
  return Math.round(280 + 180 * lv + 65 * lv * lv);
}

export const ALLY_TRADE_GOLD_SCALE = 14;
export const ALLY_FOOD_AID_MIN_RESERVE_MULT = 4;
export const ALLY_FOOD_AID_MIN_RESERVE_FLOOR = 350;

const ALLY_COORD_HEADROOM = 0.36; // asymptote: 1.00 + 0.36 = 1.36
const ALLY_COORD_HALF_LIFE = 2;

export function getAllyTradeIncome(healthyAllyCount: number): number {
  const count = Math.max(0, Math.floor(healthyAllyCount));
  return Math.round(ALLY_TRADE_GOLD_SCALE * Math.log1p(count));
}

export function getAllyCoordinationMultiplier(coBelligerentAllies: number): number {
  const count = Math.max(0, Math.floor(coBelligerentAllies));
  return 1 + ALLY_COORD_HEADROOM * (count / (count + ALLY_COORD_HALF_LIFE));
}