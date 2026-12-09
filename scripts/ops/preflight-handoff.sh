#!/usr/bin/env bash
# Read-only preflight for a Jeb + Pubchi environment (staging or production).
#
# Checks health-endpoint shapes, migration ledger heads, extensions, least-
# privilege role grants, variable-name sets, and the private knowledge endpoint.
# Never writes to a database, never prints connection strings, tokens, or keys,
# and exits non-zero when any check fails or when zero checks run.
#
# Inputs (environment variables; unset inputs skip their section):
#   JEB_HEALTHZ_URL                  e.g. https://jeb.example/healthz (ingest / JEB_PORT)
#   JEB_REASON_HEALTHZ_URL           optional; internal JEB_PORT+1 /healthz
#   JEB_PUBLISH_HEALTHZ_URL          optional; internal JEB_PORT+2 /healthz
#   PUBCHI_HEALTHZ_URL               e.g. https://pubchi.example/healthz
#   PUBCHI_EXPECTED_PRIMARY          default kimi-k3.1-pro
#   PUBCHI_EXPECTED_FALLBACK         default kimi-k3
#   JEB_MAX_POLL_AGE_MS              default 30000
#   JEB_DATABASE_URL                 Jeb database URL (checked as current_user)
#   PUBCHI_RUNTIME_DATABASE_URL      Pubchi runtime role URL (grants checked as current_user)
#   PUBCHI_MIGRATOR_DATABASE_URL     optional; checked for non-superuser, DB ownership, ledger head
#   JEB_ENV_NAMES_FILE               optional; one variable NAME per line as set on Jeb
#   PUBCHI_ENV_NAMES_FILE            optional; same for Pubchi runtime
#   PUBCHI_MIGRATOR_ENV_NAMES_FILE   optional; same for Pubchi migrator
#   KNOWLEDGE_PROBE_URL              optional; Jeb internal retrieve URL (private network only)
#   KNOWLEDGE_PRIVATE_HOST           optional; Host header override when probing by IP/localhost
#   PUBCHI_KNOWLEDGE_TOKEN           optional; bearer for knowledge probe (never echoed)
#
# Requirements: bash, curl, jq; psql for the database sections.
# Expected migration heads derive from this checkout; run from the same commit
# that built the deployed images.

set -u
PASS=0
FAIL=0
SKIP=0
PSQL_ERR_FILE="$(mktemp)"
trap 'rm -f "$PSQL_ERR_FILE"' EXIT

last_psql_err() {
  cat "$PSQL_ERR_FILE" 2>/dev/null || true
}

ok()   { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; }
skip() { SKIP=$((SKIP + 1)); printf 'SKIP  %s\n' "$1"; }

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'missing tool: %s\n' "$1" >&2
    exit 3
  fi
}

need curl
need jq

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

latest_migration_num() {
  local dir="$1"
  find "$dir" -maxdepth 1 -type f -name '*.sql' ! -name '._*' 2>/dev/null \
    | sed -E 's#.*/([0-9]+)_.*#\1#' \
    | grep -E '^[0-9]+$' \
    | sort -n \
    | tail -1 \
    | sed 's/^0*//'
}

expected_jeb_head="$(latest_migration_num "$here/src/infrastructure/database/migrations")"
expected_pubchi_head="$(latest_migration_num "$here/src/infrastructure/database/pubchi-migrations")"

if [ -z "$expected_jeb_head" ] || [ -z "$expected_pubchi_head" ]; then
  printf 'could not derive expected migration heads from checkout (%s)\n' "$here" >&2
  exit 3
fi

HTTP_CODE=""
HTTP_BODY=""
fetch_url() {
  local url="$1"
  local tmp_body
  tmp_body="$(mktemp)"
  HTTP_CODE="$(curl -sS -m 15 -o "$tmp_body" -w '%{http_code}' "$url" 2>/dev/null || true)"
  : "${HTTP_CODE:=000}"
  HTTP_BODY="$(cat "$tmp_body" 2>/dev/null || true)"
  rm -f "$tmp_body"
}

is_json_object() {
  printf '%s' "$1" | jq -e 'type == "object"' >/dev/null 2>&1
}

