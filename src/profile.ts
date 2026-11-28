export type Mode = "all" | "mine";

/** A named configuration. Mirrors the `profiles` table that arrives in milestone 3. */
export interface Profile {
  slug: string;
  name: string;
  server: string; // host:port or full ws(s):// URL
  password: string;
  slots: string[];
  mode: Mode;
  fontSize: number;
  maxEntries: number;
  enabled: boolean;
}

export const PROFILE_DEFAULTS = { password: "", mode: "all", fontSize: 18, maxEntries: 30, enabled: true } as const;

/** Validates untrusted input (a JSON file now, the API later) into a Profile. Throws with a readable message. */
export function parseProfile(input: unknown): Profile {
  if (typeof input !== "object" || input === null) throw new Error("profile must be an object");
  const o = input as Record<string, unknown>;
  const str = (k: string, required: boolean) => {
    const v = o[k];
    if (v === undefined && !required) return undefined;
    if (typeof v !== "string" || (required && !v.trim())) throw new Error(`profile.${k} must be a non-empty string`);
    return v.trim();
  };
  const slug = str("slug", true)!;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("profile.slug may contain only a-z, 0-9 and '-'");

  const rawSlots = typeof o.slots === "string" ? o.slots.split(",") : o.slots;
  if (!Array.isArray(rawSlots)) throw new Error("profile.slots must be an array or comma-separated string");
  const slots = [...new Set(rawSlots.map((s) => String(s).trim()).filter(Boolean))];
  if (!slots.length) throw new Error("profile.slots must name at least one slot");

  const mode = o.mode ?? PROFILE_DEFAULTS.mode;
  if (mode !== "all" && mode !== "mine") throw new Error('profile.mode must be "all" or "mine"');

  const int = (k: string, def: number, min: number, max: number) => {
    const v = o[k] ?? def;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw new Error(`profile.${k} must be an integer between ${min} and ${max}`);
    }
    return v;
  };

  return {
    slug,
    name: str("name", false) ?? slug,
    server: str("server", true)!,
    password: typeof o.password === "string" ? o.password : PROFILE_DEFAULTS.password,
    slots,
    mode,
    fontSize: int("fontSize", PROFILE_DEFAULTS.fontSize, 10, 40),
    maxEntries: int("maxEntries", PROFILE_DEFAULTS.maxEntries, 5, 200),
    enabled: o.enabled === undefined ? PROFILE_DEFAULTS.enabled : o.enabled === true,
  };
}

/** Profiles held in memory (from DEV_PROFILE). Replaced by the SQLite store in milestone 3. */
export class StaticProfiles {
  private readonly bySlug: Map<string, Profile>;

  constructor(profiles: Profile[]) {
    this.bySlug = new Map(profiles.map((p) => [p.slug, p]));
    if (this.bySlug.size !== profiles.length) throw new Error("profile slugs must be unique");
  }

  get(slug: string): Profile | undefined {
    return this.bySlug.get(slug);
  }

  list(): Profile[] {
    return [...this.bySlug.values()];
  }
}
