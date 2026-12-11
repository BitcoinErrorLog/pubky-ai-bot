# Infrastructure Handoff Plan (Jeb and Pubchi)

Portable plan for moving the two production services (Jeb, the publishing bot,
and Pubchi, the keyless read-only gateway) and their staging twins onto
target infrastructure operated by the platform team. See
[deployment-topology.md](deployment-topology.md) for the service, port, and
database architecture, [env-manifest.md](env-manifest.md) for the full variable
reference (with pre-filled non-secret templates under `ops/env/`), and
[secret-reissue-checklist.md](secret-reissue-checklist.md) for credential
ownership and verification.

Two decisions are deliberately separate:

- **Where the services run** (this document): current host today, target
  infrastructure after cutover.
- **Canonical master repository and build source**:
  - **Short-term bridge for initial infra cutover:** build from a tagged,
    tested commit on `BitcoinErrorLog/pubky-ai-bot:deploy/pubchi-v1`.
  - **Canonical master repository going forward:** ongoing development and
    production deployments must move to **`pubky/pubky-ai-bot` (`main`)** in
    the `pubky` organization once the fork lineage and CI are consolidated and
    verified there (tracked in
    [pubky/pubky-ai-bot#3](https://github.com/pubky/pubky-ai-bot/issues/3)),
    rather than remaining in a personal fork.
  - Concrete branch differences today:
    - `BitcoinErrorLog/pubky-ai-bot:deploy/pubchi-v1` builds with Node 20
      Dockerfiles (`Dockerfile`, `Dockerfile.pubchi`,
      `Dockerfile.pubchi-migrate`) that set
      `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` for clean `linux/amd64` builds, and
      contains both `src/infrastructure/database/migrations/` and
      `src/infrastructure/database/pubchi-migrations/`.
    - `pubky/pubky-ai-bot:main` is still the older Nov 2025 codebase and does
      not yet include `Dockerfile.pubchi*`, `packages/`, or Pubchi migrations.
    - `pubky/pubky-ai-bot:integration/pubchi-pr49-pr50` uses Node 26.14.0
      Dockerfiles with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` and GitHub Actions
      CI.

Owners by handle: `SpontaneousOverthrow` (target infrastructure),
`BitcoinErrorLog` (current operator, repository, key custody), `infin1t3`
(Pubky App and upstream `pubky-ai-bot`). All dates are UTC.

## 1. What moves

| Component | Build | Must move together with |
|---|---|---|
| Jeb (`--role all`: ingest, reason, publish children; weekly job; private knowledge endpoint on `8091`) | `Dockerfile` | Its PostgreSQL database (`vector >= 0.8` + `pg_trgm`), because `handled_mentions`, `publish_requests`, `work_queue`, `cursor_state`, `user_optouts`, and `published` preserve idempotency and user preferences |
| Pubchi runtime (`--role pubchi`) | `Dockerfile.pubchi` | Private network reach to Jeb's `8091` knowledge endpoint, plus its own dedicated PostgreSQL database (no extensions required) |
| Pubchi migrator (`--role pubchi-migrate`, one-shot) | `Dockerfile.pubchi-migrate` | The Pubchi database, run once before the runtime starts |
| Staging twins (`jeb-staging`, `pubchi-staging`, `pubchi-staging-migrate`, staging databases) | Same three Dockerfiles | Moves first; staging acceptance gates production |
| Production publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`, public `JEB_BOT_PK`) | Secret store entry | Jeb publish process only; see [§6](#6-publisher-key-custody) |

Not moving: the Pubky App frontend deployments only switch their configured
Pubchi API origin at cutover.

## 2. Prerequisites

| # | Prerequisite | Owner | Done when |
|---|---|---|---|
| P1 | Target runtime for a long-running single-replica Jeb container (multi-port, child processes, outbound internet, private network to Pubchi) and managed PostgreSQL 16+ with `pgvector >= 0.8` and `pg_trgm` | `SpontaneousOverthrow` | Platform, region, and PostgreSQL offering chosen (see [§9](#9-open-questions-for-the-platform-operator)) |
| P2 | Source branch selected for initial cutover (`BitcoinErrorLog/pubky-ai-bot:deploy/pubchi-v1` tagged commit) and consolidation target (`pubky/pubky-ai-bot:main` once CI + lineage land) | `BitcoinErrorLog`, `infin1t3` | Build pipeline points at the tagged bridge commit; migration to `pubky/pubky-ai-bot:main` tracked |
| P3 | Build pipeline producing all three images (`Dockerfile`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`) with pinned base digests and commit SHA labels | `SpontaneousOverthrow` | Images built for `linux/amd64` from a tagged commit, digests recorded |
| P4 | Secret store entries for [secret-reissue-checklist.md](secret-reissue-checklist.md) | per row | Checklist rows 1 to 8 and 10 ready for staging |
| P5 | Private DNS name for Jeb's `8091` knowledge endpoint (`JEB_KNOWLEDGE_PRIVATE_HOST`) | `SpontaneousOverthrow` | Name resolves only inside the target private network |
| P6 | Public hostname and TLS for the Pubchi API (and optionally Jeb `/healthz`), preferably stable custom domains under `pubky.app` | `SpontaneousOverthrow`, `BitcoinErrorLog` | TLS certificates issued; origins listed in [§5](#5-dns-and-domains) |
| P7 | Database dump handoff (`pg_dump -Fc` of Jeb and Pubchi production databases) | `BitcoinErrorLog` produces; `SpontaneousOverthrow` receives | Encrypted transfer complete and checksums verified |
| P8 | Monitoring and alerting for `/healthz`, Jeb `lastPollAgeMs`, and Pubchi `model_routing` / 5xx rates | `SpontaneousOverthrow` | Alert routes live for both services |

## 3. Artefacts provided in this repository

- [deployment-topology.md](deployment-topology.md): services, 4-port Jeb layout, `JEB_PORT` vs `PORT`, images, database roles, local Compose PG16 upgrade path, and network dependencies.
- [env-manifest.md](env-manifest.md): full config-parity variable reference across all three services.
- `ops/env/`: pre-filled non-secret environment templates (`jeb.prod.env.example`, `pubchi.prod.env.example`, `jeb.staging.env.example`, `pubchi.staging.env.example`, `pubchi-migrate.env.example`).
- `ops/sql/`: idempotent, tested PostgreSQL bootstrap SQL (`bootstrap-jeb.sql`, `bootstrap-pubchi-init.sql`, `bootstrap-pubchi-grants.sql`).
- [secret-reissue-checklist.md](secret-reissue-checklist.md): per-credential ownership, action, and behavioural verification.
- `scripts/ops/preflight-handoff.sh`: read-only health, ledger, extension, least-privilege grant, env-name, and private knowledge endpoint checks (never prints raw `psql`/`libpq` stderr; maps errors to safe categories).
- `scripts/ops/pubchi-probe.ts`: signed end-to-end acceptance probe enforcing [§7](#7-acceptance-proofs) semantic assertions.
- `docker-compose.yml`: local end-to-end reference stack (`pgvector/pgvector:pg17`, dedicated `postgres:17-alpine` for Pubchi, `user: postgres` with `cap_drop: [ALL]` and `no-new-privileges:true`, TCP `pg_isready` healthchecks, migrator, and private knowledge networking).
- Supporting runbooks: [pubchi-railway.md](../pubchi-railway.md), [pubchi-docker.md](../pubchi-docker.md), [pubchi-phase0-service.md](../pubchi-phase0-service.md), [knowledge.md](../knowledge.md), [publishing.md](../publishing.md), [killswitch-drill.md](../killswitch-drill.md), [persona-migrations.md](../persona-migrations.md).
- Out-of-repo artefacts delivered privately to the platform operator: encrypted `pg_dump -Fc` archives at G2/G3.

## 4. Sequence

### Stage A: staging on the target platform (gate for everything else)

| Step | Action | Owner |
|---|---|---|
| A1 | Build all three `linux/amd64` images from the chosen branch; record commit SHA and image digests | `SpontaneousOverthrow` |
| A2 | Provision staging PostgreSQL 16+; run `ops/sql/bootstrap-jeb.sql` (non-superuser `jeb_app`, `vector >= 0.8`, `pg_trgm`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator` + `pubchi_runtime`) | `SpontaneousOverthrow` |
| A3 | Run `pubchi-migrate` once with `pubchi_migrator`'s `DATABASE_URL`; confirm exit 0 and ledger head 2; then run `ops/sql/bootstrap-pubchi-grants.sql` | `SpontaneousOverthrow` |
| A4 | Configure staging env from `ops/env/jeb.staging.env.example` and `ops/env/pubchi.staging.env.example` plus secret store entries (checklist row 10); set `PUBCHI_AUDIENCE_ORIGINS` to the new staging origin | `SpontaneousOverthrow`, `BitcoinErrorLog` |
| A5 | Start staging Jeb; run `node dist/main.js --role ingest-knowledge --full` inside the container; expect 27 active sources (29 entries in `sources.yaml`, 2 disabled), roughly 308 documents, and roughly 4,200+ chunks (exact counts move with upstream docs) | `SpontaneousOverthrow` |
| A6 | Start staging Pubchi; run `scripts/ops/preflight-handoff.sh` (including the private knowledge probe from inside the network) and `scripts/ops/pubchi-probe.ts` against the staging origin | `BitcoinErrorLog` |
| A7 | Mention the staging bot from a staging account on `nexus.staging.pubky.app`; confirm exactly one reply; run the kill-switch drill ([killswitch-drill.md](../killswitch-drill.md)) | `BitcoinErrorLog` |
| A8 | Point a Pubky App preview at the staging Pubchi origin; verify one signed ask and one C5 tag suggestion round-trip from the browser | `infin1t3` |

Stage A passes when every proof in [§7](#7-acceptance-proofs) is green on the
new staging environment and the legacy staging environment can be stopped.

### Stage B: production build and rehearsal (disposable rehearsal databases)

To keep the final production target databases (`jeb`, `pubchi`) completely clean
for Step C3 (avoiding restore collisions on already-populated tables), Stage B
uses dedicated **disposable rehearsal databases** (`jeb_rehearsal`,
`pubchi_rehearsal`) and stops all rehearsal workloads before Stage C begins.

| Step | Action | Owner |
|---|---|---|
| B1 | Provision production PostgreSQL 16+. Bootstrap clean empty production target databases (`jeb`, `pubchi`) via `ops/sql/bootstrap-jeb.sql` (`jeb_app`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator`, `pubchi_runtime`). Separately bootstrap **disposable rehearsal databases** (`jeb_rehearsal`, `pubchi_rehearsal`) using `-v jeb_db=jeb_rehearsal` and `-v pubchi_db=pubchi_rehearsal` | `SpontaneousOverthrow` |
| B2 | Rehearse the data copy against the **disposable rehearsal databases only**: `BitcoinErrorLog` exports `pg_dump -Fc` of both production databases; `SpontaneousOverthrow` restores into `jeb_rehearsal` with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app` and into `pubchi_rehearsal` with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator` followed by `ops/sql/bootstrap-pubchi-grants.sql`. Compare row counts for `handled_mentions`, `publish_requests`, `published`, `work_queue`, `cursor_state`, `user_optouts`, `knowledge_chunks`, and `pubchi_migrations` | `BitcoinErrorLog` dumps, `SpontaneousOverthrow` restores |
| B3 | Rehearse production images and networking against `jeb_rehearsal` and `pubchi_rehearsal` **without** the production identity: `src/main.ts` requires key material for `--role all`, `src/publish.ts` hosts the `8091` knowledge endpoint inside the publish child, and `openTransport` authenticates the publisher key against `JEB_HOMESERVER` at boot. Boot rehearsal Jeb with a **throwaway rehearsal keypair** (`npm run keygen`, never the production key) that is either already registered on the rehearsal homeserver or paired with a valid rehearsal `JEB_SIGNUP_TOKEN`, set `JEB_BOT_PK` to that throwaway public key (not the production pubky), AND set **`JEB_SWITCH_GLOBAL=1` plus `JEB_DISABLED=1`** so `/healthz` (`JEB_PORT`, `+1`, `+2`) and `/internal/knowledge/retrieve` (`8091`) come up while every ingest, reason, and publish action stays blocked. Verify `/healthz` on Jeb and Pubchi, and run the private knowledge probe from Pubchi. (Long-term alternative: dedicated keyless knowledge service.) | `SpontaneousOverthrow` |
| B4 | Add the new production Pubchi origin as the first entry of `PUBCHI_AUDIENCE_ORIGINS` on both the legacy and target Pubchi configurations so both origins remain valid audiences during the App switch | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| B5 | Rollback rehearsal and rehearsal teardown: stop all rehearsal services (both rehearsal Jeb and rehearsal Pubchi), drop `jeb_rehearsal` and `pubchi_rehearsal`, confirm the production target databases (`jeb`, `pubchi`) remain clean and empty, and confirm the App continues working against the legacy origin | `SpontaneousOverthrow`, `BitcoinErrorLog`, `infin1t3` |

### Stage C: cutover (one evening, outside a weekly-job window)

**Maintenance pause policy (decided):** mentions received during the cutover or
rollback maintenance window are **skipped** (not answered retroactively when
ingest resumes). See [Cursor fast-forward for skipped maintenance mentions](#maintenance-pause-semantics-and-cursor-fast-forward) below.

| Step | Action | Owner |
|---|---|---|
| C1 | **Announce maintenance, pause legacy Jeb, and close legacy Pubchi intake:** (a) Enable the global pause on the legacy Jeb database (SQL below; or `POST http://127.0.0.1:$JEB_ADMIN_PORT/admin/switch/global` if `JEB_ADMIN_PORT` and `ADMIN_TOKEN` are set) and drain/record in-flight `work_queue` and `publish_requests` rows. (b) **Close legacy Pubchi public intake** (block external ingress / return 503) and wait for all in-flight Pubchi requests to finish so `pubchi_nonces` and `pubchi_budget_day` stop changing and both deployments cannot accept the same signed request against separate nonce stores. | `BitcoinErrorLog` |
| C2 | **Stop all legacy writers completely:** Stop legacy Jeb (single-publisher invariant: never run two publishers with the same identity) AND stop legacy Pubchi so zero writes occur to either legacy database before snapshot. Confirm all Stage B rehearsal services remain stopped. | `BitcoinErrorLog` |
| C3 | **Final snapshots and clean restore with `--exit-on-error`:** Export final `pg_dump -Fc` archives of both stopped legacy databases. Confirm target production databases (`jeb`, `pubchi`) are clean/empty (re-bootstrap via `ops/sql/bootstrap-jeb.sql` and `ops/sql/bootstrap-pubchi-init.sql` if needed). Restore Jeb with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=jeb_app` and Pubchi with `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=pubchi_migrator`, apply `ops/sql/bootstrap-pubchi-grants.sql`, compare row counts across all tables, and run `scripts/ops/preflight-handoff.sh` database checks. | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| C4 | **Fast-forward cursor, enter identity, and start target Jeb:** Enter the production identity (`PUBKY_BOT_SECRET_KEY_HEX`) into the target secret store (checklist row 9), remove rehearsal `JEB_SWITCH_GLOBAL=1` / `JEB_DISABLED=1` overrides, fast-forward `public.cursor_state.last_ts` to `now()` in milliseconds on the restored target Jeb database (SQL below) so maintenance-window mentions are skipped, clear the maintenance pause switches, and start target Jeb. Confirm the boot log shows expected `JEB_BOT_PK` and `lastPollAgeMs` stays below `JEB_POLL_MS`. | `BitcoinErrorLog` enters key, `SpontaneousOverthrow` starts |
| C5 | Start target production Pubchi; run `scripts/ops/preflight-handoff.sh` and `scripts/ops/pubchi-probe.ts` against the new production origin. | `BitcoinErrorLog` |
| C6 | Switch the App configuration (`PUBKY_RUNTIME_PUBCHI_API_URL` and any frontend deployment env) to the new Pubchi origin and redeploy. | `infin1t3`, `BitcoinErrorLog` |
| C7 | Confirm legacy Jeb and legacy Pubchi remain stopped (not deleted) for the 7-day rollback window. | `BitcoinErrorLog` |
| C8 | Observe for 30 minutes: 21 health samples on both services, Pubchi logs clean of unexpected 5xx, and one live mention answered by Jeb from a test account. | `BitcoinErrorLog`, `SpontaneousOverthrow` |

Authoritative global pause SQL for Step C1 (note: preserving pre-existing
individual switch values and draining queues before pausing publishing are
tracked in the separate pre-cutover hardening follow-up):

```sql
INSERT INTO switches (name, on_flag)
SELECT n, TRUE
FROM unnest(ARRAY[
  'global','consumption','generation','replies',
  'scout','feed','web','proactive','weekly','collections'
]) AS n
ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now();
UPDATE kill_switch SET disabled = TRUE WHERE id = 1;
```

### Maintenance pause semantics and cursor fast-forward

Decision: **mentions received during maintenance windows are skipped**, not
processed retroactively after resume.

Verified codebase behaviour (`packages/bot-kit/src/ingest.ts` and
`packages/bot-kit/src/queue/ingest-store.ts`):

- Ingest persists its notification cursor in `public.cursor_state (bot_id, nexus_url, last_ts, first_boot_done)` where `last_ts` is a `BIGINT` Unix timestamp in **milliseconds**.
- While ingest is blocked (`JEB_DISABLED=1`, `consumption`/`global` switch ON) or stopped, `pollOnce()` exits before calling `nexus.notifications(...)` or `store.setCursor(...)`, leaving `cursor_state.last_ts` frozen at the pre-pause timestamp while `first_boot_done` stays `TRUE`.
- Because `first_boot_done` is `TRUE`, `skipStaleFirstBoot` does not run when ingest resumes, so `nexus.notifications(botPk, cur.lastTs)` would otherwise fetch and answer mentions sent during maintenance.

Before clearing the maintenance pause and starting/resuming ingest at Step C4
(or Rollback Step 3), fast-forward `cursor_state.last_ts` to `now()` in
milliseconds on the restored Jeb database:

```sql
INSERT INTO public.cursor_state (bot_id, nexus_url, last_ts, first_boot_done)
VALUES ('<JEB_BOT_PK>', '<JEB_NEXUS_URL>', (EXTRACT(EPOCH FROM now()) * 1000)::bigint, TRUE)
ON CONFLICT (bot_id, nexus_url)
DO UPDATE SET last_ts = GREATEST(cursor_state.last_ts, EXCLUDED.last_ts),
              first_boot_done = TRUE;
```

Wrapping this cursor fast-forward (along with switch-state preservation and
graceful queue draining) in an explicit operator CLI helper is tracked in the
separate pre-cutover hardening follow-up.

To clear the maintenance pause on the restored target database at Step C4 (only
after confirming legacy Jeb is stopped and `cursor_state.last_ts` has been
fast-forwarded):

```sql
UPDATE switches SET on_flag = FALSE, updated_at = now()
WHERE name IN ('global','consumption','generation','replies','scout','feed','web','proactive','weekly','collections');
UPDATE kill_switch SET disabled = FALSE WHERE id = 1;
```

### Rollback (any time inside the 7-day window)

Here “legacy” identifies the old host. Run a build compatible with the
restored database and Jeb’s current writer epoch there. A pre-Social-v1
binary requires the pre-upgrade snapshot, stopped writers and a still-v0
account. Once the account migrates to v1, use only v1-capable builds.
See the [Jeb rollback guidance](../../README.md) before starting.

All writers on both environments must be stopped before synchronizing state;
never restart legacy services against stale pre-cutover databases or rely on
partial table copies.

1. **Stop ALL writers first:** Close target Pubchi intake and drain in-flight
   requests; stop target Jeb (single-publisher invariant) and target Pubchi.
   Confirm legacy Jeb and legacy Pubchi are also stopped (zero active writers
   anywhere).
2. **Synchronize authoritative database state in full:** Take clean
   `pg_dump -Fc` snapshots of both target production databases (`jeb` and
   `pubchi`) so every created and updated row (`handled_mentions`,
   `publish_requests`, `published`, `work_queue`, `cursor_state`,
   `user_optouts`, `switches`, `pubchi_nonces`, `pubchi_budget_day`, and
   related tables) is preserved intact. Recreate/clean the legacy Jeb and
   legacy Pubchi databases, restore both archives with
   `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=<legacy-jeb-owner>`
   and
   `pg_restore --no-owner --no-acl --no-comments --exit-on-error --role=<legacy-pubchi-migrator>`
   (or connect directly as those owning roles), re-apply least-privilege grants
   on the legacy Pubchi database, and verify table row counts.
3. **Skip rollback-window mentions and clear pause:** Fast-forward
   `public.cursor_state.last_ts` to `now()` in milliseconds on the restored
   legacy Jeb database (using the cursor SQL above) so mentions sent during
   rollback are skipped, then clear the maintenance pause switches.
4. **Restart legacy services and repoint the App:** Start legacy Jeb (confirm
   healthy) and legacy Pubchi (confirm `/healthz`), then point the App back at
   the legacy Pubchi origin (both origins remain valid audiences in
   `PUBCHI_AUDIENCE_ORIGINS`).

After the rollback window closes, complete the "After acceptance" steps in
[secret-reissue-checklist.md](secret-reissue-checklist.md).

## 5. DNS and domains

Use stable hostnames on organization-controlled DNS, for example
`https://pubchi.pubky.app` for the public Pubchi API and an internal-only DNS
name (`<jeb-private-host>`) for Jeb's `8091` knowledge endpoint.

The public Pubchi origin appears in three places:

1. The Pubky App's configured Pubchi API URL.
2. `PUBCHI_AUDIENCE_ORIGINS` on Pubchi (comma-separated; list the canonical
   new origin first and keep the legacy origin second during transition).
3. `PUBCHI_ALLOWED_ORIGINS` on Pubchi (exact browser origins for CORS, never `*`).

Jeb's health hostname is internal/monitoring-only; nothing in the Pubky App
calls Jeb directly.

## 6. Publisher key custody

- The production key (`PUBKY_BOT_SECRET_KEY_HEX`, public `JEB_BOT_PK`) is Jeb's
  public identity on `pubky.app`. Rotating it creates a new account; the
  standing policy is that it is never rotated.
- Custody stays with `BitcoinErrorLog`, who enters the secret directly into the
  target secret store (checklist row 9). Where the target platform supports
  workload-only secret access, grant read access exclusively to the Jeb
  workload identity without a platform-operator read path.
- Process isolation in `src/keys.ts` strips key material from the `ingest` and
  `reason` children (`--role all`), and `--role pubchi` / `--role pubchi-migrate`
  refuse to boot if any publisher key variable is present. Never inject
  `PUBKY_BOT_*` into Pubchi workloads.
- Exactly one publisher process per identity may run at any time (Step C2
  before Step C4; Rollback step 1).
- Staging uses a separate identity; minting a fresh staging keypair with
  `npm run keygen` is acceptable.

## 7. Acceptance proofs

Every production deployment must pass these checks on staging first; the same
set accepts the target production environment. See `scripts/ops/pubchi-probe.ts`
for signed request inputs and semantic validation.

| Proof | How | Pass |
|---|---|---|
| Pubchi health | `GET /healthz` | HTTP 200; `ok`, `config`, `database`, `migrations` all `true`; `role: "pubchi"`, `mode: "runtime"`; `model_routing.primary` = `kimi-k3.1-pro`, `fallback` = `kimi-k3`, `fallbackAfterMs` = `15000` |
| Jeb health | `GET /healthz` (`JEB_PORT`; optionally `+1` reason and `+2` publish internally) | HTTP 200; `ok: true`; `lastPollAgeMs` below `JEB_POLL_MS` plus a small margin |
| Normal ask (knowledge) | `pubchi-probe.ts` case `normal-ask` ("In one sentence, what is Pubky?") | HTTP 200, non-empty `summary`, `citations` contains at least 1 `kind: "knowledge"` entry |
| C5 tag suggestions | `pubchi-probe.ts` case `c5-tags` with `PROBE_C5_URI` | HTTP 200, `section: "tag_suggestions"`, `tag_suggestions` is a non-empty top-level array |
| C6 draft | `pubchi-probe.ts` case `c6-draft` | HTTP 200 within 30 s, `section: "draft_post"`, `draft_post.kind` is `"short"` or `"long"`, non-empty `draft_post.content`, and `/healthz` `model_routing.fallbackCount` does not increase (`primaryOnly` path, no fallback) |
| Web search | `pubchi-probe.ts` case `web` | HTTP 200, non-empty `summary`, `basis: "web"` or at least one `kind: "web"` citation present |
| Scout and thread | `pubchi-probe.ts` cases `rank-users` and `image-only-thread` (with `PROBE_IMAGE_ONLY_URI`) | HTTP 200 with evidence/summary (requires `DELETE` on `scout_queries` and `USAGE` on `scout_queries_id_seq`) |
| Knowledge endpoint | From inside the private network, `POST http://<jeb-private-host>:8091/internal/knowledge/retrieve` with bearer and `{"query":"what is Pubky","k":3}` | HTTP 200, JSON `audience: "public"` and 1 to 3 chunks; invalid bearer returns 401 |
| Jeb reply | Mention the bot from a test account | Exactly one reply within poll interval plus model latency; `handled_mentions` gains one row |
| Kill switch | Enable global switch (SQL or loopback `POST /admin/switch/global` when `JEB_ADMIN_PORT` is set), mention, fast-forward `cursor_state.last_ts` to `now()` (ms), then disable | No reply while enabled; skipped mention is not replayed on resume |
| Soak | 21 health samples over roughly 11 minutes on both services | 21/21 HTTP 200, zero unexpected 5xx in logs |

Save each run's `PROBE_OUT` JSON, preflight output, and `/healthz` snapshots in
the operator's evidence store. Never record tokens or database URLs in evidence.

## 8. Timeline against the 15 January 2027 code freeze

| Gate | Target (UTC) | Content |
|---|---|---|
| G0 decisions | by 2026-12-12 | P1 and P2 answered; plan reviewed by `SpontaneousOverthrow` and `infin1t3` |
| G1 staging live | by 2026-12-19 | Stage A complete; legacy staging stopped |
| G2 production rehearsed | by 2027-01-08 | Stage B complete on disposable rehearsal databases (no live traffic touched) |
| G3 cutover | 2027-01-09 to 2027-01-12 | Stage C complete; rollback window closes 2027-01-19 |
| Freeze | 2027-01-15 | If G3 slips, legacy hosting stays live through the freeze and cutover resumes afterward |

## 9. Open questions for the platform operator

1. **Compute platform for Jeb (port and single-instance constraints):**
   Jeb `--role all` is a long-running single-replica process that spawns three
   children and opens **four listening ports** simultaneously: `JEB_PORT`
   (ingest `/healthz` and `/metrics`), `JEB_PORT+1` (reason), `JEB_PORT+2`
   (publish), and `JEB_KNOWLEDGE_PORT` (`8091` on `::` for
   `/internal/knowledge/retrieve`), plus optional loopback `JEB_ADMIN_PORT`.
   Furthermore, Jeb reads `JEB_PORT` (or `JEB_HEALTH_PORT`) and **ignores `PORT`**.
   Because single-service Cloud Run routes traffic to only one container port
   and scales horizontally unless tightly constrained, Jeb `--role all` fits a
   **VM or Kubernetes Deployment (replicas=1, Recreate strategy)** much better
   than single-service Cloud Run (unless the read-only knowledge endpoint is
   split into its own service first). Pubchi (`--role pubchi`) is a stateless
   single-port HTTP service honoring `PORT`, so it runs cleanly on either
   Cloud Run or Kubernetes. Which runtime is preferred for each service, and
   what CPU/memory limits should be set?
2. **PostgreSQL offering:** Managed PostgreSQL 16+ with `pgvector >= 0.8` and
   `pg_trgm` (for example Cloud SQL); one server with two databases or two
   separate instances? What backup and PITR retention policy applies?
3. **Private networking:** How does Pubchi reach Jeb's `8091` endpoint, and
   what internal DNS hostname will `JEB_KNOWLEDGE_PRIVATE_HOST` carry?
4. **Public ingress and proxy:** Custom domains, TLS termination, and whether
   `PUBCHI_TRUST_PROXY=1` matches the ingress proxy's `X-Forwarded-For`
   behaviour.
5. **Image builds and registry:** Who runs builds, from which branch, and which
   private container registry stores the three images?
6. **Secret store isolation:** Can the production `PUBKY_BOT_SECRET_KEY_HEX`
   secret be readable only by the Jeb workload identity?
7. **Monitoring and on-call:** Health probes, log retention, and who receives
   alerts when `lastPollAgeMs` grows or `/healthz` degrades.
8. **Nexus and Scout routing:** Keep public HTTPS endpoints
   (`https://nexus.pubky.app`, `https://nexus-scout.pubky.app`) or route via
   internal endpoints?
9. **Staging connectivity:** Confirm new staging workloads can reach
   `https://nexus.staging.pubky.app` and the staging homeserver.
10. **Inference billing:** Which Moonshot account owns the re-issued
    `JEB_MODEL_API_KEY` entries (one key per service is recommended for cost
    attribution)?
