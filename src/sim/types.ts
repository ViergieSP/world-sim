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