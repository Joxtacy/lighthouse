# AP Feed

A small self-hosted service that connects to [Archipelago](https://archipelago.gg) multiworld servers on your behalf and serves a live item feed for OBS.

- **Profiles:** a server, its password, your slots, and display options. They're stored in SQLite and managed in a web UI.
- **Overlay:** each profile gets a stable URL, `/overlay/<slug>`, to use as an OBS browser source. The page is transparent apart from its entry panels.
- **Modes:** *Whole feed* or *Only my slots*. Switch from a Stream Deck with one HTTP call, and the overlay changes immediately.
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
| `DB_PATH` | `data/ap-feed.db` (`/data/ap-feed.db` in Docker) | SQLite file. The directory is created if missing. |
| `ADMIN_TOKEN` | unset | When set, every change (and reading a profile's password) requires `Authorization: Bearer <token>`. The overlay, its stream, the profile list, the admin page and `/healthz` stay open. |
| `HISTORY_SIZE` | `200` | Events kept per profile, from 50 to 5000. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `LOG_EVENTS` | `1` | Print each feed event to stdout. Set to `0` to turn it off. |

## Docker and Portainer

The image is based on `oven/bun:1.4.5-alpine`, runs as the non-root user `bun` (uid 1000) and exposes port 8080. It has a health check on `/healthz` and keeps its database in `/data`.

```bash
docker build -t ap-feed .
docker run -d --name ap-feed -p 8080:8080 -v ap-feed-data:/data -e ADMIN_TOKEN=change-me ap-feed
```

`compose.example.yaml` is a stack for Portainer CE. Copy it into your homelab repo and replace `<you>` in the build URL. Docker builds straight from this repository's Git URL, so the homelab repo doesn't need the source. If you publish an image to a registry instead, use `image:` in place of `build:`. Set `AP_FEED_ADMIN_TOKEN` in the stack's environment variables.

**Volume:** `/data` holds `ap-feed.db` plus its `-wal` and `-shm` files. A named volume gets the right owner automatically. For a bind mount, make the host directory writable by uid 1000 (`chown 1000:1000 <dir>`).

**Backup:** stop the container and copy the three files, or run `sqlite3 /path/ap-feed.db ".backup ap-feed-backup.db"` while it runs.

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

You can also enable or disable a profile's connections the same way: `POST /api/profiles/<slug>/enable` and `/disable`.

## HTTP API

Every request and response body is JSON. Errors come back as `{ "error": "message" }` with status 400, 401, 404 or 409. 🔒 marks endpoints that need the bearer token when `ADMIN_TOKEN` is set.

| Method | Path | |
|---|---|---|
| GET | `/` | Admin UI |
| GET | `/overlay/:slug` | Overlay page |
| GET | `/healthz` | `{"ok":true}` |
| GET | `/api/profiles` | All profiles with live slot status (never includes passwords) |
| POST 🔒 | `/api/profiles` | Create: `{slug, name, server, password?, slots, mode?, fontSize?, maxEntries?, enabled?}`. `slots` can be a list or a comma-separated string. |
| GET 🔒 | `/api/profiles/:slug` | One profile, including its password (for the edit form) |
| PUT 🔒 | `/api/profiles/:slug` | Update any fields except `slug`. Leaving out `password` keeps the current one. Changing server, password or slots reconnects. |
| DELETE 🔒 | `/api/profiles/:slug` | Delete the profile and its history |
| POST 🔒 | `/api/profiles/:slug/enable`, `/disable` | Start or stop its connections |
| POST 🔒 | `/api/profiles/:slug/mode/:mode` | `all`, `mine` or `toggle` |
| GET | `/api/profiles/:slug/stream` | Server-Sent Events for the overlay (see below) |

**Stream events:**
- `snapshot`: sent first, and again if the history is reset. It contains the display config, the slot legend (name, colour, state, slot id, refusal codes) and the recent events.
- `event`: one new entry.
- `status`: an updated slot legend.
- `config`: changed display settings.

Event parts are already resolved to names, and colours are named from Archipelago's default palette.

## How it works

- **Connections:** each enabled profile gets one WebSocket per slot. An address without a scheme tries `wss://` first, then `ws://`.
  - Reconnects back off from 2 s up to 60 s.
  - A refused connection (wrong slot name or password) is retried every 5 minutes; editing the profile reconnects immediately.
  - Silent servers time out after 20 s.
- **Names:** the service resolves item, location and player names itself. Data packages are fetched once per room and cached by checksum across profiles.
- **Duplicates:** with two of your slots connected, most events arrive twice. A copy from your other slot is dropped; a real repeat on one connection (the same chat line twice) is kept.
- **"Only my slots":** the overlay filters on the slot each event involves. That's the receiving slot, the sending slot, or the slot that triggered it, and it includes item-link groups you belong to. Chat, server messages and countdowns are always shown.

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
- Resolving an archipelago.gg room URL to its current port. When a sleeping room wakes up on a new port, edit the profile's server.
- Colour overrides for slot markers.
- Caching data packages on disk.
