# Integration service

Part B of the backend assessment: the service that feeds the workspace sidebar. It mocks the sizing tool, the catalogue, the ERP pricing service, the document library and an OpenID Connect identity provider, and serves the sidebar, re-size and BOM endpoints on top of them.

**Live demo:** https://3-25-102-225.sslip.io (one EC2 instance with Docker, see [docs/deploy-aws.md](docs/deploy-aws.md)). Get a token from https://3-25-102-225.sslip.io/dev/token?role=sales_engineer (or `channel_partner`, `administrator`), then use the `curl` examples below with that address instead of `http://127.0.0.1:3000`.

## Running it

You need Node.js 22.12 or newer (Node 24 LTS is fine). Node runs the TypeScript directly, so there's no build step.

```
npm install
npm start
```

This starts the service on http://127.0.0.1:3000 and the mock systems on ports 4100 to 4104. It prints tokens for a sales engineer, a channel partner and an administrator as `export` lines. Paste those into your shell, then try:

```
# the sidebar for one drive: answers within 1 s, with a status per section
curl -s -H "Authorization: Bearer $SALES" http://127.0.0.1:3000/api/projects/P-24117/items/DRV-03/sidebar

# the BOM as a channel partner: no prices
curl -s -H "Authorization: Bearer $PARTNER" http://127.0.0.1:3000/api/projects/P-24117/bom

# raise the load on DRV-03 from 100 % to 130 %: it moves from frame R7 to R8
curl -s -X POST -H "Authorization: Bearer $SALES" -H 'content-type: application/json' \
     -d '{"loadPercent": 130}' http://127.0.0.1:3000/api/projects/P-24117/items/DRV-03/resize
```

Tokens for other roles and countries come from the mock identity provider: `curl "http://127.0.0.1:4100/dev/token?role=channel_partner&country=GB"`.

Tests and type check:

```
npm test             # 99 tests, about 10 s
npm run typecheck
```

With Docker instead of a local Node (the tokens are printed in the container's log):

```
docker build -t integration-service .
docker run --rm -p 3000:3000 -p 4100:4100 integration-service
```

Optional extras:

- `REDIS_URL=redis://127.0.0.1:6379 npm start` keeps the shared state (cache, rate limits, circuit breaker, projects) in Redis, so several replicas behave as one. Without it the state is in memory. If Redis goes away while running, each replica carries on with a memory backup.
- `npm run live -- P-24117 DRV-02` opens the WebSocket live channel and prints what arrives, including a slow sizing result after the 1 s budget. `npm run host-notice -- P-24117 DRV-01` sends a signed change notice, as the host would. Both need the `export` lines.
- Deploying to AWS with GitHub Actions is described in [docs/deploy-aws.md](docs/deploy-aws.md).

## What the brief asked for, and where it is

| Requirement | Where |
|---|---|
| Mock sizing tool: 0.5 to 3 s, fails 20 % of requests | [mocks/sizing.ts](mocks/sizing.ts) |
| Mock catalogue backed by a static JSON file | [mocks/catalogue.ts](mocks/catalogue.ts), [data/catalogue.json](data/catalogue.json) |
| Mock pricing with a rate limit and prices by country | [mocks/pricing.ts](mocks/pricing.ts), [data/prices.json](data/prices.json) |
| Sidebar endpoint: catalogue, sizing and pricing within 1 s, a status per section | [src/sidebar.ts](src/sidebar.ts), and each section next to its adapter in [src/adapters/](src/adapters/) |
| Re-size endpoint: new variant and 3D model reference, and the BOM change | [src/resize.ts](src/resize.ts) |
| Project BOM, prices filtered by the role claim in a JWT | [src/bom.ts](src/bom.ts), [src/auth/](src/auth/) |
| Cache TTL per system, retries with backoff, circuit breaker on sizing | each system's settings in [src/adapters/](src/adapters/), the guards in [src/lib/](src/lib/) |
| Tests for partial results, entitlements and re-size | [test/](test/) |

Optional items (all five done):

| Item | Where |
|---|---|
| MCP tools `get_item_details`, `get_bom_cost` and `resize_item`. They follow the caller's entitlements, and `resize_item` changes nothing until the user confirms | [src/assistant/](src/assistant/) |
| Server push of slow sizing results, over a WebSocket | [src/live.ts](src/live.ts) |
| Adapter registry: a new system is one new file (the document library was added this way) | [src/registry.ts](src/registry.ts) |
| Token checks against a mock OpenID Connect issuer: signature, issuer, audience, expiry | [mocks/issuer.ts](mocks/issuer.ts), [src/auth/user.ts](src/auth/user.ts) |
| Dockerfile and CI | [Dockerfile](Dockerfile), [.github/workflows/ci.yml](.github/workflows/ci.yml) |

Beyond the brief: shared state in Redis for several replicas ([src/state/](src/state/)), project changes pushed on the same WebSocket, and token exchange so the sizing tool and the document library never get the user's workspace token ([src/auth/token-exchange.ts](src/auth/token-exchange.ts)).

More detail:

- [docs/api.md](docs/api.md): every route, the live channel's messages, and real responses
- [docs/how-it-works.md](docs/how-it-works.md): caching, retries, limits and the circuit breaker per system, replicas, identity, what the tests cover, and what isn't done
- [docs/design-outline.md](docs/design-outline.md): notes for the design document

## Assumptions

- The ERP only offers a service account, so price visibility is enforced in this service, not by the ERP.
- Channel partners see neither prices nor lead times. In the workspace mock-up, the whole "Price and lead time" panel is the restricted one.
- A user sees prices from their own country's price list, for the project's customer group.
- Sizing results depend only on motor power, voltage and load, not on who asked, so they're shared between users.
- A re-size needs a current sizing answer, live or from the cache within its fresh period. Stale data is fine to look at, but not to change a layout with.
- The document library checks each document's permissions itself, against the user's own token, so its lists are cached per user and never shared.
- Anyone signed in may open and watch the demo project. In production the host decides who may open which project.
- Projects live in the service's own store here, standing in for the host projects API, which owns them. Without Redis, a restart resets the demo project.
- The identity provider supports token exchange (RFC 8693) for the sizing tool and the document library.
- The host can call a webhook when a project changes, signed with a shared secret. The notice format is a proposal ([docs/api.md](docs/api.md#the-live-channel)).
- Redis is private to the service. If it can't be reached, writes to projects are refused with `503` rather than made in one replica's memory.
- The customer's WAF lets WebSocket upgrades through on `/live`.
- The assistant's backend only calls the MCP tools. Confirming a proposed re-size is a separate REST call the workspace makes when the user clicks.
- The catalogue's product names and codes, the documents and the prices are invented.

## Use of AI tools

I used Claude Code (Anthropic's coding agent, on Claude Opus 5.5) inside the Antigravity editor. I gave it the brief and decided what to build beyond the required core. It wrote most of the code, the tests and the docs, and ran the tests and the service locally, against Redis and in Docker. The AWS deploy files have only been checked with linters, not run against an AWS account.
