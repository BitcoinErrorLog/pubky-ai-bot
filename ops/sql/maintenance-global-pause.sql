-- Stage C1d: Assert full global pause AFTER pre-maintenance switch snapshot
-- exists and active queues have drained to zero.
--
-- Serialized with maintenance-pause-drain.sql and
-- maintenance-restore-switches.sql via pg_advisory_xact_lock(2026121001) and
-- row-level FOR UPDATE lock on public.maintenance_switch_snapshot.
-- Fails closed if public.maintenance_switch_snapshot is missing or if any
-- work_queue, publish_requests, or artifact_tags rows remain active.
--
-- Usage:
--   psql "$JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-global-pause.sql

BEGIN;

SELECT pg_advisory_xact_lock(2026121001);

DO $$
DECLARE
  snap_id INTEGER;
  active_work BIGINT;
  active_publish BIGINT;
  active_tags BIGINT;
BEGIN
  SELECT id INTO snap_id
    FROM public.maintenance_switch_snapshot
   WHERE id = 1
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'maintenance_switch_snapshot row missing; run ops/sql/maintenance-pause-drain.sql first';
  END IF;

  SELECT COUNT(*) INTO active_work FROM public.work_queue WHERE status IN ('queued', 'claimed');
  SELECT COUNT(*) INTO active_publish FROM public.publish_requests WHERE status IN ('queued', 'retry', 'publishing');
  SELECT COUNT(*) INTO active_tags FROM public.artifact_tags WHERE status IN ('queued', 'retry', 'publishing');

  IF active_work > 0 OR active_publish > 0 OR active_tags > 0 THEN
    RAISE EXCEPTION 'queues are not drained yet (work=%, publish=%, artifact_tags=%); wait for drain before global pause',
      active_work, active_publish, active_tags;
  END IF;
END $$;

INSERT INTO public.switches (name, on_flag, updated_at)
SELECT n, TRUE, now()
FROM unnest(ARRAY[
  'global','consumption','generation','replies',
  'scout','feed','web','proactive','weekly','collections'
]) AS n
ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now();

UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1;

COMMIT;
