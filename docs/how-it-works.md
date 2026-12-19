# How it works

How the service deals with slow, failing and rate-limited systems, how replicas share state, how identity flows, and what the tests cover.

## Adding a system

Each enterprise system is one file in [src/adapters/](../src/adapters/). The file holds:

- the system's settings: where it is, timeouts, retries, cache TTLs and limits;
- its adapter, the only code that knows the vendor's API;
- the sidebar section it feeds.

At start-up the service loads every file in that folder, so a new system is a new file there. No other adapter, route or core module changes. Core flows that need a particular system ask the registry for it by its module, for example `systems.get(sizingSystem)`.

- The document library was added this way, as [src/adapters/documents.ts](../src/adapters/documents.ts). Only the demo starter knows about it, to start its mock and set `DOCUMENTS_URL`.
- [test/fixtures/extra-adapters/harmonics.ts](../test/fixtures/extra-adapters/harmonics.ts) is a sixth tool, a harmonics calculator, as one file. The registry test loads it next to the others: drives get a `harmonics` section, and when the calculator fails only that panel says so.

## How it handles slow and failing systems

Each system's numbers are in its own file in [src/adapters/](../src/adapters/). The service's own budgets are in [src/config.ts](../src/config.ts).

| | Catalogue | Sizing tool | Pricing (ERP) | Documents |
|---|---|---|---|---|
| Fresh for | 1 hour | 24 hours | 15 minutes | 5 minutes |
| Kept as a stale fallback for | 7 days | 7 days | Until the quote's own validity (24 h) ends | Not kept: an old list could show a document the user has lost access to |
| Shared between users | Yes | Yes (a result depends only on its inputs) | Yes, per price list (country + customer group). Entitlement is checked first | No, per user |
| Timeout per attempt | 2 s | 5 s | 2 s | 2 s |
| Attempts | 2 | 2 | 3 | 2 |
| Rate limit we keep to | none | 20 per second | 5 per second; the sidebar goes before BOMs | none |
| Circuit breaker | none | Opens after 5 failures in a row, for 15 s | none | none |

A few rules hold everywhere:

- **Each section has a deadline**, 1 s from the start of the request minus a small margin. Sections load in parallel.
- **A call that outlives its deadline keeps going.** Its answer fills the cache, and the live channel delivers it. A sizing run that takes 1.5 s misses the REST answer, but reaches the panel over the WebSocket at 1.5 s, and is ready from cache for the next selection.
- **Requests for the same thing at the same moment share one call**, so 20 users selecting the same drive cause one sizing run. Across replicas the shared cache does most of that work.
- **Nobody queues work that nobody is waiting for.** Waiting for a rate-limit slot, and retrying, both stop at the caller's deadline. A request that can't get a slot in time is told so at once (`rate_limited`) and falls back to stale data.
- **Retries** use exponential backoff with full jitter. They honour `Retry-After`, and only retry what might work next time: errors, timeouts and 429s, but not 4xx.
- **The circuit breaker** counts real failures only (5xx, timeouts, unreadable answers). A 404 or 422 means the tool is up. While the circuit is open, sizing is reported as `circuit_open` straight away, with `retryAfterMs`. After 15 s one trial call goes through.
- **Every answer from a system is checked** before it's used. If a vendor changes its format, the section says `bad_response` instead of showing wrong data.
- **A document list is never kept past its links' expiry.** The library's signed links last 10 minutes.

## More than one replica

With `REDIS_URL` set, everything that has to be the same on every replica is kept in Redis ([src/state/redis.ts](../src/state/redis.ts)). Without it, the same interfaces are backed by memory ([src/state/memory.ts](../src/state/memory.ts)), which is right for one replica.

