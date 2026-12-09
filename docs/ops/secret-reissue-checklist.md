# Secret re-issue checklist for the infrastructure move

Rules that apply to every row:

1. Values move through the target platform's secret store only. No value goes
   through chat, email, an issue, a PR, a commit, a log line or a screenshot.
2. Anything that can be re-issued is re-issued; only identities are copied.
   This follows the sequencing used after the Railway disclosure of
   2026-10-21: access credentials first, data roles next, identity keys last.
3. Each row is done by its owner; the verifier confirms by behaviour (a health
   check or a functional smoke), never by reading a value back.
4. The old value is revoked only after the production cutover is accepted and
   the rollback window has closed.

Owners: `SpontaneousOverthrow` (Synonym infrastructure), `BitcoinErrorLog`
(repository and current Railway operator), `infin1t3` (Pubky App and upstream
integration).

| # | Name | Consumed by | Action | Owner | Verifier / proof |
|---|---|---|---|---|---|
| 1 | Jeb database role and `DATABASE_URL` | `jeb` (`--role all`: ingest, reason, publish children) | Create a dedicated owner role for the Jeb database (not a superuser). Create extensions `vector` and `pg_trgm` as the server admin before the first boot. Set the URL on the Jeb service only | `SpontaneousOverthrow` | `scripts/ops/preflight-handoff.sh` database checks; Jeb boots, `public.migrations` head = 116 |
| 2 | `pubchi_migrator` role and migrator `DATABASE_URL` | `pubchi-migrate` (one-shot) | Create the dedicated Pubchi database owned by `pubchi_migrator`; set the URL on the migrator only | `SpontaneousOverthrow` | migrator exits 0 with `"role":"pubchi-migrate","mode":"migration"`; `pubchi_migrations` head = 2 |
| 3 | `pubchi_runtime` role and runtime `DATABASE_URL` | `pubchi` | Grants per [pubchi-railway.md](../pubchi-railway.md#database-role-prerequisite) plus `DELETE` on `public.scout_queries`; no privileges on Jeb tables | `SpontaneousOverthrow` | preflight: `has_table_privilege(…,'DELETE')` true; `/healthz` `database:true, migrations:true` |
| 4 | `JEB_MODEL_API_KEY` | `jeb`, `pubchi` (and staging twins) | Issue a new Moonshot key in the account that will carry the inference bill (decision for `BitcoinErrorLog`); set on all four services; revoke the Railway-era key after cutover | account holder | `/healthz` `model_routing.lastAnsweredModel` populated after a staging ask; Jeb answers a staging mention |
| 5 | `PUBCHI_KNOWLEDGE_TOKEN` | `jeb` (endpoint), `pubchi` (client) | Generate 32+ random bytes; set on Jeb and Pubchi; start Jeb before Pubchi | `SpontaneousOverthrow` | a knowledge ask returns citations (`"In one sentence, what is Pubky?"`); Jeb log shows no `401` on `/internal/knowledge/retrieve` |
| 6 | `ADMIN_TOKEN` | `jeb` admin listener (loopback) | Generate new; store for the operator who runs kill-switch and requeue commands | `SpontaneousOverthrow` | `POST /admin/switch/...` from inside the container returns 200 with the new token |
| 7 | `JEB_GITHUB_TOKEN` | drafts CLI only | Issue a fine-grained read-only token or leave unset until the drafts CLI is needed | `BitcoinErrorLog` | `npm run drafts` evidence fetch succeeds, or the variable is documented absent |
| 8 | `JEB_SIGNUP_TOKEN` | none (spent at account creation) | Do not copy. Only needed if a new bot account is created, which is not part of this move | — | variable absent |
| 9 | `PUBKY_BOT_SECRET_KEY_HEX` + `JEB_BOT_PK` (production) | `jeb` publish role | **Copy, never rotate.** The holder of the current key enters it into the target secret store directly; the service account of the Jeb workload is the only reader. Confirm the derived public key equals `JEB_BOT_PK` before the first start. The Railway `jeb` service must be stopped before the new Jeb's publish role starts (one publisher per identity) | `BitcoinErrorLog` enters; `SpontaneousOverthrow` grants access | Jeb boot log shows the expected bot pubky; a staging-account mention receives exactly one reply from the production identity after cutover |
| 10 | Staging publisher key (`jeb-staging`) | staging Jeb | Either copy the existing staging identity or mint a new one with `npm run keygen` (new identity is acceptable for staging) | `BitcoinErrorLog` | staging Jeb boot log shows the chosen pubky |
| 11 | Postgres server admin credentials | nobody at runtime | Held by the platform owner; used for roles, grants, extensions and the data copy | `SpontaneousOverthrow` | n/a |

After acceptance (step order matters):

1. Stop the Railway `jeb` and `pubchi` services (do not delete).
2. Revoke the Railway-era Moonshot key.
3. Rotate nothing on the identity; the production key stays as is.
4. After the rollback window, export a final `pg_dump` of both Railway databases
   to the platform owner's archive and delete the Railway project. Record the
   deletion date in the repository changelog.
