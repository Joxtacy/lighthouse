import { FINISH_WHEN, type FinishWhen } from "../timer/timer.ts";

export type Mode = "all" | "mine";
export const MODES: readonly Mode[] = ["all", "mine"];

/** A named configuration (one row of `profiles`). */
export interface Profile {
  slug: string; // used in URLs; immutable after creation
  name: string;
  server: string; // host:port or full ws(s):// URL
  password: string;
  slots: string[];
  mode: Mode;
  fontSize: number;
  maxEntries: number;
  enabled: boolean;
  timerFinishWhen: FinishWhen;
  timerColors: TimerColors;
  /** WebHost room page, e.g. https://archipelago.gg/room/<id>: tracker API and current port. */
  roomUrl: string | null;
  progressColor: string;
}

/** Reserved slug: overlay URLs and control endpoints with it follow the active profile. */
export const ACTIVE_SLUG = "active";
/** Reserved slug: /overlay/chat is the chat overlay. */
export const CHAT_SLUG = "chat";

export const PROGRESS_COLOR_DEFAULT = "#7fc1c6";

/** A WebHost room page URL split into what the API calls need. */
export interface RoomRef {
  origin: string; // https://archipelago.gg
  host: string; // archipelago.gg (the game server runs on the same host)
  roomId: string;
}

export function parseRoomUrl(url: string): RoomRef | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const m = /^\/room\/([A-Za-z0-9_-]+)\/?$/.exec(u.pathname);
  if (!m || (u.protocol !== "https:" && u.protocol !== "http:")) return null;
  return { origin: u.origin, host: u.hostname, roomId: m[1]! };
}

export interface TimerColors {
  idle: string;
  running: string;
  paused: string;
  finished: string;
}

export const TIMER_COLOR_DEFAULTS: TimerColors = { idle: "#8fa3ad", running: "#8fd694", paused: "#8fa3ad", finished: "#8fc9f0" };

export const PROFILE_DEFAULTS = { password: "", mode: "all", fontSize: 18, maxEntries: 30, enabled: true } as const;
export const MAX_SLOTS = 16;

/** Invalid input; the message is safe to show to the admin UI. */
export class ValidationError extends Error {}

/** Validates untrusted input (API body) into a Profile. Throws ValidationError. */
export function parseProfile(input: unknown): Profile {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ValidationError("profile must be an object");
  const o = input as Record<string, unknown>;

  const text = (k: string, { required = false, max = 200 } = {}) => {
    const v = o[k];
    if (v === undefined || v === null) {
      if (required) throw new ValidationError(`${k} is required`);
      return undefined;
    }
    if (typeof v !== "string") throw new ValidationError(`${k} must be a string`);
    const t = v.trim();
    if (required && !t) throw new ValidationError(`${k} is required`);
    if (t.length > max) throw new ValidationError(`${k} must be at most ${max} characters`);
    return t;
  };

  const slug = text("slug", { required: true, max: 64 })!;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) {
    throw new ValidationError("slug may contain only a-z, 0-9 and '-', and must start and end with a letter or digit");
  }
  if (slug === ACTIVE_SLUG) throw new ValidationError(`"${ACTIVE_SLUG}" is reserved: it stands for the active profile`);
  if (slug === CHAT_SLUG) throw new ValidationError(`"${CHAT_SLUG}" is reserved: /overlay/chat is the chat overlay`);

  const rawSlots = typeof o.slots === "string" ? o.slots.split(",") : o.slots;
  if (!Array.isArray(rawSlots) || rawSlots.some((s) => typeof s !== "string")) {
    throw new ValidationError("slots must be a list of names or a comma-separated string");
  }
  const slots = [...new Set((rawSlots as string[]).map((s) => s.trim()).filter(Boolean))];
  if (!slots.length) throw new ValidationError("slots must name at least one slot");
  if (slots.length > MAX_SLOTS) throw new ValidationError(`at most ${MAX_SLOTS} slots`);
  // Archipelago slot names are at most 16 characters; allow some slack.
  if (slots.some((s) => s.length > 64)) throw new ValidationError("slot names must be at most 64 characters");

  const mode = o.mode ?? PROFILE_DEFAULTS.mode;
  if (mode !== "all" && mode !== "mine") throw new ValidationError('mode must be "all" or "mine"');

  const int = (k: string, def: number, min: number, max: number) => {
    const v = o[k] ?? def;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw new ValidationError(`${k} must be a whole number from ${min} to ${max}`);
    }
    return v;
  };

  const password = o.password ?? PROFILE_DEFAULTS.password;
  if (typeof password !== "string") throw new ValidationError("password must be a string");
  if (password.length > 200) throw new ValidationError("password must be at most 200 characters");

  const enabled = o.enabled ?? PROFILE_DEFAULTS.enabled;
  if (typeof enabled !== "boolean") throw new ValidationError("enabled must be true or false");

  const timerFinishWhen = o.timerFinishWhen ?? "all";
  if (!FINISH_WHEN.includes(timerFinishWhen as FinishWhen)) {
    throw new ValidationError('timerFinishWhen must be "all", "any" or "everyone"');
  }
  const rawColors = o.timerColors ?? {};
  if (typeof rawColors !== "object" || rawColors === null || Array.isArray(rawColors)) {
    throw new ValidationError("timerColors must be an object");
  }
  const timerColors = { ...TIMER_COLOR_DEFAULTS };
  for (const [k, v] of Object.entries(rawColors)) {
    if (!(k in TIMER_COLOR_DEFAULTS)) throw new ValidationError(`timerColors.${k} is not a timer state`);
    if (typeof v !== "string" || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new ValidationError(`timerColors.${k} must be a colour like #8fd694`);
    timerColors[k as keyof TimerColors] = v.toLowerCase();
  }

  const roomUrl = text("roomUrl", { max: 300 }) || null;
  if (roomUrl && !parseRoomUrl(roomUrl)) {
    throw new ValidationError("roomUrl must be a room page URL like https://archipelago.gg/room/<id>");
  }

  const progressColor = o.progressColor ?? PROGRESS_COLOR_DEFAULT;
  if (typeof progressColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(progressColor)) {
    throw new ValidationError("progressColor must be a colour like #7fc1c6");
  }

  return {
    slug,
    name: text("name", { max: 80 }) || slug,
    // With a room URL the address comes from the room's current port, so the server is optional.
    server: text("server", { required: !roomUrl }) ?? "",
    password, // not trimmed: passwords may contain spaces
    slots,
    mode,
    fontSize: int("fontSize", PROFILE_DEFAULTS.fontSize, 10, 40),
    maxEntries: int("maxEntries", PROFILE_DEFAULTS.maxEntries, 5, 200),
    enabled,
    timerFinishWhen: timerFinishWhen as FinishWhen,
    timerColors,
    roomUrl,
    progressColor: progressColor.toLowerCase(),
  };
}
