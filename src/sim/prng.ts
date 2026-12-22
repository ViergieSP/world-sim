export interface SeededRng {
  /** Uniform float in [0, 1). */
  next: () => number;
  /** Uniform float in [min, max). */
  range: (min: number, max: number) => number;
  /** Uniform integer in [min, max] inclusive. */
  int: (min: number, max: number) => number;
  /** Picks one random element from a non-empty array. */
  pick: <T>(items: readonly T[]) => T;
}

/** FNV-1a 32-bit string hash for deterministic seed derivation. */
export function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32 deterministic PRNG keyed to any arbitrary string seed. */
export function createRng(seed: string): SeededRng {
  let state = hashString(seed) || 0x6d2b79f5;

  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const range = (min: number, max: number): number => min + next() * (max - min);

  const int = (min: number, max: number): number => {
    const low = Math.ceil(min);
    const high = Math.floor(max);
    return low + Math.floor(next() * (high - low + 1));
  };

  const pick = <T>(items: readonly T[]): T => {
    const idx = Math.floor(next() * items.length);
    return items[idx] ?? items[0];
  };

  return { next, range, int, pick };
}

export function generateSeed(): string {
  const adjectives = [
    "amber",
    "ashen",
    "cinder",
    "cobalt",
    "crimson",
    "frost",
    "gilded",
    "iron",
    "obsidian",
    "silver",
    "solar",
    "verdant",
  ];
  const nouns = [
    "atlas",
    "chronicle",
    "compass",
    "crown",
    "epoch",
    "horizon",
    "lantern",
    "meridian",
    "oracle",
    "realm",
    "sunder",
    "vale",
  ];

  // Runtime entropy is only used when generating a brand-new user-requested seed.
  const raw = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const rng = createRng(raw);
  const num = rng.int(10, 99);
  return `${rng.pick(adjectives)}-${rng.pick(nouns)}-${num}`;
}