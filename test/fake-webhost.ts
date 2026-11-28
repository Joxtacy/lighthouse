// A fake Archipelago WebHost: room status (current port), tracker and static tracker APIs, room page.
// Shapes follow WebHostLib/api/room.py and tracker.py.
export interface FakeWebHostOptions {
  roomId?: string;
  trackerId?: string;
  port: number | null; // last_port of the game server
  totals: Record<number, number>; // player slot -> total locations (team 0)
  checked?: Record<number, number[]>; // player slot -> checked location ids (team 0)
}

export function startFakeWebHost(opts: FakeWebHostOptions) {
  const roomId = opts.roomId ?? "R00m-Id_1";
  const trackerId = opts.trackerId ?? "Tr4cker-Id";
  let port = opts.port;
  let checked: Record<number, number[]> = opts.checked ?? {};
  const requests: string[] = [];

  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(path);
      if (path === `/api/room_status/${roomId}`) {
        return Response.json({ tracker: trackerId, players: [], last_port: port, last_activity: "", timeout: 7200, downloads: [] });
      }
      if (path === `/api/static_tracker/${trackerId}`) {
        return Response.json({
          groups: [],
          datapackage: {},
          player_locations_total: Object.entries(opts.totals).map(([p, n]) => ({ team: 0, player: Number(p), total_locations: n })),
          player_game: [],
        });
      }
      if (path === `/api/tracker/${trackerId}`) {
        const lists = Object.entries(checked).map(([p, l]) => ({ team: 0, player: Number(p), locations: l }));
        return Response.json({
          aliases: [],
          player_items_received: [],
          player_checks_done: lists,
          total_checks_done: [{ team: 0, checks_done: lists.reduce((n, e) => n + e.locations.length, 0) }],
          hints: [],
          activity_timers: [],
          connection_timers: [],
          player_status: [],
        });
      }
      if (path === `/room/${roomId}`) return new Response("<html>room</html>", { headers: { "content-type": "text/html" } });
      return new Response("not found", { status: 404 });
    },
  });

  return {
    roomUrl: `http://localhost:${server.port}/room/${roomId}`,
    requests,
    setPort(p: number | null) {
      port = p;
    },
    setChecked(c: Record<number, number[]>) {
      checked = c;
    },
    stop() {
      server.stop(true);
    },
  };
}
