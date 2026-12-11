import { timestampMsFromPostId } from "./crockford.js";
import { notificationSchema } from "./nexus-schema.js";
import { ALL_SWITCHES } from "./policy/switches.js";
import {
  getHandledMention,
  insertMaintenanceWindow,
  readCursor,
  type CursorState,
  type MaintenanceWindow,
  type Queryable,
} from "./queue/ingest-store.js";
import { mentionKey, parsePostUri, type Notification } from "./types.js";

export type { Queryable };

/**
 * Transaction-scoped PostgreSQL advisory lock key serializing maintenance
 * switch snapshot, intake pause, global pause, and exact restore across all
 * SQL scripts and TypeScript helpers.
 */
export const JEB_MAINTENANCE_SWITCH_LOCK = 2026121001;

/** Default maximum future clock-skew allowance for `windowEndMs` relative to the reference clock. */
export const DEFAULT_MAX_FUTURE_SKEW_MS = 60_000;

export type NotificationPageClient = {
  notificationsStrict(
    botPk: string,
    end: number | null,
    limit?: number,
    opts?: { start?: number; skip?: number },
  ): Promise<Notification[]>;
};

export type ActiveQueueCounts = {
  work: number;
  publish: number;
  artifactTags: number;
};

export type PreMaintenanceAccountedResult = {
  ok: boolean;
  reason?: string;
  cursor: CursorState;
  activeQueues: ActiveQueueCounts;
  checkedNotifications: number;
  preMaintenanceCount: number;
  duringMaintenanceCount: number;
  postMaintenanceCount: number;
  unaccounted: Array<{ mentionKey: string; effectiveTs: number; notificationTs: number; status: string | null }>;
  truncated: boolean;
};

export type AdvanceCursorResult = {
  advanced: boolean;
  cursor: CursorState;
  verification: PreMaintenanceAccountedResult;
};

export type SwitchSnapshotRow = {
  capturedAt: Date;
  killSwitchDisabled: boolean;
  switchFlags: Record<string, boolean>;
};

/**
 * Determine the effective creation timestamp (Unix ms) of a mention/reply
 * notification. Decodes the canonical Crockford Base32 post ID when valid so
 * late-indexed Nexus notifications retain their true authoring time; falls
 * back to `n.timestamp` for non-Crockford synthetic test IDs.
 */
export function notificationEffectiveTimestampMs(n: Notification, nowMs?: number): number | null {
  const parsed = mentionKey(n);
  if (!parsed) return null;
  try {
    const { postId } = parsePostUri(parsed.key);
    const refNow = nowMs ?? Math.max(Date.now(), n.timestamp);
    const postTs = timestampMsFromPostId(postId, refNow);
    if (postTs !== null) return postTs;
  } catch {
    /* fall through to notification timestamp */
  }
  return Number.isFinite(n.timestamp) ? n.timestamp : null;
}

/** True when a notification's effective timestamp falls inside any completed maintenance window. */
export function isInMaintenanceWindow(
  n: Notification,
  windows: readonly MaintenanceWindow[],
  nowMs?: number,
): boolean {
  if (windows.length === 0) return false;
  const effectiveTs = notificationEffectiveTimestampMs(n, nowMs);
  if (effectiveTs === null) return false;
  return windows.some((w) => effectiveTs >= w.startedAtMs && effectiveTs <= w.endedAtMs);
}

/** True when a mention/reply notification was created strictly before the maintenance window started. */
export function isPreMaintenanceNotification(
  n: Notification,
  windowStartMs: number,
  nowMs?: number,
): boolean {
  const effectiveTs = notificationEffectiveTimestampMs(n, nowMs);
  return effectiveTs !== null && effectiveTs < windowStartMs;
}

export async function activeQueueCounts(db: Queryable): Promise<ActiveQueueCounts> {
  const r = await db.query(
    `SELECT
       (SELECT COUNT(*)::int FROM public.work_queue WHERE status IN ('queued', 'claimed')) AS active_work,
       (SELECT COUNT(*)::int FROM public.publish_requests WHERE status IN ('queued', 'retry', 'publishing')) AS active_publish,
       (SELECT COUNT(*)::int FROM public.artifact_tags WHERE status IN ('queued', 'retry', 'publishing')) AS active_artifact_tags`,
  );
  const row = r.rows[0] ?? {};
  return {
    work: Number(row.active_work ?? 0),
    publish: Number(row.active_publish ?? 0),
    artifactTags: Number(row.active_artifact_tags ?? 0),
  };
}

