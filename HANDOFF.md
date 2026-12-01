# Lighthouse (formerly AP Feed) — handoff

> Renamed from ap-feed to lighthouse on 2026-11-29, as the project grows from an Archipelago feed into general stream tools.

A small self-hosted service that connects to Archipelago multiworld servers on my behalf and serves a live, OBS-ready item feed. It replaced a single-file prototype (`prototype.html`, in this repo) that did everything in the browser and was configured through a long URL. It now also runs a run timer and a progress bar, follows an active profile, and sets the Twitch category from OBS scenes.

**How to use this document:** it's the spec and decision log, one section per feature, in the order they were built. For a new feature, add a plan section here (before "Working agreements") and wait for my go-ahead before writing code. The README is the user-facing documentation; this is the why and the details.

## Status (2026-12-01)

Running on the homelab (see Deployment). Built, in order:

| Feature | Section |
|---|---|
| Item feed: profiles, Archipelago sessions, overlay, admin page, Stream Deck control, history, Docker | Scope to Milestones (v1) |
| Run timer, with past runs | Run timer |
| Progress overlay, and a room URL that finds the current port | Progress overlay and room URL |
| Twitch category per OBS scene | Twitch category per OBS scene |
| Active profile | Active profile |
| Category from my slot's game | Category from my slot's game |
| Daily backups, Prometheus metrics and alerts | Monitoring and backups |
| Duplicate a profile | Duplicate a profile |
| Chat overlay | Chat overlay |

## Why

The prototype works, but managing it is awkward:

- Server, slot names, and password live in the OBS browser-source URL. Changing slots between sessions means rebuilding the URL and editing OBS.
- Switching between "whole feed" and "only my slots" requires OBS's Interact window.
- Restarting OBS empties the feed.

The service should make the overlay URL short and stable (`/overlay/<profile>`), keep configuration in a small web UI, let the Stream Deck switch modes over HTTP, and keep recent history.

## Context

- I stream from CachyOS (KDE, Wayland) with OBS (Flatpak) and an Elgato Stream Deck driven by StreamController.
- The feed sits in a **480 × 810** column of a 1920 × 1080 layout, over a dark sea-chart background. The overlay page must be transparent apart from its entry panels.
- I usually play **two slots at once** in the same multiworld, so one profile has several slots.
- The service will run in my homelab: Docker, managed by Portainer CE from a Git repo (GitOps). It's LAN-only.
- I'm an experienced backend engineer (Java/Spring Boot, also TypeScript). Explain protocol details, not general programming.

## Scope

**v1 must have**

1. Profiles: named configurations (server, password, slots, mode, display options), stored in SQLite.
2. A session manager that keeps one Archipelago connection per slot for each enabled profile, with automatic reconnect.
3. Event normalisation on the server: resolve item, location, and player names; dedupe events seen by several of my slots; record which of my slots each event involves.
4. An overlay page at `/overlay/<slug>` that renders the feed, receives events and config changes live, and looks like the prototype.
5. Control endpoints to set or toggle the mode, usable from the Stream Deck.
6. An admin page at `/` to create, edit, enable, and disable profiles, see connection status, and copy the overlay URL.
7. Recent history per profile, so a freshly loaded overlay shows the last entries.
8. Dockerfile and a compose example.

**Not in v1:** user accounts, multiple users, public internet exposure, sending chat or commands to the AP server, trackers or map views.

## Stack

**TypeScript on Bun**: built-in SQLite (`bun:sqlite`), WebSocket client and HTTP server (`Bun.serve` routes, so no router was needed), no build step, small image. Vanilla HTML/CSS/JS for the overlay and admin pages, no frontend framework, no bundler.

There are **no runtime dependencies** (only `@types/bun` and `typescript` for development), and that's deliberate: obs-websocket, Twitch and Prometheus metrics are all written by hand. Ask before adding one.

## Architecture

```
 Archipelago server(s)
   ▲  WebSocket (one connection per slot, tags: TextOnly)
   │
┌──┴───────────────────────────────────────────┐
│ lighthouse service                           │
│                                              │
│  SessionManager ── per enabled profile:      │
│    • slot connections (connect/reconnect)    │
│    • data package cache (names per game)     │
│    • normaliser + dedupe                     │
│    • ring buffer + SQLite history            │
│                                              │
│  HTTP:  /            admin UI                │
│         /overlay/:slug   overlay page        │
│         /api/...     profiles, control       │
│         /api/profiles/:slug/stream  (SSE)    │
└──────────────────────────────────────────────┘
   │ SSE                     ▲ HTTP POST
   ▼                         │
 OBS browser source      Stream Deck (curl)
```

Use **Server-Sent Events** for overlay updates: one-way, auto-reconnecting, and enough for this.

## Archipelago protocol essentials

The prototype implements this already; port its behaviour. The authoritative reference is `docs/network protocol.md` in the ArchipelagoMW/Archipelago repository. Check details against it, especially anything marked *verify*.

- **Transport:** WebSocket; every message is a JSON *array* of packets, each with a `cmd`. For an address without a scheme, try `wss://` first and fall back to `ws://` (archipelago.gg needs `wss`; some self-hosted servers only offer `ws`).
- **Handshake:**
  1. Server sends `RoomInfo` (includes `games`, `datapackage_checksums`).
  2. Client sends `GetDataPackage` with `games` → server replies `DataPackage` with `data.games[<game>].item_name_to_id` and `location_name_to_id`. Invert these for lookups.
  3. Client sends `Connect`: `{ cmd: "Connect", game: "", name: <slot>, password, uuid, version: { major: 0, minor: 6, build: 0, class: "Version" }, items_handling: 0, tags: ["TextOnly"], slot_data: false }`.
  4. Server replies `Connected` (`slot`, `team`, `slot_info` mapping slot id → `{ name, game, … }`) or `ConnectionRefused` (`errors`).
- **Feed content:** `PrintJSON` packets with `type` and `data` (a list of parts). Show these types: `ItemSend`, `ItemCheat`, `Hint`, `Goal`, `Release`, `Collect`, `Chat`, `ServerChat`, `Countdown`. Ignore the rest (Join, Part, Tutorial, TagsChanged, CommandResult…).
- **Message parts:** `text`, `player_id` (text is a slot id), `player_name`, `item_id` (text is the id; `player` is the slot whose game owns the item; `flags`), `item_name`, `location_id` (`player` is the slot whose game owns the location), `location_name`, `entrance_name`, `hint_status`, `color` (`color` field holds colour names).
- **Item flags:** bit 0 progression, bit 1 useful, bit 2 trap. Order of precedence: progression, then useful, then trap, else filler.
- **Involvement** (for "only my slots"): an event involves one of my slots if `receiving`, `item.player`, or `slot` is one of them. Chat, ServerChat, and Countdown always show.
- **Dedupe:** the same event arrives on every connected slot that receives it. Key on `type + JSON(data)` within a few seconds, as the prototype does.
- **Caching (nice to have):** cache data packages per game on disk keyed by `datapackage_checksums`, and only request games whose checksum changed. *Verify* the checksum fields.
- **archipelago.gg ports change** when a sleeping room wakes up. Stretch goal: let a profile store a room URL and resolve the current port before connecting. *Verify* whether archipelago.gg exposes this through an API (I believe there is a room status endpoint with the last port) before building it.

## Data model

```
profiles
  id            integer pk
  slug          text unique        -- used in URLs, e.g. "thursday-sync"
  name          text
  server        text               -- host:port or full ws(s) URL
  password      text               -- plaintext; LAN-only service
  slots         text               -- JSON array of slot names
  mode          text               -- "all" | "mine"
  font_size     integer            -- px, default 18
  max_entries   integer            -- default 30
  enabled       integer            -- 0/1
  created_at, updated_at

events
  id            integer pk
  profile_id    integer fk
  ts            integer            -- ms
  type          text
  involved_slot integer null       -- my slot id, if any
  key           integer            -- 0/1, progression received by one of my slots
  parts         text               -- JSON, normalised (below)
```

Keep only the most recent N events per profile (default 200) and trim on insert.

## Normalised event (server → overlay)

Names are resolved and colours decided on the server, so the overlay never downloads data packages:

```json
{
  "id": 1234,
  "ts": 1764321234567,
  "type": "ItemSend",
  "involvedSlot": 1,
  "key": true,
  "parts": [
    { "text": "Mika", "c": "yellow" },
    { "text": " sent " },
    { "text": "Power Star", "c": "plum" },
    { "text": " to " },
    { "text": "Jesper-SM64", "c": "magenta" },
    { "text": " (" },
    { "text": "Desert Palace - Big Chest", "c": "green" },
    { "text": ")" }
  ]
}
```