# ---------- health: Jeb ----------
if [ -n "${JEB_HEALTHZ_URL:-}" ]; then
  fetch_url "$JEB_HEALTHZ_URL"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "jeb /healthz 200"
  else
    bad "jeb /healthz HTTP $HTTP_CODE"
  fi
  if is_json_object "$HTTP_BODY"; then
    ok_val="$(printf '%s' "$HTTP_BODY" | jq -r '.ok // empty')"
    if [ "$ok_val" = "true" ]; then
      ok "jeb ok:true"
    else
      bad "jeb ok flag '${ok_val:-missing}'"
    fi
    age="$(printf '%s' "$HTTP_BODY" | jq -r '.lastPollAgeMs // empty')"
    if [ -n "$age" ] && [[ "$age" =~ ^[0-9]+$ ]] && [ "$age" -le "${JEB_MAX_POLL_AGE_MS:-30000}" ]; then
      ok "jeb lastPollAgeMs=$age"
    else
      bad "jeb lastPollAgeMs=${age:-missing}"
    fi
  else
    bad "jeb /healthz body is not a JSON object"
  fi
else
  skip "jeb health (JEB_HEALTHZ_URL unset)"
fi

check_auxiliary_jeb_health() {
  local label="$1"
  local url="$2"
  fetch_url "$url"
  if [ "$HTTP_CODE" = "200" ] && is_json_object "$HTTP_BODY" && [ "$(printf '%s' "$HTTP_BODY" | jq -r '.ok // empty')" = "true" ]; then
    ok "jeb $label /healthz 200 ok:true"
  else
    bad "jeb $label /healthz failed (HTTP $HTTP_CODE)"
  fi
}

if [ -n "${JEB_REASON_HEALTHZ_URL:-}" ]; then
  check_auxiliary_jeb_health "reason" "$JEB_REASON_HEALTHZ_URL"
fi
if [ -n "${JEB_PUBLISH_HEALTHZ_URL:-}" ]; then
  check_auxiliary_jeb_health "publish" "$JEB_PUBLISH_HEALTHZ_URL"
fi

# ---------- health: Pubchi ----------
if [ -n "${PUBCHI_HEALTHZ_URL:-}" ]; then
  fetch_url "$PUBCHI_HEALTHZ_URL"
  if [ "$HTTP_CODE" = "200" ]; then
    ok "pubchi /healthz 200"
  else
    bad "pubchi /healthz HTTP $HTTP_CODE"
  fi
  if is_json_object "$HTTP_BODY"; then
    for f in ok config database migrations; do
      val="$(printf '%s' "$HTTP_BODY" | jq -r ".$f // empty")"
      if [ "$val" = "true" ]; then
        ok "pubchi $f:true"
      else
        bad "pubchi $f '${val:-missing}'"
      fi
    done
    role_val="$(printf '%s' "$HTTP_BODY" | jq -r '.role // empty')"
    if [ "$role_val" = "pubchi" ]; then
      ok "pubchi role"
    else
      bad "pubchi role '${role_val:-missing}'"
    fi
    mode_val="$(printf '%s' "$HTTP_BODY" | jq -r '.mode // empty')"
    if [ "$mode_val" = "runtime" ]; then
      ok "pubchi mode runtime"
    else
      bad "pubchi mode '${mode_val:-missing}'"
    fi
    primary_val="$(printf '%s' "$HTTP_BODY" | jq -r '.model_routing.primary // empty')"
    fallback_val="$(printf '%s' "$HTTP_BODY" | jq -r '.model_routing.fallback // empty')"
    if [ "$primary_val" = "${PUBCHI_EXPECTED_PRIMARY:-kimi-k3.1-pro}" ]; then
      ok "pubchi primary $primary_val"
    else
      bad "pubchi primary '${primary_val:-missing}'"
    fi
    if [ "$fallback_val" = "${PUBCHI_EXPECTED_FALLBACK:-kimi-k3}" ]; then
      ok "pubchi fallback $fallback_val"
    else
      bad "pubchi fallback '${fallback_val:-missing}'"
    fi
    for leak in url token prompt database_url; do
      if printf '%s' "$HTTP_BODY" | jq -e --arg l "$leak" '[paths | map(tostring) | join(".")] | any(test($l; "i"))' >/dev/null 2>&1; then
        bad "pubchi /healthz exposes a field named like '$leak'"
      fi
    done
  else
    bad "pubchi /healthz body is not a JSON object"
  fi
