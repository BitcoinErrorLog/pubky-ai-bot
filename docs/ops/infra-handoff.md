# Moving Jeb and the Pubchi service to Synonym infrastructure

Plan for taking the two production services (Jeb, the publishing bot, and the
Pubchi read-only gateway) and their staging twins off the personal Railway
project described in [railway-footprint.md](railway-footprint.md) and running
them on infrastructure operated by Synonym. The App side already runs there:
`pubky.app`, Nexus, Scout and the homeserver are on Google Cloud, Pubky App
preview deploys go to Cloud Run in project `infra-464608`
(`europe-west6`), and the Pubchi frontend integration is
[pubky/pubky-app#3044](https://github.com/pubky/pubky-app/pull/3044).

Two decisions are deliberately separate:

- **Where the services run** (this document): Railway today, Synonym
  infrastructure after cutover.
- **Which branch the images are built from**: `BitcoinErrorLog/pubky-ai-bot`
  `deploy/pubchi-v1` today; `pubky/pubky-ai-bot` `main` once the fork's history
  has been merged there (tracked in
  [pubky/pubky-ai-bot#3](https://github.com/pubky/pubky-ai-bot/issues/3)). The
  move can ship from either branch; the Dockerfiles and migrations are
  identical in both as of `7751be4`.

Owners by handle: `SpontaneousOverthrow` (Synonym infrastructure, target
platform), `BitcoinErrorLog` (repository, current Railway operator, secret
custody), `infin1t3` (Pubky App and upstream `pubky-ai-bot`). Dates are UTC.

## 1. What moves

| Component | Today | Must move together with |
|---|---|---|
| Jeb (`--role all`: ingest, reason, publish children in one container; weekly job; private knowledge endpoint on `8091`) | Railway `jeb`, image from `Dockerfile` | its Postgres database (`railway`, 49 MB, `vector` + `pg_trgm`), because `handled_mentions`, `publish_requests`, `work_queue` and `published` are what stop Jeb replying twice to old mentions |
| Pubchi runtime (`--role pubchi`) | Railway `pubchi`, image from `Dockerfile.pubchi` | Jeb's knowledge endpoint, reachable on a private network; its own Postgres database (`pubchi_service`, 8.6 MB) or a freshly migrated one |
| Pubchi migrator (`--role pubchi-migrate`, one-shot) | Railway `pubchi-migrate` | the Pubchi database, run once before the runtime |
| Staging: `jeb-staging`, `pubchi-staging`, `pubchi-staging-migrate`, two Postgres | Railway `staging` environment | moves first; it is the gate for everything below |
| Publisher identity (`PUBKY_BOT_SECRET_KEY_HEX`, pubky `9o6xrx8w…x444y`) | Railway variable, plus offline copies held by `BitcoinErrorLog` | the Jeb publish process only; see §6 |

Not moving: `bots.pubky.app` (Vercel, Pubky App fork build) and the App
integration in `pubky/pubky-app`; both only need the new Pubchi origin.

## 2. Prerequisites

| # | Prerequisite | Owner | Done when |
|---|---|---|---|
| P1 | Target platform named for a long-running single-replica container with child processes, outbound internet, a private network to a second service, and a managed PostgreSQL 16+ with `pgvector` ≥ 0.8 and `pg_trgm` | `SpontaneousOverthrow` | platform, region and PostgreSQL offering written into §9 open questions as answers |
| P2 | Source branch chosen: `deploy/pubchi-v1` (fork) or `main` (upstream, after merge) | `BitcoinErrorLog`, `infin1t3` | the build pipeline below points at one branch |
| P3 | Build pipeline that produces the three images from the repo (`Dockerfile`, `Dockerfile.pubchi`, `Dockerfile.pubchi-migrate`) with the Node base digest pinned in the files, and records the commit SHA in the image labels | `SpontaneousOverthrow` | images built from a tagged commit, digests recorded |
| P4 | Secret store entries for every row in [secret-reissue-checklist.md](secret-reissue-checklist.md) | per row | checklist rows 1 to 8 and 10 done for staging |
| P5 | Private DNS name for Jeb's knowledge endpoint (replaces `jeb.railway.internal`) | `SpontaneousOverthrow` | name resolves only inside the environment |
| P6 | Public hostnames for the Pubchi API (and optionally Jeb `/healthz`), ideally stable custom domains under `pubky.app` rather than platform-generated ones | `SpontaneousOverthrow`, `BitcoinErrorLog` | TLS certificates issued; names recorded in §5 |
| P7 | Read access to the current Railway data for the copy (a `pg_dump` handed over as a file, since Railway Postgres has no public proxy and the Railway project is not shared) | `BitcoinErrorLog` produces; `SpontaneousOverthrow` receives | dump checksums exchanged |
| P8 | Monitoring: who watches `/healthz`, Jeb's `lastPollAgeMs`, and Pubchi `model_routing` after cutover | `SpontaneousOverthrow` | alert routes exist for both services |

## 3. Artefacts the platform operator needs

All in this repository unless noted:

- [railway-footprint.md](railway-footprint.md): services, images, settings, databases, digests.
- [env-manifest.md](env-manifest.md): every variable name, purpose, sensitivity and disposition.
- [secret-reissue-checklist.md](secret-reissue-checklist.md): who issues what, how it is verified.
- `scripts/ops/preflight-handoff.sh`: read-only checks against the new environment.
- `scripts/ops/pubchi-probe.ts`: signed acceptance asks against a Pubchi origin.
- Runbooks: [pubchi-railway.md](../pubchi-railway.md) (service split, roles, grants, rollout, knowledge endpoint), [pubchi-docker.md](../pubchi-docker.md), [pubchi-phase0-service.md](../pubchi-phase0-service.md) (endpoints, environment, proof commands), [knowledge.md](../knowledge.md) (ingest), [publishing.md](../publishing.md), [killswitch-drill.md](../killswitch-drill.md), [persona-migrations.md](../persona-migrations.md).
- Database dumps of `railway` (Jeb) and `pubchi_service` (Pubchi) from Railway, produced at cutover (outside the repo).
- The current production image digests (footprint) to compare against the first images built elsewhere.

## 4. Sequence

### Stage A: staging on the new platform (gate for everything else)

| Step | Action | Owner |
|---|---|---|
| A1 | Build the three images from the chosen branch; record SHA and digests | `SpontaneousOverthrow` |
| A2 | Create the staging PostgreSQL server; create `jeb_staging` (owner role, `vector`, `pg_trgm`) and `pubchi_staging` (owned by `pubchi_migrator`; `pubchi_runtime` with the documented grants plus `DELETE` on `scout_queries`) | `SpontaneousOverthrow` |
| A3 | Run the Pubchi migrator once; confirm exit 0 and ledger head 2 | `SpontaneousOverthrow` |
| A4 | Set staging variables per [env-manifest.md](env-manifest.md) with the staging identity (checklist row 10) and new secrets; `PUBCHI_AUDIENCE_ORIGINS` = the new staging origin | `SpontaneousOverthrow`, `BitcoinErrorLog` |
| A5 | Start Jeb staging; run `node dist/main.js --role ingest-knowledge --full` inside the container; expect about 29 sources, about 308 documents, about 4,246 chunks (numbers move with `sources.yaml`) | `SpontaneousOverthrow` |
| A6 | Start Pubchi staging; run `scripts/ops/preflight-handoff.sh` and the acceptance proofs in §7 against the staging origin | `BitcoinErrorLog` |
| A7 | Mention the staging bot from a staging account on `nexus.staging.pubky.app`; expect exactly one reply; run the kill-switch drill (`npm run drill:killswitch` procedure in [killswitch-drill.md](../killswitch-drill.md)) | `BitcoinErrorLog` |
| A8 | Point a preview of the App (Cloud Run preview of #3044 or the fork preview) at the staging origin; one signed ask and one tag suggestion round-trip from the browser | `infin1t3` |

Stage A passes when every proof in §7 is green on the new staging and the
Railway staging environment can be stopped.

### Stage B: production build and rehearsal

| Step | Action | Owner |
|---|---|---|
| B1 | Create the production server and databases as in A2 (`jeb`, `pubchi`), with production role names `jeb_app`, `pubchi_migrator`, `pubchi_runtime` | `SpontaneousOverthrow` |
| B2 | Rehearse the data copy: `pg_dump -Fc` of Railway `railway` and `pubchi_service` (taken by `BitcoinErrorLog` through `railway connect`), `pg_restore --no-owner --role=<owner>` into the new databases; compare row counts of `handled_mentions`, `publish_requests`, `published`, `work_queue`, `knowledge_chunks`, `pubchi_migrations` | `BitcoinErrorLog` dumps, `SpontaneousOverthrow` restores |
| B3 | Deploy production images with production variables, Jeb publish role **disabled** (`JEB_SWITCH_GLOBAL=1`, or run with the publisher child not started) and the production identity **not yet set**; verify `/healthz` on both and the knowledge endpoint from Pubchi | `SpontaneousOverthrow` |
| B4 | Add the new Pubchi origin as the first entry of `PUBCHI_AUDIENCE_ORIGINS` on the Railway production service as well, so both origins are valid during the switch | `BitcoinErrorLog` |
| B5 | Rollback rehearsal: stop the new Pubchi, confirm the App still works against the Railway origin | `BitcoinErrorLog`, `infin1t3` |

### Stage C: cutover (one evening, outside a weekly-job window)

| Step | Action | Owner |
|---|---|---|
| C1 | Announce a Jeb pause; set the Railway `jeb` global kill switch on (`POST /admin/switch/global` through `railway ssh`) so no new replies are queued; wait for `work_queue` to drain or record its rows | `BitcoinErrorLog` |
| C2 | Stop the Railway `jeb` service (the single-publisher invariant: never two publishers with the same identity) | `BitcoinErrorLog` |
| C3 | Final `pg_dump` of both databases; restore into the new production databases (B2 procedure); compare counts | `BitcoinErrorLog`, `SpontaneousOverthrow` |
| C4 | Enter the production identity into the secret store (checklist row 9); start the new Jeb with the publish role enabled; confirm the boot log names pubky `9o6xrx8w…x444y` and `lastPollAgeMs` stays below the poll interval | `BitcoinErrorLog` enters, `SpontaneousOverthrow` starts |
| C5 | Start the new Pubchi; run preflight and §7 proofs against the new production origin | `BitcoinErrorLog` |
| C6 | Switch the App: `PUBKY_RUNTIME_PUBCHI_API_URL` (upstream) or the fork's Pubchi API setting on Vercel to the new origin; redeploy | `infin1t3` (upstream), `BitcoinErrorLog` (Vercel fork) |
| C7 | Stop the Railway `pubchi` service. Keep both Railway services stopped, not deleted, for the rollback window (7 days) | `BitcoinErrorLog` |
| C8 | Watch 30 minutes: 21 health samples on both services, Pubchi logs for 5xx, Jeb reply to one live mention from a test account | `BitcoinErrorLog`, `SpontaneousOverthrow` |

### Rollback (any time inside the window)

1. Stop the new Jeb first (publisher invariant), then the new Pubchi.
2. Start the Railway `jeb` and `pubchi` services; they resume on the Railway
   databases, which were only read during cutover.
3. Point the App back at the Railway origin (both origins remain valid
   audiences).
4. Mentions handled by the new Jeb between C4 and the rollback are not in the
   Railway database; export `handled_mentions`, `publish_requests` and
   `published` rows created after C3 from the new database and insert them
   into Railway before re-enabling the global switch, or accept duplicate
   replies for that interval.

After the window: checklist "After acceptance" steps (revoke the old Moonshot
key, final archive dump, delete the Railway project).

## 5. DNS and domains

Today nothing uses a custom domain: the App calls
`https://pubchi-production.up.railway.app`, which is also the signed-request
audience, and `jeb-production.up.railway.app` serves only `/healthz`.

Target: stable names on Synonym-controlled DNS, for example `pubchi.pubky.app`
for the API and an internal-only name for Jeb's knowledge endpoint. The App's
configured API URL, `PUBCHI_AUDIENCE_ORIGINS` and `PUBCHI_ALLOWED_ORIGINS` are
the three places the names appear. `PUBCHI_AUDIENCE_ORIGINS` accepts a list, so
both the old and new origin are valid while the App redeploys. Jeb's public
hostname can simply change; nothing external calls it. `bots.pubky.app` is a
Vercel CNAME and is unaffected.

## 6. Publisher key custody

- The production key (`PUBKY_BOT_SECRET_KEY_HEX`, public `JEB_BOT_PK`) is
  Jeb's identity on `pubky.app`. Rotating it creates a new account; the
  standing decision is that it is never rotated.
- Custody stays with `BitcoinErrorLog`: he enters the value into the target
  secret store himself (checklist row 9). The Jeb workload's service account is
  the only principal with read access; platform operators administer the store
  without a read grant on this entry where the platform supports that
  separation.
- The code already keeps the key out of every process except the publish
  child (`src/keys.ts`: explicit allowlists for ingest and reason, boot
  refusal in `--role pubchi` and `--role nlq`). The new platform must not
  inject it into the Pubchi workload.
- Exactly one running publisher per identity at any time (C2 before C4;
  rollback step 1).
- Staging uses a separate identity; re-minting it is acceptable.

## 7. Acceptance proofs

These are the proofs each production deploy has had to pass on staging first;
the same set accepts the new environment. The probe script signs requests
with a test owner identity whose `bot.json` is already published on the
homeserver (see `scripts/ops/pubchi-probe.ts` header).

| Proof | How | Pass |
|---|---|---|
| Pubchi health | `GET /healthz` | 200; `role:"pubchi"`, `mode:"runtime"`, `config`, `database`, `migrations` all `true`; `model_routing.primary` `kimi-k3.1-pro`, `fallback` `kimi-k3`, `fallbackAfterMs` 15000 |
| Jeb health | `GET /healthz` | 200; `ok:true`; `lastPollAgeMs` below the poll interval plus a few seconds |
| Normal ask (knowledge) | probe case `normal-ask` ("In one sentence, what is Pubky?") | 200, planner attempt 1 valid, citations present (3 on the current corpus) |
| C5 tag suggestions | probe case `c5-tags` with a public post URI | 200, `tag_suggestions.items` non-empty |
| C6 draft | probe case `c6-draft` | 200 within 30 s, `draft_post.kind` set, answered by the primary model (`primaryOnly` path, no fallback) |
| Web search | an ask that needs the web (for example "latest news about Bitcoin ETFs") | 200, `sources` or web basis present; a `web_queries` row recorded |
| Scout and thread | probe cases `rank-users` and `image-only-thread` | 200 (requires `DELETE` on `scout_queries`; 503 means the grant is missing) |
| Knowledge endpoint | from inside the network, `POST <knowledge url>` with the bearer and `{"question":"what is Pubky","k":3}` | 200, up to 3 citations; a wrong bearer returns 401 |
| Jeb reply | mention the staging/production bot from a test account | exactly one reply within the poll interval plus model time; `handled_mentions` gains one row |
| Kill switch | `POST /admin/switch/global` on, mention, off | no reply while on; the mention is skipped, not replayed |
| Soak | 21 health samples over about 11 minutes on both services | 21/21 200, no 5xx in logs other than deliberate negative probes |

Record each run's output (`PROBE_OUT` JSON, preflight output, health bodies)
in the operator's evidence location; no tokens or URLs with credentials appear
in those files.

## 8. Timeline against the 15 January 2027 code freeze

| Gate | Target (UTC) | Content |
|---|---|---|
| G0 decisions | by 2026-12-12 | P1 and P2 answered; this plan reviewed by `SpontaneousOverthrow` and `infin1t3` |
| G1 staging live | by 2026-12-19 | Stage A complete; Railway staging stopped |
| G2 production rehearsed | by 2027-01-08 | Stage B complete (holiday weeks in between; nothing in Stage B touches live traffic) |
| G3 cutover | between 2027-01-09 and 2027-01-12 | Stage C; rollback window closes 2027-01-19 |
| Freeze | 2027-01-15 | no further changes; if G3 slipped, Railway stays live through the freeze and the move happens after it |

The release freeze on the Market stack is a separate rule and does not cover
these services; their own rule is the staging gate above.

## 9. Open questions for the platform operator

1. Platform for Jeb: a VM or Kubernetes workload fits a long-running
   single-replica poller with child processes; Cloud Run would need
   `min-instances=1`, CPU always allocated and a health endpoint (present)
   and does not fit the publisher's single-instance requirement without care.
   Which is preferred, and what resource limits (the current container's
   memory high-water mark should be read from Railway metrics before sizing)?
2. PostgreSQL: Cloud SQL (pgvector 0.8 supported) or another managed server;
   one server with two databases, or two servers? Backups and PITR policy?
3. Private networking: how does Pubchi reach Jeb's `8091` endpoint, and what
   hostname should `JEB_KNOWLEDGE_PRIVATE_HOST` carry?
4. Public ingress: custom domains, TLS, and whether `PUBCHI_TRUST_PROXY=1`
   is correct for the proxy in front of Pubchi.
5. Build: who runs the image builds, from which branch, and where images are
   stored (an Artifact Registry in the same project as the App builds is the
   obvious choice).
6. Secret store: can the Jeb identity entry be readable by the workload only,
   with no operator read path?
7. Monitoring and on-call: health checks, log retention, who is paged when
   `lastPollAgeMs` grows or `/healthz` fails.
8. Nexus and Scout: should Jeb and Pubchi keep calling the public Nexus and
   `nexus-scout.pubky.app` hostnames, or use internal ones?
9. Staging accounts: the staging homeserver and Nexus (`nexus.staging.pubky.app`)
   stay the test target; confirm the new staging workloads can reach them.
10. Who holds the Moonshot account that pays for inference after the move.
