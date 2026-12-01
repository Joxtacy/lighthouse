# Lighthouse

Self-hosted stream tools, built around [Archipelago](https://archipelago.gg). It connects to multiworld servers on your behalf and serves live overlays for OBS: an item feed, a run timer and a progress bar. It can also change your Twitch category when you switch scenes in OBS, and show your Twitch chat as an overlay. Formerly called AP Feed.

- **Profiles:** a server, its password, your slots, and display options. They're stored in SQLite and managed in a web UI.
- **Overlay:** each profile gets a stable URL, `/overlay/<slug>`, to use as an OBS browser source. The page is transparent apart from its entry panels.
- **Active profile:** OBS and the Stream Deck can point at `active` instead of a profile, and follow whichever profile you make active. Switching between, say, solo games and a game with friends is one click or one button.
- **Modes:** *Whole feed* or *Only my slots*. Switch from a Stream Deck with one HTTP call, and the overlay changes immediately.
- **Run timer:** a separate overlay, `/overlay/<slug>/timer`, that stops by itself when your slots reach their goal. Finished runs are kept in a list in the admin page.
- **Progress:** a separate overlay, `/overlay/<slug>/progress`, with checks done out of the total and games finished. With an archipelago.gg room URL it covers the whole multiworld, and the service also finds the room's current port by itself.
- **Twitch category per OBS scene:** map each OBS scene to a Twitch category, e.g. one scene per game. Switching scenes changes the category; suggestions come from your slots' games.
- **Chat overlay:** your Twitch chat at `/overlay/chat`, in the feed's style, with emotes and badges. Deleted messages and timed-out users disappear from it too.
- **History:** recent entries survive OBS and service restarts. A profile's history is cleared automatically when it connects to a different multiworld.

It connects as a text-only client (`TextOnly` tag). It never checks locations, receives items, or sends chat.

## Quick start (local)

Needs [Bun](https://bun.sh) 1.4 or newer.

```bash
bun install          # dev tooling only (TypeScript); the service has no runtime dependencies
bun run start        # http://localhost:8080
```

Open `http://localhost:8080/`, create a profile, then use **Copy overlay URL**.

To try the overlay without a real multiworld, run `bun run dev:fake`. It starts a fake Archipelago server that plays scripted events and prints the admin and overlay URLs. It also starts a fake OBS that switches scenes every 12 seconds and a fake Twitch, whose **Link Twitch** approves by itself after about 15 seconds. Your real `OBS_URL` and `TWITCH_CLIENT_ID` are ignored there.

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
| `OBS_URL` | unset | obs-websocket address, e.g. `ws://192.168.1.20:4455` (`host:port` works too). Unset turns off following OBS scenes. |
| `OBS_PASSWORD` | empty | obs-websocket password. |
| `TWITCH_CLIENT_ID` | unset | Client ID of your Twitch app (client type Public). Unset turns off changing the Twitch category and the chat overlay. |
| `BACKUP_DIR` | `backups` next to `DB_PATH` (`/data/backups` in Docker) | Where daily and pre-upgrade backups go. |
| `BACKUP_KEEP` | `14` | Backups kept, newest first. `0` turns backups off. |

For local runs, put these in a `.env` file in the repository root; Bun reads it by itself. `.env` is ignored by git, jj and Docker builds.

## Docker and Portainer

The image is based on `oven/bun:1.4.5-alpine`, runs as the non-root user `bun` (uid 1000) and exposes port 8080. It has a health check on `/healthz` and keeps its database in `/data`.

```bash
docker build -t lighthouse .
docker run -d --name lighthouse -p 8080:8080 -v lighthouse-data:/data -e ADMIN_TOKEN=change-me lighthouse
```

**Published image:** CI tests every push to `main`, then publishes `ghcr.io/joxtacy/lighthouse:latest` and a `sha-<commit>` tag (`.github/workflows/image.yml`, x86 only).

`compose.example.yaml` is a stack for Portainer CE (or plain `docker compose up -d`). It pulls the published image. Set `TAG` to a `sha-…` tag to pin a build. Set `LIGHTHOUSE_ADMIN_TOKEN` in the stack's environment variables, plus the OBS and Twitch settings if you use them. To update, redeploy the stack with "re-pull image" (Portainer) or `docker compose pull && docker compose up -d`. To build from source instead, the file shows the `build:` lines to use.

**Volume:** `/data` holds `lighthouse.db` plus its `-wal` and `-shm` files. A named volume gets the right owner automatically. For a bind mount, make the host directory writable by uid 1000 (`chown 1000:1000 <dir>`).

**Backups:** see [Backups and monitoring](#backups-and-monitoring). They land in `/data/backups`, in the same volume.

**Networking:** the container only needs outbound access to the Archipelago servers (and, for the Twitch category and chat, to `id.twitch.tv`, `api.twitch.tv`, `eventsub.wss.twitch.tv` and OBS on your PC), and inbound access from OBS, the Stream Deck machine and your browser on the LAN. If a profile points at an Archipelago server running on the Docker host itself, a host firewall may block traffic from the Docker bridge. In that case, allow it or use `network_mode: host`.

**Homelab and streaming PC on different machines:** the service connects *to* your PC for two things, so the PC's firewall has to let the homelab in:
- **OBS** (`OBS_URL=ws://<pc-ip>:4455`)
- **Archipelago servers you host on the PC**, e.g. solo games. Use `<pc-ip>:38281` as the profile's server, not `localhost`: inside the container, `localhost` is the container itself. The server must listen on the LAN; `host: null` in Archipelago's `host.yaml` (the default) listens on every interface.

With ufw, allow only the homelab, e.g.:

```bash
sudo ufw allow from <homelab-ip> to any port 4455 proto tcp    # OBS
sudo ufw allow from <homelab-ip> to any port 38281 proto tcp   # Archipelago server on the PC
```

Give the PC a fixed address (a DHCP reservation in the router), so these settings keep working.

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

## Switching between games: the active profile

Keep one profile per kind of game, e.g. **solo** (your PC's Archipelago server, your solo slots) and **friends** (an archipelago.gg room URL, your slots there). One of them is **active**.

- **OBS:** use the `active` URLs, shown at the top of the admin page: `/overlay/active`, `/overlay/active/timer` and `/overlay/active/progress`. They follow the active profile, so OBS never needs changing.
- **Switching:** press **Make active** on a profile in the admin page, or a Stream Deck button (below). The overlays switch within a second, without refreshing the sources.
- **Only the active profile connects:** making a profile active enables it and disables the others, so idle profiles don't keep retrying a sleeping room or a server that isn't running.
- **Each profile keeps its own** settings, feed history, timer and past runs. A running timer keeps counting while its profile is inactive, so pause it before switching away mid-run.
- **A new game with friends:** edit the friends profile's room URL and slots. Its feed history clears and a finished timer resets when it reaches the new multiworld, and its past runs keep each game's room link. A profile per game works too: **Duplicate** copies a profile's settings (not its history or runs) into a new, disabled one.
- The first profile you create becomes active. If you delete the active profile, none is active and the `active` overlays show nothing until you make another one active.
- Each profile's own URLs (`/overlay/<slug>` and so on) keep working, if you want a source fixed to one profile. `active` can't be used as a slug.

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

## Twitch category per OBS scene

When you switch scenes in OBS, Lighthouse sets your Twitch stream category to match, e.g. one scene per Archipelago game. Scenes without a category leave it alone. It works whether or not you're live, so the category is already right when you go live.

### Setup (once)

**Twitch app:**
1. Your Twitch account needs a verified email and two-factor authentication (Settings → Security and Privacy).
2. At [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps), register an application:
   - **Name:** anything unique across Twitch.
   - **OAuth Redirect URLs:** `http://localhost`. The form requires one; linking doesn't use it.
   - **Category:** any.
   - **Client Type:** **Public**.
3. Set `TWITCH_CLIENT_ID` to the app's Client ID. No client secret is needed.

**OBS** (OBS 28 or newer, including the Flatpak, has obs-websocket built in):
1. Tools → WebSocket Server Settings: enable the server, keep port 4455, turn on authentication and generate a password.
2. Set `OBS_URL` and `OBS_PASSWORD`. On the same PC: `ws://localhost:4455`. From Docker on another machine: the PC's LAN IP (`.local` names usually don't resolve inside containers).
3. If the PC has a firewall, allow port 4455 from the machine running Lighthouse only, e.g. `sudo ufw allow from <homelab-ip> to any port 4455 proto tcp`. The obs-websocket password gives full control over OBS; Lighthouse itself only reads the scene list and the program scene.

**Link Twitch:** in the admin page, under *Twitch category per OBS scene*, press **Link Twitch**. Open the link it shows on any device (logged in as your streaming account) and enter the code. The page updates by itself once you approve. The service does the waiting, so this works the same when it runs in Docker on another machine.

### Use

- The admin page lists OBS's scenes. **Set category** opens a picker with Twitch's matches for your slots' games first, plus a search box. Use it to correct games whose names differ on Twitch, e.g. *A Link to the Past* → *The Legend of Zelda: A Link to the Past*.
- **Suggested:** a scene named after one of your slots' games (e.g. "Hollow Knight" or "SM64 – Super Mario 64") shows that game's best Twitch match with an **Accept** button. Nothing is saved until you accept.
- **Follow a slot:** a scene can be set to **Slot N's game** instead of a fixed category: the game of your Nth slot in the active profile (in the order of its **Slot names**). Made for scenes that show whichever game you're on, like `Playing Game 1` / `Playing Game 2` with a nested game capture: they get the right category in every multiworld, with nothing to set per session. List the slot you show in `Playing Game 1` first, `Playing Game 2`'s second.
  - **Your games**, under the scene list, shows the active profile's slots with their games and Twitch categories. The first time a game comes up, Lighthouse uses Twitch's best match straight away and marks it **unconfirmed**. **Confirm** it, or **Change** it to the right one. Each game's category is remembered for every future multiworld, so a game needs fixing once at most.
  - The category is left alone while the slot's game isn't known yet (the profile hasn't connected), and set as soon as it is. Making another profile active switches to its slot's game at once.
  - Nested scenes (e.g. `[S] Game 1` inside `Playing Game 1`) need nothing: only the scene on program counts, so leave them without a category.
- **Switching:** once a scene with a category has been on program for 3 seconds, the category changes. Clicking quickly through several scenes only changes it once. Studio mode's preview doesn't count, only the program scene.
- **Auto switch** turns the switching off and on (the mapping is kept). **Apply now** re-sends the current scene's category, e.g. after you changed it by hand on Twitch.
- **Renamed scenes** keep their category if Lighthouse is connected to OBS at the time. Renamed while it's offline, the old name stays in the list as "not in OBS now", with a Remove button.
- **When OBS isn't running,** Lighthouse retries quietly in the background.
- **Staying linked:** Twitch logins for Public apps expire 30 days after they're issued, so the service renews it every day. You only need to link again if the service was off for more than 30 days, or if you disconnect the app on Twitch. The admin page then says so.

## Chat overlay

Your Twitch chat as an OBS browser source, styled like the feed: newest at the bottom, older messages fading out at the top. It uses the Twitch link above (the same `TWITCH_CLIENT_ID`), and shows your channel's chat whichever profile is active.

- **OBS:** add a browser source with the **Chat overlay** URL from the admin page, `http://<host>:8080/overlay/chat`. 480 wide like the feed works well; the page fills whatever size it's given.
- **Linking again once:** reading chat needs a permission (`user:read:chat`) that links made before the chat overlay don't have. The admin page then shows **Link again for chat** next to the Twitch status. Approve it like the first link; category switching keeps working meanwhile.
- **What it shows:**
  - names in the user's colour, made lighter when too dark to read on the panels; users who never picked one get a fixed colour;
  - badges, and Twitch emotes as images (animated ones animate);
  - `/me` in italics, a small "↪ name" line above replies, and messages highlighted with channel points stand out like the feed's key events.
- **Moderation carries over:** a deleted message, a timed-out or banned user's messages, and a cleared chat disappear from the overlay too.
- **Settings** in the admin page: text size, messages shown, fade out after N seconds (0: they stay until pushed out), users to hide (e.g. bots, by Twitch login), and hiding `!commands` (on by default). **Clear overlay** empties it without touching Twitch chat.
- **Nothing is stored:** the service keeps the last 100 messages in memory, so a reloaded source shows recent chat, but a restart starts empty and chat is never written to disk.
- Not yet: 7TV, BTTV and FFZ emotes show as their names.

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

To switch the active profile (one button per profile):

```bash
curl -fsS -X POST http://homelab:8080/api/profiles/solo/activate
```

Every command below also works with `active` in place of the slug, e.g. `/api/profiles/active/timer/toggle`. It then acts on the active profile, so the buttons never need changing. With no active profile, it answers 409.

For the run timer:

```bash
# start / pause / resume, depending on the timer's state
curl -fsS -X POST http://homelab:8080/api/profiles/<slug>/timer/toggle

# back to 0:00:00.0 (also clears recorded goals)
curl -fsS -X POST http://homelab:8080/api/profiles/<slug>/timer/reset
```

`toggle` never fails, so a button can't show an error. After the timer has finished, it does nothing until you reset.

For the Twitch category:

```bash
# turn switching the category with the scene off / on
curl -fsS -X POST http://homelab:8080/api/scenes/auto/toggle

# send the current scene's category again (e.g. after changing it by hand on Twitch)
curl -fsS -X POST http://homelab:8080/api/scenes/apply
```

For the chat overlay:

```bash
# empty the chat overlay (Twitch chat is unchanged), e.g. before going live
curl -fsS -X POST http://homelab:8080/api/chat/clear
```

You can also enable or disable a profile's connections the same way: `POST /api/profiles/<slug>/enable` and `/disable`.

## Backups and monitoring

### Backups

Lighthouse backs up its database by itself, into `BACKUP_DIR`:

- **Daily:** checked at start and every hour; a backup is made when the newest one is a day old. Restarts and redeploys don't add extra ones.
- **Before an upgrade** that changes the database (a migration): `lighthouse-<time>-pre-v<N>.db`, where N is the old schema version. Restore that one to go back to the previous image.
- **Kept:** the newest `BACKUP_KEEP` (14) of both kinds together; older ones are deleted.
- Each is a complete SQLite file named `lighthouse-<yyyymmdd>T<hhmmss>Z.db` (UTC), made with `VACUUM INTO` while the service runs.
- They sit on the same disk as the database: they cover a bad upgrade, a damaged file or deleting something by mistake, not the disk dying. They hold the Twitch tokens, like the database.

In Docker they're in the `data` volume. To list them, or to copy one out to the current directory:

```bash
docker exec lighthouse ls -l /data/backups
docker cp lighthouse:/data/backups/lighthouse-20261130T043000Z.db .
```

(`lighthouse` is the container's name; with Compose or Portainer it's something like `lighthouse-lighthouse-1`, see `docker ps`.)

**To restore:** stop the container, then, in the volume, replace `lighthouse.db` with the backup and delete `lighthouse.db-wal` and `lighthouse.db-shm`. A throwaway container can do that while Lighthouse is stopped (use the volume's real name from `docker volume ls`, e.g. `lighthouse_data`):

```bash
docker run --rm -v lighthouse_data:/data alpine sh -c \
  'cp /data/backups/lighthouse-20261130T043000Z.db /data/lighthouse.db && rm -f /data/lighthouse.db-wal /data/lighthouse.db-shm && chown 1000:1000 /data/lighthouse.db'
```

Then start it again. Restoring a `pre-v<N>` backup needs the image from before the upgrade (a `sha-…` tag): a newer image would just migrate it again.

### Monitoring

`GET /metrics` serves metrics in Prometheus's text format, open like `/healthz`:

| Metric | |
|---|---|
| `process_start_time_seconds` | When the process started. |
| `lighthouse_obs_connected` | 1 when connected to OBS (only with `OBS_URL` set). |
| `lighthouse_twitch_linked` | 1 when the Twitch channel is linked (only with `TWITCH_CLIENT_ID` set). |
| `lighthouse_twitch_refreshed_timestamp_seconds` | When the Twitch tokens were last refreshed (while linked). The link expires 30 days after this; Lighthouse refreshes daily. |
| `lighthouse_backup_newest_timestamp_seconds` | When the newest backup was made, 0 if there are none (with backups on). |
| `lighthouse_backup_count` | Backups in `BACKUP_DIR`. |
| `lighthouse_chat_connected` | 1 when connected to Twitch chat (only with `TWITCH_CLIENT_ID` set). Not alerted on. |

Scrape it with a job like:

```yaml
- job_name: lighthouse
  scrape_interval: 30s
  static_configs:
    - targets: ["<homelab>:8080"]
```

`deploy/prometheus-alerts.yml` has alert rules for it, all warnings: Lighthouse down for 5 minutes or missing, backups over 2 days old, Twitch unlinked for 15 minutes, and the Twitch tokens not refreshed for 3 days (weeks before the link would expire). Their promtool tests are in `deploy/prometheus-alerts.test.yml`, run in CI:

```bash
docker run --rm -v "$PWD/deploy:/rules:ro" -w /rules --entrypoint promtool prom/prometheus:v3.15.0 test rules prometheus-alerts.test.yml
```

The rules job name is `lighthouse`; keep the scrape job's name the same.

## HTTP API

**The `active` alias:** in the overlay pages (`/overlay/active`, `/timer`, `/progress`), the stream (`/api/profiles/active/stream`) and the mode, timer and wake endpoints, the slug `active` stands for the active profile. Its stream sends a fresh `snapshot` whenever another profile is made active, and an empty one (no slots, events, timer or progress) while none is. Other endpoints treat `active` as an unknown profile. Each profile in `GET /api/profiles` has `active: true|false`.

Every request and response body is JSON. Errors come back as `{ "error": "message" }` with status 400, 401, 404 or 409. 🔒 marks endpoints that need the bearer token when `ADMIN_TOKEN` is set.

| Method | Path | |
|---|---|---|
| GET | `/` | Admin UI |
| GET | `/overlay/:slug` | Overlay page |
| GET | `/healthz` | `{"ok":true}` |
| GET | `/metrics` | Prometheus metrics (see [Monitoring](#monitoring)) |
| GET | `/api/profiles` | All profiles with live slot status, timer, progress and past runs (`runs`, newest first, up to 50). Never includes passwords. |
| POST 🔒 | `/api/profiles` | Create: `{slug, name, server, password?, slots, mode?, fontSize?, maxEntries?, enabled?, timerFinishWhen?, timerColors?}`. `slots` can be a list or a comma-separated string. `timerFinishWhen` is `all`, `any` or `everyone`. `timerColors` is `{idle, running, paused, finished}` as `#rrggbb`, and a partial object updates only the colours it names. Also `roomUrl?` (a WebHost room page; makes `server` optional) and `progressColor?`. |
| GET 🔒 | `/api/profiles/:slug` | One profile, including its password (for the edit form) |
| PUT 🔒 | `/api/profiles/:slug` | Update any fields except `slug`. Leaving out `password` keeps the current one. Changing server, password or slots reconnects. |
| DELETE 🔒 | `/api/profiles/:slug` | Delete the profile and its history |
| POST 🔒 | `/api/profiles/:slug/enable`, `/disable` | Start or stop its connections |
| POST 🔒 | `/api/profiles/:slug/activate` | Makes it the active profile: enables it and disables the others. Repeating it changes nothing. Returns the profile. |
| POST 🔒 | `/api/profiles/:slug/mode/:mode` | `all`, `mine` or `toggle` |
| DELETE 🔒 | `/api/profiles/:slug/runs/:id` | Deletes one past run. 204, or 404 if the profile has no such run. |
| POST 🔒 | `/api/profiles/:slug/timer/:action` | `start`, `pause`, `resume`, `toggle`, `reset` or `finish`. Returns the timer. Repeating an action that already took effect does nothing. An action that makes no sense in the current state (e.g. `pause` before start) returns 409. |
| GET | `/overlay/:slug/timer` | Run timer page |
| GET | `/overlay/:slug/progress` | Progress page |
| POST 🔒 | `/api/profiles/:slug/wake` | Wake the profile's WebHost room (requests its room page). 400 without a room URL; 502 if the room page can't be reached. |
| GET | `/api/profiles/:slug/stream` | Server-Sent Events for the overlay (see below) |
| GET | `/api/scenes` | Twitch category per OBS scene: OBS and Twitch status, auto switch, the last change, the scenes (`kind` `none`, `category` or `slot`, with `slot`, the slot's `game` and the resolved `category`) and suggestions, and `games`: the active profile's slots with their game, its Twitch category, whether that's `confirmed`, and Twitch's matches. Never includes tokens. |
| PUT 🔒 | `/api/scenes/:name/category` | Maps a scene (URL-encoded name) to a Twitch category `{id, name, boxArtUrl?}`, or to `{slot: N}`, the game of your Nth slot in the active profile. Applied at once if it's the current scene. |
| PUT 🔒 | `/api/games/:game/category` | Remembers (and confirms) an Archipelago game's Twitch category `{id, name, boxArtUrl?}` (game name URL-encoded). Applied at once if a slot scene on program shows that game. |
| DELETE 🔒 | `/api/scenes/:name/category` | Removes the mapping. 204, or 404 if the scene had none. |
| POST 🔒 | `/api/scenes/auto/:action` | `on`, `off` or `toggle`. Returns `{auto}`. Turning it on applies the current scene. |
| POST 🔒 | `/api/scenes/apply` | Sends the current scene's category now. 409 if OBS isn't connected, the scene has no category, or Twitch isn't linked; 502 if Twitch refuses. |
| GET | `/api/twitch/categories?query=` | Searches Twitch's categories (10 results). 409 if Twitch isn't linked. |
| POST 🔒 | `/api/twitch/link` | Starts linking Twitch; returns the code to enter at twitch.tv/activate. |
| DELETE 🔒 | `/api/twitch/link` | Unlinks Twitch (revokes the token), or cancels linking. |
| GET | `/overlay/chat` | Chat overlay page (so `chat` can't be a profile slug) |
| GET | `/api/chat` | Chat overlay: `state` (`not-configured`, `unlinked`, `missing-scope`, `connecting`, `online`, `offline` with `error`), `settings` and `overlayPath`. |
| PUT 🔒 | `/api/chat/settings` | Any of `{fontSize, maxMessages, fadeAfterSeconds, hideUsers, hideCommands}`. `hideUsers` is a list of Twitch logins or a comma-separated string. Returns what `GET /api/chat` does. |
| POST 🔒 | `/api/chat/clear` | Empties the chat overlay (not Twitch chat). |
| GET | `/api/chat/stream` | Server-Sent Events for the chat overlay: `snapshot` (`{settings, messages}`, first and after every settings change), `message`, `delete` (`{ids}`) and `clear`. |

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
bun run dev:fake       # service plus fake Archipelago, OBS and Twitch servers (in-memory DB)
bun run capture <server> <slot> [--say "text"]   # record raw PrintJSON from a real room to captures/*.jsonl
```

Test fixtures are hand-written from the Archipelago server source, plus some captured from a real room. `test/fixtures/printjson/README.md` says which is which and how to add new captures.

**Layout:**
- `src/ap/`: Archipelago protocol and connections.
- `src/feed/`: normalising, deduplication, history and SSE fan-out.
- `src/session/`: connections per profile.
- `src/profiles/`: profile storage and operations.
- `src/http/`: routes.
- `src/obs/`: obs-websocket client.
- `src/twitch/`: Twitch linking (device code flow), tokens and Helix calls.
- `src/scenes/`: scene → category mapping and switching.
- `public/`: overlay and admin pages (plain HTML, CSS and JS) and the bundled font (Atkinson Hyperlegible, SIL OFL).

**Not in v1:**
- Colour overrides for slot markers.
- Caching data packages on disk.