else
  skip "pubchi health (PUBCHI_HEALTHZ_URL unset)"
fi

# ---------- database helpers ----------
# Run one query returning a single scalar. Never echoes the connection URL.
psqlq() {
  local url="$1"
  local sql="$2"
  local err_file out rc
  err_file="$(mktemp)"
  : > "$PSQL_ERR_FILE"
  out="$(PGCONNECT_TIMEOUT=10 psql "$url" -X -A -t -q -v ON_ERROR_STOP=1 -c "$sql" 2>"$err_file")"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    sed -E 's#postgres(ql)?://[^[:space:]]+#<redacted-url>#g; s/password=[^[:space:]]+/password=<redacted>/gi' "$err_file" \
      | tr '\n' ' ' | cut -c1-160 > "$PSQL_ERR_FILE"
    rm -f "$err_file"
    return "$rc"
  fi
  rm -f "$err_file"
  printf '%s' "$out"
}

err_suffix() {
  local e
  e="$(last_psql_err)"
  if [ -n "$e" ]; then
    printf ' (%s)' "$e"
  fi
}

version_at_least() {
  local ver="$1"
  local min_major="$2"
  local min_minor="$3"
  local clean major minor
  clean="$(printf '%s' "$ver" | sed -E 's/^([0-9]+(\.[0-9]+)?).*/\1/')"
  major="${clean%%.*}"
  if [[ "$clean" == *.* ]]; then
    minor="${clean#*.}"
    minor="${minor%%.*}"
  else
    minor=0
  fi
  if ! [[ "$major" =~ ^[0-9]+$ ]] || ! [[ "$minor" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if [ "$major" -gt "$min_major" ]; then
    return 0
  fi
  if [ "$major" -eq "$min_major" ] && [ "$minor" -ge "$min_minor" ]; then
    return 0
  fi
  return 1
}

# ---------- database: Jeb ----------
if [ -n "${JEB_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    if v="$(psqlq "$JEB_DATABASE_URL" "select current_setting('server_version_num')::int/10000")" && [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 16 ]; then
      ok "jeb db server major $v"
    else
      bad "jeb db server version '${v:-unreachable}'$(err_suffix)"
    fi

    if vec="$(psqlq "$JEB_DATABASE_URL" "select extversion from pg_extension where extname='vector'")" && [ -n "$vec" ] && version_at_least "$vec" 0 8; then
      ok "jeb db extension vector $vec (>= 0.8)"
    else
      bad "jeb db extension vector '${vec:-missing}' (need >= 0.8)$(err_suffix)"
    fi

    if trgm="$(psqlq "$JEB_DATABASE_URL" "select extversion from pg_extension where extname='pg_trgm'")" && [ -n "$trgm" ]; then
      ok "jeb db extension pg_trgm $trgm"
    else
      bad "jeb db extension pg_trgm missing$(err_suffix)"
    fi

    if h="$(psqlq "$JEB_DATABASE_URL" "select coalesce(max(id),0) from public.migrations")" && [ "$h" = "$expected_jeb_head" ]; then
      ok "jeb migrations head $h"
    else
      bad "jeb migrations head '${h:-error}' expected $expected_jeb_head$(err_suffix)"
    fi

    if su="$(psqlq "$JEB_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")" && [ "$su" = "f" ]; then
      ok "jeb role is not superuser"
    else
      bad "jeb role is superuser or unknown ('${su:-error}')$(err_suffix)"
    fi

    for t in handled_mentions publish_requests published work_queue knowledge_chunks; do
      if n="$(psqlq "$JEB_DATABASE_URL" "select count(*) from public.$t")" && [[ "$n" =~ ^[0-9]+$ ]]; then
        ok "jeb table $t rows=$n"
      else
        bad "jeb table $t unreadable$(err_suffix)"
      fi
    done
  else
    skip "jeb database (psql not installed)"
  fi
else
  skip "jeb database (JEB_DATABASE_URL unset)"
fi

# ---------- database: Pubchi runtime ----------
if [ -n "${PUBCHI_RUNTIME_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    if h="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select coalesce(max(version),0) from public.pubchi_migrations")" && [ "$h" = "$expected_pubchi_head" ]; then
      ok "pubchi migrations head $h"
    else
      bad "pubchi migrations head '${h:-error}' expected $expected_pubchi_head$(err_suffix)"
    fi

    if su="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")" && [ "$su" = "f" ]; then
      ok "pubchi runtime role is not superuser"
    else
      bad "pubchi runtime role superuser flag '${su:-error}'$(err_suffix)"
    fi

    for priv in SELECT INSERT DELETE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.scout_queries','$priv')")" && [ "$r" = "t" ]; then
        ok "scout_queries $priv granted to current_user"
      else
        bad "scout_queries $priv missing for current_user ('${r:-error}')$(err_suffix)"
      fi
    done
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.scout_queries','UPDATE')")" && [ "$r" = "f" ]; then
      ok "scout_queries UPDATE not granted"
    else
      bad "scout_queries UPDATE granted or unknown ('${r:-error}')$(err_suffix)"
    fi

    for priv in SELECT INSERT DELETE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_nonces','$priv')")" && [ "$r" = "t" ]; then
        ok "pubchi_nonces $priv granted"
      else
        bad "pubchi_nonces $priv missing ('${r:-error}')$(err_suffix)"
      fi
    done
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_nonces','UPDATE')")" && [ "$r" = "f" ]; then
      ok "pubchi_nonces UPDATE not granted"
    else
      bad "pubchi_nonces UPDATE granted or unknown ('${r:-error}')$(err_suffix)"
    fi

    for priv in SELECT INSERT UPDATE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_budget_day','$priv')")" && [ "$r" = "t" ]; then
        ok "pubchi_budget_day $priv granted"
      else
        bad "pubchi_budget_day $priv missing ('${r:-error}')$(err_suffix)"
      fi
    done
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.pubchi_budget_day','DELETE')")" && [ "$r" = "f" ]; then
      ok "pubchi_budget_day DELETE not granted"
    else
      bad "pubchi_budget_day DELETE granted or unknown ('${r:-error}')$(err_suffix)"
    fi

    # token_usage is least-privilege INSERT-only for pubchi_runtime (budget.ts only INSERTs).
    if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.token_usage','INSERT')")" && [ "$r" = "t" ]; then
      ok "token_usage INSERT granted"
    else
      bad "token_usage INSERT missing ('${r:-error}')$(err_suffix)"
    fi
    for priv in SELECT UPDATE DELETE; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.token_usage','$priv')")" && [ "$r" = "f" ]; then
        ok "token_usage $priv not granted"
      else
        bad "token_usage $priv granted or unknown ('${r:-error}')$(err_suffix)"
      fi
    done

    for t in switches kill_switch pubchi_migrations; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege(current_user,'public.$t','SELECT')")" && [ "$r" = "t" ]; then
        ok "$t SELECT granted"
      else
        bad "$t SELECT missing ('${r:-error}')$(err_suffix)"
      fi
    done

    for seq in public.scout_queries_id_seq public.token_usage_id_seq; do
      for priv in USAGE SELECT; do
        if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_sequence_privilege(current_user,'$seq','$priv')")" && [ "$r" = "t" ]; then
          ok "sequence $seq $priv granted"
        else
          bad "sequence $seq $priv missing ('${r:-error}')$(err_suffix)"
        fi
      done
    done

    for t in posts drafts publish_requests work_queue knowledge_chunks; do
      if r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select to_regclass('public.$t') is null")" && [ "$r" = "t" ]; then
        ok "pubchi db has no Jeb table $t"
      else
        bad "pubchi db contains Jeb table $t or unreadable ('${r:-error}')$(err_suffix)"
      fi
    done

    if c="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_schema_privilege(current_user,'public','CREATE')")" && [ "$c" = "f" ]; then
      ok "runtime has no CREATE on schema public"
    else
      bad "runtime has CREATE on schema public or unknown ('${c:-error}')$(err_suffix)"
    fi

    if tmp="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_database_privilege(current_user,current_database(),'TEMP')")" && [ "$tmp" = "f" ]; then
      ok "runtime has no TEMP on database"
    else
      bad "runtime has TEMP on database or unknown ('${tmp:-error}')$(err_suffix)"
    fi
  else
    skip "pubchi database (psql not installed)"
  fi
else
  skip "pubchi runtime database (PUBCHI_RUNTIME_DATABASE_URL unset)"
fi

# ---------- database: Pubchi migrator ----------
if [ -n "${PUBCHI_MIGRATOR_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    if su="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")" && [ "$su" = "f" ]; then
      ok "pubchi migrator role is not superuser"
    else
      bad "pubchi migrator superuser flag '${su:-error}'$(err_suffix)"
    fi

    if own="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select pg_get_userbyid(datdba)=current_user from pg_database where datname=current_database()")" && [ "$own" = "t" ]; then
      ok "pubchi migrator owns its database"
    else
      bad "pubchi migrator does not own the database ('${own:-error}')$(err_suffix)"
    fi

    if mh="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select coalesce(max(version),0) from public.pubchi_migrations")" && [ "$mh" = "$expected_pubchi_head" ]; then
      ok "pubchi migrator sees ledger head $mh"
    else
      bad "pubchi migrator ledger head '${mh:-error}' expected $expected_pubchi_head$(err_suffix)"
    fi
  else
    skip "pubchi migrator database (psql not installed)"
  fi
