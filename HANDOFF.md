# Lighthouse (formerly AP Feed) — handoff

> Renamed from ap-feed to lighthouse on 2026-11-29, as the project grows from an Archipelago feed into general stream tools (next: Twitch category per OBS scene).

A small self-hosted service that connects to Archipelago multiworld servers on my behalf and serves a live, OBS-ready item feed. It replaces a single-file prototype (`prototype.html`, in this repo) that does everything in the browser and is configured through a long URL.

Read this whole document and `prototype.html` before writing code. Then propose a short plan for milestone 1 and wait for my go-ahead.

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

Proposed: **TypeScript on Bun** — built-in SQLite (`bun:sqlite`), built-in WebSocket client and HTTP server, no build step, small image. Use a minimal router (e.g. Hono) only if routing by hand gets messy. Vanilla HTML/CSS/JS for the overlay and admin pages, no frontend framework, no bundler.

If you see a strong reason to choose differently, say so in your milestone 1 plan instead of switching silently. Ask before adding any dependency beyond a router and a test runner.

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

## Stream Deck

Document in the README how to call the control endpoints from StreamController, e.g. a command action running:

```bash
curl -fsS -X POST http://<homelab-host>:8080/api/profiles/<slug>/mode/toggle
```

(with the `Authorization` header when `ADMIN_TOKEN` is set). StreamController is a Flatpak; mention that it may need `--share=network`, which is usually already granted.

## Testing

- Unit tests for the normaliser (parts → resolved parts and colours), involvement detection, and dedupe, using recorded `PrintJSON` fixtures. Write the fixtures by hand from the protocol doc; I'll replace them with real captures later.
- A fake Archipelago server (a few dozen lines on Bun's WebSocket server) that performs the handshake and emits scripted `PrintJSON` packets, used for an integration test of SessionManager: connect, receive, dedupe across two slots, reconnect after drop.
- A `bun run dev:fake` script that starts the service against the fake server, so the overlay can be checked visually without a real multiworld.

Manual checklist before I deploy: overlay renders in OBS at 480 × 810 over my background; mode toggle via curl updates the overlay within a second; restarting OBS restores recent history; a wrong slot name shows "connection refused" without leaking details; changing slots in the admin UI reconnects.

## Milestones

Commit at the end of each milestone, with a message saying what now works.

1. **Skeleton and protocol:** project setup, config, SessionManager connecting to the fake server and a real server, logging normalised events to the console. Tests for the normaliser and dedupe.
2. **Live overlay:** SSE stream and overlay page ported from the prototype, driven by a hard-coded profile.
3. **Profiles:** SQLite, profile CRUD API, admin UI, enable/disable.
4. **Control:** mode endpoints, config events over SSE, optional admin token.
5. **History:** event persistence and snapshot on connect.
6. **Packaging:** Dockerfile, compose example, README (setup, OBS, Stream Deck).

Stretch: data package caching by checksum; archipelago.gg room URL → current port; per-profile colour overrides for slot markers.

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

## Working agreements

- The repo uses **jj** (colocated with git). Use `jj` for version control: `jj describe -m "…"` then `jj new` at milestone boundaries, `jj st` / `jj log` to inspect. Don't push and don't create bookmarks; I'll handle publishing.
- Keep the prototype's visual design unless I ask otherwise.
- Prefer small, readable modules over abstraction. No ORM; plain SQL with prepared statements.
- When protocol behaviour is uncertain, check the protocol doc, note what you found in a comment, and tell me, rather than guessing.
- Stop and ask if a decision affects the API shape, the data model, or adds a dependency.

## Open questions for me

1. Bun is the proposed runtime. If Node or Spring Boot suits me better for maintenance in the homelab, I'll say so before milestone 1.
2. Should one profile be able to combine slots from different multiworlds (different servers)? Assumed **no** for v1.
3. How many history entries should a fresh overlay show: the same as `max_entries` (assumed) or fewer?
