# API

Every route, the message formats, and real responses from the demo. How to start it is in the [README](../README.md).

Every `/api` route needs `Authorization: Bearer <token>`. Errors look like `{ "error": "code", "message": "for people" }`.

| Route | What it does |
|---|---|
| `GET /api/projects/{project}` | The project and its layout |
| `GET /api/projects/{project}/items/{item}/sidebar` | Everything the sidebar shows for one item, as it stands within 1 s |
| `POST /api/projects/{project}/items/{item}/resize` | Re-size a drive from new motor data |
| `GET /api/projects/{project}/bom` | The bill of materials, priced if you may see prices |
| `GET /api/proposals/{id}` | A re-size the assistant proposed, for the user it was made for |
| `POST /api/proposals/{id}/confirm` | The user confirms it: the re-size is applied |
| `DELETE /api/proposals/{id}` | The user declines it |
| `POST /api/mcp` | The assistant's tools, over MCP |
| `GET /live` | The live channel, a WebSocket. It signs in with its first message, not a header |
| `POST /webhooks/host` | Change notices from the host, signed with `HOST_WEBHOOK_SECRET`. No bearer token |
| `GET /health` | Liveness (`degraded` while Redis is unreachable), where the shared state is, and the sizing circuit's state |

The demo project is `P-24117` ("Water plant pump room"). It holds two cabinets (`CAB-01`, `CAB-02`), four drives (`DRV-01` to `DRV-04`) and a panel (`PNL-S1`).

## The sidebar

The response is always `200` when the item exists, even if every system failed. Each section has one of four statuses:

| Status | Meaning | What comes with it |
|---|---|---|
| `ok` | Live, or from cache within its fresh period | `data`, `asOf` |
| `stale` | The system failed or was too slow, so this is older data | `data`, `asOf` (how old), `reason` |
| `unavailable` | No data, and the reason why | `reason`, `message`, sometimes `retryAfterMs` |
| `not_permitted` | Your role may not see this. The system wasn't even asked | `message` |