else
  skip "pubchi migrator database (PUBCHI_MIGRATOR_DATABASE_URL unset)"
fi

# ---------- variable names ----------
check_names() {
  local label="$1"
  local file="$2"
  local req="$3"
  local forb="$4"
  local n
  if [ ! -r "$file" ]; then
    bad "$label names file unreadable"
    return
  fi
  for n in $req; do
    if grep -qx "$n" "$file"; then
      ok "$label has $n"
    else
      bad "$label missing $n"
    fi
  done
  for n in $forb; do
    if grep -qx "$n" "$file"; then
      bad "$label must not set $n"
    else
      ok "$label does not set $n"
    fi
  done
}

if [ -n "${JEB_ENV_NAMES_FILE:-}" ]; then
  check_names jeb "$JEB_ENV_NAMES_FILE" \
    "DATABASE_URL PUBKY_BOT_SECRET_KEY_HEX JEB_BOT_PK JEB_MODEL_API_KEY JEB_MODEL JEB_MODEL_BASE_URL JEB_HOMESERVER JEB_NEXUS_URL JEB_SCOUT_URL JEB_PORT ADMIN_TOKEN JEB_KNOWLEDGE_ENDPOINT_ENABLED JEB_KNOWLEDGE_PRIVATE_HOST PUBCHI_KNOWLEDGE_TOKEN" \
    "PUBKY_BOT_MNEMONIC PUBKY_BOT_SECRET_KEY_FILE"
