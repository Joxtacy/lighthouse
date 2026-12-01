import type { BackupStats } from "../backup.ts";
import type { ObsState } from "../obs/client.ts";

/** What /metrics reports. A part that isn't configured is null, and its metrics are left out. */
export interface MetricsSource {
  /** Seconds since epoch. */
  startedAt: number;
  obs: (() => ObsState["state"]) | null;
  /** The Twitch link: null when not linked, else when its tokens were last refreshed (ms). */
  twitch: (() => { refreshedAt: number } | null) | null;
  backups: (() => BackupStats) | null;
  /** Twitch chat (EventSub) connected. */
  chat: (() => boolean) | null;
}

interface Metric {
  name: string;
  help: string;
  value: number;
}

const seconds = (ms: number) => Math.floor(ms / 1000);

/** Prometheus text exposition format (version 0.0.4). Gauges only, no labels. */
export function renderMetrics(src: MetricsSource): string {
  const metrics: Metric[] = [
    { name: "process_start_time_seconds", help: "Start time of the process since unix epoch in seconds.", value: src.startedAt },
  ];
  if (src.obs) {
    metrics.push({ name: "lighthouse_obs_connected", help: "1 when connected to obs-websocket.", value: src.obs() === "online" ? 1 : 0 });
  }
  if (src.twitch) {
    const link = src.twitch();
    metrics.push({ name: "lighthouse_twitch_linked", help: "1 when the Twitch channel is linked.", value: link ? 1 : 0 });
    if (link) {
      metrics.push({
        name: "lighthouse_twitch_refreshed_timestamp_seconds",
        help: "When the Twitch tokens were last refreshed. The refresh token expires 30 days after this.",
        value: seconds(link.refreshedAt),
      });
    }
  }
  if (src.chat) {
    metrics.push({ name: "lighthouse_chat_connected", help: "1 when connected to Twitch chat (EventSub).", value: src.chat() ? 1 : 0 });
  }
  if (src.backups) {
    const b = src.backups();
    metrics.push(
      {
        name: "lighthouse_backup_newest_timestamp_seconds",
        help: "When the newest database backup was made (0 if there are none).",
        value: b.newestAt === null ? 0 : seconds(b.newestAt),
      },
      { name: "lighthouse_backup_count", help: "Database backups in BACKUP_DIR.", value: b.count },
    );
  }
  return metrics.map((m) => `# HELP ${m.name} ${m.help}\n# TYPE ${m.name} gauge\n${m.name} ${m.value}\n`).join("");
}

export function metricsResponse(src: MetricsSource): Response {
  return new Response(renderMetrics(src), { headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" } });
}
