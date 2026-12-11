import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Store } from "./db.js";
import { runIngest as kitRunIngest, type IngestConfig, type IngestDeps } from "./bot-kit/ingest.js";
import { postIdFromUnixMs } from "./bot-kit/crockford.js";
import {
  advanceCursorForMaintenanceWindow,
  isInMaintenanceWindow,
  isPreMaintenanceNotification,
  JEB_MAINTENANCE_SWITCH_LOCK,
  notificationEffectiveTimestampMs,
  verifyPreMaintenanceAccounted,
  type NotificationPageClient,
  type Queryable,
} from "./bot-kit/maintenance.js";
import { Nexus } from "./bot-kit/nexus/nexus.js";
import type { Notification } from "./bot-kit/types.js";
import { classifyMaintenanceCliError } from "../scripts/ops/maintenance-window.js";

const DB = process.env.DATABASE_URL!;
const TEST_BOT = "m".repeat(52);
const AUTHOR = "n".repeat(52);
const NEXUS_URL = "http://maintenance-window-test.invalid";

function makeMention(createdAtMs: number, notificationTsMs: number): { uri: string; notification: Notification } {
  const postId = postIdFromUnixMs(createdAtMs);
  const uri = `pubky://${AUTHOR}/pub/pubky.app/posts/${postId}`;
  return {
    uri,
    notification: {
      timestamp: notificationTsMs,
      body: {
        type: "mention",
        post_uri: uri,
        mentioned_by: AUTHOR,
      },
    },
  };
}

function readOpsSql(name: string): string {
  return readFileSync(new URL(`../ops/sql/${name}`, import.meta.url), "utf8");
}

