# AP Feed Service — handoff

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
│ ap-feed service                              │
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
- SQLite file at `/data/ap-feed.db`; document the volume.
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