| What | How it's shared |
|---|---|
| Cached answers | One entry per key, with its fresh and stale times, expiring when it stops being useful |
| Rate limits | One slot clock per system. A Lua script takes the next slot, timed by Redis's own clock, so all replicas together stay under 20/s for sizing and 5/s for the ERP |
| Circuit breakers | One per system. When sizing fails, every replica stops calling it, not each after its own five failures. Only one replica makes the trial call |
| Proposals | Stored under the user's id, taken in one step (`GETDEL`) on confirm, so two clicks can't both apply it |
| Projects | Written with compare-and-set, so two re-sizes of one item on two replicas give one `200` and one `409` |
| Project changes | Redis pub/sub, one subscription per replica |

Adapters don't know about Redis: the registry gives each one its cache, rate limiter and breaker, already backed by the shared state, under the adapter's id. Exchanged tokens are never stored in Redis (a test scans every key to check).

### When Redis isn't there

Behind Redis there is always a memory backup ([src/state/fallback.ts](../src/state/fallback.ts)). If Redis can't be reached at start-up, the service starts on the backup and keeps connecting in the background. If Redis goes away later, each call that needs it falls back to the backup, and the service goes back to Redis by itself once it reconnects. `GET /health` says `degraded` meanwhile, and the log says when Redis went and when it came back (the URL's password masked).

| While Redis is away | Each replica |
|---|---|
| Cached answers | Keeps a copy of every answer it fetched itself, and serves those. Answers fetched by other replicas are fetched again |
| Rate limits | Keeps to its share of each system's limit: 1 / `REPLICAS` (default 2), so together the replicas still stay under it |
| Circuit breakers | Counts the failures it sees itself |
| Proposals | Keeps new ones in memory: they can be confirmed on the replica that made them |
| Project changes | Delivers them to the workspaces connected to it |
| Projects | Reads the last copy it saw. **Writes are refused** with `503` and `Retry-After` (a re-size, a confirmed proposal, which is kept to confirm later), rather than made in one replica's memory, where they would be lost or clash when Redis comes back |

After a Redis call fails, Redis isn't tried again for 2 s (or until it reconnects), and each command gives up after 500 ms, so a Redis that hangs costs one request one timeout, not every call. Change notices published on other replicas while Redis was away don't reach this replica's workspaces; they catch up at the next change or reload.

## Identity and entitlements

- Tokens come from the identity provider (here the mock). The service reads the provider's discovery document, fetches its signing keys, and checks every token's signature, issuer, audience (`workspace-api`) and expiry. The role must be one of `sales_engineer`, `channel_partner` or `administrator`, and a country must be present.
- Who may see prices is decided in one place, [src/auth/entitlements.ts](../src/auth/entitlements.ts). For a channel partner, the pricing section and the BOM return before the price cache or the ERP is touched. The tests check that the ERP mock got no calls and that no price field appears anywhere in the response, on the live channel, in what the assistant reads, or in the audit log.
- A user sees their own country's price list, for the project's customer group.
- **Token exchange.** The workspace token is for this service only and is never passed on. When the sizing tool or the document library has to be called, the service gives the identity provider the user's token and gets back one for that system (RFC 8693): the same user and claims, the system's audience, at most 5 minutes and never past the user's own token, with the service named as the actor (`act`). The service authenticates to the provider as its own client (`OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`). Exchanged tokens are cached per user and system in the memory of the replica that got them, and asked for only when a call is actually made: a cached sizing result needs none. The mock sizing tool and library accept only tokens for their own audience, so the workspace token is refused there. If the provider refuses, those sections say `unauthorized` and a re-size answers `403`.
- The ERP is called with a service account key, which is new on every start and never logged.

## Tests

`npm test` runs 99 tests in about 10 seconds. Each integration test starts its own mocks and service on free ports, so they can run in parallel and don't interfere with each other. With `REDIS_URL` set, every test runs with its state in Redis, under a key prefix of its own; two tests need Redis and are skipped without it.

- [test/sidebar.test.ts](../test/sidebar.test.ts) covers partial results:
  - every section when all systems answer;
  - sizing failing while the rest arrives;
  - every system down (still a 200, still under 1 s);
  - slow sizing answering at the deadline, marked `pending`, then from cache;
  - stale data when systems fail after the fresh period;
  - the circuit breaker opening, failing fast and recovering;
  - 18 simultaneous price requests never sending the ERP more than 5 a second.