export async function databaseNowMs(db: Queryable): Promise<number> {
  const r = await db.query(`SELECT (EXTRACT(EPOCH FROM now()) * 1000)::bigint AS now_ms`);
  const val = Number(r.rows[0]?.now_ms);
  if (!Number.isSafeInteger(val) || val <= 0) {
    throw new Error("failed to read database clock");
  }
  return val;
}

/**
 * Snapshot pre-maintenance `switches` and `kill_switch` idempotently under the
 * shared transaction-scoped advisory lock. Re-running after pause switches are
 * flipped keeps the original baseline (`ON CONFLICT (id) DO NOTHING`).
 */
export async function snapshotSwitchesForMaintenance(db: Queryable): Promise<SwitchSnapshotRow> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  await db.query(
    `INSERT INTO public.maintenance_switch_snapshot (id, kill_switch_disabled, switch_flags)
     SELECT
       1,
       COALESCE((SELECT disabled FROM public.kill_switch WHERE id = 1), FALSE),
       COALESCE((SELECT jsonb_object_agg(name, on_flag) FROM public.switches), '{}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
  );
  const r = await db.query(
    `SELECT captured_at, kill_switch_disabled, switch_flags
       FROM public.maintenance_switch_snapshot
       WHERE id = 1
       FOR UPDATE`,
  );
  const row = r.rows[0];
  if (!row) throw new Error("failed to read maintenance_switch_snapshot");
  const rawFlags = (row.switch_flags ?? {}) as Record<string, unknown>;
  const switchFlags: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(rawFlags)) switchFlags[k] = v === true;
  return {
    capturedAt: row.captured_at instanceof Date ? row.captured_at : new Date(String(row.captured_at)),
    killSwitchDisabled: row.kill_switch_disabled === true,
    switchFlags,
  };
}

/**
 * Stop autonomous intake and scheduled work (`consumption`, `weekly`) without
 * flipping `global` or `kill_switch`, so `reason` and `publish` can drain
 * in-flight rows cleanly. Serialized under the shared advisory lock.
 */
export async function pauseIntakeForDrain(db: Queryable): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  await db.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     SELECT n, TRUE, now()
       FROM unnest(ARRAY['consumption', 'weekly']) AS n
     ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now()`,
  );
}

/**
 * Assert the full global pause after locking the shared advisory lock and
 * snapshot row (`FOR UPDATE`), and verifying queues are drained (unless
 * `allowUndrained` is explicitly true).
 */
