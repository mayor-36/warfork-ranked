export const WEAPON_KEYS = [
  "gb",
  "mg",
  "rg",
  "gl",
  "rl",
  "pg",
  "lg",
  "eb",
] as const;

export type WeaponKey = (typeof WEAPON_KEYS)[number];

export interface WeaponMetadata {
  readonly key: WeaponKey;
  readonly shortLabel: string;
  readonly name: string;
  readonly displayOrder: number;
}

export const WEAPONS: Readonly<Record<WeaponKey, WeaponMetadata>> = {
  gb: {
    key: "gb",
    shortLabel: "GB",
    name: "Gunblade",
    displayOrder: 1,
  },
  mg: {
    key: "mg",
    shortLabel: "MG",
    name: "Machinegun",
    displayOrder: 2,
  },
  rg: {
    key: "rg",
    shortLabel: "RG",
    name: "Riotgun",
    displayOrder: 3,
  },
  gl: {
    key: "gl",
    shortLabel: "GL",
    name: "Grenade Launcher",
    displayOrder: 4,
  },
  rl: {
    key: "rl",
    shortLabel: "RL",
    name: "Rocket Launcher",
    displayOrder: 5,
  },
  pg: {
    key: "pg",
    shortLabel: "PG",
    name: "Plasmagun",
    displayOrder: 6,
  },
  lg: {
    key: "lg",
    shortLabel: "LG",
    name: "Lasergun",
    displayOrder: 7,
  },
  eb: {
    key: "eb",
    shortLabel: "EB",
    name: "Electrobolt",
    displayOrder: 8,
  },
};

export const WEAPONS_ORDERED: readonly WeaponMetadata[] = WEAPON_KEYS.map(
  (key) => WEAPONS[key],
).sort((a, b) => a.displayOrder - b.displayOrder);

const WEAPON_KEY_SET: ReadonlySet<string> = new Set(WEAPON_KEYS);

export function isWeaponKey(value: string): value is WeaponKey {
  return WEAPON_KEY_SET.has(value);
}

export function getWeaponMetadata(key: WeaponKey): WeaponMetadata {
  return WEAPONS[key];
}

/**
 * Calculates weapon accuracy as a ratio (hits / shots), safely returning 0 when shots <= 0.
 */
export function calculateAccuracy(hits: number, shots: number): number {
  if (!Number.isFinite(hits) || !Number.isFinite(shots) || shots <= 0 || hits <= 0) {
    return 0;
  }
  return hits / shots;
}