Colour names follow Archipelago's default client palette, as in the prototype: my players magenta, others yellow; items plum / slateblue / salmon / cyan by flags; locations green; entrances blue; hint status by meaning.

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Admin UI |
| GET | `/overlay/:slug` | Overlay page (no secrets in it) |
| GET | `/api/profiles` | List profiles with live connection status |
| POST | `/api/profiles` | Create |
| PUT | `/api/profiles/:slug` | Update; restarts its connections if server, password, or slots changed |
| DELETE | `/api/profiles/:slug` | Delete (and its events) |
| POST | `/api/profiles/:slug/enable`, `/disable` | Start/stop connections |
| POST | `/api/profiles/:slug/mode/:mode` | `all`, `mine`, or `toggle` |
| GET | `/api/profiles/:slug/stream` | SSE: `snapshot` (config + recent events + slot legend with colours and online state), then `event`, `config`, `status` |

Never send the password to the overlay or the SSE stream. Return it only from the admin UI's edit view.

Optional `ADMIN_TOKEN` env var: when set, every non-GET endpoint requires `Authorization: Bearer <token>`. Keep overlay and SSE endpoints open so OBS needs no credentials.

## Overlay page

Port the look of `prototype.html` closely: transparent page, legend at the top (my slots with marker colours and online dots, current mode), entries newest at the bottom with older ones fading out at the top, coloured left-edge marker per involved slot, emphasis for `key` events, slide-in for new entries, Atkinson Hyperlegible with system fallbacks. Apply mode filtering in the overlay using `involvedSlot`, so a mode change from the Stream Deck takes effect instantly.

Show a small, unobtrusive notice in the feed when a slot disconnects or a connection is refused. Never show raw errors with server or password details.

## Admin UI

One page, plain and functional: a list of profiles with status dots per slot, a form to create or edit (slots as a comma-separated field is fine), enable/disable, mode buttons, "copy overlay URL", and a link to preview the overlay in a 480 × 810 frame. Dark theme consistent with the overlay.

## Deployment

- `Dockerfile` based on the official Bun image; run as non-root; expose one port (default `8080`, configurable via `PORT`).
- SQLite file at `/data/lighthouse.db`; document the volume.
- `compose.example.yaml` I can drop into my homelab repo for Portainer.
- Health check endpoint (`GET /healthz`).
- **Homelab rollout (decided 2026-11-29):** public GitHub repo (Joxtacy/lighthouse; so no LAN IPs, real player names or secrets in it). CI tests every push to `main` and publishes `ghcr.io/joxtacy/lighthouse` (`latest` and `sha-<commit>`); the homelab runs it as the Portainer stack `lighthouse` (`lighthouse/compose.yml` in the private Joxtacy/homelab-portainer-stacks), updated by redeploying with "re-pull image". The homelab started with a fresh database. Archipelago servers for solo games keep running on the streaming PC; the homelab reaches them and OBS over the LAN, through ufw rules on the PC that admit only the homelab. The image was rebuilt and checked on 2026-11-29 (fresh volume and migrations, health check, non-root, admin token, OBS over the LAN from inside the container, settings surviving a restart).

## Stream Deck

Document in the README how to call the control endpoints from StreamController, e.g. a command action running:

```bash
curl -fsS -X POST http://<homelab-host>:8080/api/profiles/<slug>/mode/toggle
```

(with the `Authorization` header when `ADMIN_TOKEN` is set). StreamController is a Flatpak; mention that it may need `--share=network`, which is usually already granted.

## Testing