async function execSqlFile(store: Store, name: string): Promise<void> {
  const sql = readOpsSql(name);
  const client = await store.pool.connect();
  try {
    await client.query(sql);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

async function clearActiveQueues(store: Store): Promise<void> {
  await store.pool.query("UPDATE public.work_queue SET status = 'done' WHERE status IN ('queued', 'claimed')");
  await store.pool.query(
    "UPDATE public.publish_requests SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')",
  );
  await store.pool.query(
    "UPDATE public.artifact_tags SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')",
  );
}

describe("Stage C1/C4 SQL switch preservation and queue-drain guards", () => {
  let store: Store;

  const resetSwitchTables = async () => {
    await store.pool.query("DELETE FROM public.maintenance_switch_snapshot");
    await store.pool.query("DELETE FROM public.switches");
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    await store.pool.query("DELETE FROM public.work_queue WHERE mention_key LIKE $1", [`pubky://${AUTHOR}/%`]);
    await store.pool.query("DELETE FROM public.publish_requests WHERE mention_key LIKE $1", [`pubky://${AUTHOR}/%`]);
    await store.pool.query("DELETE FROM public.handled_mentions WHERE mention_key LIKE $1", [`pubky://${AUTHOR}/%`]);
    await clearActiveQueues(store);
  };

  beforeAll(async () => {
    store = new Store(DB);
    await store.migrate();
    await resetSwitchTables();
  });

  afterEach(resetSwitchTables);

  afterAll(async () => {
    await store.close();
  });

  it("preserves exact pre-maintenance switches and kill_switch across snapshot, global pause, re-run, and restore", async () => {
    // Baseline: proactive=TRUE, collections=TRUE, replies=FALSE, scout absent, kill_switch=FALSE.
    await store.pool.query(
      `INSERT INTO public.switches (name, on_flag) VALUES
         ('proactive', TRUE),
         ('collections', TRUE),
         ('replies', FALSE)`,
    );
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");

    // Step C1a/b: snapshot + stop intake only (generation/replies/global/kill_switch untouched).
    await execSqlFile(store, "maintenance-pause-drain.sql");
    expect(await store.switchOn("consumption")).toBe(true);
    expect(await store.switchOn("weekly")).toBe(true);
    expect(await store.switchOn("generation")).toBe(false);
    expect(await store.switchOn("replies")).toBe(false);
    expect(await store.killSwitchOn()).toBe(false);

    // Step C1d: assert global pause once queues are empty.
    await execSqlFile(store, "maintenance-global-pause.sql");
    expect(await store.switchOn("global")).toBe(true);
    expect(await store.switchOn("replies")).toBe(true);
    expect(await store.killSwitchOn()).toBe(true);

    // Re-running maintenance-pause-drain.sql while already paused must NOT clobber the baseline snapshot.
    await execSqlFile(store, "maintenance-pause-drain.sql");

    // Step C4: restore exact pre-maintenance flags.
    await execSqlFile(store, "maintenance-restore-switches.sql");

    const rows = await store.pool.query<{ name: string; on_flag: boolean }>(
      "SELECT name, on_flag FROM public.switches ORDER BY name",
    );
    expect(rows.rows).toEqual([
      { name: "collections", on_flag: true },
      { name: "proactive", on_flag: true },
      { name: "replies", on_flag: false },
    ]);
    expect(await store.killSwitchOn()).toBe(false);
    const snap = await store.pool.query("SELECT 1 FROM public.maintenance_switch_snapshot");
    expect(snap.rowCount).toBe(0);
  });

  it("restores pre-existing kill_switch=TRUE accurately", async () => {
    await store.pool.query("UPDATE public.kill_switch SET disabled = TRUE WHERE id = 1");
    await execSqlFile(store, "maintenance-pause-drain.sql");
    await execSqlFile(store, "maintenance-global-pause.sql");
    await execSqlFile(store, "maintenance-restore-switches.sql");
    expect(await store.killSwitchOn()).toBe(true);
  });

  it("global-pause SQL fails closed when queues are not drained or snapshot is missing", async () => {
    // Missing snapshot -> fails closed.
    await expect(execSqlFile(store, "maintenance-global-pause.sql")).rejects.toThrow(
      /maintenance_switch_snapshot row missing/,
    );

    // Snapshot present, but an active publish_requests row remains -> fails closed.
    await execSqlFile(store, "maintenance-pause-drain.sql");
    const uri = makeMention(Date.UTC(2026, 11, 10, 12, 0, 0), Date.UTC(2026, 11, 10, 12, 0, 1)).uri;
    expect(await store.claim(uri, AUTHOR, TEST_BOT)).toBe("claimed");
    await store.insertPublishRequest({ mentionKey: uri, parentUri: uri, content: "in flight", evidenceId: null });
    await expect(execSqlFile(store, "maintenance-global-pause.sql")).rejects.toThrow(/queues are not drained/);
    expect(await store.killSwitchOn()).toBe(false);
  });

  it("restore-switches SQL fails closed when snapshot row is missing", async () => {
    await store.pool.query("INSERT INTO public.switches (name, on_flag) VALUES ('proactive', TRUE)");
    await expect(execSqlFile(store, "maintenance-restore-switches.sql")).rejects.toThrow(
      /maintenance_switch_snapshot row missing/,
    );
    const row = await store.pool.query<{ on_flag: boolean }>(
      "SELECT on_flag FROM public.switches WHERE name = 'proactive'",
    );
    expect(row.rows[0]?.on_flag).toBe(true);
  });

  it("serializes concurrent restore and global-pause across two Postgres clients via advisory lock", async () => {
    await store.pool.query("INSERT INTO public.switches (name, on_flag) VALUES ('proactive', TRUE)");
    await execSqlFile(store, "maintenance-pause-drain.sql");
    await execSqlFile(store, "maintenance-global-pause.sql");

    // Client A acquires the advisory lock and begins restoring switches (deleting the snapshot).
    const clientA = await store.pool.connect();
    let globalPausePromise: Promise<void> | null = null;
    try {
      await clientA.query("BEGIN");
      await clientA.query("SELECT pg_advisory_xact_lock($1)", [JEB_MAINTENANCE_SWITCH_LOCK]);
      await clientA.query("DELETE FROM public.switches WHERE name <> 'proactive'");
      await clientA.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
      await clientA.query("DELETE FROM public.maintenance_switch_snapshot WHERE id = 1");

      // Client B attempts global-pause concurrently: must block until Client A commits,
      // then fail closed on the missing snapshot instead of leaving all switches ON without a snapshot.
      let bSettled = false;
      globalPausePromise = execSqlFile(store, "maintenance-global-pause.sql").finally(() => {
        bSettled = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(bSettled, "global-pause must block while restore holds advisory lock").toBe(false);

      await clientA.query("COMMIT");
      await expect(globalPausePromise).rejects.toThrow(/maintenance_switch_snapshot row missing/);
    } catch (e) {
      await clientA.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      clientA.release();
      if (globalPausePromise) await globalPausePromise.catch(() => undefined);
    }

    // Final state must reflect Client A's exact restore, never Client B's global pause.
    const rows = await store.pool.query<{ name: string; on_flag: boolean }>(
      "SELECT name, on_flag FROM public.switches ORDER BY name",
    );
    expect(rows.rows).toEqual([{ name: "proactive", on_flag: true }]);
    expect(await store.killSwitchOn()).toBe(false);
  });
});

describe("maintenance window mention skipping: before, during, after, and delayed Nexus indexing", () => {
  let store: Store;
  const W_START = Date.UTC(2026, 11, 10, 18, 0, 0); // 18:00:00Z
  const W_END = Date.UTC(2026, 11, 10, 18, 10, 0); // 18:10:00Z

  const cleanup = async () => {
    await store.pool.query("DELETE FROM public.maintenance_windows WHERE bot_id = $1", [TEST_BOT]);
    await store.pool.query("DELETE FROM public.cursor_state WHERE bot_id = $1", [TEST_BOT]);
    await store.pool.query("DELETE FROM public.work_queue WHERE mention_key LIKE $1", [`pubky://${AUTHOR}/%`]);
    await store.pool.query("DELETE FROM public.publish_requests WHERE mention_key LIKE $1", [`pubky://${AUTHOR}/%`]);
    await store.pool.query("DELETE FROM public.handled_mentions WHERE mention_key LIKE $1", [`pubky://${AUTHOR}/%`]);
    await store.pool.query("DELETE FROM public.switches");
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    await clearActiveQueues(store);
  };

  beforeAll(async () => {
    store = new Store(DB);
    await store.migrate();
    await cleanup();
  });

  afterEach(cleanup);

  afterAll(async () => {
    await store.close();
  });

  function withTx<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return (async () => {
      const client = await store.pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(client as unknown as Queryable);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    })();
  }

  it("decodes Crockford post timestamps so late-indexed mentions preserve authoring time", () => {
    const preLate = makeMention(W_START - 2_000, W_START + 5_000);
    const duringLate = makeMention(W_START + 60_000, W_END + 45_000);
    const afterNormal = makeMention(W_END + 5_000, W_END + 6_000);
    const windows = [{ startedAtMs: W_START, endedAtMs: W_END }];

    expect(notificationEffectiveTimestampMs(preLate.notification, W_END + 120_000)).toBe(W_START - 2_000);
    expect(isPreMaintenanceNotification(preLate.notification, W_START, W_END + 120_000)).toBe(true);
    expect(isInMaintenanceWindow(preLate.notification, windows, W_END + 120_000)).toBe(false);

    expect(notificationEffectiveTimestampMs(duringLate.notification, W_END + 120_000)).toBe(W_START + 60_000);
    expect(isInMaintenanceWindow(duringLate.notification, windows, W_END + 120_000)).toBe(true);

    expect(isInMaintenanceWindow(afterNormal.notification, windows, W_END + 120_000)).toBe(false);
  });

  it("refuses to advance cursor when any pre-maintenance notification is unaccounted or still processing", async () => {
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 30_000, true);
    const accounted = makeMention(W_START - 20_000, W_START - 19_000);
    const unaccounted = makeMention(W_START - 2_000, W_START - 1_000);
    const preLateIndexed = makeMention(W_START - 1_500, W_START + 4_000);
    const during = makeMention(W_START + 30_000, W_START + 31_000);

    expect(await store.claim(accounted.uri, AUTHOR, TEST_BOT)).toBe("claimed");
    await store.mark(accounted.uri, "published", { replyUri: `pubky://${TEST_BOT}/pub/pubky.app/posts/REPLY00000001` });

    const nexus: NotificationPageClient = {
      notificationsStrict: async () => [during.notification, preLateIndexed.notification, unaccounted.notification, accounted.notification],
    };

    const blocked = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 60_000,
    });
    expect(blocked.advanced).toBe(false);
    expect(blocked.verification.ok).toBe(false);
    expect(blocked.verification.unaccounted.map((u) => u.mentionKey).sort()).toEqual(
      [unaccounted.uri, preLateIndexed.uri].sort(),
    );
    // Cursor and maintenance_windows MUST remain untouched.
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(W_START - 30_000);
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([]);

    // Claiming without finishing (still processing) must STILL fail closed.
    expect(await store.claim(unaccounted.uri, AUTHOR, TEST_BOT)).toBe("claimed");
    expect(await store.claim(preLateIndexed.uri, AUTHOR, TEST_BOT)).toBe("claimed");
    const stillProcessing = await verifyPreMaintenanceAccounted({
      db: store.pool as unknown as Queryable,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 60_000,
    });
    expect(stillProcessing.ok).toBe(false);
    expect(stillProcessing.unaccounted).toHaveLength(2);

    // Once all pre-maintenance mentions reach terminal status (published/skipped), cursor advances cleanly.
    await store.mark(unaccounted.uri, "published", { replyUri: `pubky://${TEST_BOT}/pub/pubky.app/posts/REPLY00000002` });
    await store.mark(preLateIndexed.uri, "skipped", { skipReason: "policy_test" });

    const advanced = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 60_000,
    });
    expect(advanced.advanced).toBe(true);
    expect(advanced.cursor).toEqual({ lastTs: W_END, firstBootDone: true });
    expect(await store.listMaintenanceWindows(TEST_BOT, NEXUS_URL)).toEqual([
      { startedAtMs: W_START, endedAtMs: W_END },
    ]);
  });

  it("fails closed if Nexus notification pagination truncates", async () => {
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);
    const page1 = [
      makeMention(W_START + 10_000, W_START + 10_001).notification,
      makeMention(W_START + 20_000, W_START + 20_001).notification,
    ];
    const page2 = [
      makeMention(W_START + 30_000, W_START + 30_001).notification,
      makeMention(W_START + 40_000, W_START + 40_001).notification,
    ];
    const nexus: NotificationPageClient = {
      notificationsStrict: async (_botPk, _end, _limit, opts) => (opts?.skip ? page2 : page1),
    };
    const res = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      pageSize: 2,
      maxPages: 2,
      nowMs: W_END + 60_000,
    });
    expect(res.advanced).toBe(false);
    expect(res.verification.truncated).toBe(true);
    expect((await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs).toBe(W_START - 60_000);
  });

  it("end-to-end before / during / after maintenance window with delayed Nexus indexing", async () => {
    const beforeMention = makeMention(W_START - 5_000, W_START - 4_000);
    const duringNormal = makeMention(W_START + 60_000, W_START + 61_000);
    const duringLateIndexed = makeMention(W_START + 120_000, W_END + 30_000);
    const afterMention = makeMention(W_END + 10_000, W_END + 11_000);
    const preExtremelyLate = makeMention(W_START - 3_000, W_END + 40_000);

    // Feed simulates Nexus over time (returning items with timestamp >= end).
    let liveFeed: Notification[] = [beforeMention.notification];
    let pollCount = 0;

    const startIngestLoop = async () => {
      const loopStore = new Store(DB);
      const cfg: IngestConfig = {
        botPk: TEST_BOT,
        databaseUrl: DB,
        nexusUrl: NEXUS_URL,
        nexusTimeoutMs: 1_000,
        disabledEnv: false,
        maxAgeMinutes: 0,
        workStaleMs: 180_000,
        pollMs: 10,
      };
      const deps: IngestDeps = {
        createStore: () => loopStore,
        createNexus: () => ({
          notifications: async (_botPk, end) => {
            pollCount += 1;
            return liveFeed.filter((n) => (end === null ? true : n.timestamp >= end));
          },
        }),
        listenHealth: () => {
          throw new Error("no health server in test");
        },
        closeServer: async () => undefined,
        envSwitchOn: () => false,
        assertNoKeyMaterial: () => undefined,
        incrementMentions: () => undefined,
      };
      return kitRunIngest(cfg, deps);
    };

    const waitUntil = async (fn: () => Promise<boolean>, label: string) => {
      const deadline = Date.now() + 5_000;
      while (!(await fn())) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for: ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    // Phase 1 (BEFORE maintenance): ingest polls and enqueues `beforeMention`.
    await store.setCursor(TEST_BOT, NEXUS_URL, W_START - 60_000, true);
    let stop = await startIngestLoop();
    try {
      await waitUntil(async () => (await store.get(beforeMention.uri)) !== null, "beforeMention claimed");
      // Pause intake and drain beforeMention to published.
      await store.setSwitch("consumption", true);
      await store.pool.query("UPDATE public.work_queue SET status = 'done' WHERE mention_key = $1", [beforeMention.uri]);
      await store.mark(beforeMention.uri, "published", {
        replyUri: `pubky://${TEST_BOT}/pub/pubky.app/posts/REPLYBEFORE01`,
      });
    } finally {
      await stop();
    }

    // Phase 2 (DURING maintenance): duringNormal arrives on Nexus while paused.
    liveFeed = [duringNormal.notification, beforeMention.notification];
    const nexusClient: NotificationPageClient = {
      notificationsStrict: async (_botPk, end) => liveFeed.filter((n) => (end === null ? true : n.timestamp >= end)),
    };
    const adv = await advanceCursorForMaintenanceWindow({
      db: store.pool as unknown as Queryable,
      withTransaction: withTx,
      nexus: nexusClient,
      botPk: TEST_BOT,
      nexusUrl: NEXUS_URL,
      windowStartMs: W_START,
      windowEndMs: W_END,
      nowMs: W_END + 120_000,
    });
    expect(adv.advanced).toBe(true);
    expect(adv.cursor.lastTs).toBe(W_END);

    // Phase 3 (AFTER maintenance): unpause ingest; Nexus now delivers:
    // - duringLateIndexed (authored during maintenance, indexed AFTER resume!)
    // - afterMention (authored & indexed after resume)
    // - preExtremelyLate (authored before maintenance, indexed AFTER resume)
    await store.setSwitch("consumption", false);
    await store.pool.query("UPDATE public.kill_switch SET disabled = FALSE WHERE id = 1");
    liveFeed = [
      preExtremelyLate.notification,
      duringLateIndexed.notification,
      afterMention.notification,
      duringNormal.notification,
      beforeMention.notification,
    ];
    const pollsBeforeResume = pollCount;
    stop = await startIngestLoop();
    try {
      await waitUntil(
        async () =>
          pollCount > pollsBeforeResume &&
          (await store.getCursor(TEST_BOT, NEXUS_URL)).lastTs >= preExtremelyLate.notification.timestamp,
        "post-resume poll processed and cursor advanced",
      );
    } finally {
      await stop();
    }

    // Verify exact dispositions across all 5 mentions:
    // 1. beforeMention: stayed published (never re-enqueued).
    expect((await store.get(beforeMention.uri))?.status).toBe("published");
    // 2. duringNormal: never even fetched after cursor advance (not in handled_mentions or work_queue).
    expect(await store.get(duringNormal.uri)).toBeNull();
    // 3. duringLateIndexed: intercepted despite n.timestamp > W_END -> skipped with maintenance_window, ZERO work_queue!
    const lateRow = await store.get(duringLateIndexed.uri);
    expect(lateRow?.status).toBe("skipped");
    expect(lateRow?.skip_reason).toBe("maintenance_window");
    const lateWork = await store.pool.query("SELECT 1 FROM public.work_queue WHERE mention_key = $1", [
      duringLateIndexed.uri,
    ]);
    expect(lateWork.rowCount).toBe(0);
    // 4. afterMention: claimed and enqueued normally.
    expect((await store.get(afterMention.uri))?.status).toBe("processing");
    const afterWork = await store.pool.query("SELECT status FROM public.work_queue WHERE mention_key = $1", [
      afterMention.uri,
    ]);
    expect(afterWork.rows).toEqual([{ status: "queued" }]);
    // 5. preExtremelyLate: authored before maintenance -> NOT dropped by maintenance window, enqueued normally.
    expect((await store.get(preExtremelyLate.uri))?.status).toBe("processing");
    const preLateWork = await store.pool.query("SELECT status FROM public.work_queue WHERE mention_key = $1", [
      preExtremelyLate.uri,
    ]);
    expect(preLateWork.rows).toEqual([{ status: "queued" }]);
  });

  it("real HTTP Nexus strict fetch rejects non-array and malformed entries with zero DB mutations", async () => {
    let payload: unknown = {};
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    const realNexusUrl = `http://127.0.0.1:${port}`;
    const realNexus = new Nexus(realNexusUrl, 2_000);
    try {
      // Non-array HTTP 200 `{}` must reject and insert zero cursor_state rows.
      await expect(
        advanceCursorForMaintenanceWindow({
          db: store.pool as unknown as Queryable,
          withTransaction: withTx,
          nexus: realNexus,
          botPk: TEST_BOT,
          nexusUrl: realNexusUrl,
          windowStartMs: W_START,
          windowEndMs: W_END,
          nowMs: W_END + 10_000,
        }),
      ).rejects.toThrow(/notifications_invalid_response_not_array/);

      // Page containing a malformed entry must reject instead of silently dropping it and terminating pagination.
      payload = [
        makeMention(W_START + 10_000, W_START + 11_000).notification,
        { timestamp: "not-a-number", body: null },
      ];
      await expect(
        advanceCursorForMaintenanceWindow({
          db: store.pool as unknown as Queryable,
          withTransaction: withTx,
          nexus: realNexus,
          botPk: TEST_BOT,
          nexusUrl: realNexusUrl,
          windowStartMs: W_START,
          windowEndMs: W_END,
          nowMs: W_END + 10_000,
        }),
      ).rejects.toThrow(/notifications_invalid_entry/);

      const cursorRows = await store.pool.query(
        "SELECT 1 FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2",
        [TEST_BOT, realNexusUrl],
      );
      expect(cursorRows.rowCount, "failed verification must not mutate cursor_state").toBe(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await store.pool.query("DELETE FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2", [
        TEST_BOT,
        realNexusUrl,
      ]);
    }
  });

  it("blocks cursor advance on active artifact_tags and rejects far-future windowEndMs", async () => {
    const uri = makeMention(W_START - 10_000, W_START - 9_000).uri;
    const emptyNexus: NotificationPageClient = { notificationsStrict: async () => [] };

    // Far-future windowEndMs (> 60s skew) must fail closed before mutating anything.
    await expect(
      advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: W_START,
        windowEndMs: W_END + 300_000,
        nowMs: W_END,
      }),
    ).rejects.toThrow(/exceeds reference clock/);

    // Active artifact_tags row must block cursor advancement and leave cursor_state uncreated.
    await store.insertArtifactTag({ postUri: uri, label: "release-notes", approvedBy: "op" });
    try {
      const res = await advanceCursorForMaintenanceWindow({
        db: store.pool as unknown as Queryable,
        withTransaction: withTx,
        nexus: emptyNexus,
        botPk: TEST_BOT,
        nexusUrl: NEXUS_URL,
        windowStartMs: W_START,
        windowEndMs: W_END,
        nowMs: W_END + 1_000,
      });
      expect(res.advanced).toBe(false);
      expect(res.verification.reason).toContain("artifact_tags=1");
      const cursorRows = await store.pool.query(
        "SELECT 1 FROM public.cursor_state WHERE bot_id = $1 AND nexus_url = $2",
        [TEST_BOT, NEXUS_URL],
      );
      expect(cursorRows.rowCount).toBe(0);
    } finally {
      await store.pool.query("DELETE FROM public.artifact_tags WHERE post_uri = $1", [uri]);
    }
  });

  it("classifyMaintenanceCliError maps raw driver errors to safe categories without leaking hosts or roles", () => {
    const authErr = Object.assign(new Error('password authentication failed for user "secret_role"'), { code: "28P01" });
    const connErr = Object.assign(new Error("getaddrinfo ENOTFOUND private-db.internal.example"), { code: "ENOTFOUND" });
    expect(classifyMaintenanceCliError(authErr)).toBe("db_auth_failed");
    expect(classifyMaintenanceCliError(connErr)).toBe("upstream_or_db_connection_failed");
    expect(classifyMaintenanceCliError(authErr)).not.toContain("secret_role");
    expect(classifyMaintenanceCliError(connErr)).not.toContain("private-db.internal.example");
  });
});