else
  skip "jeb variable names (JEB_ENV_NAMES_FILE unset)"
fi

if [ -n "${PUBCHI_ENV_NAMES_FILE:-}" ]; then
  check_names pubchi "$PUBCHI_ENV_NAMES_FILE" \
    "DATABASE_URL JEB_BRAIN JEB_MODEL_API_KEY JEB_NEXUS_URL JEB_SCOUT_URL PUBCHI_BIND PUBCHI_BIND_DANGEROUS PUBCHI_TRUST_PROXY PUBCHI_AUDIENCE_ORIGINS PUBCHI_ALLOWED_ORIGINS PUBCHI_V1_SUNSET PUBCHI_DELEGATION_CAP_AT PUBCHI_KNOWLEDGE_ENABLED PUBCHI_KNOWLEDGE_URL PUBCHI_KNOWLEDGE_TOKEN PUBCHI_BASIS_V2 PUBCHI_FEED_PROPOSAL_V2 PUBCHI_PLANNER_ENABLED PUBCHI_COMPOSED_CYPHER_ENABLED PUBCHI_WEB_ENABLED PUBCHI_WEB_PROVIDER" \
    "JEB_SKIP_MIGRATIONS PUBKY_BOT_SECRET_KEY_HEX PUBKY_BOT_SECRET_KEY_FILE PUBKY_BOT_MNEMONIC JEB_SIGNUP_TOKEN ADMIN_TOKEN JEB_HOMESERVER JEB_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN JEB_DB_URL_INGEST JEB_DB_URL_REASON PUBCHI_RUNTIME_DATABASE_URL PUBCHI_MIGRATOR_DATABASE_URL"
