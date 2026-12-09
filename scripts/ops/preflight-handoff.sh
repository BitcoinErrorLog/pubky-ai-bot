#!/usr/bin/env bash
# Read-only preflight for a Jeb + Pubchi environment (staging or production).
#
# Checks health-endpoint shapes, migration ledger heads, extensions and role
# grants, and (optionally) the variable-name sets of each service. It never
# writes to a database, never prints a connection string, token or key, and
# exits non-zero when any check fails.
#
# Inputs (environment variables; unset inputs skip their section):
#   JEB_HEALTHZ_URL                 e.g. https://jeb.example/healthz
#   PUBCHI_HEALTHZ_URL              e.g. https://pubchi.example/healthz
#   PUBCHI_EXPECTED_PRIMARY         default kimi-k3.1-pro
#   PUBCHI_EXPECTED_FALLBACK        default kimi-k3
#   JEB_MAX_POLL_AGE_MS             default 30000
#   JEB_DATABASE_URL                Jeb database, any role with catalog read
#   PUBCHI_RUNTIME_DATABASE_URL     the Pubchi runtime role (grants are checked as this role)
#   PUBCHI_MIGRATOR_DATABASE_URL    optional; checked for non-superuser and ledger head
#   PUBCHI_RUNTIME_ROLE             default pubchi_runtime (name used in has_table_privilege)
#   JEB_ENV_NAMES_FILE              optional; one variable NAME per line as set on the Jeb service
#   PUBCHI_ENV_NAMES_FILE           optional; same for the Pubchi runtime service
#   KNOWLEDGE_PROBE_URL             optional; Jeb's internal retrieve URL, reachable only inside the network
#   PUBCHI_KNOWLEDGE_TOKEN          optional; bearer for the probe above (read from env, never echoed)
#
# Requirements: bash, curl, jq; psql for the database sections.
# The expected migration heads are derived from this checkout, so run it from
# the same commit the images were built from.