- Unit tests for the normaliser (parts → resolved parts and colours), involvement detection, and dedupe, using recorded `PrintJSON` fixtures. The fixtures in `test/fixtures/printjson` come from real captures (`bun run capture`) and the server source, with player names replaced.
- A fake Archipelago server (a few dozen lines on Bun's WebSocket server) that performs the handshake and emits scripted `PrintJSON` packets, used for an integration test of SessionManager: connect, receive, dedupe across two slots, reconnect after drop.
- A `bun run dev:fake` script that starts the service against the fake server, so the overlay can be checked visually without a real multiworld.

Manual checklist before I deploy: overlay renders in OBS at 480 × 810 over my background; mode toggle via curl updates the overlay within a second; restarting OBS restores recent history; a wrong slot name shows "connection refused" without leaking details; changing slots in the admin UI reconnects.

## Milestones

All six were done on 2026-11-29. Commit messages follow Conventional Commits.

1. **Skeleton and protocol:** project setup, config, SessionManager connecting to the fake server and a real server, logging normalised events to the console. Tests for the normaliser and dedupe.
2. **Live overlay:** SSE stream and overlay page ported from the prototype, driven by a hard-coded profile.
3. **Profiles:** SQLite, profile CRUD API, admin UI, enable/disable.
4. **Control:** mode endpoints, config events over SSE, optional admin token.
5. **History:** event persistence and snapshot on connect.
6. **Packaging:** Dockerfile, compose example, README (setup, OBS, Stream Deck).

Stretch:
- **Data package caching by checksum:** done in memory, shared by all profiles (`src/ap/names.ts`). Not on disk: after a restart the packages are fetched again, which takes a few seconds and isn't worth a table.
- **archipelago.gg room URL → current port:** done (see "Progress overlay and room URL").
- **Per-profile colour overrides for slot markers:** not done; nobody has missed it.

## Run timer

Added after v1. A stream timer that replaces LiveSplit for Archipelago runs. It stops automatically when my slots reach their goal, using the server's own goal messages. It never compares against previous runs: no splits, no ahead/behind, no history.

### States and colours

| State | Default colour |
|---|---|
| Not started (`idle`) | grey `#8fa3ad` |
| Running | green `#8fd694` |
| Paused | grey `#8fa3ad` |
| Finished | blue `#8fc9f0` |

Colours are per-profile settings (`#rrggbb`). The defaults are the overlay's muted grey, a soft green, and the prototype's "useful" blue, so they sit well on the sea chart.

### Behaviour

- One timer per profile. Elapsed time = (now − `started_at`) − total paused time, frozen at `finished_at` when finished.
- Manual controls:
  - `start`: idle only.
  - `pause` and `resume`.
  - `toggle`: start, pause or resume, depending on the state.
  - `reset`: from any state.
  - `finish`: running or paused. This is the fallback for when auto-finish can't work.
- Repeating an action whose result is already the current state does nothing and returns 200, e.g. `pause` while paused, `toggle` or `finish` while finished. A Stream Deck press is never an error. An action that makes no sense returns 409, e.g. `pause` while idle.
- Finishing while paused ends the pause first, so the shown time doesn't jump.
- **Auto-start on server countdown:** when a `!countdown` reaches zero, an idle timer starts at the moment the "GO" message arrives, with the same start context as a manual `start` (slots already at goal count as `beforeStart`).
  - Only from idle: a running, paused or finished timer is unchanged, so a stray countdown can't restart a run or wipe a result. No setting; it's always on.
- **Auto-finish on goal:**
  - A `Goal` message for one of the profile's slots records that slot's goal time. The time is when the service received the message; `PrintJSON` has no timestamp of its own.
  - When the finish condition is met, the timer finishes at the time of the goal that completed it.
  - The finish condition is a profile setting:
    - `all` (default): every slot in the profile has reached its goal.
    - `any`: one slot in the profile has.
    - `everyone`: the whole multiworld is done, other players included (see below).
- **Everyone finished (decided 2026-11-29, after a real community game):** `everyone` finishes when every player slot on our team has reached its goal **or released**. In that game two players `!release`d without a goal, so the server's team message never came and the timer ran on. A released world has nothing left to find, so the group treats the game as over.
  - Live: a `Release` message (`type: "Release"`, `team`, `slot`) marks that slot. After every live goal or release the condition is checked again; the timer finishes at that moment, `finishedBy` = the player whose goal or release came last. An auto-release right after a goal changes nothing.
  - Catch-up: the protocol has no way to ask about past releases. For about 150 s after each (re)connect (`CATCH_UP_MS`, long enough for the tracker API's 60 s cache), a player slot with every location checked counts as released (approximate, "when noticed"). Own slots: from `Connected` (checked + missing). Other players: from the tracker API, so only with a room URL. Outside catch-up, 100 % checked means nothing: a player can check everything before their goal and still be playing.
  - The progress overlay's "games finished" still counts goals only (matches the archipelago.gg tracker).
- **Whole multiworld done:** when the last player reaches their goal, the server also sends `Team #<n> has completed all of their games! Congratulations!` (`MultiServer.py` `update_client_status`).
  - It's a `PrintJSON` with **no `type`**, so it's recognised by its exact text and our team number.
  - It finishes an `everyone` timer at that message's time. `finishedBy` is the player whose `Goal` came last.
  - Under `all` and `any` it changes nothing, because the timer has already finished by then.
  - The feed shows it as its own type `TeamGoal`, in both modes.
- Goals count only while the timer is running or paused. Goals while it's idle or finished are ignored.
- Reset clears the timer and the recorded goals.
- Timer state is stored in SQLite as timestamps, so a running timer survives service and OBS restarts.

### Protocol findings (checked against `docs/network protocol.md` and `MultiServer.py` at `8d0b720`)

- **Goal message:** `on_goal_achieved` sends `{"cmd": "PrintJSON", "type": "Goal", "team": t, "slot": s, "data": [{"text": "<name> (Team #n) has completed their goal."}]}` to **every** client. `slot` identifies the slot; the text uses the alias. It arrives once per connected slot, and the existing dedupe handles that.
- **A goal can't be undone:** `update_client_status` refuses to move a slot away from `CLIENT_GOAL` (30).
- **Client status can be read:**
  - `Get` with keys `["_read_client_status_{team}_{slot}"]` returns `Retrieved` with the `ClientStatus` int, where 30 = goal. This needs an authenticated connection; we have one per slot.
  - `SetNotify` on the same key sends a `SetReply` whenever it changes. Not needed while the Goal message covers live play.
  - Slots that never connected read as 0.
- **A goal reached while the service was down:**
  - The status key tells us *that* the slot reached its goal, not *when*. On every `Connected`, each slot connection reads its own status.
  - If it's 30, the timer is running or paused, and no goal is recorded for that slot, the goal is recorded at the time it was detected and marked `approximate`. The admin UI shows these with "≈". (Decision pending: see the plan.)
- **Slots that already reached their goal when the timer starts:** if a slot's last known status is already goal when the timer is started, it's recorded as `beforeStart`. It counts as done for the `all` condition but never finishes the timer by itself. This keeps a restarted run from finishing instantly in a room where a slot already finished.
  - Likewise, if the whole team was already done at start, an `everyone` timer ignores the team-done signal (stored as `team_done_before_start`).
- **Team done while the service was down:** each `Connected` reads the status of every player slot on our team. If all are 30, that counts as an approximate team-done.
  - The server skips the congratulation message if any player never connected; such a slot reads as 0 here too, so the two agree.
- **Release:** `!release` (or auto-release on goal) makes `release_player` broadcast `PrintJSON` `type: "Release"` with `team` and `slot` ("<name> (Team #n) has released all remaining items from their world.") to every client, then check all the slot's remaining locations (one `ItemSend` each). The slot's client status doesn't change, and nothing in data storage records it.
- **Countdown:** `!countdown N` (any player) makes the server broadcast `PrintJSON` `type: "Countdown"` to **every** client: "[Server]: Starting countdown of Ns" (`countdown: N`), then "[Server]: N" … "[Server]: 1" a second apart, then "[Server]: GO" with `countdown: 0` (`MultiServer.py` `countdown`; confirmed by a live capture, `test/fixtures/printjson/countdown-go.json`). `countdown: 0` marks the end. A `!countdown` during a running one only changes the remaining seconds; there is still one GO.
- Side note: the server marks a slot `CLIENT_CONNECTED` (5) the first time anything connects to it, including our TextOnly clients. That has been true since milestone 1 and is harmless; it never touches goal.

### Overlay

- **Page:** `/overlay/:slug/timer`, a separate OBS browser source. Transparent background; only the time is visible, in the state's colour.
- **Format:** `H:MM:SS` with smaller hundredths, e.g. `1:23:45.67`.
  - `font-variant-numeric: tabular-nums`. The bundled Atkinson Hyperlegible has proportional digits by default but includes `tnum`.
  - Same font as the feed.
  - The text scales to fill the browser source, so its size is set by resizing the source. It refits when the hours gain a digit.
- **Live updates:** over the existing SSE stream.
  - A `timer` message is sent on every state change, never as a tick.
  - The snapshot and every `timer` message carry `serverTime`. The page corrects for the clock offset and animates locally with `requestAnimationFrame`.
  - The timer page opens the stream with `?events=0`, so it doesn't receive the feed history or feed events.
- **When finished by a goal:** a small second line under the time shows the slot that finished last, e.g. `Jox_Refunct`, in the finished colour. It isn't shown after a manual finish.

### API

- `POST /api/profiles/:slug/timer/{start|pause|resume|toggle|reset|finish}`, under the same optional `ADMIN_TOKEN` rule as the other write endpoints. Each returns the timer.
- Timer JSON: `{ state, startedAt, pausedAt, pausedMs, finishedAt, finishedBy, goals: [{ slot, at, approximate, beforeStart }], serverTime, elapsedMs }`.
  - `elapsedMs` is computed at `serverTime`.
  - Times are ms since the epoch on the server clock.
- Included in `GET /api/profiles` (as `timer`) and in the SSE snapshot.
- New profile settings, edited via `PUT`:
  - `timerFinishWhen`: `all`, `any` or `everyone`.
  - `timerColors`: `{ idle, running, paused, finished }`.

### Data model

```
profiles  + timer_finish_when    text  default 'all'  -- 'all' | 'any' | 'everyone'
          + timer_color_idle, timer_color_running,
            timer_color_paused, timer_color_finished  text  -- #rrggbb

timers         profile_id pk fk (cascade), state, started_at, paused_at,
               paused_ms, finished_at, finished_by (slot name),
               team_done_before_start 0/1
timer_goals    profile_id fk (cascade), slot_name, at (null if beforeStart),
               approximate 0/1, before_start 0/1, pk (profile_id, slot_name)
```

Goals are keyed by slot name, and the `all` condition uses the profile's current slot list. Changing slots mid-run is allowed; the condition is checked again at the next goal.

### Past runs (added 2026-11-29)

- Every transition into `finished` (goal, team done or manual `finish`) inserts a row into `timer_runs`; reset doesn't touch it. A second `finish` while finished adds nothing.
- Each row keeps what the run meant at the time: the profile's `seed_name` and `room_url`, start and finish times, `elapsed_ms` (pauses excluded), `finished_by` (null for a manual finish) and the finish condition.
- **Auto-reset:** when `roomSeen` notices a different seed (the same moment the feed history is cleared), a finished timer goes back to idle, so a server countdown can start the next run. Running and paused timers are left alone, and the first seed a profile sees changes nothing.
- Migration 6 creates the table and copies a timer that is already finished into it, credited to the profile's last seed.
- `GET /api/profiles` includes `runs` (newest first, 50 at most; older rows stay in the database). `DELETE /api/profiles/:slug/runs/:id` (protected) removes one.

```
timer_runs  id pk, profile_id fk (cascade), seed_name, room_url, started_at, finished_at,
            elapsed_ms, finished_by, finish_when ('all' | 'any' | 'everyone')
```

### Admin UI

For each profile:
- the current timer state and time, live
- the control buttons
- a finish-condition selector (all/any/everyone)
- colour pickers for the four states
- recorded goals, with ≈ for approximate ones
- "Copy timer overlay URL"
- "Past runs": a collapsible list of finished runs with a Delete button each

### Tests

- Unit tests (pure timer module):
  - elapsed time across pause/resume
  - finishing while paused
  - finish condition: all vs any, with two slots
  - goals ignored before start and after finish
  - before-start slots
  - approximate goals
  - reset
  - which repeated actions do nothing and which return 409
- Fake Archipelago server:
  - emits a `Goal` message
  - answers `Get` for `_read_client_status_*`
- Integration tests:
  - two slots reach their goals at different times, and the timer finishes at the second one
  - a goal reached while disconnected is detected on reconnect
  - a running timer survives a restart

### Stream Deck

The README documents StreamController command actions with `curl` for `timer/toggle` and `timer/reset`, like the mode endpoints.

## Progress overlay and room URL

Added after the run timer. A progress panel: checks done out of the total, and games finished, e.g. `12.7% (375/2942)` with `0/6 games finished` underneath.

### Where the numbers come from (checked against `MultiServer.py` and `WebHostLib` at `8d0b720`)

- **Games finished:** exact on any server.
  - The player slots come from `slot_info`, counting type `player` only, not groups or spectators.
  - Their status comes from the `_read_client_status_*` keys read on each connect, kept current by `Goal` messages.
- **Checks: the game protocol only reports the connected slot's own locations.**
  - `Connected.checked_locations` and `missing_locations`, plus `RoomUpdate.checked_locations` deltas.
  - The only source for other players is the `!status` command. Every `!command` is echoed to all players as chat, so polling it is not an option.
- **The web host API** (archipelago.gg, or any self-hosted WebHost) has the rest:
  - `GET /api/room_status/<room>`: `tracker` id and `last_port`, among others.
  - `GET /api/tracker/<tracker>`: per-player checked location lists (`player_checks_done`), `total_checks_done` and `player_status`. Cached server-side for 60 s.
  - `GET /api/static_tracker/<tracker>`: per-player `player_locations_total`. Cached for 300 s.
- **Live updates between polls:** every location check produces an `ItemSend` message to every client on the team (`register_location_checks` → `broadcast_team`). Its `item.player` is the finder and `item.location` the location. The service adds these to per-slot sets of location ids, so counts update instantly and are never counted twice.

### Behaviour

- **New optional profile field `roomUrl`**, e.g. `https://archipelago.gg/room/<id>`.
  - **With it:** totals are fetched once per multiworld (again on a seed change). Checked lists are polled every 60 s while the profile is enabled. Live `ItemSend` checks are merged in between. Scope: the whole multiworld, our team only.
  - **Without it:** checks cover the profile's own slots, exact from `Connected` plus live updates. The overlay labels this "my slots", unless those slots are every player slot in the room (typical for solo play on localhost).
  - Games finished works either way.
- **Room URL and ports:** when `roomUrl` is set, each connection attempt asks `room_status` for `last_port` and connects to `<room host>:<last_port>`. The `server` field is then optional and ignored. This handles archipelago.gg rooms that wake up on a new port.
  - A failed attempt clears the cached lookup, so the next attempt gets the fresh port.
- **Waking rooms:** only `GET /room/<id>` (the room page) wakes a sleeping room (`WebHostLib/misc.py` `host_room`); `room_status` doesn't.
  - Our TextOnly connections don't count as activity: only location checks do (`client_activity_timers`). So rooms still sleep normally.
  - The service never wakes rooms by itself, because that would spin up every enabled profile's idle room repeatedly. The admin page has an explicit **Wake room** button (`POST /api/profiles/:slug/wake`), which requests the room page.

### Overlay, API, admin

- **Page:** `/overlay/:slug/progress`, a separate OBS source.
  - Styled like the feed: a translucent ocean panel and Atkinson Hyperlegible.
  - A bar in the profile's `progressColor` (default teal `#7fc1c6`), with `12.7% (375/2942)` on it and `0/6 games finished` below.
  - Scales to the source like the timer. If checks are unknown, only the games line shows.
- **Stream:** `progress` messages over the existing SSE stream, sent only when the numbers change and throttled to at most one every 250 ms (a release can mean hundreds of checks at once). Included in the snapshot.
- **Progress JSON:** `{ checksDone, checksTotal, gamesDone, gamesTotal, scope: "room" | "mine" | null }`.
  - `scope` is `null` when checks are unknown.
  - Also included in `GET /api/profiles`.
- **New profile fields:** `roomUrl`, `progressColor`. Migration 5 adds `profiles.room_url` and `profiles.progress_color`.
- **Admin page:**
  - A room URL field in the form.
  - A progress summary per profile.
  - A colour picker for the bar.
  - Copy progress overlay URL.
  - Wake room (when a room URL is set).

### Tests

- A fake WebHost (`room_status`, `tracker`, `static_tracker`, room page) next to the fake Archipelago server.
- Port resolution, including a port change.
- Totals from the static tracker.
- Done counts from the tracker merged with live `ItemSend`s without double counting.
- The no-room-URL mode, from `Connected` location lists.
- Games finished.
- A seed change resets the progress.

## Twitch category per OBS scene

Planned and built 2026-11-29 (see Decisions). Tried for real the same day, running locally against my OBS and Twitch: works as intended. Deployed to the homelab the same evening (Portainer stack from `homelab-portainer-stacks`, image from GHCR). When I switch scenes in OBS (e.g. one scene per Archipelago game), the service sets my Twitch stream category to match. Scenes without a mapping leave the category alone.

This is global, not per profile: there is one OBS and one Twitch channel.

### How it fits

```
 OBS on the PC (obs-websocket v5, :4455)      Twitch (id.twitch.tv, api.twitch.tv)
   │ CurrentProgramSceneChanged                 ▲ PATCH /helix/channels
   │ SceneListChanged, SceneNameChanged         │ user token from the device code flow
   ▼                                            │
┌───────────────────────────────────────────────┴──┐
│ lighthouse                                       │
│                                                  │
│  ObsClient ──► SceneCategoryService ──► Helix    │
│                (mapping, debounce)    TwitchAuth │
│                     ▲                            │
│  profiles' slot_info: AP games for suggestions   │
└──────────────────────────────────────────────────┘
```

- **The service connects to OBS**, not the other way round. It uses Bun's built-in WebSocket client and `node:crypto` for the auth hash: **no new dependency**.
  - OBS is often not running. The client retries quietly (backoff 5 s → 60 s) and logs only state changes.
  - Considered instead: a hidden browser source using `window.obsstudio`'s `obsSceneChanged`, which would need no OBS password or open port. Rejected because the source has to be present in every scene, and listing scenes for the admin page needs a higher page permission level.
- **Twitch is reached over plain HTTPS** with `fetch`: device code flow, token refresh, Helix calls. No SDK.

### obs-websocket v5 essentials (checked against `docs/generated/protocol.md`, obs-websocket master)

- JSON over text frames, subprotocol `obswebsocket.json`. Every message is `{ op, d }`.
- Handshake:
  1. Server sends **Hello** (`op 0`): `obsWebSocketVersion`, `rpcVersion` (1), and `authentication: { challenge, salt }` when a password is set.
  2. Client sends **Identify** (`op 1`): `{ rpcVersion: 1, authentication, eventSubscriptions }`. Nothing else may be sent before Identified.
  3. Server replies **Identified** (`op 2`): `{ negotiatedRpcVersion }`.
- Auth string: `base64(sha256(base64(sha256(password + salt)) + challenge))`.
- Subscriptions: `Scenes` only (1 << 2), so `eventSubscriptions: 4`. Nothing high-volume.
- Events (`op 5`, `{ eventType, eventData }`):
  - `CurrentProgramSceneChanged` `{ sceneName, sceneUuid }`: the scene going out on stream. Studio mode's preview (`CurrentPreviewSceneChanged`) is ignored.
  - `SceneListChanged`, `SceneNameChanged` `{ sceneUuid, oldSceneName, sceneName }`: keep the admin page's scene list current.
- Requests (`op 6` `{ requestType, requestId, requestData }` → `op 7` `{ requestStatus: { result, code, comment }, responseData }`): `GetSceneList` (`currentProgramSceneName`, `scenes[]`), sent once after Identified.
- Checked on my PC 2026-11-29: OBS 33.0.3 (Flatpak) reports obs-websocket 5.7.6, `rpcVersion` 1, authentication on.
- Scene order: OBS gives `sceneIndex` 0 to the **bottom** scene of the Scenes dock, so the list is sorted by `sceneIndex` descending to match the dock (confirmed against my OBS 2026-11-29).
- A failed `PATCH` forgets "the last category set", since a timed-out request may still have gone through; the next mapped scene is always sent.
- Close codes: 4009 authentication failed (show "wrong OBS password", retry only every 5 min like AP refusals), 4011 session invalidated (don't auto-reconnect).
- Lighthouse only reads: it never sends a request that changes OBS.

### Twitch essentials (checked against dev.twitch.tv docs)

- **App:** registered by me at dev.twitch.tv (needs 2FA on the account). Device code flow docs say to register as client type **Public**: no client secret is needed, either to get tokens or to refresh them.
- **Device code flow:**
  1. `POST https://id.twitch.tv/oauth2/device` (form) with `client_id`, `scopes=channel:manage:broadcast`. Returns `device_code`, `user_code`, `verification_uri` (`https://www.twitch.tv/activate?public=true&device-code=…`), `expires_in` (1800), `interval` (5).
  2. The admin page shows the code and the link. I open it on any device and approve.
  3. The service polls `POST https://id.twitch.tv/oauth2/token` (form: `client_id`, `scopes`, `device_code`, `grant_type=urn:ietf:params:oauth:grant-type:device_code`) every `interval` seconds. `400 authorization_pending` means keep waiting. Success returns `access_token`, `refresh_token`, `expires_in`, `scope`.
  - The service is the one polling, so this works the same when it runs in Docker on the homelab.
- **Tokens:**
  - Access tokens last about 4 h. Refresh with `POST /oauth2/token` (`grant_type=refresh_token`, `client_id`, `refresh_token`); no secret for a Public client.
  - **Public clients' refresh tokens expire 30 days after they're generated, and a device-flow refresh token is one-time use.** Each refresh returns a new one. So the service refreshes on a schedule (daily, and whenever the access token is near expiry) rather than only when I stream, which keeps the link alive however rarely I go live. If the service is down for 30+ days, I link again. (*Verify* that there's no absolute lifetime cap across refreshes.)
  - Twitch requires apps to call `GET https://id.twitch.tv/oauth2/validate`; the validate-tokens page (not re-read) says on startup and hourly. Do both; a 401 from validate or Helix triggers one refresh, then "Twitch link expired" in the admin page.
  - On unlink: `POST /oauth2/revoke`, then forget the tokens.
- **Helix** (headers `Authorization: Bearer <token>`, `Client-Id`):
  - `GET /helix/users` (no params) → my `id` and `login`, once after linking.
  - `GET /helix/search/categories?query=…&first=10` → `id`, `name`, `box_art_url`. Accepts a user token, so search works only after linking.
  - `PATCH /helix/channels?broadcaster_id=<my id>` with JSON `{ "game_id": "…" }` → 204. Needs `channel:manage:broadcast`. An unknown id is silently ignored by Twitch; `"0"` would clear the category (never used: unmapped means "leave alone").

### Behaviour

- **Scene change:** on `CurrentProgramSceneChanged`, wait until the scene has been on program for **3 s** (debounce, so clicking through scenes only changes the category once). Then:
  - Unmapped scene: do nothing.
  - Mapped scene whose category is the last one we set: do nothing.
  - Otherwise: `PATCH` the channel. Record the result (time, scene, category, or error) for the admin page.
- **Always, streaming or not** (decided 2026-11-29). There's no rate-limit concern: Helix allows about 800 requests a minute per app and user, and the debounce caps us at 20. Changing the category offline is invisible to viewers. It also means the category is already right when I go live, so the "went live" notification carries it, with no race against a change made at stream start.
- **On (re)connect to OBS:** the current program scene is treated like a scene change. "Last one we set" is kept in memory only, so after a service restart the first mapped scene is sent once more. That's harmless.
- **Auto switch:** a global on/off setting, stored in SQLite, default on. Off means the mapping is kept but nothing is sent. It's there for switching scenes without touching the category; the admin page and the Stream Deck can flip it. Turning it on applies the current scene (unless that's the last category sent).
- **Manual changes on Twitch** are not detected. The next mapped scene change wins, or **Apply now** (admin page / Stream Deck) re-sends the current scene's category.
- **Errors** (Twitch down, link expired) never block anything else in the service. They show in the admin page and the log; no retry loop beyond the next scene change.

### Mapping and suggestions

- **Mapping:** `scene name → Twitch category (id, name, box art URL)`. Keyed by **scene name** (decision 3). A rename seen live (`SceneNameChanged`) moves the mapping along with it.
- **AP games:** the games of my own slots, from `slot_info` of each enabled profile's current connection. So suggestions are only there while a profile is connected (which is when I'm setting this up anyway).
- **Suggestions:** for each AP game, the service runs a Twitch category search and keeps the top results (cached in memory per game name).
  - A scene that is unmapped and whose name contains an AP game name (case- and punctuation-insensitive, e.g. scene "SM64 – Super Mario 64" and game "Super Mario 64") shows that game's top match as **Suggested**, with Accept. Nothing is saved until I accept.
  - When I edit a scene, the picker lists the AP games' matches first, then a free search box (debounced, 10 results with box art). This is how I fix games whose names differ on Twitch, e.g. AP "A Link to the Past" → Twitch "The Legend of Zelda: A Link to the Past".
- Scenes come from OBS while it's connected. Mapped scenes that OBS doesn't report (OBS off, scene deleted) are still listed, greyed out, with a Remove button.

### Admin page

A new section "Twitch category per OBS scene", above or below the profiles:
- Status line: OBS (connected · not running · wrong password · not configured) and the current scene.
- Twitch: **Link Twitch** → shows the code in large text and the activate link, and updates by itself once approved. When linked: "Linked as <login>", **Unlink**. Errors such as "link expired, link again".
- Auto switch on/off, and the last change ("Super Metroid, 20:14" or the error).
- Scene table: name (current one highlighted), category with box art, Change / Clear, suggestion with Accept.
- The admin page already polls the API; this section uses the same polling. While a Twitch link is pending it polls faster (every 2 s).

### Config (env, like the rest)

| Variable | Meaning |
|---|---|
| `OBS_URL` | e.g. `ws://192.168.1.20:4455`. Unset = the OBS part is off. |
| `OBS_PASSWORD` | obs-websocket password. |
| `TWITCH_CLIENT_ID` | Client ID of my Twitch app. Unset = the Twitch part is off. |

Tokens are **not** env vars: they rotate, so they live in SQLite in plain text, like the AP passwords (LAN-only service). Tests point the clients at fake servers through constructor options, not env.

### API (proposed)

| Method | Path | |
|---|---|---|
| GET | `/api/scenes` | `{ obs: { state, currentScene }, twitch: { state, login, pending: { userCode, verificationUri, expiresAt } \| null }, auto, lastChange, scenes: [{ name, current, live, category, suggestion }], apGames: [{ game, matches }] }`. No tokens. |
| PUT 🔒 | `/api/scenes/:name/category` | `{ id, name, boxArtUrl }`. Saves the mapping. If it's the current scene and auto switch is on, applies it now. |
| DELETE 🔒 | `/api/scenes/:name/category` | Removes the mapping. |
| GET | `/api/twitch/categories?query=` | Proxied category search (10 results). 409 when Twitch isn't linked. |
| POST 🔒 | `/api/twitch/link` | Starts the device code flow; returns the pending code. |
| DELETE 🔒 | `/api/twitch/link` | Revokes and forgets the tokens. |
| POST 🔒 | `/api/scenes/auto/:action` | `on`, `off` or `toggle`, for the Stream Deck. Returns `{ auto }`. |
| POST 🔒 | `/api/scenes/apply` | Re-sends the current scene's category now, even if it's the last one set or auto switch is off. 409 if unmapped or not linked. |

Scene names go in the path URL-encoded (`encodeURIComponent`), since they can contain spaces and slashes.

### Data model (migration 7)

```
settings          key text pk, value text            -- 'scene_category_auto' = '1' | '0'
twitch_auth       id integer pk check (id = 1),      -- one row at most
                  user_id, login, access_token, refresh_token,
                  expires_at (ms), scopes (JSON), linked_at
scene_categories  scene_name text pk, game_id, game_name, box_art_url, updated_at
```

### Code layout

- `src/obs/client.ts`: obs-websocket connection, auth, requests by id, events, reconnect.
- `src/twitch/auth.ts`: device code flow, refresh schedule, validate, revoke.
- `src/twitch/helix.ts`: users, search, modify channel.
- `src/scenes/store.ts`, `src/scenes/service.ts`: mapping storage; the glue (debounce, auto switch, last change, suggestions).

### Tests

- Fake OBS server (Bun WS): Hello with salt/challenge, checks the auth string, closes 4009 on a wrong password, answers `GetSceneList`, emits scripted scene events.
- Fake Twitch (Bun HTTP): device endpoint, token endpoint answering `authorization_pending` twice then success, refresh (old refresh token rejected after use), validate, users, search, channels PATCH recording calls.
- Unit/integration:
  - auth string; reconnect after OBS closes; wrong password backs off
  - debounce: three quick scene changes → one PATCH for the last scene
  - unmapped scene → no PATCH; same category as last → no PATCH
  - OBS (re)connect → the current scene is applied once
  - auto off → nothing; apply now → PATCH even when it's the last category set
  - token near expiry is refreshed before a PATCH; 401 → one refresh and retry
  - device flow end to end; unlink revokes
  - suggestion matching of scene names to AP game names

### Setup on my side

**Twitch app** (once):
1. Twitch account needs a verified email and **two-factor authentication** (Settings → Security and Privacy).
2. https://dev.twitch.tv/console/apps → **Register Your Application**:
   - Name: anything unique across Twitch, e.g. `lighthouse-<me>`.
   - OAuth Redirect URLs: `http://localhost`. It's required by the form but unused by the device code flow.
   - Category: whatever fits best (e.g. a broadcaster tool); it doesn't matter.
   - Client Type: **Public**. Choose this at creation; I don't expect it can be changed later.
3. Copy the **Client ID** into `TWITCH_CLIENT_ID`. No client secret is needed.

**OBS** (OBS 28+ includes obs-websocket 5, also in the Flatpak; check that *Tools → WebSocket Server Settings* exists):
1. Tools → WebSocket Server Settings → **Enable WebSocket server**, port **4455**, **Enable Authentication** on, and generate a password. Put the URL and password in `OBS_URL` / `OBS_PASSWORD`. *Show Connect Info* shows the PC's IP.
2. If the service runs on the homelab, the PC has to accept TCP 4455 from it. If a firewall is active (`sudo ufw status`), allow just the homelab: `sudo ufw allow from <homelab-ip> to any port 4455 proto tcp`.
3. In `OBS_URL`, use the PC's LAN IP or a hostname the router's DNS serves. `.local` (mDNS) names usually don't resolve inside Docker containers.
4. Running the service on the PC itself (`bun run start`): `OBS_URL=ws://localhost:4455`.

The obs-websocket password gives full control over OBS (start streaming, switch scenes…) to anyone on the LAN who has it. Lighthouse only reads.

Done 2026-11-29: Public app created (its own app, not shared with Joxtabot), OBS WebSocket server enabled with a password, values in a local `.env` (gitignored and dockerignored; Bun loads it by itself).

### Decisions (2026-11-29)

1. **Switch always**, not only while streaming. No rate-limit risk, nothing visible to viewers offline, and the category is right before going live. No `Outputs` subscription.
2. **Public client.** The service refreshes daily to keep the 30-day refresh token alive; after 30+ days of downtime I link again.
3. **Map on scene names.** Live renames are followed; renames while the service is offline show the scene as unmapped, with the old mapping listed greyed out.
4. **No per-AP-game memory of corrections** for now. The scene mapping already remembers them.
5. **OBS and Twitch settings in env.** They only change when restarting the service.
6. **Stream Deck:** `POST /api/scenes/auto/toggle` and `POST /api/scenes/apply` are included (the admin page needs the same actions anyway) and documented in the README next to the other curl examples.

## Active profile

Planned and built 2026-11-29. All three open questions were decided as proposed (see the end of this section).

### Why

Every overlay URL and Stream Deck command contains a profile's slug, so OBS and the Stream Deck are tied to one profile. I switch between solo games (a server on my PC, `<pc-ip>:38281`) and archipelago.gg games with friends (a room URL, other slots). Today that means editing one profile's server, room URL and slots each time, or re-pointing every OBS source and Stream Deck button.

With an **active profile**, OBS and the Stream Deck point at stable addresses that follow whichever profile is active. Switching is one click or one Stream Deck press. Each profile keeps its own settings, history, timer and past runs.

### How it works

- **`active` becomes a reserved slug** that stands for the active profile wherever it makes sense. Existing pages and commands only change `<slug>` to `active`:
  - Overlays: `/overlay/active`, `/overlay/active/timer`, `/overlay/active/progress`.
  - Stream Deck: `/api/profiles/active/mode/:mode`, `/api/profiles/active/timer/:action`, `/api/profiles/active/wake`.
  - The overlay pages work almost unchanged: they already take the slug from the path and open `/api/profiles/<slug>/stream`.
- **Profile URLs keep working** (`/overlay/solo-games` etc.), for anyone who wants a fixed one.
- **Making a profile active** (`POST /api/profiles/:slug/activate`, admin page, Stream Deck):
  - sets it as the active profile;
  - enables it and **disables every other profile**, so only the game I'm playing connects, and idle profiles stop retrying sleeping rooms or a local server that isn't running (see open question 1);
  - is a no-op that still returns 200 when it's already active (it still makes sure the others are disabled). A Stream Deck press is never an error.
- **Timers aren't touched** by a switch. A running timer is stored as timestamps, so it keeps counting while its profile is disabled, as it does today when a profile is disabled. Switching mid-run is unusual; pause first if needed.
- **The first profile created** becomes active when none is. **Deleting the active profile** leaves none active.
- **No active profile** (fresh install, or after deleting the active one): the `active` overlays show nothing, and the control aliases answer 409 "no active profile". No explicit "deactivate" (see open question 3).
- **Twitch category suggestions** come from the running profiles, so after this they follow the active profile only.

### The `active` stream

`GET /api/profiles/active/stream` (also with `?events=0`) follows the active profile:

- On connect: the active profile's normal snapshot, then its live messages (`event`, `status`, `config`, `timer`, `progress`), exactly as its own stream would send them.
- **On a switch:** a fresh `snapshot` for the new profile, then only its messages. The feed page already replaces everything on a snapshot (config, legend, history), so the switch is instant and needs no reload.
- **With no active profile:** an empty snapshot: the default display config, no slots, no events, `timer: null`, `progress: null`. The stream stays open, so the next activation shows up immediately.
- Small page changes:
  - the timer page hides the time when a snapshot has `timer: null` (today it keeps the previous one);
  - the feed page hides the legend when there are no slots;
  - the progress page already hides itself on `null`.
- Implementation: a subscriber that holds a hub subscription for the current active slug and swaps it (unsubscribe, subscribe to the new slug, which sends the snapshot) when ProfileService reports a change. Deleting the active profile swaps to the empty state instead of closing the stream.

### API

| Method | Path | |
|---|---|---|
| POST 🔒 | `/api/profiles/:slug/activate` | Makes it the active profile, enables it and disables the others. Returns the profile. |
| GET | `/overlay/active`, `/overlay/active/timer`, `/overlay/active/progress` | The overlay pages, following the active profile. Served even when none is active. |
| GET | `/api/profiles/active/stream` | The stream above. |
| POST 🔒 | `/api/profiles/active/mode/:mode`, `/timer/:action`, `/wake` | Same as with a slug, for the active profile. 409 when none is active. |

- `GET /api/profiles`: each profile gets `active: true|false` (additive).
- Other endpoints don't take `active` (`GET`/`PUT`/`DELETE /api/profiles/active`, runs, enable/disable): it's a reserved slug, so they answer 404 as for any unknown profile.

### Data model

No migration: the active slug is stored in the `settings` table from migration 7 (key `active_profile`). The settings queries move out of `SceneStore` into a small shared `SettingsStore`.

Creating a profile with the slug `active` is rejected ("reserved"). Neither of my instances has a profile with that slug.

### Admin page

- The active profile's card gets an **Active** badge. The others get a **Make active** button (its hint: "disables the other profiles").
- A bar at the top: "Active: Solo games", with **Copy** buttons for the three `active` overlay URLs, so OBS is set up once.
- With no active profile, the bar says so and asks to make one active.

### Stream Deck (README)

One button per profile, e.g. "Solo" and "Friends":

```bash
curl -fsS -X POST -H "Authorization: Bearer <token>" http://<homelab>:8080/api/profiles/solo-games/activate
```

The timer and mode buttons use `active` in place of the slug, so they never need changing again.

### Using it

- Keep a **solo** profile (server `<pc-ip>:38281`, my solo slots) and a **friends** profile (room URL, my slots in that game).
- For a new game with friends, edit the friends profile's room URL and slots. Its history clears and a finished timer resets on the new seed (existing behaviour), and its past runs keep each game's room link. A new profile per group game works too.
- Point OBS's browser sources at the `active` URLs once. After deploying this, press **Make active** once on the profile in use (existing profiles start with none active).

### Tests

- Activating: sets the active profile, enables it, disables the others; repeating it is a no-op.
- The active stream: snapshot of A; A's events arrive; activate B → snapshot of B, then B's events and not A's; `?events=0` respected; deleting B → empty snapshot, and the stream stays open; activating A again → A's snapshot.
- Control aliases act on the active profile, and answer 409 when none is active.
- `active` rejected as a slug; the first profile created becomes active.
- Manual: in OBS, pressing a "make active" Stream Deck button switches the feed, timer and progress sources within a second, with no source refresh.

### Decisions (2026-11-29, all as proposed)

1. **Should activating disable the other profiles?** Yes: only the game being played connects, and nothing retries in the background. The alternative leaves the other profiles' enabled state alone. That's only useful for following two multiworlds at once, which nothing on stream shows.
2. **Name: `active` or `live`?** `active`: "live" reads like being live on Twitch, and the Twitch feature already talks about the scene "on program".
3. **An explicit "deactivate"** (no active profile, so the overlays go empty)? No: hiding the OBS sources or switching scenes does that already, and disabling the active profile stops its connections.

## Category from my slot's game

Planned and built 2026-11-29, as an extension of "Twitch category per OBS scene".

### Why

My scenes don't name games: `Playing Game 1` and `Playing Game 2` each nest an `[S] Game 1` / `[S] Game 2` scene with a game capture, and which game that is changes with every multiworld. A fixed scene → category mapping would need redoing per multiworld.

### How it works

- A scene can be mapped to **"the game of my slot N"** (1-based, in the order of the **active profile**'s slot names), besides a fixed category or nothing.
- When such a scene goes on program: active profile → its Nth slot name → that slot's game (from `slot_info`, which the service has once the profile connected) → the game's Twitch category.
- **Game → category is remembered per Archipelago game** (`game_categories`), across profiles and multiworlds. The first time a game comes up, the service searches Twitch and uses the best match straight away, stored as **unconfirmed**. The admin page lists the active profile's games with their categories; **Change** (pick another) or **Confirm** marks it confirmed. *Decided:* use the best match straight away rather than waiting for confirmation (most games match on the first try; a bad match is visible in the admin page).
- **Left alone** (category unchanged): no active profile, no Nth slot, the slot's game not known yet, no Twitch match.
- **Re-checked** (the current scene is applied again, still deduplicated by "the last category set") when: the active profile changes; the active profile's slots connect (the game becomes known); a game's category is changed while its scene is on program.
- Nested scenes need nothing: only the program scene counts, and `[S] …` scenes are never on program. They just stay unmapped.
- The convention on my side: each profile lists the slot shown in `Playing Game 1` first, `Playing Game 2`'s second.

### API (changes)

- `PUT /api/scenes/:name/category` also accepts `{ "slot": N }`. Scene mappings are `{ scene, kind: "category", category }` or `{ scene, kind: "slot", slot }`.
- `GET /api/scenes`:
  - each scene: `kind` (`none` | `category` | `slot`), `slot`, `game` (the slot's game, when known), `category` (the fixed category, or the one the slot's game resolves to);
  - `apGames` is replaced by **`games`**: the active profile's slots in order, `{ slot, slotName, game, category, confirmed, matches }`.
- New: `PUT 🔒 /api/games/:game/category` with `{ id, name, boxArtUrl }` remembers (and confirms) a game's category.

### Data model (migration 8)

```
scene_mappings   scene_name pk, kind ('category' | 'slot'), game_id, game_name, box_art_url (category),
                 slot (slot, ≥ 1), updated_at          -- replaces scene_categories, whose rows are copied over
game_categories  ap_game pk, game_id, game_name, box_art_url, confirmed 0/1, updated_at
```

## Monitoring and backups

Planned 2026-11-29, built 2026-11-30 as planned. The database now holds things worth keeping: past runs, every game's confirmed Twitch category, the scene settings and the Twitch link. And nothing tells me when Lighthouse is down, or when the Twitch link is about to expire, until a stream goes wrong.

Both fit what the homelab already does (see the homelab README, "Alerts" and "Minecraft"): Prometheus in `promon` scrapes each app's `/metrics`, alert rules live in the app's repo with promtool tests and are copied to `promon/prometheus/`, Alertmanager sends them to ntfy. Backups sit next to the data on the same server, kept 14 days, like Minecraft's.

### Backups

- **Daily, made by Lighthouse itself** with `VACUUM INTO`: a consistent copy while the service runs (WAL included), compacted, and a plain SQLite file to restore. No sidecar container, no `sqlite3` binary in the image.
- **Before every migration** too: opening a database with an older schema first copies it to `lighthouse-<time>-pre-v<N>.db` (N: the old version). If that copy fails, the database isn't migrated and the service doesn't start. That's the backup that matters most, since a migration is the only thing that rewrites tables.
- **Where:** `BACKUP_DIR`, default `backups/` next to the database (`/data/backups` in Docker, so in the stack's `data` volume). Files are `lighthouse-<yyyymmdd>T<hhmmss>Z.db` (UTC; the time in the name is what counts, not the mtime), written to `<name>.tmp` and renamed, so a half-written file never counts. Leftover `.tmp` files are deleted at start.
- **When:** an hourly check makes a backup when the newest one is over 24 hours old. So the first start makes one, and restarts and redeploys don't add more.
- **Kept:** the newest `BACKUP_KEEP` files (default 14; `0` turns backups off). Pre-migration copies count towards it.
- **What it protects against:** a bad migration, a corrupted file, deleting a profile by mistake. Not the server's disk dying: they're on the same disk, as Minecraft's are. An off-server copy can come later if I want one.
- **Restore** (README): stop the stack, copy the backup over `lighthouse.db`, delete `lighthouse.db-wal` and `-shm`, start it. Backups hold the Twitch tokens, like the database.

### Metrics

`GET /metrics`, Prometheus text format, written by hand (no client library). Open like `/healthz`: nothing in it is secret.

| Metric | |
|---|---|
| `process_start_time_seconds` | Standard; shows restarts in Grafana. |
| `lighthouse_obs_connected` | 1 when obs-websocket is online. Not alerted on: OBS is closed when I'm not streaming. |
| `lighthouse_twitch_linked` | 1 when linked (only with `TWITCH_CLIENT_ID` set). |
| `lighthouse_twitch_refreshed_timestamp_seconds` | When the tokens were last refreshed. Refreshing daily keeps the 30-day refresh token alive; if it stops, this goes stale long before the link expires. |
| `lighthouse_backup_newest_timestamp_seconds` | The newest backup's time (0 if none). |
| `lighthouse_backup_count` | Backups in `BACKUP_DIR`. |

### Alerts (`deploy/prometheus-alerts.yml`, with `deploy/prometheus-alerts.test.yml`, run in CI with promtool)

All `warning`: Lighthouse only matters while I stream, so nothing here should wake me at night.

| Alert | When |
|---|---|
| `LighthouseDown` | `up{job="lighthouse"} == 0` for 5 minutes. |
| `LighthouseMissing` | No `lighthouse` scrape target for 10 minutes. |
| `LighthouseBackupStale` | The newest backup is over 2 days old (or there is none), for an hour. |
| `LighthouseTwitchUnlinked` | Not linked for 15 minutes: the link expired or was rejected. Link again in the admin page. |
| `LighthouseTwitchRefreshStale` | Linked, but the tokens weren't refreshed for 3 days: the link expires in under 27. |

### Homelab changes (Joxtacy/homelab)

- `promon/prometheus/prometheus.yml`: a `lighthouse` scrape job on the homelab's port 8080, every 30 s, and `lighthouse-alerts.yml` under `rule_files:`.
- `promon/prometheus/lighthouse-alerts.yml` and `lighthouse-alerts.test.yml`, copied from this repo. deploy.sh runs promtool on them before reloading Prometheus. **Change the rules here first**, then copy them.
- README: a Lighthouse section (alerts, where the backups are), pointing here for restoring.

### Code layout

- `src/backup.ts`: `backupName`, `listBackups`, `backupInto` (VACUUM INTO a temporary file, then rename) and `BackupService` (start/stop, `runIfDue`, `backupNow`, `stats`).
- `src/db.ts`: `openDatabase(path, { backupDir, log, now })` makes the pre-migration copy.
- `src/http/metrics.ts`: `renderMetrics(MetricsSource)`; each part is null when not configured, and its metrics are left out.
- `src/main.ts`: `ServiceOptions.backup`, `Service.backups`; `TwitchAuth.refreshedAt()` feeds the Twitch metric.

### Config

| Variable | Default | |
|---|---|---|
| `BACKUP_DIR` | `backups` next to `DB_PATH` | Where backups go. |
| `BACKUP_KEEP` | `14` | Backups kept; `0` turns them off. |

### Tests

- Backup: makes a readable copy with the same rows; none when the newest is under 24 h old; prunes to `BACKUP_KEEP`; `0` makes none; a leftover temporary file is ignored and cleaned up.
- Pre-migration copy: opening a v7 database leaves a `pre-v7` copy that still opens at v7; a fresh or current database makes none.
- `/metrics`: the text format parses, values follow OBS state, the Twitch link and backups.
- Alert rules: promtool tests for each alert firing and not firing.

## Duplicate a profile

Planned and built 2026-12-01.

For a new game with friends that should keep its own history and past runs, a copy of the friends profile is quicker than filling in a new one.

- Each profile card gets a **Duplicate** button. It opens the **New profile** form filled from that profile:
  - name "<name> copy", and the slug follows the name as usual;
  - server, room URL, password, slots, mode, text size and entries copied;
  - **Enabled unchecked**, so the copy doesn't connect next to the active profile. Edit it, save, then **Make active**.
- The timer and progress settings (finish rule, timer colours, progress colour) are copied too, sent with the create request although the form doesn't show them.
- Not copied: history, timer state, past runs, the active flag.
- **No API change:** the page reads the profile (with its password, behind the admin token like **Edit**) and creates the copy with `POST /api/profiles`.
- Tests: an API test does what the page does (GET, then POST with the copied fields) and checks the copy is disabled, with the settings and no runs.

## Chat overlay

Planned and built 2026-12-01.

My Twitch chat as an OBS browser source, styled like the feed, so viewers on the VOD and in the stream see chat without me showing Twitch's popout.

### How it fits

- **Reading chat: EventSub over WebSocket**, which Twitch now prefers over IRC ("The preferred method of viewing and sending chats on Twitch is through EventSub and Twitch API", dev.twitch.tv/docs/chat). It uses the Twitch link Lighthouse already has, written by hand like the obs-websocket client (no dependency).
- **Chat is per channel, not per profile:** one overlay, `/overlay/chat`, whichever profile is active. Its settings are global, in the `settings` table.
- **Messages are kept in memory only** (the last 100), so a reloaded overlay shows recent chat, but nothing of other people's is written to disk. A restart starts empty.
- **Relinking once:** reading chat needs the scope `user:read:chat`, which the current link doesn't have. Linking asks for it from now on; the admin page shows **Link again for chat** while the stored link lacks it. The category switching keeps working meanwhile.

### EventSub essentials (checked against dev.twitch.tv/docs/eventsub, 2026-12-01)

- Connect to `wss://eventsub.wss.twitch.tv/ws`. The first message is `session_welcome` with `payload.session.id`. Within **10 seconds**, create the subscriptions with `POST /helix/eventsub/subscriptions`, transport `{ method: "websocket", session_id }`, using the user token.
- Subscriptions, all version `1`, condition `{ broadcaster_user_id: me, user_id: me }`, scope `user:read:chat`:
  - `channel.chat.message`: a message;
  - `channel.chat.message_delete`: a moderator deleted one;
  - `channel.chat.clear`: chat cleared;
  - `channel.chat.clear_user_messages`: a user timed out or banned.
- **Keepalive:** if nothing (notification or `session_keepalive`) arrives within `keepalive_timeout_seconds`, the connection is dead: reconnect and subscribe again. Missed messages are not replayed.
- **`session_reconnect`:** connect to its `reconnect_url` as given and close the old socket only after the new one's welcome. Subscriptions carry over.
- **Close codes:** 4000 to 4007 (e.g. 4003: no subscription within 10 s). The client never sends anything but Pong.
- **Limits:** 3 connections per user token, 300 subscriptions per connection. We use one connection and four subscriptions.
- **The message payload:**
  - the chatter: `chatter_user_id`, `chatter_user_name`, `chatter_user_login`, plus `color` (may be empty) and `badges[]` (`set_id`, `id`, `info`);
  - `message_id`;
  - `message.text`, and `message.fragments[]` with `type`: `text`, `emote` (`id`, `format`: `static` and/or `animated`), `mention`, `cheermote` or `gif`;
  - `message_type`, e.g. `channel_points_highlighted`;
  - `reply`, with the parent's user name;
  - `/me`: the text is wrapped in `\u0001ACTION … \u0001`.
- **Emote images:** `https://static-cdn.jtvnw.net/emoticons/v2/{id}/{static|animated}/dark/{1.0|2.0|3.0}`.
- **Badge images:** `GET /helix/chat/badges/global` and `/helix/chat/badges?broadcaster_id=` (no scope needed), with `set_id` → `versions[]` → `image_url_1x/2x/4x`. Fetched at connect and refreshed daily.

### Behaviour

- **Each message is turned into a display shape on the server:**
  - `{ id, at, name, color, badges: [{ url, title }], parts, action, replyTo, highlighted }`;
  - `parts` are text, emote (an image URL) or mention;
  - cheermotes and gifs show as their text.
  - **Name colour:** a user without a colour gets a fixed one from their name (Twitch's default palette), so it doesn't change between messages. Colours too dark for the navy panels (e.g. `#0000FF`) are lightened until they reach a relative luminance of 0.25.
  - **Replies:** the leading `@parent` mention is dropped, since the "↪ name" line already says it.
- **Deletes:** a deleted message, a timed-out user's messages and a cleared chat disappear from the overlay too.
- **Filters** (settings):
  - **hide users**, e.g. bots, by login;
  - **hide `!commands`**.
- **Look, like the feed:**
  - entries newest at the bottom, older ones fading out at the top, with a slide-in;
  - Atkinson Hyperlegible, transparent page;
  - the name in the user's colour (and a 3 px left border in it, like the feed's slot marker), badges before it, and emotes inline at 1.6× the text height with negative margins, so lines don't spread apart;
  - `/me` in italics, and a small "↪ name" line above replies;
  - highlighted messages get the feed's key-event emphasis.
- **Settings in the admin page:** text size, messages shown (1 to 100), hide users, hide commands, and fade out after N seconds (0: messages stay until pushed out). Hiding a user also removes their messages already shown.
- **States**, shown in the admin page:
  - not configured (no `TWITCH_CLIENT_ID`);
  - not linked;
  - link lacks the chat scope;
  - connecting;
  - connected;
  - offline (retrying with backoff, 5 s → 60 s).
- **Metric:** `lighthouse_chat_connected`. Not alerted on: a disconnect at night doesn't matter.

### API

| Method | Path | |
|---|---|---|
| GET | `/overlay/chat` | The overlay page. |
| GET | `/api/chat/stream` | SSE: `snapshot` (settings and recent messages; sent again after every settings change, instead of a `config` message), then `message`, `delete` (ids), `clear`. |
| GET | `/api/chat` | `{ state, settings, overlayPath }`, for the admin page. |
| PUT 🔒 | `/api/chat/settings` | `{ fontSize?, maxMessages?, hideUsers?, hideCommands?, fadeAfterSeconds? }` |
| POST 🔒 | `/api/chat/clear` | Clears the overlay only (not Twitch chat), e.g. from the Stream Deck before going live. |

### Data model

No migration: settings as JSON under the key `chat_overlay` in `settings`. The scopes are already stored with the link (`twitch_auth.scopes`).

`chat` is now a reserved profile slug, like `active`: Bun's static route `/overlay/chat` wins over `/overlay/:slug`.

### Code layout

- `src/twitch/eventsub.ts`: the WebSocket client (welcome, subscribe, keepalive, reconnect, dedupe by message id).
- `src/twitch/auth.ts`: emits `link` when a link is made or lost, and reports `missingScopes`.
- `src/chat/message.ts`: the message normaliser (event → display shape) and the colour handling.
- `src/chat/service.ts`: settings, badges (global, then the channel's, refetched daily), recent messages, filters, and the subscribers of the stream. Starts and stops the EventSub client as the link changes.
- `public/chat.html`, `chat.js`, `chat.css`; the admin page's **Chat overlay** section and **Link again for chat**.
- `bun run dev:fake`: its fake Twitch chats every 3.5 s once linked.

### Tests

- A fake EventSub server added to `test/fake-twitch.ts` (with per-token scopes and badge endpoints), covering, in `test/chat.test.ts`:
  - welcome, then the subscription requests checked;
  - notifications;
  - keepalive timeout leading to reconnect and resubscribe;
  - `session_reconnect` switching sockets without losing messages;
  - a missing scope leading to "link lacks the chat scope".
- The normaliser:
  - text, emotes (animated preferred), mentions, cheermotes;
  - `/me`, replies, empty colour.
- Deletes, clears, filters, and the snapshot on connect.
- Revocation starts over; unlinking closes the socket.
- Checked by eye in headless Firefox against the fake: the overlay, the admin section, and the "link again" state.
- Still to check live: in OBS, messages from a second account show within a second, with emotes and badges.

### Decisions (2026-12-01, all as proposed)

1. **Size and place:** a column like the feed, 480 wide, height to taste; the page fills whatever size it's given.
2. **Fade out:** a setting, default 0 (messages stay until pushed out).
3. **Hidden users:** the list starts empty; `!commands` hidden by default.
4. **Third-party emotes** (7TV, BTTV, FFZ): wanted, but later (next on the list). Twitch sends them as plain text, so the normaliser keeps text parts separate from emotes, and a later pass can swap known words for images without changing the message shape.

## Working agreements

- The repo uses **jj** (colocated with git). Use `jj` for version control: `jj describe -m "…"` then `jj new` at milestone boundaries, `jj st` / `jj log` to inspect. Conventional Commits. Push (`jj bookmark set main -r @-`, `jj git push -b main`) only when I ask.
- The repo is public: no LAN IPs, real player names or secrets in code, tests or docs. Use placeholders like `<pc-ip>` and `homelab`.
- Keep the prototype's visual design unless I ask otherwise.
- Prefer small, readable modules over abstraction. No ORM; plain SQL with prepared statements.
- When protocol behaviour is uncertain, check the protocol doc, note what you found in a comment, and tell me, rather than guessing.
- Stop and ask if a decision affects the API shape, the data model, or adds a dependency.

## Early decisions

These were the open questions before milestone 1, all settled as assumed:

1. **Runtime:** Bun.
2. **One profile, one multiworld:** a profile's slots are all on one server. Following several multiworlds means several profiles (only the active one connects, see "Active profile").
3. **History on a fresh overlay:** the snapshot carries the stored history (`HISTORY_SIZE`), and the overlay shows the newest `max_entries` of it that fit the current mode, so switching modes still shows a full list.
