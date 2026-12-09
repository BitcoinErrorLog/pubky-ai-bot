# Environment manifest (names only)

Every variable set on the Railway services on 2026-12-09, with purpose,
sensitivity and what happens to it when the services move. Values are never
recorded here. Defaults and semantics for each name are documented in
`.env.example`, [pubchi-phase0-service.md](../pubchi-phase0-service.md#environment)
and [pubchi-railway.md](../pubchi-railway.md); this file only adds the migration
column.

Legend for "On migration":

- **re-issue**: generate or obtain a new value for the new environment; never
  copy the old one.
- **copy**: the value is an identity or a public half; copying is required.
- **re-derive**: a platform-specific value (URL, hostname) that the new platform
  supplies or that follows from the new topology.
- **keep**: non-secret setting; copy the current value unless the plan says
  otherwise.

## `jeb` (production, 51 names) and `jeb-staging` (52)

| Name | Purpose | Secret | On migration |
|---|---|---|---|
| `PUBKY_BOT_SECRET_KEY_HEX` | Jeb's publisher signing key (32-byte hex). Read only by `--role publish`/`all`; stripped from the ingest and reason children (`src/keys.ts`) | **yes, identity** | **copy** (production). Rotation would create a new public identity; see [infra-handoff.md](infra-handoff.md#publisher-key-custody). Staging holds a separate identity (`jeb-staging`), which may be re-minted |
| `JEB_BOT_PK` | Public half of the key above | no (public) | copy with the key; must match the derived public key |
| `DATABASE_URL` | Jeb's Postgres URL. In production this is the server superuser role | **yes** | **re-issue** as a dedicated non-superuser owner role of the Jeb database (see footprint); the `vector` and `pg_trgm` extensions must exist before the first boot |
| `JEB_MODEL_API_KEY` | Moonshot (Kimi) API key; also used by Jeb web search | **yes** | **re-issue** (new key in the account that will pay for inference; old key revoked after cutover) |
| `JEB_MODEL`, `JEB_MODEL_BASE_URL`, `JEB_MODEL_FALLBACK`, `JEB_MODEL_TIMEOUT_MS` | Primary model id, provider base URL (`https://api.moonshot.ai/v1`), fallback model id, call timeout | no | keep |
| `ADMIN_TOKEN` | Bearer for the loopback admin listener (kill switches, requeue) | **yes** | **re-issue** |
| `PUBCHI_KNOWLEDGE_TOKEN` | Bearer that Pubchi presents to Jeb's private knowledge endpoint; 32+ bytes | **yes** | **re-issue**, same new value on Jeb and Pubchi; restart Jeb first |
| `JEB_KNOWLEDGE_ENDPOINT_ENABLED`, `JEB_KNOWLEDGE_BIND`, `JEB_KNOWLEDGE_PORT`, `JEB_KNOWLEDGE_PRIVATE_HOST` | Private knowledge endpoint: `1`, `::`, `8091`, and the private hostname Jeb accepts in `Host` (`jeb.railway.internal` today) | no | re-derive `JEB_KNOWLEDGE_PRIVATE_HOST` to the new private DNS name; keep the rest. Staging has the endpoint disabled (`0`, loopback) |
| `JEB_SIGNUP_TOKEN` | Single-use homeserver signup token used when the bot account was created | **yes** (spent) | not needed unless the account is re-created; do not copy |
| `JEB_HOMESERVER` | Homeserver the bot publishes to | no | keep |
| `JEB_NEXUS_URL`, `JEB_SCOUT_URL`, `JEB_SCOUT_ENABLED`, `JEB_SCOUT_RAW_ENABLED` | Nexus and Scout endpoints and switches | no | keep (if Nexus/Scout become reachable privately on the new platform, change by decision, not by default) |
| `JEB_GITHUB_TOKEN` (production only) | Read-only GitHub token for the drafts CLI | **yes** | **re-issue** (fine-grained, public-repo read-only) or omit until the drafts CLI is used |
| `JEB_SOURCE_URL` | Source repository URL for knowledge ingest | no | keep |
| `JEB_BIND`, `JEB_PORT` | HTTP bind for `/healthz` and metrics | no | re-derive to the platform's port convention |
| `JEB_LOG_LEVEL` | Log level | no | keep |
| `JEB_DAILY_TOKEN_BUDGET`, `JEB_USER_DAILY_TOKEN_BUDGET`, `JEB_MAX_PER_USER_PER_HOUR`, `JEB_MAX_REPLIES_PER_THREAD` | Public caps ([limits.md](../limits.md)) | no | keep |
| `JEB_WEB_PROVIDER`, `JEB_WEB_ALLOWED_AUTHORITIES`, `JEB_WEB_DAILY_CEILING`, `JEB_WEB_FETCH_MAX_CHARS`, `JEB_WEB_PER_MENTION_CAP`, `JEB_WEB_PREFERRED_DOMAINS`, `JEB_WEB_PRICE_BASIC_USD`, `JEB_WEB_PRICE_FETCH_USD`, `JEB_WEB_PRICE_PRO_USD`, `JEB_WEB_TIMEOUT_MS` | Web research provider (`kimi`), filters, caps and list prices | no | keep |
| `JEB_POLL_MS`, `JEB_SWITCH_COLLECTIONS`, `JEB_SWITCH_FEED`, `JEB_SWITCH_PROACTIVE`, `JEB_SWITCH_WEEKLY`, `JEB_WEEKLY_ENABLED` | Poll interval and env-level switch defaults; set on `jeb-staging` only, production uses code defaults and the database `switches` table | no | keep per environment |
| `RAILWAY_*` (`RAILWAY_ENVIRONMENT`, `_ENVIRONMENT_ID`, `_ENVIRONMENT_NAME`, `_PRIVATE_DOMAIN`, `_PROJECT_ID`, `_PROJECT_NAME`, `_PUBLIC_DOMAIN`, `_SERVICE_ID`, `_SERVICE_NAME`, `_STATIC_URL`, `_SERVICE_JEB_URL`, `_SERVICE_PUBCHI_URL`, `_SERVICE_PUBCHI_STAGING_URL`) | Platform-injected | no | drop; nothing in the code reads them |

Not set anywhere (checked): `PUBKY_BOT_SECRET_KEY_FILE`, `PUBKY_BOT_MNEMONIC`,
`JEB_BRAVE_API_KEY`, `JEB_EMBED_API_KEY`, `JEB_NLQ_TOKEN`, `JEB_DB_URL_INGEST`,
`JEB_DB_URL_REASON`, `JEB_ADMIN_PORT` (default), `JEB_IMAGE_*` (defaults),
`JEB_EMBED_DEVICE`, `JEB_EMBED_THREADS`.

## `pubchi` (production, 40 names) and `pubchi-staging` (39)

| Name | Purpose | Secret | On migration |
|---|---|---|---|
| `DATABASE_URL` | Runtime role URL for the dedicated Pubchi database (`pubchi_runtime_2` today) | **yes** | **re-issue**: new `pubchi_runtime` role with the grants in [pubchi-railway.md](../pubchi-railway.md#database-role-prerequisite) plus `DELETE` on `scout_queries` |
| `JEB_MODEL_API_KEY` | Moonshot key for the hosted brain and Pubchi web search | **yes** | **re-issue** (may be the same new key as Jeb's or a separate one for cost attribution) |
| `JEB_BRAIN`, `JEB_MODEL` | Brain adapter (`moonshot`) and model id | no | keep (`--role pubchi` pins `kimi-k3.1-pro` from code; the variable is informational) |
| `PUBCHI_KNOWLEDGE_ENABLED`, `PUBCHI_KNOWLEDGE_URL`, `PUBCHI_KNOWLEDGE_TOKEN` | Knowledge retrieval through Jeb: `1`, `http://jeb.railway.internal:8091/internal/knowledge/retrieve`, bearer | token **yes** | re-derive the URL to the new private hostname; **re-issue** the token together with Jeb |
| `PUBCHI_AUDIENCE_ORIGINS` | Exact API origins the service accepts as signed-request audience; first is canonical (`https://pubchi-production.up.railway.app` today) | no | **re-derive**: list the new origin first and keep the old one during the transition; the App must send the matching audience |
| `PUBCHI_ALLOWED_ORIGINS` | Browser origins allowed by CORS (`https://pubky.app,https://bots.pubky.app`) | no | keep; add any new App origin |
| `PUBCHI_BIND`, `PUBCHI_BIND_DANGEROUS`, `PUBCHI_TRUST_PROXY` | `0.0.0.0`, `1`, `1` behind the platform proxy | no | re-derive to the platform's proxy model (`PUBCHI_TRUST_PROXY=1` only behind a proxy that sets `X-Forwarded-For`) |
| `PUBCHI_BASIS_V2`, `PUBCHI_FEED_PROPOSAL_V2`, `PUBCHI_PLANNER_ENABLED`, `PUBCHI_PLANNER_COHORT_PERCENT`, `PUBCHI_COMPOSED_CYPHER_ENABLED`, `PUBCHI_COMPOSED_CYPHER_COHORT_PERCENT` | Feature flags, all on at 100 % | no | keep |
| `PUBCHI_WEB_ENABLED`, `PUBCHI_WEB_PROVIDER`, `PUBCHI_WEB_PER_OWNER_DAY`, `PUBCHI_WEB_GLOBAL_DAY` | Search-only web action (`1`, `kimi`, `5`, `500`) | no | keep |
| `PUBCHI_DAILY_TOKEN_CEILING` | Per-owner daily token ceiling | no | keep |
| `PUBCHI_DELEGATION_CAP_AT`, `PUBCHI_V1_SUNSET` | Required ISO instants (`2026-09-09T18:00:00Z`, `2026-10-09T00:00:00Z`; v1 requests already return `VERSION_UNSUPPORTED`) | no | keep |
| `JEB_NEXUS_URL`, `JEB_SCOUT_URL`, `JEB_SCOUT_RAW_ENABLED` | Nexus and Scout for NLQ | no | keep |
| `RAILWAY_*` | Platform-injected | no | drop |

Must stay absent on every Pubchi process: `PUBKY_BOT_SECRET_KEY_HEX`,
`PUBKY_BOT_SECRET_KEY_FILE`, `PUBKY_BOT_MNEMONIC`, `ADMIN_TOKEN`,
`JEB_SIGNUP_TOKEN`, `JEB_GITHUB_TOKEN`, `JEB_DB_URL_REASON`, any migrator URL.
The boot gate (`assertNoKeyMaterial`) refuses to start otherwise.

## `pubchi-migrate` (production, 11 names)

| Name | Purpose | Secret | On migration |
|---|---|---|---|
| `DATABASE_URL` | Migrator role URL (`pubchi_migrator_2` today; owner of the Pubchi database) | **yes** | **re-issue** as `pubchi_migrator` on the new server |
| `RAILWAY_*` | Platform-injected | no | drop |

Nothing else may be set on the migrator (see [pubchi-railway.md](../pubchi-railway.md#rollout-and-rollback)).

## Summary of secrets

| Secret | Set on | Disposition |
|---|---|---|
| `PUBKY_BOT_SECRET_KEY_HEX` (+ public `JEB_BOT_PK`) | `jeb`, `jeb-staging` | copy production identity; staging identity by decision |
| `JEB_MODEL_API_KEY` | `jeb`, `pubchi`, `jeb-staging`, `pubchi-staging` | re-issue |
| `PUBCHI_KNOWLEDGE_TOKEN` | same four | re-issue |
| `ADMIN_TOKEN` | `jeb`, `jeb-staging` | re-issue |
| `JEB_GITHUB_TOKEN` | `jeb` | re-issue or omit |
| `JEB_SIGNUP_TOKEN` | `jeb` | do not copy |
| `DATABASE_URL` | all five app services (+ staging migrator) | re-issue per role |

The step-by-step version with owners is [secret-reissue-checklist.md](secret-reissue-checklist.md).