set -u
PASS=0; FAIL=0; SKIP=0
ok()   { PASS=$((PASS+1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf 'FAIL  %s\n' "$1"; }
skip() { SKIP=$((SKIP+1)); printf 'SKIP  %s\n' "$1"; }

need() { command -v "$1" >/dev/null 2>&1 || { printf 'missing tool: %s\n' "$1" >&2; exit 3; }; }
need curl; need jq

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
expected_jeb_head="$(ls "$here/src/infrastructure/database/migrations"/*.sql 2>/dev/null | sed -E 's#.*/([0-9]+)_.*#\1#' | sort -n | tail -1 | sed 's/^0*//')"
expected_pubchi_head="$(ls "$here/src/infrastructure/database/pubchi-migrations"/*.sql 2>/dev/null | sed -E 's#.*/([0-9]+)_.*#\1#' | sort -n | tail -1 | sed 's/^0*//')"

fetch() { curl -sS -m 15 -w '\n%{http_code}' "$1" 2>/dev/null; }

# ---------- health: Jeb ----------
if [ -n "${JEB_HEALTHZ_URL:-}" ]; then
  out="$(fetch "$JEB_HEALTHZ_URL")"; code="${out##*$'\n'}"; body="${out%$'\n'*}"
  [ "$code" = "200" ] && ok "jeb /healthz 200" || bad "jeb /healthz HTTP $code"
  [ "$(printf '%s' "$body" | jq -r '.ok // empty')" = "true" ] && ok "jeb ok:true" || bad "jeb ok flag"
  age="$(printf '%s' "$body" | jq -r '.lastPollAgeMs // empty')"
  if [ -n "$age" ] && [ "$age" -le "${JEB_MAX_POLL_AGE_MS:-30000}" ] 2>/dev/null; then ok "jeb lastPollAgeMs=$age"; else bad "jeb lastPollAgeMs=${age:-missing}"; fi
else skip "jeb health (JEB_HEALTHZ_URL unset)"; fi

# ---------- health: Pubchi ----------
if [ -n "${PUBCHI_HEALTHZ_URL:-}" ]; then
  out="$(fetch "$PUBCHI_HEALTHZ_URL")"; code="${out##*$'\n'}"; body="${out%$'\n'*}"
  [ "$code" = "200" ] && ok "pubchi /healthz 200" || bad "pubchi /healthz HTTP $code"
  for f in ok config database migrations; do
    [ "$(printf '%s' "$body" | jq -r ".$f // empty")" = "true" ] && ok "pubchi $f:true" || bad "pubchi $f"
  done
  [ "$(printf '%s' "$body" | jq -r '.role // empty')" = "pubchi" ] && ok "pubchi role" || bad "pubchi role"
  [ "$(printf '%s' "$body" | jq -r '.mode // empty')" = "runtime" ] && ok "pubchi mode runtime" || bad "pubchi mode"
  p="$(printf '%s' "$body" | jq -r '.model_routing.primary // empty')"; fb="$(printf '%s' "$body" | jq -r '.model_routing.fallback // empty')"
  [ "$p" = "${PUBCHI_EXPECTED_PRIMARY:-kimi-k3.1-pro}" ] && ok "pubchi primary $p" || bad "pubchi primary '${p}'"
  [ "$fb" = "${PUBCHI_EXPECTED_FALLBACK:-kimi-k3}" ] && ok "pubchi fallback $fb" || bad "pubchi fallback '${fb}'"
  for leak in url token prompt database_url; do
    printf '%s' "$body" | jq -e "paths | map(tostring) | join(\".\") | test(\"$leak\"; \"i\")" >/dev/null 2>&1 \
      && bad "pubchi /healthz exposes a field named like '$leak'" || true
  done
else skip "pubchi health (PUBCHI_HEALTHZ_URL unset)"; fi

# ---------- database helpers ----------
psqlq() { # $1 url, $2 sql -> single value, never echoes the url
  PGCONNECT_TIMEOUT=10 psql "$1" -X -A -t -q -v ON_ERROR_STOP=1 -c "$2" 2>/dev/null
}

# ---------- database: Jeb ----------
if [ -n "${JEB_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    v="$(psqlq "$JEB_DATABASE_URL" "select current_setting('server_version_num')::int/10000")"
    [ -n "$v" ] && [ "$v" -ge 16 ] && ok "jeb db server major $v" || bad "jeb db server version '${v:-unreachable}'"
    for ext in vector pg_trgm; do
      e="$(psqlq "$JEB_DATABASE_URL" "select extversion from pg_extension where extname='$ext'")"
      [ -n "$e" ] && ok "jeb db extension $ext $e" || bad "jeb db extension $ext missing"
    done
    h="$(psqlq "$JEB_DATABASE_URL" "select coalesce(max(id),0) from public.migrations")"
    [ "$h" = "$expected_jeb_head" ] && ok "jeb migrations head $h" || bad "jeb migrations head '${h}' expected $expected_jeb_head"
    su="$(psqlq "$JEB_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")"
    [ "$su" = "f" ] && ok "jeb role is not superuser" || bad "jeb role is superuser or unknown ('$su')"
    for t in handled_mentions publish_requests published work_queue knowledge_chunks; do
      n="$(psqlq "$JEB_DATABASE_URL" "select count(*) from public.$t")"
      [ -n "$n" ] && ok "jeb table $t rows=$n" || bad "jeb table $t unreadable"
    done
  else skip "jeb database (psql not installed)"; fi
else skip "jeb database (JEB_DATABASE_URL unset)"; fi

# ---------- database: Pubchi runtime ----------
if [ -n "${PUBCHI_RUNTIME_DATABASE_URL:-}" ]; then
  if command -v psql >/dev/null 2>&1; then
    role="${PUBCHI_RUNTIME_ROLE:-pubchi_runtime}"
    h="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select coalesce(max(version),0) from public.pubchi_migrations")"
    [ "$h" = "$expected_pubchi_head" ] && ok "pubchi migrations head $h" || bad "pubchi migrations head '${h}' expected $expected_pubchi_head"
    su="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")"
    [ "$su" = "f" ] && ok "pubchi runtime role is not superuser" || bad "pubchi runtime role superuser flag '$su'"
    for priv in SELECT INSERT DELETE; do
      r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege('$role','public.scout_queries','$priv')")"
      [ "$r" = "t" ] && ok "scout_queries $priv granted to $role" || bad "scout_queries $priv missing for $role"
    done
    r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege('$role','public.scout_queries','UPDATE')")"
    [ "$r" = "f" ] && ok "scout_queries UPDATE not granted" || bad "scout_queries UPDATE granted ('$r')"
    for t in pubchi_nonces pubchi_budget_day token_usage; do
      r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege('$role','public.$t','SELECT') and has_table_privilege('$role','public.$t','INSERT')")"
      [ "$r" = "t" ] && ok "$t SELECT+INSERT granted" || bad "$t grants incomplete ('$r')"
    done
    for t in switches kill_switch pubchi_migrations; do
      r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_table_privilege('$role','public.$t','SELECT')")"
      [ "$r" = "t" ] && ok "$t SELECT granted" || bad "$t SELECT missing"
    done
    for t in posts drafts publish_requests work_queue knowledge_chunks; do
      r="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select to_regclass('public.$t') is null")"
      [ "$r" = "t" ] && ok "pubchi db has no Jeb table $t" || bad "pubchi db contains Jeb table $t"
    done
    c="$(psqlq "$PUBCHI_RUNTIME_DATABASE_URL" "select has_schema_privilege('$role','public','CREATE')")"
    [ "$c" = "f" ] && ok "runtime has no CREATE on schema public" || bad "runtime has CREATE on schema public"
  else skip "pubchi database (psql not installed)"; fi
else skip "pubchi runtime database (PUBCHI_RUNTIME_DATABASE_URL unset)"; fi

if [ -n "${PUBCHI_MIGRATOR_DATABASE_URL:-}" ] && command -v psql >/dev/null 2>&1; then
  su="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select rolsuper from pg_roles where rolname=current_user")"
  [ "$su" = "f" ] && ok "pubchi migrator role is not superuser" || bad "pubchi migrator superuser flag '$su'"
  own="$(psqlq "$PUBCHI_MIGRATOR_DATABASE_URL" "select pg_get_userbyid(datdba)=current_user from pg_database where datname=current_database()")"
  [ "$own" = "t" ] && ok "pubchi migrator owns its database" || bad "pubchi migrator does not own the database"
