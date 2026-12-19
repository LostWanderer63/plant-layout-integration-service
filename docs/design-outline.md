# Design outline

Working notes for the architecture document (Part A). Each decision has its reason next to it. The PDF will grow out of this, and the service in this repo (Part B) proves the parts marked **[built]**.

## 1. Shape: one backend-for-frontend, adapters inside it

- **One Workspace API**, a backend-for-frontend (BFF) that serves the React workspace and nothing else. Inside it there is **one adapter module per enterprise system**. **[built]**
- **Not** a gateway with a microservice per system. The customer's WAF and gateway already handle the edge. Five small adapters don't justify five deployables, five pipelines, and extra network hops inside a 1 s budget. If one adapter later needs to scale on its own, it can be lifted out, because the boundary is already there.
- **One separate worker for the catalogue sync** (nightly bulk import plus the change feed). It's a different kind of work: batch, memory-heavy, at night. It should scale and fail apart from user traffic.
- An adapter is the only code that knows a vendor API: its URL, auth, limits, retries, response checks, and the mapping into our model. **[built]**

### Panel contract

- One call per selection: `GET /api/projects/{project}/items/{item}/sidebar`. It returns every section at once, each with its own `status`: `ok`, `stale`, `unavailable` or `not_permitted`. Each also carries `data`, `asOf`, a `reason`, and `retryAfterMs` where it helps. **[built]**
- The answer is always HTTP 200 when the item exists, even if every section failed. A panel renders its own status, so one slow system never blanks the sidebar.
- Slow results arrive later over **the live channel, one WebSocket per open workspace**, as `section` messages in the same shape, so the panel code handles both paths. A `select` message gets each section as soon as it's ready, and a late one again when its system answers. A newer selection replaces the older one. **[built]**
- The same socket carries **project changes**: a workspace watches its project and gets `project_changed` (which items, which version, who) when another user re-sizes something, or when the host reports a change through a signed webhook. Every replica publishes and subscribes through Redis pub/sub, so it doesn't matter which replica a workspace is connected to. The message names what changed, never the data, so it can't leak a price: each workspace reloads with its own user. **[built]**
- **A sixth tool** (for example a harmonics calculator) is one file: its settings, its adapter and its section, found at start-up. No existing adapter or section changes. **[built]**: the document library was added that way, and a test adds a harmonics calculator as one file. The frontend's panel registry gets one new panel that reads `sections.harmonics`.

## 2. Identity and entitlements

