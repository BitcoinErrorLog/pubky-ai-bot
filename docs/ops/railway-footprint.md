# Railway footprint (Jeb and Pubchi), read 2026-12-09

Inventory of everything that runs Jeb and the Pubchi service today, written for
the operator who rebuilds it on other infrastructure. Values of secrets never
appear here; see [env-manifest.md](env-manifest.md) for variable names and
[infra-handoff.md](infra-handoff.md) for the migration plan. Read-only sources:
`railway status --json`, `railway deployment list --json`, `railway variables --json`
(names only), a read-only catalog query inside each production container, and
`GET /healthz` on the public hostnames. All times UTC.

## Project

| Item | Value |
|---|---|
| Railway workspace | personal workspace of `BitcoinErrorLog`; access is not shared with other accounts |
| Project | `jeb-staging`, id `840d59f0-6ac0-4ab9-832b-19f9f311fd01` (the name predates production use; it hosts production) |
| Environments | `production` `8f51bea7-6517-4d07-9cd1-0c082f265fe2`, `staging` `777c20d6-5777-4c9c-bc23-24ec098aecba` |
| Region | `us-west2`, one replica per service |
| GitHub integration | none. Every service shows `source.repo = null` and `source.image = null`. Deploys are CLI uploads (`railway up`) from a local checkout; Railway records `cliMessage` free text, not a commit hash |
| CI | none on `deploy/pubchi-v1` (the fork has `.github/CODEOWNERS` only). A `ci.yml` exists on `pubky/pubky-ai-bot` branch `integration/pubchi-pr49-pr50` |

## Services

| Env | Service | Service id | Build | Start command | Health check | Public domain | Private name |
|---|---|---|---|---|---|---|---|
| production | `jeb` | `4fe4c110-36a2-475c-b12e-d7e55f29a30a` | `Dockerfile` (root), final stage `jeb` | image default `node dist/main.js --role all` | none configured in Railway; `GET /healthz` on `PORT` answers `{"ok":true,"lastPollAgeMs":N}` | `jeb-production.up.railway.app` | `jeb.railway.internal` (knowledge endpoint on `8091`) |
| production | `pubchi` | `7cb1e37d-ec3e-4397-bd9d-80b6f24a0794` | `Dockerfile.pubchi` | `node dist/main.js --role pubchi` | `GET /healthz` | `pubchi-production.up.railway.app` (port 8080 target) | `pubchi.railway.internal` |
| production | `pubchi-migrate` | `04d14ad1-c3af-4ceb-be54-0e3783c6ba66` | `Dockerfile.pubchi-migrate` | `node dist/main.js --role pubchi-migrate` | n/a (one-shot, `EXITED`) | none | — |
| production | `Postgres` | `0c6ce164-93cf-4de6-b57f-c808f2c8c32f` | image `ghcr.io/railwayapp-templates/postgres-ssl:18` | template | template | none (no TCP proxy) | `postgres.railway.internal` |
| staging | `jeb-staging` | `e56a3797-335b-483c-9930-c52b314bba9f` | `Dockerfile` | `--role all` | none | none | `jeb-staging.railway.internal` |
| staging | `pubchi-staging` | `d407440f-a2da-42e5-a597-9506912070d7` | `Dockerfile.pubchi` | `--role pubchi` | `GET /healthz` | `pubchi-staging-staging.up.railway.app` | — |
| staging | `pubchi-staging-migrate` | `56f9cb86-c25a-42e0-b4a3-05074319d55b` | `Dockerfile` (note: not the dedicated migrator file) | migrator | n/a (`EXITED`) | none | — |
| staging | `Postgres-B8SK`, `Postgres-SfcG` | `ea8b8ee2-…`, `a8ea6c67-…` | `postgres-ssl:18` | template | template | none | — |

Volumes: only the Postgres services mount a volume (`/var/lib/postgresql/data`).
Jeb and Pubchi containers are stateless; the embedding model cache is baked
into the Jeb image at build time (`scripts/warm-embeddings.ts`). No cron
services exist; Jeb's weekly job runs inside the `--role all` process.