fi

# ---------- variable names ----------
check_names() { # $1 label, $2 file, $3 required (space list), $4 forbidden (space list)
  local label="$1" file="$2" req="$3" forb="$4" n
  [ -r "$file" ] || { bad "$label names file unreadable"; return; }
  for n in $req; do grep -qx "$n" "$file" && ok "$label has $n" || bad "$label missing $n"; done
  for n in $forb; do grep -qx "$n" "$file" && bad "$label must not set $n" || ok "$label does not set $n"; done
}
if [ -n "${JEB_ENV_NAMES_FILE:-}" ]; then
  check_names jeb "$JEB_ENV_NAMES_FILE" \
    "DATABASE_URL PUBKY_BOT_SECRET_KEY_HEX JEB_BOT_PK JEB_MODEL_API_KEY JEB_MODEL JEB_MODEL_BASE_URL JEB_HOMESERVER JEB_NEXUS_URL JEB_SCOUT_URL ADMIN_TOKEN JEB_KNOWLEDGE_ENDPOINT_ENABLED JEB_KNOWLEDGE_PRIVATE_HOST PUBCHI_KNOWLEDGE_TOKEN" \
    "PUBKY_BOT_MNEMONIC PUBKY_BOT_SECRET_KEY_FILE JEB_DB_URL_REASON JEB_DB_URL_INGEST"
else skip "jeb variable names (JEB_ENV_NAMES_FILE unset)"; fi
if [ -n "${PUBCHI_ENV_NAMES_FILE:-}" ]; then
  check_names pubchi "$PUBCHI_ENV_NAMES_FILE" \
    "DATABASE_URL JEB_MODEL_API_KEY JEB_NEXUS_URL JEB_SCOUT_URL PUBCHI_AUDIENCE_ORIGINS PUBCHI_ALLOWED_ORIGINS PUBCHI_V1_SUNSET PUBCHI_DELEGATION_CAP_AT PUBCHI_KNOWLEDGE_URL PUBCHI_KNOWLEDGE_TOKEN" \
    "PUBKY_BOT_SECRET_KEY_HEX PUBKY_BOT_MNEMONIC PUBKY_BOT_SECRET_KEY_FILE ADMIN_TOKEN JEB_SIGNUP_TOKEN JEB_GITHUB_TOKEN JEB_DB_URL_REASON"
else skip "pubchi variable names (PUBCHI_ENV_NAMES_FILE unset)"; fi

# ---------- knowledge endpoint (inside the private network only) ----------
if [ -n "${KNOWLEDGE_PROBE_URL:-}" ] && [ -n "${PUBCHI_KNOWLEDGE_TOKEN:-}" ]; then
  code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -H "authorization: Bearer $PUBCHI_KNOWLEDGE_TOKEN" -H 'content-type: application/json' \
    --data '{"question":"what is Pubky","k":3}' "$KNOWLEDGE_PROBE_URL" 2>/dev/null)"
  [ "$code" = "200" ] && ok "knowledge endpoint 200 with bearer" || bad "knowledge endpoint HTTP $code with bearer"
  code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -H 'authorization: Bearer invalid' -H 'content-type: application/json' \
    --data '{"question":"what is Pubky","k":3}' "$KNOWLEDGE_PROBE_URL" 2>/dev/null)"
  if [ "$code" = "401" ] || [ "$code" = "403" ]; then ok "knowledge endpoint rejects a wrong bearer ($code)"; else bad "knowledge endpoint accepted a wrong bearer ($code)"; fi
else skip "knowledge endpoint probe (KNOWLEDGE_PROBE_URL or PUBCHI_KNOWLEDGE_TOKEN unset)"; fi

printf '\n%d passed, %d failed, %d skipped\n' "$PASS" "$FAIL" "$SKIP"
[ "$FAIL" -eq 0 ]