| Hop | How | Why |
|---|---|---|
| Browser → host | OpenID Connect, authorization code + PKCE | The host owns sign-in |
| Host → workspace (iframe) | Access token for the Workspace API, sent over `postMessage`, kept in memory | No second sign-in, and no token in storage or URLs |
| Workspace → BFF | `Authorization: Bearer`. The BFF checks the signature against JWKS, plus issuer, audience and expiry | **[built]**, against a mock issuer |
| BFF → sizing tool | On-behalf-of token exchange (RFC 8693; Entra ID's OBO flow is the same idea), audience = sizing tool | The sizing tool wants the user's delegated token. **[built]** against the mock issuer: same user, the tool's audience, at most 5 minutes, the BFF named in `act` |
| BFF → host projects API | On-behalf-of | The host enforces who can open which project |
| BFF → document library | On-behalf-of | The library enforces per-document permissions itself. Lists are never shared between users. **[built]**, with an exchanged token |
| BFF → ERP pricing | Service account (client credentials). The BFF enforces role and country **before** reading cache or calling | Assumption: the ERP API has no per-user delegation. **[built]** |
| BFF → catalogue | Service account, into our own read model | The catalogue data isn't user-specific |

- The workspace's token is for the BFF's audience only and is never passed on. Exchanged tokens stay in the memory of the replica that got them, never in Redis, and never outlive the user's own token. **[built]**
- Prices are checked **in the BFF, before the cache**. A channel partner's request never reaches the price cache or the ERP. Responses for that role carry no price fields at all, not even `null`s. **[built]**
- Documents: the BFF asks the library with a token exchanged for the library's audience, and passes on short-lived signed URLs. A document list is never cached across users.

## 3. One item, one identity

- The layout item id (`DRV-03`) is the key everywhere. It maps to a catalogue variant code (`XD500-R7-090-4`), a sizing input and its result, a BOM line (grouped by variant), a price (variant + country + customer group, valid 24 h), and documents (by product model).
- **The BOM isn't stored.** It's derived from the layout every time, so it can't drift from the scene. **[built]**
- **Re-size:** run sizing, look up the new variant in the catalogue, then write the item's variant and model reference in one write with a revision check. The response carries the BOM change and the new model's levels of detail. If sizing or the catalogue fails, nothing is written, so the layout never holds a variant without its model. **[built]**
- In production that write goes to the host projects API, which owns the layout, using the host's version or ETag. Here an in-memory store stands in for it.

## 4. Latency and caching

| System | Cached | Shared or per user | Fresh | Kept as a stale fallback |
|---|---|---|---|---|
| Catalogue | Variant details (production: our read model, updated by the change feed) | Shared | 1 h | 7 days |
| Sizing | Result per input (motor kW, voltage, load) | Shared | 24 h | 7 days |
| Pricing (ERP) | Quote per variant + country + customer group | Shared, entitlement checked first | 15 min | Until the quote's own 24 h validity ends, never past it |
| Documents | List per variant **per user**, metadata only, never past its signed links' expiry **[built]** | Per user | 5 min | none |
| Host projects | Not cached; webhooks push changes | none | none | none |

- **Fan-out on selection:** every section starts at once, with a deadline of 1 s minus a small margin. A fresh cache hit costs nothing. Otherwise: call the system, and if it fails or runs late, serve stale data marked `stale`, or `unavailable` with a reason. **[built]**
- **Late calls keep running** after the deadline and fill the cache. Concurrent requests for the same key share one call (single-flight). **[built]**
- **A slow sizing run** reaches the panel over the live channel when it completes. **[built]**
- **A price change** expires on its cache TTL. In production, ERP change events (if any) or a nightly refresh of the variants in active projects.

## 5. Limits, outages and versions

- **Sizing, 20 req/s for the whole service:** a shared limiter (Redis in production), a circuit breaker, a cache per input, and single-flight. Most selections never call sizing, because the item's last result is cached. **[built]**: the limiter's clock and the breaker's state are in Redis when `REDIS_URL` is set, so the limits hold for the whole service, not per replica
- **Pricing, 5 req/s:** a shared limiter with two lanes. Interactive work (a sidebar) goes before background work (a BOM, warm-up), and a call that can't get a slot before its deadline falls back to stale. When the ERP answers 429, the limiter pauses for its `Retry-After`. **[built]**
  - At 600 sessions this works only with a high hit rate on the shared cache. Assumption to check: does the ERP have a bulk price-list export? That would turn most price lookups into a nightly job.
- **Retries:** exponential backoff with full jitter, honouring `Retry-After`, and never past the caller's deadline. Only failures worth retrying are retried. **[built]**
- **Sizing's nightly maintenance window:** a scheduled "planned open" on the breaker. Users see cached results marked stale, and re-size says when it will be back, instead of timing out.
- **Vendor API changes:** every adapter checks the responses it reads, so an unexpected shape becomes an `unavailable` section with an alert rather than wrong data. **[built]**
  - Production adds nightly contract tests against each vendor's sandbox in CI, and pins API versions in URLs. The sizing tool's 90-day notice goes onto a tracked calendar.

## 6. Catalogue sync

- Nightly bulk export (about 400 MB) → stream-parse → load into a new table set → swap when complete. A half-finished import is never visible.
- The change feed during the day applies upserts by variant code, idempotently, with the feed position stored.
- Search across the 12,000 variants: PostgreSQL full-text search plus trigram matching on code and name. No separate search cluster at this size.
- Each variant maps to a product model, which has a glTF/GLB asset at three levels of detail. Model files go to blob storage behind a CDN with content-hashed URLs. The frontend picks the level of detail by distance.

## 7. Assistant

- Tools such as `get_item_details`, `get_bom_cost` and `resize_item` are an MCP server inside the BFF. They're built on the **same section and BOM functions** as the sidebar, called with the user's identity, so the model can only see what the user could see. **[built]**, with the official MCP SDK over streamable HTTP
- **Writes:** `resize_item` only returns a proposal with an id. The UI shows it, and the user confirms with a click that calls the BFF directly. The model can't confirm its own proposal. A proposal belongs to one user, works once, expires, and is refused if the item or the recommendation changed since. **[built]**
  - MCP's own elicitation could ask for the confirmation too, but it would pass through the assistant's client. A click in our own UI keeps it out of the model's reach.
- **Prompt injection** (catalogue text, document content):
  - tool output is data, in fixed fields, never instructions;
  - no tool can widen access, because permissions come from the user's token, not from anything the model says;
  - writes need the user's click;
  - the LLM endpoint stays inside the tenant.
- **Audit:** user, tool, arguments, a summary of the result, and the proposal or confirmation ids, kept apart from the application logs. **[built]**, never with prices

## 8. Security, operations and scale

- **Demo host vs production:** the repository also deploys to one AWS EC2 instance (Docker, Redis beside it, GitHub Actions through OIDC) so reviewers can try it. That host is for the demo only; production runs in the customer's Azure tenant as described here.
- **Secrets:** Azure Key Vault through managed identity, so nothing lives in env files in production.
- **Logs:** never tokens, prices or document contents. Structured logs, OpenTelemetry traces and metrics per adapter: latency, error rate, breaker state, limiter queue length, cache hit rate.
- **What the penetration test is likely to find:**
  - an IDOR on item or project ids, if access isn't checked per request;
  - prices leaking through the assistant or an error message;
  - SSRF through model or document URLs;
  - missing rate limits on our own API;
  - verbose errors;
  - token audience confusion.
- **What breaks first:**
  - At 5,000 users: pricing (5 req/s), then sizing (20 req/s). Shared caches, prefetch, priority and asking the vendors for higher limits all help.
  - At 50,000 users: the same, plus the cache and open WebSocket counts (Redis pub/sub fan-out), and the catalogue read model's write load during the import.

## Technology choices

| Part | Choice | Why |
|---|---|---|
| BFF | Node.js 22, TypeScript, Fastify | Your stack is Node. Fastify over Express for its built-in schema validation and `inject()` for tests |
| Cache, rate-limit state, breaker state, proposals, push fan-out | Redis (Azure Cache for Redis) | Shared across BFF replicas. **[built]**: in memory by default, Redis when `REDIS_URL` is set, with a memory backup per replica while Redis is unreachable (each replica then keeps to its share of each system's limit, and layout writes are refused rather than diverge) |
| Catalogue read model | PostgreSQL (Azure Database for PostgreSQL) | Relational data (product → variant → options → model) with full-text search built in. MongoDB would work; Postgres avoids a separate search service |
| Live updates | One WebSocket per open workspace | Carries both late sections and project changes on one connection, next to the REST calls. The token goes in the first message, not the URL. Needs the WAF to allow the upgrade on `/live` |
| Assistant | Private LLM endpoint in the tenant; MCP tools in the BFF | No data leaves the tenant, and the tools reuse the adapters |

## Assumptions so far

- The ERP pricing API only offers a service account. Price visibility is ours to enforce.
- A user sees prices from their own country's price list, for the project's customer group. Channel partners see neither prices nor lead times: Figure 1 shows the whole "Price and lead time" panel as restricted.
- Sizing results depend only on their inputs, not on who asked, so they can be shared between users.
- Project access is the host's to decide. The service mocks it as "any signed-in user may open the demo project".