Build settings that live in Railway, not in the repo: `dockerfilePath` per
service (`/Dockerfile`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`),
`startCommand` on the Pubchi services, `healthcheckPath=/healthz` on the Pubchi
runtime, and the one-replica region config. `railway.pubchi.toml` and
`railway.pubchi-migrator.toml` mirror the Pubchi values for reference but Railway
does not read them for these services (see [pubchi-docker.md](../pubchi-docker.md)).

## Current deployments

| Service | Deployment id | Status | Created (UTC) | Image digest | Built from |
|---|---|---|---|---|---|
| `jeb` | `e14334e0-44dd-494f-8cb5-6464e0034089` | SUCCESS | 2026-11-03 10:58:45 | `sha256:7bec2bce61efe4b9dca840dd43953fccc93f206b93da1c7a38430844ee6d7ca1` | `deploy/pubchi-v1` at `ffb78bf` (merge of #44), per the deploy record; Railway holds no commit metadata for CLI uploads |
| `pubchi` | `954b9d82-d4ad-4f66-aa7e-4eaed812a587` | SUCCESS | 2026-11-03 18:26:03 | `sha256:8c0847e6a65ed4088ce9f23002c5f961e2478bc04d3ccde848eb68ac057499bf` | `deploy/pubchi-v1` at `7751be4` (merge of #48; `cliMessage` names it) |
| `pubchi-staging` | `76fb524c-050c-4267-b130-d7b6d52ea9d7` | SUCCESS | 2026-11-27 22:59:48 | `sha256:66bea4d3d6ffd6ce753193a4c1deeb7d74401bb335a27d148ed8933f853b2bad` | PR #50 branch at `b3349d5` (working tree of the Wave R2 remediation) |
| `jeb-staging` | `775e9d0b-8fd5-4676-b96e-49f70369a71b` | SUCCESS | 2026-11-27 22:59:50 | `sha256:0dc25d4f0b67f0a3395d6cb2f1eedc58ebdc567380843457892ed54cc834045d` | same |

Deployment cadence since September: production `jeb` 28 Sep, 29 Oct (×3
redeploys), 30 Oct (×3), 3 Nov; production `pubchi` 21 Sep (×3), 29 Oct, 30 Oct,
3 Nov (×3). Nothing has been deployed to production since 3 Nov. Staging was
last deployed 27 Nov. Each production deploy was preceded by the same image on
staging and by the proof set in [infra-handoff.md](infra-handoff.md#acceptance-proofs).

## Databases (production, read 2026-12-09)

One PostgreSQL server, `PostgreSQL 18.6 (Debian 18.6-1.pgdg13+2)`, four
databases:

| Database | Size | Used by | Tables | Extensions | Ledger |
|---|---|---|---|---|---|
| `railway` | 49 MB | `jeb` (`DATABASE_URL` connects as `postgres`, the superuser) | 40 in `public` | `vector 0.8.6`, `pg_trgm 1.6`, `plpgsql` | `public.migrations`: 36 rows, head `116_persona_budgets.sql` (matches `src/infrastructure/database/migrations/`) |
| `pubchi_service` | 8.6 MB | `pubchi` (connects as `pubchi_runtime_2`), `pubchi-migrate` (`pubchi_migrator_2`) | 7 in `public` | `plpgsql` only | `public.pubchi_migrations`: 2 rows, head version 2 (matches `src/infrastructure/database/pubchi-migrations/`) |
| `pubchi` | 8.2 MB | nothing (first Pubchi database, superseded by `pubchi_service`) | — | — | — |
| `postgres` | 7.7 MB | template default | — | — | — |

Roles on the server: `postgres` (superuser), `pubchi_migrator`, `pubchi_migrator_2`,
`pubchi_runtime`, `pubchi_runtime_2`. The `_2` roles are the live ones. Jeb has
no dedicated role.

Largest Jeb tables: `knowledge_chunks` 30 MB (4,246 rows), `scout_canary`
3.3 MB, `publish_requests` 0.8 MB (340), `artifact_tags` (535), `scout_queries`
(391), `evidence` (196), `knowledge_answer_evidence` (536), `token_usage` (398),
`knowledge_documents` (308), `handled_mentions` (183), `work_queue` (179),
`published` (25), `feedback_items` (71), `web_queries` (54).

Pubchi tables: `scout_queries` (394 rows), `token_usage` (297), `pubchi_nonces`
(0 live), `pubchi_budget_day` (52), `pubchi_migrations` (2), `kill_switch` (1),
`switches` (0).

Grants that matter: `pubchi_runtime_2` holds `INSERT, SELECT` on
`public.scout_queries` in production. The Scout budget reservation path deletes
its own reserved row (`packages/bot-kit/src/scout/budget.ts`), so the runtime also
needs `DELETE`; without it, `rank_users` and thread-summary asks return 503.
Staging received `GRANT DELETE ON TABLE public.scout_queries TO pubchi_runtime`
on 2026-11-03 and those asks pass there; production has not. The new environment
must grant it from the start (checked by `scripts/ops/preflight-handoff.sh`).

Neither database has a public TCP proxy. Operator SQL runs through
`railway connect` or inside a container with `railway ssh`.

## Staging databases

`Postgres-B8SK` and `Postgres-SfcG` back `jeb-staging` and `pubchi-staging`
respectively (the Pubchi staging grant on 2026-11-03 was applied on
`Postgres-SfcG`, database `railway`). Sizes were not read.

## Network dependencies

| From | To | Purpose |
|---|---|---|
| `jeb`, `pubchi` | `https://api.moonshot.ai/v1` | Kimi models (`JEB_MODEL_API_KEY`); web search for Jeb (Search Pro/Basic/Fetch) and Pubchi (Basic) on the same key |
| `jeb`, `pubchi` | `JEB_NEXUS_URL`, `JEB_SCOUT_URL` (`nexus-scout.pubky.app`) | Nexus reads, Scout queries and schema |
| `jeb` | `JEB_HOMESERVER` | publishing posts, replies and tags as Jeb |
| `jeb` | `JEB_SOURCE_URL`, GitHub (read-only token) | knowledge ingest and draft evidence |
| `pubchi` | `http://jeb.railway.internal:8091/internal/knowledge/retrieve` | knowledge retrieval on Railway's private network, bearer `PUBCHI_KNOWLEDGE_TOKEN` |
| Pubky App (`bots.pubky.app`, Vercel) | `https://pubchi-production.up.railway.app` | signed owner requests; this origin is also the request audience (`PUBCHI_AUDIENCE_ORIGINS`) |

## What the repository already provides

Building and running both services from a clean clone needs only the repo:

- Images: `Dockerfile` (Jeb, final stage `jeb`, `--role all`), `Dockerfile.pubchi`,
  `Dockerfile.pubchi-migrate`; all three pin the same Node base digest, and
  `tests/docker/assert-pubchi-dockerfiles.mjs` asserts the Pubchi images copy no
  Jeb key material, manifest or model cache.
- Schema: `src/infrastructure/database/migrations/*.sql` (Jeb, applied by the
  publisher process at boot) and `src/infrastructure/database/pubchi-migrations/*.sql`
  (Pubchi, applied only by `--role pubchi-migrate`); `npm run build` copies both
  into `dist/`.
- Knowledge manifest `sources.yaml` and `personas/` are baked into the Jeb image.
- Runbooks: [pubchi-railway.md](../pubchi-railway.md), [pubchi-docker.md](../pubchi-docker.md),
  [pubchi-phase0-service.md](../pubchi-phase0-service.md), [knowledge.md](../knowledge.md),
  [publishing.md](../publishing.md), [killswitch-drill.md](../killswitch-drill.md),
  [persona-migrations.md](../persona-migrations.md), [test-database.md](../test-database.md).

## What lives only in Railway

- Service build settings (`dockerfilePath`, `startCommand`, `healthcheckPath`,
  replica/region) and the private-network hostnames.
- Every environment variable value (names in [env-manifest.md](env-manifest.md)).
- Database roles, passwords and grants (`pubchi_migrator_2`, `pubchi_runtime_2`,
  the superuser URL Jeb uses, and the `scout_queries` grant state).
- The data: Jeb's publish history and work queue (needed to avoid re-replying
  to handled mentions), the knowledge corpus (re-creatable with
  `--role ingest-knowledge --full`), Pubchi nonces, budgets and audit rows.
- The staging identity and the production publisher identity values.
- Deployment history and image digests (listed above; images are not pushed to
  any registry the repo controls).