export async function assertGlobalPauseWithSnapshot(
  db: Queryable,
  opts: { allowUndrained?: boolean } = {},
): Promise<ActiveQueueCounts> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  const snap = await db.query(`SELECT 1 FROM public.maintenance_switch_snapshot WHERE id = 1 FOR UPDATE`);
  if ((snap.rowCount ?? 0) === 0) {
    throw new Error("maintenance_switch_snapshot missing; snapshot switches before asserting global pause");
  }
  const counts = await activeQueueCounts(db);
  if (!opts.allowUndrained && (counts.work > 0 || counts.publish > 0 || counts.artifactTags > 0)) {
    throw new Error(
      `refusing global pause while queues are still active (work=${counts.work}, publish=${counts.publish}, artifact_tags=${counts.artifactTags}); drain first`,
    );
  }
  const names = ["global", ...ALL_SWITCHES];
  await db.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     SELECT n, TRUE, now()
       FROM unnest($1::text[]) AS n
     ON CONFLICT (name) DO UPDATE SET on_flag = TRUE, updated_at = now()`,
    [names],
  );
  await db.query(`UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1`);
  return counts;
}

/**
 * Restore the exact pre-maintenance `switches` and `kill_switch` state from
 * `maintenance_switch_snapshot` and clear the snapshot row under the shared
 * advisory lock. Fails closed if no snapshot exists.
 */
export async function restoreSwitchesFromSnapshot(
  db: Queryable,
): Promise<{ killSwitchDisabled: boolean; switchFlags: Record<string, boolean> }> {
  await db.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
  const snapRes = await db.query(
    `SELECT kill_switch_disabled, switch_flags
       FROM public.maintenance_switch_snapshot
       WHERE id = 1
       FOR UPDATE`,
  );
  const snap = snapRes.rows[0];
  if (!snap) {
    throw new Error("maintenance_switch_snapshot row missing; refusing to blindly clear switches");
  }
  const rawFlags = (snap.switch_flags ?? {}) as Record<string, unknown>;
  const switchFlags: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(rawFlags)) switchFlags[k] = v === true;
  const killSwitchDisabled = snap.kill_switch_disabled === true;

  await db.query(
    `DELETE FROM public.switches s
       WHERE NOT (($1::jsonb) ? s.name)`,
    [JSON.stringify(switchFlags)],
  );
  await db.query(
    `INSERT INTO public.switches (name, on_flag, updated_at)
     SELECT key, (value)::boolean, now()
       FROM jsonb_each_text($1::jsonb)
     ON CONFLICT (name) DO UPDATE
       SET on_flag = EXCLUDED.on_flag,
           updated_at = now()`,
    [JSON.stringify(switchFlags)],
  );
  await db.query(`UPDATE public.kill_switch SET disabled = $1 WHERE id = 1`, [killSwitchDisabled]);
  await db.query(`DELETE FROM public.maintenance_switch_snapshot WHERE id = 1`);
  return { killSwitchDisabled, switchFlags };
}

/**
 * Verify that all pre-maintenance Nexus notifications (since `cursor_state.last_ts`)
 * are accounted for in `handled_mentions` with terminal status (`published` or
 * `skipped`) and that `work_queue`, `publish_requests`, and `artifact_tags`
 * have zero active rows. Read-only (never inserts into `cursor_state`).
 * Fails closed on malformed Nexus responses, pagination truncation, far-future
 * `windowEndMs`, active queues, or any unaccounted pre-maintenance mention.
 */
export async function verifyPreMaintenanceAccounted(opts: {
  db: Queryable;
  nexus: NotificationPageClient;
  botPk: string;
  nexusUrl: string;
  windowStartMs: number;
  windowEndMs: number;
  pageSize?: number;
  maxPages?: number;
  nowMs?: number;
  maxFutureSkewMs?: number;
}): Promise<PreMaintenanceAccountedResult> {
  if (
    !Number.isSafeInteger(opts.windowStartMs) ||
    !Number.isSafeInteger(opts.windowEndMs) ||
    opts.windowStartMs < 0 ||
    opts.windowEndMs < opts.windowStartMs
  ) {
    throw new Error(`invalid maintenance window [${opts.windowStartMs}, ${opts.windowEndMs}]`);
  }
  const refNowMs = opts.nowMs ?? (await databaseNowMs(opts.db));
  const maxSkewMs = Math.max(0, Math.floor(opts.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS));
  if (opts.windowEndMs > refNowMs + maxSkewMs) {
    throw new Error(
      `maintenance window end exceeds reference clock by more than ${maxSkewMs}ms`,
    );
  }

  const cursor = await readCursor(opts.db, opts.botPk, opts.nexusUrl);
  const activeQueues = await activeQueueCounts(opts.db);
  const pageSize = Math.max(1, Math.min(200, Math.floor(opts.pageSize ?? 100)));
  const maxPages = Math.max(1, Math.min(50, Math.floor(opts.maxPages ?? 20)));

  const collected: Notification[] = [];
  const seen = new Set<string>();
  let truncated = false;

  for (let page = 0; page < maxPages; page++) {
    const batch = await opts.nexus.notificationsStrict(
      opts.botPk,
      cursor.lastTs > 0 ? cursor.lastTs : null,
      pageSize,
      page > 0 ? { skip: page * pageSize } : undefined,
    );
    if (!Array.isArray(batch)) {
      throw new Error("notifications_invalid_response_not_array");
    }
    if (batch.length === 0) break;
    let added = 0;
    for (let i = 0; i < batch.length; i++) {
      const checked = notificationSchema.safeParse(batch[i]);
      if (!checked.success) {
        throw new Error(`notifications_invalid_entry_at_${i}`);
      }
      const n = checked.data as Notification;
      const parsed = mentionKey(n);
      const dedupeKey = parsed ? `${parsed.key}@${n.timestamp}` : `raw:${n.timestamp}:${JSON.stringify(n.body)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      collected.push(n);
      added += 1;
    }
    if (batch.length < pageSize) break;
    if (added === 0 || page === maxPages - 1) {
      truncated = true;
      break;
    }
  }

  let preMaintenanceCount = 0;
  let duringMaintenanceCount = 0;
  let postMaintenanceCount = 0;
  const unaccounted: PreMaintenanceAccountedResult["unaccounted"] = [];

  for (const n of collected) {
    const parsed = mentionKey(n);
    if (!parsed) continue;
    const effectiveTs = notificationEffectiveTimestampMs(n, refNowMs);
    if (effectiveTs === null) continue;
    if (effectiveTs < opts.windowStartMs) {
      preMaintenanceCount += 1;
      const handled = await getHandledMention(opts.db, parsed.key);
      if (!handled || (handled.status !== "published" && handled.status !== "skipped")) {
        unaccounted.push({
          mentionKey: parsed.key,
          effectiveTs,
          notificationTs: n.timestamp,
          status: handled?.status ?? null,
        });
      }
    } else if (effectiveTs <= opts.windowEndMs) {
      duringMaintenanceCount += 1;
    } else {
      postMaintenanceCount += 1;
    }
  }

  let reason: string | undefined;
  if (truncated) {
    reason = `notification listing truncated after ${maxPages} pages (${collected.length} items); cannot verify all pre-maintenance mentions`;
  } else if (activeQueues.work > 0 || activeQueues.publish > 0 || activeQueues.artifactTags > 0) {
    reason = `active queues not drained (work=${activeQueues.work}, publish=${activeQueues.publish}, artifact_tags=${activeQueues.artifactTags})`;
  } else if (unaccounted.length > 0) {
    reason = `${unaccounted.length} pre-maintenance mention(s) not yet accounted for in handled_mentions`;
  }

  return {
    ok: reason === undefined,
    ...(reason ? { reason } : {}),
    cursor,
    activeQueues,
    checkedNotifications: collected.length,
    preMaintenanceCount,
    duringMaintenanceCount,
    postMaintenanceCount,
    unaccounted,
    truncated,
  };
}

