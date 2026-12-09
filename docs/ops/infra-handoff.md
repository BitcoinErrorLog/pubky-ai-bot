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
- **Which branch builds the images**: `BitcoinErrorLog/pubky-ai-bot`
  `deploy/pubchi-v1` today, or `pubky/pubky-ai-bot` `main` once the fork
  lineage and CI land there (tracked in
  [pubky/pubky-ai-bot#3](https://github.com/pubky/pubky-ai-bot/issues/3)).
  Note the concrete branch differences:
  - `BitcoinErrorLog/pubky-ai-bot` `deploy/pubchi-v1` builds with Node 20
    Dockerfiles (`Dockerfile`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`)
    that set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` for clean `linux/amd64`
    builds, and contains both `src/infrastructure/database/migrations/` and
    `src/infrastructure/database/pubchi-migrations/`.
  - `pubky/pubky-ai-bot` `main` is still the older Nov 2025 codebase and does
    not yet include `Dockerfile.pubchi*`, `packages/`, or Pubchi migrations.
  - `pubky/pubky-ai-bot` `integration/pubchi-pr49-pr50` uses Node 26.14.0
    Dockerfiles with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` and GitHub Actions CI.

Owners by handle: `SpontaneousOverthrow` (target infrastructure),
`BitcoinErrorLog` (current operator, repository, key custody), `infin1t3`
(Pubky App and upstream `pubky-ai-bot`). All dates are UTC.

## 1. What moves

| Component | Build | Must move together with |
|---|---|---|
| Jeb (`--role all`: ingest, reason, publish children; weekly job; private knowledge endpoint on `8091`) | `Dockerfile` | Its PostgreSQL database (`vector >= 0.8` + `pg_trgm`), because `handled_mentions`, `publish_requests`, `work_queue`, and `published` prevent duplicate replies to historical mentions |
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
| P2 | Source branch selected for target builds (`deploy/pubchi-v1`, or upstream `main` after merge + CI) | `BitcoinErrorLog`, `infin1t3` | Build pipeline points at one branch |
| P3 | Build pipeline producing all three images (`Dockerfile`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`) with pinned base digests and commit SHA labels | `SpontaneousOverthrow` | Images built for `linux/amd64` from a tagged commit, digests recorded |
| P4 | Secret store entries for [secret-reissue-checklist.md](secret-reissue-checklist.md) | per row | Checklist rows 1 to 8 and 10 ready for staging |
| P5 | Private DNS name for Jeb's `8091` knowledge endpoint (`JEB_KNOWLEDGE_PRIVATE_HOST`) | `SpontaneousOverthrow` | Name resolves only inside the target private network |
| P6 | Public hostname and TLS for the Pubchi API (and optionally Jeb `/healthz`), preferably stable custom domains under `pubky.app` | `SpontaneousOverthrow`, `BitcoinErrorLog` | TLS certificates issued; origins listed in [§5](#5-dns-and-domains) |
| P7 | Database dump handoff (`pg_dump -Fc` of Jeb and Pubchi production databases) | `BitcoinErrorLog` produces; `SpontaneousOverthrow` receives | Encrypted transfer complete and checksums verified |
| P8 | Monitoring and alerting for `/healthz`, Jeb `lastPollAgeMs`, and Pubchi `model_routing` / 5xx rates | `SpontaneousOverthrow` | Alert routes live for both services |

## 3. Artefacts provided in this repository

- [deployment-topology.md](deployment-topology.md): services, 4-port Jeb layout, `JEB_PORT` vs `PORT`, images, database roles, and network dependencies.
- [env-manifest.md](env-manifest.md): full config-parity variable reference across all three services.
- `ops/env/`: pre-filled non-secret environment templates (`jeb.prod.env.example`, `pubchi.prod.env.example`, `jeb.staging.env.example`, `pubchi.staging.env.example`, `pubchi-migrate.env.example`).
- `ops/sql/`: idempotent, tested PostgreSQL bootstrap SQL (`bootstrap-jeb.sql`, `bootstrap-pubchi-init.sql`, `bootstrap-pubchi-grants.sql`).
- [secret-reissue-checklist.md](secret-reissue-checklist.md): per-credential ownership, action, and behavioural verification.
- `scripts/ops/preflight-handoff.sh`: read-only health, ledger, extension, least-privilege grant, env-name, and private knowledge endpoint checks.
- `scripts/ops/pubchi-probe.ts`: signed end-to-end acceptance probe enforcing [§7](#7-acceptance-proofs) semantic assertions.
- `docker-compose.yml`: local end-to-end reference stack (`pgvector`, dedicated Pubchi Postgres, migrator, and private knowledge networking).
- Supporting runbooks: [pubchi-railway.md](../pubchi-railway.md), [pubchi-docker.md](../pubchi-docker.md), [pubchi-phase0-service.md](../pubchi-phase0-service.md), [knowledge.md](../knowledge.md), [publishing.md](../publishing.md), [killswitch-drill.md](../killswitch-drill.md), [persona-migrations.md](../persona-migrations.md).
- Out-of-repo artefacts delivered privately to the platform operator: source platform service inventory and `pg_dump -Fc` archives at G2/G3.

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

### Stage B: production build and rehearsal

| Step | Action | Owner |
|---|---|---|
| B1 | Provision production PostgreSQL 16+ and run `ops/sql/bootstrap-jeb.sql` (`jeb_app`) and `ops/sql/bootstrap-pubchi-init.sql` (`pubchi_migrator`, `pubchi_runtime`) | `SpontaneousOverthrow` |
| B2 | Rehearse the data copy: `BitcoinErrorLog` exports `pg_dump -Fc` of both production databases; `SpontaneousOverthrow` restores Jeb with `pg_restore --no-owner --no-acl --no-comments --role=jeb_app` and Pubchi with `pg_restore --no-owner --no-acl --no-comments --role=pubchi_migrator` followed by `ops/sql/bootstrap-pubchi-grants.sql`. Compare row counts for `handled_mentions`, `publish_requests`, `published`, `work_queue`, `knowledge_chunks`, and `pubchi_migrations` | `BitcoinErrorLog` dumps, `SpontaneousOverthrow` restores |
| B3 | Rehearse production images and networking **without** the production identity: `src/main.ts` requires key material for `--role all`, `src/publish.ts` hosts the `8091` knowledge endpoint inside the publish child, and `openTransport` authenticates the publisher key against `JEB_HOMESERVER` at boot. Boot Jeb with a **throwaway rehearsal keypair** (`npm run keygen`, never the production key) that is either already registered on the rehearsal homeserver or paired with a valid rehearsal `JEB_SIGNUP_TOKEN`, set `JEB_BOT_PK` to that throwaway public key (not the production pubky), AND set **`JEB_SWITCH_GLOBAL=1` plus `JEB_DISABLED=1`** so `/healthz` (`JEB_PORT`, `+1`, `+2`) and `/internal/knowledge/retrieve` (`8091`) come up while every ingest, reason, and publish action stays blocked. Verify `/healthz` on Jeb and Pubchi, and run the private knowledge probe from Pubchi. (Long-term alternative: split a keyless `--role knowledge` process before cutover.) | `SpontaneousOverthrow` |
| B4 | Add the new production Pubchi origin as the first entry of `PUBCHI_AUDIENCE_ORIGINS` on both the legacy and new Pubchi services so both origins remain valid audiences during the App switch | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| B5 | Rollback rehearsal: stop the rehearsed Pubchi service and confirm the App continues working against the legacy origin | `BitcoinErrorLog`, `infin1t3` |

### Stage C: cutover (one evening, outside a weekly-job window)

| Step | Action | Owner |
|---|---|---|
| C1 | Announce a brief Jeb pause and enable the global kill switch on the legacy Jeb database. Because `JEB_ADMIN_PORT` has no code default and may be unset on the legacy container, flip the authoritative Postgres switch rows directly (exact equivalent of `Store.setSwitch("global", true)`): run the SQL below against the legacy Jeb DB, then confirm `work_queue` has drained or record any in-flight rows. (If `JEB_ADMIN_PORT` and `ADMIN_TOKEN` are explicitly configured, `POST http://127.0.0.1:$JEB_ADMIN_PORT/admin/switch/global` from inside the container performs the same writes.) | `BitcoinErrorLog` |
| C2 | Stop the legacy Jeb service completely (single-publisher invariant: never run two publishers with the same identity) | `BitcoinErrorLog` |
| C3 | Take final `pg_dump -Fc` archives of both legacy databases; restore into the target production databases using the exact B2 procedure (`--no-owner --no-acl --no-comments`); re-apply `ops/sql/bootstrap-pubchi-grants.sql`; verify row counts and run `scripts/ops/preflight-handoff.sh` database checks | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| C4 | Enter the production identity (`PUBKY_BOT_SECRET_KEY_HEX`) into the target secret store (checklist row 9), remove the rehearsal `JEB_SWITCH_GLOBAL=1` / `JEB_DISABLED=1` overrides, clear the DB global switch if copied from C1, and start the new Jeb; confirm the boot log shows expected `JEB_BOT_PK` and `lastPollAgeMs` stays below the poll interval | `BitcoinErrorLog` enters key, `SpontaneousOverthrow` starts |
| C5 | Start the new production Pubchi; run `scripts/ops/preflight-handoff.sh` and `scripts/ops/pubchi-probe.ts` against the new production origin | `BitcoinErrorLog` |
| C6 | Switch the App configuration (`PUBKY_RUNTIME_PUBCHI_API_URL` and any frontend deployment env) to the new Pubchi origin and redeploy | `infin1t3`, `BitcoinErrorLog` |
| C7 | Stop the legacy Pubchi service. Keep legacy services stopped (not deleted) during the 7-day rollback window | `BitcoinErrorLog` |
| C8 | Observe for 30 minutes: 21 health samples on both services, Pubchi logs clean of unexpected 5xx, and one live mention answered by Jeb from a test account | `BitcoinErrorLog`, `SpontaneousOverthrow` |

Authoritative global pause SQL for Step C1:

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

To clear the global pause on the restored target database at Step C4 (after
confirming the legacy Jeb service is stopped):

```sql
UPDATE switches SET on_flag = FALSE, updated_at = now()
WHERE name IN ('global','consumption','generation','replies','scout','feed','web','proactive','weekly','collections');
UPDATE kill_switch SET disabled = FALSE WHERE id = 1;
```

### Rollback (any time inside the 7-day window)

1. Stop the new Jeb first (single-publisher invariant), then stop the new Pubchi.
2. Clear the C1 global switch on the legacy Jeb database and start the legacy
   Jeb and Pubchi services.
3. Point the App back at the legacy Pubchi origin (both origins remain valid
   audiences in `PUBCHI_AUDIENCE_ORIGINS`).
4. Any mentions answered by the new Jeb between C4 and rollback are absent from
   the legacy database; export rows created after C3 from `handled_mentions`,
   `publish_requests`, and `published` and insert them into the legacy database
   before re-enabling replies, or accept duplicate replies for that interval.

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
| Kill switch | Enable global switch (SQL or loopback `POST /admin/switch/global` when `JEB_ADMIN_PORT` is set), mention, then disable | No reply while enabled; skipped mention is not replayed |
| Soak | 21 health samples over roughly 11 minutes on both services | 21/21 HTTP 200, zero unexpected 5xx in logs |

Save each run's `PROBE_OUT` JSON, preflight output, and `/healthz` snapshots in
the operator's evidence store. Never record tokens or database URLs in evidence.

## 8. Timeline against the 15 January 2027 code freeze

| Gate | Target (UTC) | Content |
|---|---|---|
| G0 decisions | by 2026-12-12 | P1 and P2 answered; plan reviewed by `SpontaneousOverthrow` and `infin1t3` |
| G1 staging live | by 2026-12-19 | Stage A complete; legacy staging stopped |
| G2 production rehearsed | by 2027-01-08 | Stage B complete (no live traffic touched) |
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
