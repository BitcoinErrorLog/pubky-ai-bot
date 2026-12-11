-- Stage C1a/C1b: Snapshot pre-maintenance switch state and stop intake +
-- scheduled work so active work_queue, publish_requests, and artifact_tags
-- rows drain cleanly BEFORE asserting global pause.
--
-- Serialized with maintenance-global-pause.sql and
-- maintenance-restore-switches.sql via pg_advisory_xact_lock(2026121001).
-- Idempotent: re-running after switches have already been flipped preserves the
-- original pre-maintenance snapshot (ON CONFLICT (id) DO NOTHING).
--
-- Usage:
--   psql "$JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-pause-drain.sql

BEGIN;

SELECT pg_advisory_xact_lock(2026121001);

CREATE TABLE IF NOT EXISTS public.maintenance_switch_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kill_switch_disabled BOOLEAN NOT NULL,
  switch_flags JSONB NOT NULL
);

INSERT INTO public.maintenance_switch_snapshot (id, kill_switch_disabled, switch_flags)
SELECT
  1,
  COALESCE((SELECT disabled FROM public.kill_switch WHERE id = 1), FALSE),
  COALESCE((SELECT jsonb_object_agg(name, on_flag) FROM public.switches), '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- Stop autonomous intake and scheduled weekly runs only. Leave global,
-- generation, replies, and kill_switch untouched so in-flight queues drain.
INSERT INTO public.switches (name, on_flag, updated_at)
SELECT n, TRUE, now()
FROM unnest(ARRAY['consumption', 'weekly']) AS n
ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now();

SELECT
  (EXTRACT(EPOCH FROM now()) * 1000)::bigint AS window_start_ms,
  captured_at,
  kill_switch_disabled,
  switch_flags
FROM public.maintenance_switch_snapshot
WHERE id = 1;

SELECT
  (SELECT COUNT(*) FROM public.work_queue WHERE status IN ('queued', 'claimed')) AS active_work,
  (SELECT COUNT(*) FROM public.publish_requests WHERE status IN ('queued', 'retry', 'publishing')) AS active_publish,
  (SELECT COUNT(*) FROM public.artifact_tags WHERE status IN ('queued', 'retry', 'publishing')) AS active_artifact_tags;

COMMIT;
