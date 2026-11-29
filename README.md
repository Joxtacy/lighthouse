# Lighthouse

Self-hosted stream tools, built around [Archipelago](https://archipelago.gg). It connects to multiworld servers on your behalf and serves live overlays for OBS: an item feed, a run timer and a progress bar. Formerly called AP Feed.

- **Profiles:** a server, its password, your slots, and display options. They're stored in SQLite and managed in a web UI.
- **Overlay:** each profile gets a stable URL, `/overlay/<slug>`, to use as an OBS browser source. The page is transparent apart from its entry panels.
- **Modes:** *Whole feed* or *Only my slots*. Switch from a Stream Deck with one HTTP call, and the overlay changes immediately.
- **Run timer:** a separate overlay, `/overlay/<slug>/timer`, that stops by itself when your slots reach their goal. Finished runs are kept in a list in the admin page.
- **Progress:** a separate overlay, `/overlay/<slug>/progress`, with checks done out of the total and games finished. With an archipelago.gg room URL it covers the whole multiworld, and the service also finds the room's current port by itself.
- **History:** recent entries survive OBS and service restarts. A profile's history is cleared automatically when it connects to a different multiworld.

It connects as a text-only client (`TextOnly` tag). It never checks locations, receives items, or sends chat.

## Quick start (local)

Needs [Bun](https://bun.sh) 1.4 or newer.

```bash
bun install          # dev tooling only (TypeScript); the service has no runtime dependencies
bun run start        # http://localhost:8080
```

Open `http://localhost:8080/`, create a profile, then use **Copy overlay URL**.

To try the overlay without a real multiworld, run `bun run dev:fake`. It starts a fake Archipelago server that plays scripted events and prints the admin and overlay URLs.

## Configuration

All configuration is through environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `DB_PATH` | `data/lighthouse.db` (`/data/lighthouse.db` in Docker) | SQLite file. The directory is created if missing. |
| `ADMIN_TOKEN` | unset | When set, every change (and reading a profile's password) requires `Authorization: Bearer <token>`. The overlay, its stream, the profile list, the admin page and `/healthz` stay open. |
| `HISTORY_SIZE` | `200` | Events kept per profile, from 50 to 5000. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `LOG_EVENTS` | `1` | Print each feed event to stdout. Set to `0` to turn it off. |

## Docker and Portainer

The image is based on `oven/bun:1.4.5-alpine`, runs as the non-root user `bun` (uid 1000) and exposes port 8080. It has a health check on `/healthz` and keeps its database in `/data`.

```bash
docker build -t lighthouse .
docker run -d --name lighthouse -p 8080:8080 -v lighthouse-data:/data -e ADMIN_TOKEN=change-me lighthouse
```

`compose.example.yaml` is a stack for Portainer CE. Copy it into your homelab repo and replace `<you>` in the build URL. Docker builds straight from this repository's Git URL, so the homelab repo doesn't need the source. If you publish an image to a registry instead, use `image:` in place of `build:`. Set `LIGHTHOUSE_ADMIN_TOKEN` in the stack's environment variables.

**Volume:** `/data` holds `lighthouse.db` plus its `-wal` and `-shm` files. A named volume gets the right owner automatically. For a bind mount, make the host directory writable by uid 1000 (`chown 1000:1000 <dir>`).

**Backup:** stop the container and copy the three files, or run `sqlite3 /path/lighthouse.db ".backup lighthouse-backup.db"` while it runs.

**Networking:** the container only needs outbound access to the Archipelago servers, and inbound access from OBS, the Stream Deck machine and your browser on the LAN. If a profile points at an Archipelago server running on the Docker host itself, a host firewall may block traffic from the Docker bridge. In that case, allow it or use `network_mode: host`.

## OBS

1. Add a **Browser** source.
2. Set the URL to the profile's overlay URL, e.g. `http://homelab:8080/overlay/thursday-sync`.
3. Set the size to **480 × 810**. That's the layout this was designed for. Text size and the number of entries shown are set per profile in the admin UI.
4. Leave OBS's default custom CSS in place. The page is transparent by itself.

The overlay reconnects on its own when the service restarts or a profile is recreated, so the source never needs a manual refresh. After a reload it shows the recent history again.

What the overlay shows:
- **Legend at the top:** one dot per slot (bright when connected) and the current mode.
- **Entries:** newest at the bottom, with older ones fading out at the top.
- **Left edge:** each entry is marked with the colour of the slot it involves. Progression items received by one of your slots get a thicker marker.
- **Notices:** a short line appears when a slot disconnects or its connection is refused, e.g. "unknown slot name" or "wrong password". No server or password details are ever shown.
- **Hidden:** `!commands` that players type (`!hint …`, `!countdown`) are left out.

## Run timer

Each profile has one timer, with its own OBS browser source: `/overlay/<slug>/timer`. "Copy timer overlay URL" in the admin page gives you the address.

- **Display:** the page is transparent and shows only the time, as `H:MM:SS` with smaller hundredths (`1:23:45.67`). Resize the browser source to set the size; the text fills it.
- **Colours:** the time is coloured by state: not started, running, paused or finished. All four colours are set per profile in the admin page.
- **Starts by itself** when a server countdown (`!countdown 10` typed by any player) reaches GO, if the timer is idle. A running, paused or finished timer is left alone, so reset it before a new countdown.
- **Stops by itself** when the profile's finish condition is met:
  - **All my slots** (default): every slot in the profile has reached its goal.
  - **Any of my slots:** the first one to reach its goal.
  - **Everyone:** every player in the multiworld has reached their goal **or released** (`!release`). A player who gives up and releases has nothing left to find, so they count as done. The server's own "Team #1 has completed all of their games!" message only comes when every player reaches their goal, which never happens if someone releases.
    - If the service was offline or disconnected when someone released, it can't see that release afterwards. It then counts a player whose every location is checked as released, but only right after reconnecting. During live play, a player who has checked everything but not reached their goal is still playing. Other players' locations are only known with a room URL.
    - "Games finished" on the progress overlay still counts goals only, like the archipelago.gg tracker.
- **Finish time:** the timer stops at the moment the server reported the deciding goal. Underneath it, small text shows who finished last.
- **Goals while the service was down:** the service checks each slot's status when it reconnects. A goal found that way stops the timer at the moment it was noticed, and the admin page marks it with "≈".
- **Restarted runs:** slots that had already reached their goal when you pressed start count as done, but never stop the timer by themselves. Restarting a run in an old room therefore doesn't stop it straight away.
- **Manual controls:** start, pause, resume, finish (a fallback) and reset. Reset also clears the recorded goals.
- **Restarts:** the timer is stored as timestamps, so restarting the service or OBS doesn't lose a running timer.
- **Past runs:** every finished run is saved and listed under the timer in the admin page: the time, the date, who finished it, the finish condition, and a link to the room. Reset doesn't remove them. Delete a run with its Delete button.
- **New multiworld:** when a profile connects to a different multiworld (a new seed), a finished timer goes back to "not started" by itself, so the next `!countdown` or Start begins a new run. Its result is already among the past runs. A running or paused timer is left alone.

## Progress and room URLs

`/overlay/<slug>/progress` shows a bar with checks done out of the total, e.g. `12.7% (375/2942)`, and `0/6 games finished` underneath.
- **Look:** a translucent panel like the feed's entries. The bar colour is a profile setting.
- **Size:** the bar stretches to the source's width, and its height sets the text size.

**Games finished** works on any server. **Checks** depend on where the room runs:
- **archipelago.gg, or any Archipelago WebHost:** put the room page in the profile's **Room URL**, e.g. `https://archipelago.gg/room/AbC123`.
  - The service then reads the room's tracker API and covers every player's checks.
  - Totals are read once per multiworld, and the checked lists every 60 seconds.
  - Live checks from the game are added in between, so the bar moves as checks happen.
- **A plain server without a WebHost** (e.g. `localhost:38281` for solo games): the game protocol only reports the locations of the slots you connect as.
  - The bar covers your profile's slots, exactly.
  - If those are every player in the room, which is typical for solo play, that's the whole multiworld. Otherwise the overlay adds "checks: my slots".

**Room URL and ports:** archipelago.gg rooms go to sleep when nobody plays, and usually get a new port when they wake up.
- With a room URL, the service looks up the room's current port before each connection attempt. You don't need to update the server address, and the **Server** field can stay empty.
- The service **never wakes a room by itself**, since that would keep spinning up idle rooms. Rooms wake when someone opens the room page, as players do to get the address.
- The admin page's **Wake room** button opens the room page for you.
- The service's own connections don't count as activity, so a room still goes to sleep normally.

## Stream Deck (StreamController)

Use a **Command** action that calls the mode endpoint.

```bash
# switch between "whole feed" and "only my slots"
curl -fsS -X POST http://homelab:8080/api/profiles/<slug>/mode/toggle

# or set a mode explicitly: all | mine
curl -fsS -X POST http://homelab:8080/api/profiles/<slug>/mode/mine
```

With `ADMIN_TOKEN` set, add the header:

```bash
curl -fsS -X POST -H "Authorization: Bearer <token>" http://homelab:8080/api/profiles/<slug>/mode/toggle
```

StreamController is a Flatpak, and command actions run inside its sandbox. That sandbox includes `curl` and has network access by default (`shared=network`). If you've restricted it, grant network access again:

```bash
flatpak override --user --share=network com.core447.StreamController
```

For the run timer:

```bash
# start / pause / resume, depending on the timer's state
curl -fsS -X POST http://homelab:8080/api/profiles/<slug>/timer/toggle

# back to 0:00:00.0 (also clears recorded goals)
curl -fsS -X POST http://homelab:8080/api/profiles/<slug>/timer/reset
```

`toggle` never fails, so a button can't show an error. After the timer has finished, it does nothing until you reset.

You can also enable or disable a profile's connections the same way: `POST /api/profiles/<slug>/enable` and `/disable`.

## HTTP API

Every request and response body is JSON. Errors come back as `{ "error": "message" }` with status 400, 401, 404 or 409. 🔒 marks endpoints that need the bearer token when `ADMIN_TOKEN` is set.

| Method | Path | |
|---|---|---|
| GET | `/` | Admin UI |
| GET | `/overlay/:slug` | Overlay page |
| GET | `/healthz` | `{"ok":true}` |
| GET | `/api/profiles` | All profiles with live slot status, timer, progress and past runs (`runs`, newest first, up to 50). Never includes passwords. |
| POST 🔒 | `/api/profiles` | Create: `{slug, name, server, password?, slots, mode?, fontSize?, maxEntries?, enabled?, timerFinishWhen?, timerColors?}`. `slots` can be a list or a comma-separated string. `timerFinishWhen` is `all`, `any` or `everyone`. `timerColors` is `{idle, running, paused, finished}` as `#rrggbb`, and a partial object updates only the colours it names. Also `roomUrl?` (a WebHost room page; makes `server` optional) and `progressColor?`. |
| GET 🔒 | `/api/profiles/:slug` | One profile, including its password (for the edit form) |
| PUT 🔒 | `/api/profiles/:slug` | Update any fields except `slug`. Leaving out `password` keeps the current one. Changing server, password or slots reconnects. |
| DELETE 🔒 | `/api/profiles/:slug` | Delete the profile and its history |
| POST 🔒 | `/api/profiles/:slug/enable`, `/disable` | Start or stop its connections |
| POST 🔒 | `/api/profiles/:slug/mode/:mode` | `all`, `mine` or `toggle` |
| DELETE 🔒 | `/api/profiles/:slug/runs/:id` | Deletes one past run. 204, or 404 if the profile has no such run. |
| POST 🔒 | `/api/profiles/:slug/timer/:action` | `start`, `pause`, `resume`, `toggle`, `reset` or `finish`. Returns the timer. Repeating an action that already took effect does nothing. An action that makes no sense in the current state (e.g. `pause` before start) returns 409. |
| GET | `/overlay/:slug/timer` | Run timer page |
| GET | `/overlay/:slug/progress` | Progress page |
| POST 🔒 | `/api/profiles/:slug/wake` | Wake the profile's WebHost room (requests its room page). 400 without a room URL; 502 if the room page can't be reached. |
| GET | `/api/profiles/:slug/stream` | Server-Sent Events for the overlay (see below) |

**Stream events:**
- `snapshot`: sent first, and again if the history is reset. It contains the display config, the slot legend (name, colour, state, slot id, refusal codes) and the recent events.
- `event`: one new entry.
- `status`: an updated slot legend.
- `config`: changed display settings.
- `timer`: the run timer, sent only when its state changes. The snapshot and every `timer` message carry `serverTime`, so the page can animate locally and correct for clock differences.
- `progress`: `{checksDone, checksTotal, gamesDone, gamesTotal, scope}`, where `scope` is `room`, `mine`, or `null` when checks are unknown. Sent at most every 250 ms, and only when the numbers change.

Add `?events=0` to get the snapshot, timer and progress without the feed. The timer and progress pages do this.

Event parts are already resolved to names, and colours are named from Archipelago's default palette.

## How it works

- **Connections:** each enabled profile gets one WebSocket per slot. An address without a scheme tries `wss://` first, then `ws://`.
  - Reconnects back off from 2 s up to 60 s.
  - A refused connection (wrong slot name or password) is retried every 5 minutes; editing the profile reconnects immediately.
  - Silent servers time out after 20 s.
- **Names:** the service resolves item, location and player names itself. Data packages are fetched once per room and cached by checksum across profiles.
- **Duplicates:** with two of your slots connected, most events arrive twice. A copy from your other slot is dropped; a real repeat on one connection (the same chat line twice) is kept.
- **"Only my slots":** the overlay filters on the slot each event involves. That's the receiving slot, the sending slot, or the slot that triggered it, and it includes item-link groups you belong to. Chat, server messages, countdowns and the "all games completed" message are always shown.
- **Goals:** the service detects them from the server's `Goal` messages and from each slot's status key (`_read_client_status_{team}_{slot}`, where 30 means goal), which it reads on every connect.

## Development

```bash
bun test               # unit and integration tests (fake Archipelago server included)
bun run typecheck      # tsc --noEmit
bun run dev:fake       # service plus a fake server with scripted events (in-memory DB)
bun run capture <server> <slot> [--say "text"]   # record raw PrintJSON from a real room to captures/*.jsonl
```

Test fixtures are hand-written from the Archipelago server source, plus some captured from a real room. `test/fixtures/printjson/README.md` says which is which and how to add new captures.

**Layout:**
- `src/ap/`: Archipelago protocol and connections.
- `src/feed/`: normalising, deduplication, history and SSE fan-out.
- `src/session/`: connections per profile.
- `src/profiles/`: profile storage and operations.
- `src/http/`: routes.
- `public/`: overlay and admin pages (plain HTML, CSS and JS) and the bundled font (Atkinson Hyperlegible, SIL OFL).

**Not in v1:**
- Colour overrides for slot markers.
- Caching data packages on disk.