- [test/live.test.ts](../test/live.test.ts), over a real WebSocket:
  - a slow sizing run delivered when it completes, while the other panels arrived at once;
  - stale data first, then the fresh answer; a late answer that turns out to be a failure;
  - a new selection replacing the old one, with the old run still filling the cache;
  - a channel partner's live sidebar with no price field anywhere;
  - sign-in: no token in time, a message before it, a bad token, a token for another audience, a token expiring (and one refreshed in time), another user's token;
  - a re-size on another replica reaching everyone watching the project;
  - host notices: delivered once even if sent twice, and refused when unsigned, wrongly signed, tampered with or too old.
- [test/shared-state.test.ts](../test/shared-state.test.ts), with two replicas:
  - a sizing result fetched by one served by the other without a call;
  - the circuit opening for both;
  - two rate limiters on one clock staying under the limit together;
  - a proposal made on one replica confirmed on the other, once, with watchers told;
  - two re-sizes of one item at once on two replicas: one `200`, one `409`;
  - in Redis, every key under the stack's prefix and no token stored anywhere;
  - starting with no Redis: the memory backup in use, the log without the password, each replica at its share of a rate limit;
  - a service whose Redis is down serving the sidebar and proposals, and refusing only writes (`503`, the proposal kept);
  - Redis cut mid-run (through a proxy the test cuts and restores): each replica serving from its own backup, writes refused, then both back on Redis and sharing again.
- [test/token-exchange.test.ts](../test/token-exchange.test.ts):
  - sizing and the library each getting a token for their own audience, with the service as actor;
  - both refusing the workspace token;
  - one exchange per user and system, then reuse;
  - an exchanged token never outliving the user's;
  - the identity provider refusing: those sections `unauthorized`, the others fine, a re-size `403`.
- [test/entitlements.test.ts](../test/entitlements.test.ts):
  - channel partners never reaching the ERP and never seeing a price field;
  - prices from the user's own country (and no cross-country cache leak);
  - document lists filtered by the library and never shared between users;
  - administrators;
  - the BOM with the ERP down;
  - tokens: missing, expired, wrong audience, wrong issuer, wrong signing key, unknown role, garbage.
- [test/resize.test.ts](../test/resize.test.ts):
  - R7 to R8 with the model swap, the BOM change and the price change, and the layout, BOM and sidebar agreeing afterwards;
  - the same variant kept;
  - sizing failing, in maintenance (`Retry-After`) and too slow;
  - the catalogue failing;
  - no drive large enough;
  - a cabinet, bad input, and a conflicting revision;
  - a channel partner re-sizing without seeing a price.
- [test/assistant.test.ts](../test/assistant.test.ts), through the official MCP client:
  - the three tools, and which are read-only;
  - the cost and longest-lead-time question for a sales engineer and for a channel partner;
  - item details per role;
  - a proposal that changes nothing until the user confirms, then works once;
  - another user confirming, a decline, an item changed since, an expired proposal;
  - bad arguments, and no token.
- [test/registry.test.ts](../test/registry.test.ts): every adapter found, a harmonics calculator added as one file, a file that isn't an adapter, a missing setting.
- [test/guards.test.ts](../test/guards.test.ts) has unit tests for the cache (including the late-answer promise), the shared calls, the retries, the circuit breaker and the rate limiter, including what they do when their shared store can't be reached.

## Not done yet

- **The host projects API.** Projects are a stand-in store, and the host's webhook format is assumed. With the real API, an adapter would read and write through it, and the host would decide who may open and watch a project.
- **Change notices missed while Redis was away** aren't replayed; workspaces catch up at the next change or a reload. A `resync` message on reconnect would close that gap.
- **Metrics and tracing.** The service logs requests and audit entries; there are no OpenTelemetry metrics or traces yet.