else
  skip "pubchi variable names (PUBCHI_ENV_NAMES_FILE unset)"
fi

if [ -n "${PUBCHI_MIGRATOR_ENV_NAMES_FILE:-}" ]; then
  check_names pubchi-migrate "$PUBCHI_MIGRATOR_ENV_NAMES_FILE" \
    "DATABASE_URL" \
    "PUBCHI_RUNTIME_DATABASE_URL PUBCHI_MIGRATOR_DATABASE_URL JEB_DB_URL_INGEST JEB_DB_URL_REASON JEB_SKIP_MIGRATIONS PUBKY_BOT_SECRET_KEY_HEX PUBKY_BOT_SECRET_KEY_FILE PUBKY_BOT_MNEMONIC JEB_SIGNUP_TOKEN ADMIN_TOKEN JEB_HOMESERVER JEB_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN JEB_MODEL_API_KEY JEB_BRAVE_API_KEY PUBCHI_BIND PUBCHI_PORT"
else
  skip "pubchi-migrate variable names (PUBCHI_MIGRATOR_ENV_NAMES_FILE unset)"
fi

# ---------- knowledge endpoint (inside the private network only) ----------
if [ -n "${KNOWLEDGE_PROBE_URL:-}" ] && [ -n "${PUBCHI_KNOWLEDGE_TOKEN:-}" ]; then
  host_args=()
  if [ -n "${KNOWLEDGE_PRIVATE_HOST:-}" ]; then
    host_args=(-H "Host: ${KNOWLEDGE_PRIVATE_HOST}")
  fi
  k_tmp="$(mktemp)"
  k_code="$(curl -sS -m 10 -o "$k_tmp" -w '%{http_code}' \
    "${host_args[@]}" \
    -H "authorization: Bearer ${PUBCHI_KNOWLEDGE_TOKEN}" \
    -H 'content-type: application/json' \
    --data '{"query":"what is Pubky","k":3}' \
    "$KNOWLEDGE_PROBE_URL" 2>/dev/null || true)"
  : "${k_code:=000}"
  k_body="$(cat "$k_tmp" 2>/dev/null || true)"
  rm -f "$k_tmp"

  if [ "$k_code" = "200" ]; then
    ok "knowledge endpoint 200 with bearer"
    if is_json_object "$k_body" && printf '%s' "$k_body" | jq -e '.audience == "public" and (.chunks | type == "array") and (.chunks | length >= 1)' >/dev/null 2>&1; then
      k_chunks="$(printf '%s' "$k_body" | jq -r '.chunks | length')"
      ok "knowledge endpoint payload audience=public chunks=$k_chunks"
    else
      bad "knowledge endpoint payload missing audience=public or chunks"
    fi
  else
    bad "knowledge endpoint HTTP $k_code with bearer"
  fi

  bad_code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' \
    "${host_args[@]}" \
    -H 'authorization: Bearer invalid' \
    -H 'content-type: application/json' \
    --data '{"query":"what is Pubky","k":3}' \
    "$KNOWLEDGE_PROBE_URL" 2>/dev/null || true)"
  : "${bad_code:=000}"
  if [ "$bad_code" = "401" ] || [ "$bad_code" = "403" ]; then
    ok "knowledge endpoint rejects invalid bearer ($bad_code)"
  else
    bad "knowledge endpoint accepted invalid bearer ($bad_code)"
  fi
else
  skip "knowledge endpoint probe (KNOWLEDGE_PROBE_URL or PUBCHI_KNOWLEDGE_TOKEN unset)"
fi

printf '\n%d passed, %d failed, %d skipped\n' "$PASS" "$FAIL" "$SKIP"
if [ "$FAIL" -ne 0 ]; then
  exit 1
fi
if [ "$PASS" -eq 0 ]; then
  printf 'ERROR: zero checks executed; set at least one target input\n' >&2
  exit 2
fi
exit 0
