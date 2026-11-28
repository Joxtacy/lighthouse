import type { NormalisedEvent, Part } from "./normalise.ts";

// Archipelago's default client colours, as in the prototype's CSS.
export const PALETTE: Record<string, string> = {
  red: "#EE0000", green: "#00FF7F", yellow: "#FAFAD2", blue: "#6495ED", magenta: "#EE00EE",
  cyan: "#00EEEE", slateblue: "#6D8BE8", plum: "#AF99EF", salmon: "#FA8072", white: "#FFFFFF",
  orange: "#FF7700", black: "#000000",
};

export function plainText(parts: Part[]): string {
  return parts.map((p) => p.text).join("");
}

function ansi(p: Part): string {
  if (!p.c) return p.text;
  if (p.c === "bold") return `\x1b[1m${p.text}\x1b[22m`;
  if (p.c === "underline") return `\x1b[4m${p.text}\x1b[24m`;
  const hex = PALETTE[p.c];
  if (!hex) return p.text;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `\x1b[38;2;${r};${g};${b}m${p.text}\x1b[39m`;
}

/** One console line per event, for milestone 1 and dev:fake. */
export function formatEvent(slug: string, ev: NormalisedEvent, colour: boolean): string {
  const marks = `${ev.key ? "★" : " "} ${ev.involvedSlot != null ? `@${ev.involvedSlot}` : "  "}`;
  const text = colour ? ev.parts.map(ansi).join("") : plainText(ev.parts);
  return `[${slug}] #${ev.id} ${ev.type.padEnd(10)} ${marks}  ${text}`;
}