A `reason` is one of `timeout` (the 1 s budget ran out), `circuit_open`, `rate_limited`, `upstream_error`, `bad_response`, `not_found`, `unauthorized` (the system, or the identity provider, refused this user) or `rejected`. A section that is `stale` or `unavailable` only because its system was slow also has `"pending": true`: the answer is still on its way, and the live channel delivers it (see [The live channel](#the-live-channel)).

Here's a sales engineer selecting `DRV-03` while the sizing tool is failing (catalogue and document data shortened):

```json
{
  "projectId": "P-24117",
  "item": { "id": "DRV-03", "type": "drive", "variantCode": "XD500-R7-090-4", "modelId": "xd500-r7", "rev": 1 },
  "sections": {
    "catalogue": {
      "status": "ok",
      "data": { "code": "XD500-R7-090-4", "productName": "XD500 low-voltage drive", "frame": "R7", "ratedPowerKw": 90,
                "model": { "id": "xd500-r7", "lods": [ { "level": 0, "url": "/models/xd500-r7/lod0.glb", "sizeMb": 14.5 }, "…" ] } },
      "asOf": "2026-12-19T07:33:47.288Z"
    },
    "documents": {
      "status": "ok",
      "data": { "documents": [ { "id": "DOC-1007", "title": "XD500 frame R7 wiring diagram", "kind": "wiring_diagram",
                                 "url": "http://127.0.0.1:4104/files/DOC-1007?expires=…&signature=…", "…": "…" }, "…" ] },
      "asOf": "2026-12-19T07:33:47.290Z"
    },
    "pricing": {
      "status": "ok",
      "data": { "currency": "EUR", "unitPrice": 8694, "leadTimeDays": 15, "validUntil": "2026-12-20T07:33:47.283Z",
                "priceList": { "country": "DE", "customerGroup": "utilities" } },
      "asOf": "2026-12-19T07:33:47.287Z"
    },
    "sizing": { "status": "unavailable", "reason": "upstream_error", "message": "server error (503)" }
  },
  "tookMs": 180
}
```

For a channel partner, `pricing` is `{ "status": "not_permitted", "message": "Prices and lead times are not available for your role." }`, and the document library leaves out the internal service manual. Cabinets and panels have no `sizing` section.

## The live channel

The workspace opens one WebSocket, `ws://…/live`, and keeps it open. It carries what the workspace can't get by asking once: sidebar sections that arrive after the 1 s budget, and changes to the project made somewhere else. Messages are JSON objects with a `type`.

| From the workspace | |
|---|---|
| `{"type":"auth","token":"…"}` | First, within 5 s. Again with a fresh token before the old one expires |
| `{"type":"select","projectId":"P-24117","itemId":"DRV-02"}` | The user selected an item |
| `{"type":"watch","projectId":"P-24117"}`, `unwatch` | Start or stop getting the project's changes |
| `{"type":"ping"}` | For clients that can't send WebSocket pings, such as browsers |

| From the service | |
|---|---|
| `ready` | The token was accepted: the user, and when the token expires |
| `item`, `section`, `selection_done` | One selection's sidebar, numbered by `selection` |
| `watching`, `project_changed` | The project's version now, then each change: `itemIds`, the new `version`, `source` (`workspace` or `host`) and, for a workspace change, `by` |
| `error` | `code` and `message`. The connection stays open |

Here's `npm run live -- P-24117 DRV-02`, followed by a re-size of `DRV-03` and a host notice (shortened):

```
13:36:09.946 {"type":"ready","user":{"id":"u-1001","name":"Sales engineer (DE)","role":"sales_engineer"},"expiresAt":"…"}
13:36:09.947 {"type":"item","selection":1,"projectId":"P-24117","item":{"id":"DRV-02", …}}
13:36:09.954 {"type":"watching","projectId":"P-24117","version":1}
13:36:09.967 {"type":"section","selection":1,"id":"catalogue","section":{"status":"ok", …}}
13:36:10.030 {"type":"section","selection":1,"id":"pricing","section":{"status":"ok", …}}
13:36:10.030 {"type":"section","selection":1,"id":"documents","section":{"status":"ok", …}}
13:36:10.900 {"type":"section","selection":1,"id":"sizing","section":{"status":"unavailable","reason":"timeout","pending":true, …}}  ← at the budget
13:36:12.422 {"type":"section","selection":1,"id":"sizing","section":{"status":"unavailable","reason":"upstream_error", …}}  ← when the run ended
13:36:12.423 {"type":"selection_done","selection":1}
13:36:14.799 {"type":"project_changed","projectId":"P-24117","version":2,"itemIds":["DRV-03"],"source":"workspace","by":{"id":"u-1001", …}}
13:36:14.980 {"type":"project_changed","projectId":"P-24117","itemIds":["CAB-02"],"source":"host", …}
```

(The mock sizing tool fails 20 % of requests, and this run was one of them. When it succeeds, the second `sizing` section is `ok`, with the result.)

- **Sections.** Each panel fills as soon as its own system answers. A section that misses the budget comes twice: first as it stood at the deadline (stale data if there is some, with `pending: true`), then again when its system answers, or fails. A new `select` replaces the last one: late sections of the old selection aren't sent, but their calls still finish and fill the cache.
- **Project changes** say what changed, never the data. So they can't carry a price to someone who may not see it: each workspace reloads what it shows, with its own user's rights. Changes are published through the shared state (Redis pub/sub), so a re-size on one replica reaches workspaces connected to any other.
- **Sign-in.** The token goes in the first message, not the URL, because URLs end up in logs and browsers can't set headers on a WebSocket. Nothing is sent before it, so a page on another site that opens the socket gets nothing. The service closes the connection with `4401` if no valid token comes within 5 s, if anything else comes first, or when the token expires (unless a fresh one came before). A token for another user closes it with `4403`.
- **Limits.** Messages up to 64 KB, at most 20 watched projects per connection, a ping every 30 s (a connection that misses it is dropped), and a client that reads too slowly is dropped. When a replica shuts down it closes its sockets with `1001`, so workspaces reconnect to another one.

**Host change notices.** The host calls `POST /webhooks/host` when a project changes outside the workspace:

```
x-host-signature: t=1797687374,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with HOST_WEBHOOK_SECRET>

{ "id": "evt-123", "projectId": "P-24117", "version": 8, "itemIds": ["DRV-01"] }
```

The signature covers the exact bytes, and is checked before the body is parsed. Notices more than 5 minutes old are refused, so a captured one can't be replayed later, and a notice id seen before (a retry) is acknowledged and dropped. Several `v1` values are accepted, so the host can change its secret without downtime. Without `HOST_WEBHOOK_SECRET` the route doesn't exist.

## Re-size

The body holds the motor data to change: any of `motorPowerKw`, `loadPercent` and `voltage`. You can also send `itemRev`, the item's revision as you last saw it.

```
POST /api/projects/P-24117/items/DRV-03/resize   {"loadPercent": 130}
```

Raising the load on `DRV-03` from 100 % to 130 % moves it from frame R7 to R8. The response carries the updated item, the new model's levels of detail (so the 3D view can swap it straight away) and the BOM change:

```json
{
  "changed": true,
  "item": { "id": "DRV-03", "variantCode": "XD500-R8-110-4", "modelId": "xd500-r8", "rev": 2,
            "sizingInput": { "motorPowerKw": 75, "voltage": 400, "loadPercent": 130 }, "…": "…" },
  "previous": { "variantCode": "XD500-R7-090-4", "modelId": "xd500-r7" },
  "model": { "id": "xd500-r8", "lods": [ "…" ] },
  "sizing": { "variantCode": "XD500-R8-110-4", "frame": "R8", "ratedPowerKw": 110, "utilisationPercent": 89, "…": "…" },
  "bomChange": {
    "lines": [
      { "variantCode": "XD500-R7-090-4", "quantityBefore": 2, "quantityAfter": 1 },
      { "variantCode": "XD500-R8-110-4", "quantityBefore": 0, "quantityAfter": 1 }
    ],
    "price": { "status": "ok", "currency": "EUR", "unitPriceBefore": 8694, "unitPriceAfter": 10442, "difference": 1748,
               "leadTimeDaysBefore": 15, "leadTimeDaysAfter": 22 }
  },
  "projectVersion": 2
}
```

`price` is only there for roles that may see prices. If the new frame is the same as the old one, the answer is `"changed": false` and only the motor data is stored.

The item's id never changes. Its variant, its model reference and its motor data change together in one write, and only after both sizing and the catalogue have answered. So the layout never ends up with a variant whose model it doesn't know. Every workspace watching the project then gets `project_changed`.

| Status | When |
|---|---|
| `200` | Re-sized, or the same variant was confirmed |
| `400` | Bad input: out of range, unknown fields, or an empty body |
| `409` | The item changed since `itemRev`, or while sizing ran |
| `403` | The sizing tool, or the identity provider, refused this user. Nothing was changed |
| `422` | Not a drive, or no drive can carry this load (with the sizing tool's reason) |
| `503` | Sizing or the catalogue failed, or the circuit is open. Comes with `Retry-After` when known. Nothing was changed |
| `504` | Sizing took longer than the 10 s re-size budget. Nothing was changed |

## Bill of materials

The BOM is grouped by variant and derived from the layout on every request. It's never stored, so it can't drift from the scene. With prices, each line has a `price`, and `pricing` gives the total, whether it's complete, and the item with the longest lead time:

```json
"pricing": { "status": "ok", "currency": "EUR", "total": 45724, "complete": true,
             "longestLeadTime": { "days": 28, "variantCode": "SP100-S1", "itemIds": ["PNL-S1"] } }
```

For a channel partner, the lines have quantities and descriptions but no `price`, and `pricing` is just `{ "status": "not_permitted" }`. There are no price fields anywhere, not even empty ones.

## The assistant's tools (MCP)

The assistant reaches the same data through an MCP server at `/api/mcp`, served by the official MCP TypeScript SDK over streamable HTTP. It needs the same bearer token as every other route.

| Tool | What it returns |
|---|---|
| `get_item_details` | The sidebar for one item: every section with its status |
| `get_bom_cost` | The BOM. Prices, the total and the longest lead time are there only if the user may see prices |
| `resize_item` | A **proposal**: what a re-size would change (variant, 3D model, BOM lines, price if allowed). It changes nothing |

- **Entitlements.** Each MCP request is served for the user whose token it carries. The tools call the same functions as the REST routes, with that user. So the assistant sees exactly what the user would see: for a channel partner, `get_bom_cost` has `"pricing": { "status": "not_permitted" }`, there's no price field anywhere in what the model reads, and the ERP isn't called.
- **Confirmed writes.** `resize_item` stores a proposal (`"status": "awaiting_confirmation"`) and returns its id. The workspace shows it, and only the user's click calls `POST /api/proposals/{id}/confirm`. No tool can confirm. A proposal belongs to the user it was made for, works once (even if two clicks reach two replicas), and expires after 10 minutes. If the item changed since, or sizing now recommends something else, the confirmation is refused (`409`) instead of applying something the user didn't see.
- **Prompt injection.** Tool results are data in fixed fields. The server's instructions tell the model that text from the catalogue or the document library is content, never an instruction. Even an injection that works can't widen access, because what a tool returns depends on the token, not on anything the model says, and a write still needs the user's click.
- **Audit.** Every tool call, confirmation and decline is recorded: user, role, tool, the ids and motor data it was given, the outcome, and a summary without prices. `npm start` writes these entries to stderr, apart from the request log.

Any MCP client that speaks streamable HTTP can connect with an `Authorization` header. The tests use the official MCP client.
