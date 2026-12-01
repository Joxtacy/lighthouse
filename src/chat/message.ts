// A channel.chat.message event → what the chat overlay draws. Shapes from dev.twitch.tv/docs/eventsub/
// eventsub-subscription-types/#channelchatmessage (read 2026-12-01).

/** Text, or a Twitch emote as an image. Third-party emotes (7TV, BTTV, FFZ) arrive as text for now. */
export type ChatPart = { type: "text"; text: string } | { type: "emote"; text: string; url: string } | { type: "mention"; text: string };

export interface Badge {
  url: string;
  title: string;
}

export interface ChatMessage {
  id: string;
  /** ms since the epoch */
  at: number;
  name: string;
  login: string;
  /** Readable on the overlay's dark panels. */
  color: string;
  badges: Badge[];
  parts: ChatPart[];
  /** /me */
  action: boolean;
  /** The user this replies to, or null. */
  replyTo: string | null;
  /** Highlighted with channel points. */
  highlighted: boolean;
}

/** Badge images by `<set_id>/<id>`. */
export type BadgeLookup = (setId: string, id: string) => Badge | undefined;

interface Fragment {
  type: string;
  text: string;
  emote?: { id: string; format?: string[] } | null;
}

export interface ChatEvent {
  chatter_user_id: string;
  chatter_user_login: string;
  chatter_user_name: string;
  message_id: string;
  message: { text: string; fragments: Fragment[] };
  message_type?: string;
  color?: string;
  badges?: { set_id: string; id: string }[];
  reply?: { parent_user_login: string; parent_user_name: string } | null;
}

export const emoteUrl = (id: string, animated: boolean) =>
  `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/${animated ? "animated" : "static"}/dark/2.0`;

/** Twitch's colours for users who never picked one. */
const DEFAULT_COLORS = ["#FF0000", "#0000FF", "#008000", "#B22222", "#FF7F50", "#9ACD32", "#FF4500", "#2E8B57", "#DAA520", "#D2691E", "#5F9EA0", "#1E90FF", "#FF69B4", "#8A2BE2", "#00FF7F"];

/** A fixed colour per login, so a user without one keeps the same colour between messages. */
export function colorFor(login: string): string {
  let h = 0;
  for (const ch of login) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return DEFAULT_COLORS[h % DEFAULT_COLORS.length]!;
}

/**
 * Lightens a colour until it reads on the overlay's dark navy panels (WCAG relative luminance ≥ 0.25,
 * about 5:1 against them). Users pick colours like #0000FF that vanish there.
 */
export function readable(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "#c9d6d8";
  const rgb = [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16));
  const lum = (c: number[]) =>
    c.map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  let c = rgb;
  for (let t = 0.1; lum(c) < 0.25 && t <= 1; t += 0.1) c = rgb.map((v) => Math.round(v + (255 - v) * t));
  return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
}

const ACTION_START = "\u0001ACTION ";
const ACTION_END = "\u0001";

export function normaliseChat(e: ChatEvent, at: number, badge: BadgeLookup): ChatMessage {
  let fragments = e.message.fragments?.length ? e.message.fragments.map((f) => ({ ...f })) : [{ type: "text", text: e.message.text }];
  const action = e.message.text.startsWith(ACTION_START);
  if (action) {
    const first = fragments[0];
    const last = fragments.at(-1);
    if (first?.type === "text" && first.text.startsWith(ACTION_START)) first.text = first.text.slice(ACTION_START.length);
    if (last?.type === "text" && last.text.endsWith(ACTION_END)) last.text = last.text.slice(0, -ACTION_END.length);
  }
  // A reply starts with "@parent "; the overlay shows who it replies to above the message instead.
  if (e.reply) {
    const first = fragments[0];
    if (first?.type === "mention" && first.text.toLowerCase() === `@${e.reply.parent_user_login.toLowerCase()}`) {
      fragments = fragments.slice(1);
      if (fragments[0]?.type === "text") fragments[0].text = fragments[0].text.replace(/^\s+/, "");
    }
  }

  const parts: ChatPart[] = [];
  for (const f of fragments) {
    if (f.type === "emote" && f.emote?.id) {
      parts.push({ type: "emote", text: f.text, url: emoteUrl(f.emote.id, f.emote.format?.includes("animated") ?? false) });
    } else if (f.type === "mention") {
      parts.push({ type: "mention", text: f.text });
    } else if (f.text) {
      // text, cheermotes, and anything newer: as text
      const prev = parts.at(-1);
      if (prev?.type === "text") prev.text += f.text;
      else parts.push({ type: "text", text: f.text });
    }
  }

  return {
    id: e.message_id,
    at,
    name: e.chatter_user_name || e.chatter_user_login,
    login: e.chatter_user_login,
    color: readable(e.color || colorFor(e.chatter_user_login)),
    badges: (e.badges ?? []).flatMap((b) => badge(b.set_id, b.id) ?? []),
    parts,
    action,
    replyTo: e.reply?.parent_user_name ?? null,
    highlighted: e.message_type === "channel_points_highlighted",
  };
}
