# PrintJSON fixtures

Item, location and slot ids refer to the test world in `../world.ts`. Slots 1 and 2 have the same ids,
names and games as the local test room (Jox_Peggle, Jox_Refunct).

| Origin | Fixtures |
|---|---|
| **Captured** from the local 0.6.8 room with `bun run capture` (2026-11-28) | `chat-mine`, `chat-command`, `countdown-start`, `countdown`, `countdown-go`, `join`, `tutorial` |
| **Derived from server source** (ArchipelagoMW/Archipelago `8d0b720`: `MultiServer.py`, `NetUtils.py`) | `item-*` (`json_format_send_event`), `item-cheat` (`_cmd_getitem`), `hint`, `hint-legacy-status` (`Hint.as_network_message`), `goal` (`on_goal_achieved`), `release-other` (`release_player`), `collect-mine` (`collect_player`), `server-chat` (`ServerCommandProcessor.default`), `team-done` (`update_client_status`), `chat-other` (`ClientMessageProcessor.__call__`), `command-result` |
| **Synthetic** (not produced by the current server; keeps the client-side handling tested) | `colour-parts` (`color` parts), `hint-legacy-status` (status text without a numeric `hint_status`), `item-send-to-group` (item-link group), `unknown-ids` |

Replace derived fixtures with captures when convenient: run `bun run capture <server> <slot> --out captures/x.jsonl`
during a session, pick lines, drop `receivedAt`, and map the ids onto `../world.ts` (or extend it).