/**
 * Verify all pre-maintenance notifications are accounted for (read-only on
 * failure), then atomically record `[windowStartMs, windowEndMs]` in
 * `public.maintenance_windows` and advance `public.cursor_state.last_ts` to
 * `GREATEST(last_ts, windowEndMs)`.
 */
export async function advanceCursorForMaintenanceWindow(opts: {
  db: Queryable;
  withTransaction?: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>;
  nexus: NotificationPageClient;
  botPk: string;
  nexusUrl: string;
  windowStartMs: number;
  windowEndMs: number;
  pageSize?: number;
  maxPages?: number;
  nowMs?: number;
  maxFutureSkewMs?: number;
}): Promise<AdvanceCursorResult> {
  const verification = await verifyPreMaintenanceAccounted(opts);
  if (!verification.ok) {
    return { advanced: false, cursor: verification.cursor, verification };
  }

  const runTx = async (tx: Queryable): Promise<AdvanceCursorResult> => {
    const counts = await activeQueueCounts(tx);
    if (counts.work > 0 || counts.publish > 0 || counts.artifactTags > 0) {
      const updatedVerification: PreMaintenanceAccountedResult = {
        ...verification,
        ok: false,
        activeQueues: counts,
        reason: `active queues became non-empty before cursor advance (work=${counts.work}, publish=${counts.publish}, artifact_tags=${counts.artifactTags})`,
      };
      return { advanced: false, cursor: verification.cursor, verification: updatedVerification };
    }
    await insertMaintenanceWindow(tx, opts.botPk, opts.nexusUrl, opts.windowStartMs, opts.windowEndMs);
    const r = await tx.query(
      `INSERT INTO public.cursor_state (bot_id, nexus_url, last_ts, first_boot_done)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (bot_id, nexus_url)
       DO UPDATE SET last_ts = GREATEST(cursor_state.last_ts, EXCLUDED.last_ts),
                     first_boot_done = TRUE
       RETURNING last_ts, first_boot_done`,
      [opts.botPk, opts.nexusUrl, opts.windowEndMs],
    );
    const row = r.rows[0] as { last_ts: string | number; first_boot_done: boolean };
    return {
      advanced: true,
      cursor: { lastTs: Number(row.last_ts), firstBootDone: row.first_boot_done === true },
      verification,
    };
  };

  if (opts.withTransaction) {
    return opts.withTransaction(runTx);
  }
  return runTx(opts.db);
}
