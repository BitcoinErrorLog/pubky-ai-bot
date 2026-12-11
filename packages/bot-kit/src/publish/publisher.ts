import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { isValidTagLabel } from "../tags/suggest.js";
import { parsePostUri, postIdentityKey } from "../types.js";
import {
  existingReply,
  openTransport,
  publicBotPk,
  getWriterEpoch,
  type Transport,
} from "./homeserver.js";
import { WriterEpochUnavailable, type WriterEpoch } from "./writer-epoch.js";
import { PublishReconciliationRequired, prepareWrite, writePrepared, type PostWrite, type WriteTarget } from "./post-write.js";
import { log, withMention } from "../log.js";
import { classifyAuthFailure, isAuthError, PublisherAuthError } from "../security/auth-error.js";
import { scanForSecrets, SECRET_DECLINE_REPLY } from "../security/secret-scrub.js";
import { awaitWithGrace, StoppingError } from "../shutdown.js";
import {
  assertAttachmentCount,
  buildQueuedCollection,
  buildStandalonePost,
  collectionMentionKey,
  parseStandalonePostId,
  type CollectionLayout,
  type StandalonePostKind,
} from "./post.js";
import { ARTIFACT_TAG_UNANSWERED_BACKOFF_MS, getPublishRequestPostId, type CollectionQueue, type LockedArtifactTag, type PublishStore, type Queryable } from "./publish-store.js";
import { requireValidPersistedPostId, reuseValidPersistedPostId } from "./persisted-post-id.js";
import {
  autoArtifactSourceMention,
  isAutoArtifactApprover,
  recordOpenTagDenial,
  rejectOpenTagReason,
} from "../tags/policy.js";

export { ARTIFACT_TAG_UNANSWERED_BACKOFF_MS };
export { PersistedPostIdError } from "./persisted-post-id.js";
/** After this wall-clock age, an unanswered auto tag fails instead of deferring. */
export const ARTIFACT_TAG_UNANSWERED_DEADLINE_MS = 600_000;

export type { PublishStore, PublishClaimRow, PublishRequestInsert } from "./publish-store.js";

export type PublishGateConfig = {
  disabledEnv: boolean;
  selfTags?: boolean;
};

export type PublishLoopConfig = PublishGateConfig & {
  databaseUrl: string;
  nexusUrl: string;
  writerEpoch: WriterEpoch;
  secretKeyHex?: string;
  homeserverPk?: string;
  signupToken?: string;
  testnet?: boolean;
  botPk?: string;
  port?: number;
  bind?: string;
  adminPort?: number;
  adminToken?: string;
  maxPublishAttempts: number;
  publishStaleMs?: number;
};

export type OutboundScanHit = { rule: string };
export type OutboundScanResult = { clean: boolean; hits: OutboundScanHit[] };

/**
 * Consumer-supplied write-path hooks. Tag vocabulary and the outbound gate
 * stay with the bot (Jeb); Kit never imports those lists or prompt-echo.
 */
export type PublishHooks = {
  envSwitchOn: (name: "replies" | "global" | "proactive" | "weekly" | "collections") => boolean;
  incrementSecurityEvent: (rule: string) => void;
  incrementReplies: (kind: "standalone" | "answer") => void;
  incrementMentions: (status: "processed") => void;
  incrementAuthFailed: () => void;
  scanOutboundText: (text: string) => OutboundScanResult;
  secretDeclineReply?: string;
  putReplyTags: (
    transport: Transport,
    replyUri: string,
    labels: string[],
    opts?: { stopping?: () => boolean },
  ) => Promise<string[]>;
  putArtifactTag: (transport: Transport, postUri: string, label: string, beforePut?: () => Promise<void>) => Promise<string>;
  deleteArtifactTag: (transport: Transport, postUri: string, label: string) => Promise<string>;
  isArtifactTagLabel: (label: string) => boolean;
  tagMaxAttempts: number;
  /** Same list passed into `tagOne` (`opts.tagVocabulary`). Empty = open vocabulary. */
  tagVocabulary: readonly string[];
  onStandalonePublished?: (info: {
    uri: string;
    postId: string;
    kind: StandalonePostKind;
    content: string;
    categories: string[];
    requestId: number;
    mentionKey: string;
  }) => Promise<void>;
  botRepliedTo?: (postUri: string) => Promise<boolean>;
  /** Extra person/pubky tokens for open-tag denylist at the signing boundary. */
  openTagPersonTokens?: () => Promise<readonly string[]> | readonly string[];
  /** True when `weekly_posts.mention_key` matches this standalone row. */
  weeklyOriginExists?: (mentionKey: string) => Promise<boolean>;
  validatePersonaSnapshot?: (snapshot: unknown) => boolean;
  /** Publishing persona `global` OR stage switch; ORed with the fleet gates. */
  personaSwitchOn?: (stage: "replies" | "tags", locked?: Pick<LockedArtifactTag, "personaSwitchOn">) => Promise<boolean>;
};

export type TagOneOptions = {
  stopping?: () => boolean;
  /** Injected category vocabulary; Kit does not import a bot's tag list. */
  tagVocabulary: readonly string[];
};

export type PublishLoopDeps = {
  createStore: (databaseUrl: string) => PublishStore;
  listenHealth: (
    port: number,
    lastPoll: () => number | null,
    host?: string,
    extra?: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) => Server;
  listenAdmin: (port: number, token: string | undefined, store: PublishStore, host?: string) => Server;
  closeServer: (server: Server | null) => Promise<void>;
  hooks: PublishHooks;
  transport?: Transport;
  onStart?: (store: PublishStore) => Promise<void>;
};

export function validatePublishShape(row: {
  mention_key: string;
  parent_uri: string;
  content: string;
  standalone?: boolean;
}): void {
  if (row.content.length > 50_000) throw new Error("content exceeds 50000");
  if (row.standalone) return;
  parsePostUri(row.parent_uri);
  if (row.mention_key !== row.parent_uri) {
    parsePostUri(row.mention_key);
  }
}

export async function repliesBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("replies") || envSwitchOn("global") || (await store.switchOn("replies"));
}

export async function personaStageBlocked(
  hooks: Pick<PublishHooks, "personaSwitchOn">,
  stage: "replies" | "tags",
): Promise<boolean> {
  return hooks.personaSwitchOn ? hooks.personaSwitchOn(stage) : false;
}

export async function proactiveBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("proactive") || envSwitchOn("global") || (await store.switchOn("proactive"));
}

export async function weeklyBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("weekly") || envSwitchOn("global") || (await store.switchOn("weekly"));
}

export async function collectionsBlocked(
  store: Pick<PublishStore, "switchOn">,
  cfg: PublishGateConfig,
  envSwitchOn: PublishHooks["envSwitchOn"],
): Promise<boolean> {
  return cfg.disabledEnv || envSwitchOn("collections") || envSwitchOn("global") || (await store.switchOn("collections"));
}

function standaloneSeed(opts: {
  content: string;
  kind: StandalonePostKind;
  attachments?: string[];
  collectionId?: string | null;
}): string {
  return JSON.stringify({
    content: opts.content,
    kind: opts.kind,
    attachments: opts.attachments ?? [],
    collectionId: opts.collectionId ?? null,
  });
}

/** Content-seed hash used as the standalone `mention_key` (`standalone:<sha256>`). */
export function standaloneMentionKey(opts: {
  content: string;
  kind: StandalonePostKind;
  attachments?: string[];
  collectionId?: string | null;
}): string {
  return `standalone:${createHash("sha256").update(standaloneSeed(opts)).digest("hex")}`;
}

export function standalonePostId(opts: {
  botPk: string;
  content: string;
  kind: StandalonePostKind;
  attachments?: string[];
}): string {
  return buildStandalonePost(opts.botPk, opts.content, opts.kind, opts.attachments ?? null).id;
}

/**
 * Queue a standalone post for the publisher. Drafts call this after a human
 * approval. Weekly series call it with `approvedBy: "weekly"` (operator-requested
 * autonomous path). Duplicate payload hashes are a no-op and return the
 * persisted post id.
 */
export async function enqueueStandalonePost(
  store: PublishStore,
  opts: {
    content: string;
    kind: StandalonePostKind;
    botPk?: string;
    attachments?: string[];
    collectionId?: string | null;
    approvedBy: string;
    categories?: string[];
    client?: Queryable;
  },
): Promise<{ mentionKey: string; postId: string; inserted: boolean }> {
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  if (opts.kind !== "short" && opts.kind !== "long") throw new Error("kind must be short or long");
  if (opts.attachments) assertAttachmentCount(opts.attachments.length);
  const postId = standalonePostId({
    botPk: opts.botPk ?? "a".repeat(52),
    content: opts.content,
    kind: opts.kind,
    attachments: opts.attachments,
  });
  const mentionKey = standaloneMentionKey(opts);
  const inserted = await store.insertPublishRequest({
    mentionKey,
    parentUri: mentionKey,
    content: opts.content,
    evidenceId: null,
    standalone: true,
    postKind: opts.kind,
    attachments: opts.attachments ?? null,
    collectionId: opts.collectionId ?? null,
    approvedBy,
    categories: opts.categories ?? [],
    replacePostId: postId,
    client: opts.client,
  });
  if (inserted) return { mentionKey, postId, inserted };
  const persisted = opts.client ? await getPublishRequestPostId(opts.client, mentionKey) : await store.getPublishRequestPostId(mentionKey);
  return { mentionKey, postId: requireValidPersistedPostId(mentionKey, persisted), inserted };
}

type CollectionUpsert = {
  botPk?: string;
  title: string;
  description: string;
  itemUris: string[];
  layout?: CollectionLayout;
  approvedBy: string;
};

/** Queue an operator-approved collection under its stable title lock. */
export async function enqueueCollectionUpsert(store: PublishStore, opts: CollectionUpsert) {
  return store.withCollectionUpdate(collectionMentionKey(opts.title), (queue) => enqueueLockedCollectionUpsert(queue, opts));
}

/** Caller holds the title lock. A refused insert must roll back supersession and membership together. */
export async function enqueueLockedCollectionUpsert(queue: CollectionQueue, opts: CollectionUpsert) {
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  const built = buildQueuedCollection(opts.botPk ?? "a".repeat(52), opts);
  const title = opts.title.trim();
  const mentionKey = collectionMentionKey(title);
  const persisted = await queue.getPublishRequestPostId(mentionKey);
  const postId = reuseValidPersistedPostId(persisted, built.id);
  await queue.supersedePublishForReplace(mentionKey);
  const inserted = await queue.insertPublishRequest({
    mentionKey,
    parentUri: mentionKey,
    content: built.content,
    evidenceId: null,
    standalone: true,
    postKind: "collection",
    collectionId: title,
    approvedBy,
    replacePostId: postId,
  });
  if (!inserted) throw new Error("collection publish request was not inserted");
  return { mentionKey, postId, inserted, content: built.content };
}

/**
 * Queue an operator-approved artifact tag on any public post. Labels outside
 * the injected artifact vocabulary are rejected. One active approval row per (uri, label).
 */
export async function enqueuePostTag(
  store: Pick<PublishStore, "insertArtifactTag">,
  opts: { postUri: string; label: string; approvedBy: string },
  isArtifactTagLabel: (label: string) => boolean,
): Promise<{ inserted: boolean }> {
  parsePostUri(opts.postUri);
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  if (!isArtifactTagLabel(opts.label)) {
    throw new Error(`invalid tag label: ${JSON.stringify(opts.label)}`);
  }
  const inserted = await store.insertArtifactTag({
    postUri: opts.postUri,
    label: opts.label,
    approvedBy,
  });
  return { inserted };
}

/** Persist the operator's intent before deleting. Retrying a revoking row
 * completes the same deletion, including aliases used by older v0 approvals. */
export async function revokePostTag(
  store: PublishStore,
  transport: Transport,
  opts: { postUri: string; label: string; approvedBy: string },
  hooks: Pick<PublishHooks, "isArtifactTagLabel" | "deleteArtifactTag">,
): Promise<void> {
  parsePostUri(opts.postUri);
  const approvedBy = opts.approvedBy.trim();
  if (!approvedBy) throw new Error("approvedBy is required");
  if (!hooks.isArtifactTagLabel(opts.label)) {
    throw new Error(`invalid tag label: ${JSON.stringify(opts.label)}`);
  }
  await store.withArtifactTag(opts.postUri, opts.label, async (tag) => {
    if (!tag) throw new Error("no artifact tag approval row to revoke; apply the tag first, then revoke");
    await tag.beginRevocation();
    for (const target of tag.source_uris) await hooks.deleteArtifactTag(transport, target, opts.label);
    await tag.finishRevocation();
  });
  log.info({ uri: opts.postUri, label: opts.label, by: approvedBy }, "artifact tag revoked");
}

/** Thrown when the replies/global kill switch blocks a tag pass; never counted as a tag attempt. */
export class TagsBlockedError extends Error {}

/**
 * Ticket 12c (§4.4b): writes the category self-tags for one published reply.
 * Best-effort by design — the reply already exists, so a tag failure never
 * fails the publish: it is logged at warn and retried on a later tick (up to
 * TAG_MAX_ATTEMPTS attempts, tracked on the row), then given up. Idempotent:
 * skipped when `tag_uris` is already recorded, and a tag re-PUT overwrites
 * the same object (tag id = hash of uri+label).
 *
 * `opts.tagVocabulary` is the bot's category list (injected; not imported).
 */
export async function tagOne(
  store: PublishStore,
  transport: Transport,
  cfg: PublishGateConfig,
  row: { id: number; mention_key: string; reply_uri: string; categories: string[] },
  opts: TagOneOptions,
  hooks: PublishHooks,
): Promise<void> {
  const stopping = opts.stopping ?? (() => false);
  if (stopping()) return;
  if (cfg.selfTags === false) return;
  const lg = withMention(row.mention_key);
  if (row.categories.length === 0) {
    if (stopping()) return;
    await store.markTagsDone(row.id, []);
    return;
  }
  // Same gate as the reply itself, re-checked immediately before the tag PUTs.
  if (await repliesBlocked(store, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("replies switch on");
  if (await personaStageBlocked(hooks, "tags")) throw new TagsBlockedError("persona tags switch on");
  if (stopping()) return;
  const personTokens = (await hooks.openTagPersonTokens?.()) ?? [];
  const cleanLabels: string[] = [];
  for (const label of row.categories) {
    const denied = rejectOpenTagReason(label, {
      personTokens,
      incrementSecurityEvent: hooks.incrementSecurityEvent,
    });
    if (denied) {
      recordOpenTagDenial(denied, hooks.incrementSecurityEvent);
      lg.warn(
        { event: "security_event", reason: denied, label },
        "open-tag denylist dropped outbound tag label",
      );
      continue;
    }
    const scan = scanForSecrets(label);
    if (scan.clean) {
      cleanLabels.push(label);
      continue;
    }
    const rules = scan.hits.map((h) => h.rule);
    for (const rule of rules) hooks.incrementSecurityEvent(rule);
    lg.warn({ event: "security_event", rules }, "secret-scrubber dropped outbound tag label");
  }
  if (cleanLabels.length === 0) {
    if (stopping()) return;
    await store.markTagsDone(row.id, []);
    return;
  }
  try {
    const standaloneSelf = row.mention_key.startsWith("standalone:");
    for (const label of cleanLabels) {
      if (opts.tagVocabulary.length > 0 && (opts.tagVocabulary as readonly string[]).includes(label)) continue;
      if (opts.tagVocabulary.length === 0 && hooks.isArtifactTagLabel(label)) continue;
      if (standaloneSelf && isValidTagLabel(label)) continue;
      if (opts.tagVocabulary.length > 0) {
        throw new Error(`tag label not in vocabulary: ${JSON.stringify(label)}`);
      }
      throw new Error(`invalid tag label: ${JSON.stringify(label)}`);
    }
    const uris = await hooks.putReplyTags(transport, row.reply_uri, cleanLabels, { stopping });
    if (stopping()) return;
    await store.markTagsDone(row.id, uris);
    lg.info({ tag_uris: uris }, "reply tags published");
  } catch (e) {
    if (e instanceof StoppingError || stopping()) return;
    if (e instanceof WriterEpochUnavailable) throw e;
    await store.markTagRetry(row.id, String(e));
    lg.warn({ err: String(e) }, "reply tag PUT failed; retrying on a later tick");
  }
}

export async function applyArtifactTagOne(
  store: PublishStore,
  transport: Transport,
  cfg: PublishGateConfig,
  row: {
    id: number;
    post_uri: string;
    label: string;
    approved_by?: string | null;
    attempts?: number;
    created_at?: Date;
  },
  hooks: PublishHooks,
): Promise<void> {
  const approvedBy = typeof row.approved_by === "string" ? row.approved_by.trim() : "";
  if (!approvedBy) {
    await store.markArtifactTagFailed(row.id, "artifact tag requires approved_by");
    log.error(
      { event: "security_event", reason: "missing_approved_by", uri: row.post_uri },
      "artifact tag refused: row has null/empty approved_by",
    );
    return;
  }
  const autoSourceMention = autoArtifactSourceMention(approvedBy, row.post_uri);
  const answered = hooks.botRepliedTo && autoSourceMention
    ? await hooks.botRepliedTo(postIdentityKey(autoSourceMention))
    : false;
  if (!answered && isAutoArtifactApprover(approvedBy)) {
    const createdAt = row.created_at instanceof Date ? row.created_at : new Date();
    if (Date.now() - createdAt.getTime() >= ARTIFACT_TAG_UNANSWERED_DEADLINE_MS) {
      await store.markArtifactTagFailed(row.id, "artifact tag waiting for published reply timed out");
      log.info({ uri: row.post_uri }, "artifact tag failed: unanswered past deadline");
      return;
    }
    await store.markArtifactTagDeferUnanswered(row.id, "artifact tag waiting for published reply");
    log.info({ uri: row.post_uri }, "artifact tag deferred: target not yet answered");
    return;
  }
  if (!hooks.isArtifactTagLabel(row.label)) {
    await store.markArtifactTagFailed(row.id, "invalid tag label");
    log.error(
      { event: "security_event", reason: "invalid_tag_label", uri: row.post_uri },
      "artifact tag refused: label failed open-vocabulary policy",
    );
    return;
  }
  const personTokens = (await hooks.openTagPersonTokens?.()) ?? [];
  const denied = rejectOpenTagReason(row.label, {
    personTokens,
    incrementSecurityEvent: hooks.incrementSecurityEvent,
  });
  if (denied) {
    recordOpenTagDenial(denied, hooks.incrementSecurityEvent);
    await store.markArtifactTagFailed(row.id, `open-tag denylist: ${denied}`);
    log.error(
      { event: "security_event", reason: denied, uri: row.post_uri },
      "artifact tag refused: label failed open-tag denylist at signing boundary",
    );
    return;
  }
  if (await repliesBlocked(store, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("replies switch on");
  if (await proactiveBlocked(store, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("proactive switch on");
  if (await personaStageBlocked(hooks, "tags")) throw new TagsBlockedError("persona tags switch on");
  const scan = scanForSecrets(row.label);
  if (!scan.clean) {
    const rules = scan.hits.map((h) => h.rule);
    for (const rule of rules) hooks.incrementSecurityEvent(rule);
    await store.markArtifactTagFailed(row.id, "secret-scrubber dropped outbound tag label");
    log.warn({ event: "security_event", rules, uri: row.post_uri, label: row.label }, "secret-scrubber dropped outbound artifact tag");
    return;
  }
  await store.withArtifactTag(row.post_uri, row.label, async (tag) => {
    if (!tag || tag.id !== row.id || tag.status !== "publishing") return;
    const checkGates = async () => {
      if (await repliesBlocked(tag, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("replies switch on");
      if (await proactiveBlocked(tag, cfg, hooks.envSwitchOn)) throw new TagsBlockedError("proactive switch on");
      if (await hooks.personaSwitchOn?.("tags", tag)) throw new TagsBlockedError("persona tags switch on");
    };
    await checkGates();
    const uri = await hooks.putArtifactTag(transport, tag.post_uri, row.label, checkGates);
    if (await tag.markPublished(uri)) log.info({ uri: tag.post_uri, label: row.label }, "artifact tag published");
  });
}

export async function publishOne(
  store: PublishStore,
  transport: Transport,
  cfg: PublishGateConfig,
  row: {
    write_target?: WriteTarget | null;
    reconcile_only?: boolean;
    check_history?: boolean;
    resume_migration?: boolean;
    id: number;
    mention_key: string;
    parent_uri: string;
    content: string;
    attempts: number;
    fail_first_attempt: boolean;
    evidence_id?: number | null;
    scrubbed?: boolean;
    replace_post_id?: string | null;
    standalone?: boolean;
    post_kind?: string | null;
    attachments?: string[] | null;
    collection_id?: string | null;
    approved_by?: string | null;
    categories?: string[];
    persona_snapshot?: unknown | null;
  },
  hooks: PublishHooks,
): Promise<void> {
  const standalone = row.standalone === true;
  const lg = withMention(row.mention_key);
  validatePublishShape(row);
  if (!standalone) {
    if (hooks.validatePersonaSnapshot && !hooks.validatePersonaSnapshot(row.persona_snapshot)) {
      hooks.incrementSecurityEvent("persona_snapshot_invalid");
      await store.markPublishFailed(row.id, "invalid or missing persona snapshot", row.attempts);
      lg.error(
        { event: "persona_snapshot_rejected", outcome: "invalid" },
        "publish refused: invalid or missing persona snapshot",
      );
      return;
    }
    const claimed = await store.get(row.mention_key);
    if (!claimed) throw new Error("mention_key not claimed");
    if (claimed.status === "published") {
      await store.markPublishDone(row.id, { attempt: row.attempts });
      return;
    }
    // F-12: skip only when the mention was explicitly skipped/failed after this
    // request was queued. Any other status (processing, or a crash leaving the
    // claim row as-is) must still PUT / reconcile.
    if (claimed.status === "skipped" || claimed.status === "failed") {
      await store.markPublishDone(row.id, { attempt: row.attempts });
      lg.info({ status: claimed.status }, "publish skipped: mention skipped or failed");
      return;
    }
  }

  const replaceId = row.replace_post_id?.trim().toUpperCase() || null;
  // The publisher is the trust boundary for the signing key: re-validate the
  // replace id before it is interpolated into a homeserver storage path. A
  // malformed id fails the row loudly and is never PUT.
  if (replaceId && !/^[A-Z0-9]{13}$/.test(replaceId)) {
    await store.markPublishFailed(row.id, "invalid replace_post_id shape", row.attempts);
    lg.error(
      { event: "security_event", reason: "invalid_replace_post_id" },
      "publish refused: replace_post_id failed /^[A-Z0-9]{13}$/ shape check",
    );
    return;
  }
  // Trust root: standalone/collection rows are operator-approved only.
  // Enqueue helpers already require approvedBy; re-check here so a reason-role
  // SQL write cannot skip the human gate.
  if (standalone) {
    const approvedBy = typeof row.approved_by === "string" ? row.approved_by.trim() : "";
    if (!approvedBy) {
      await store.markPublishFailed(row.id, "standalone publish requires approved_by", row.attempts);
      lg.error(
        { event: "security_event", reason: "missing_approved_by" },
        "publish refused: standalone row has null/empty approved_by",
      );
      return;
    }
    if (row.post_kind !== "collection") {
      const kind: StandalonePostKind = row.post_kind === "long" ? "long" : "short";
      const expectedKey = standaloneMentionKey({
        content: row.content,
        kind,
        attachments: row.attachments ?? undefined,
        collectionId: row.collection_id,
      });
      if (row.mention_key !== expectedKey && row.mention_key !== `weekly-recovery:${expectedKey}`) {
        await store.markPublishFailed(row.id, "standalone mention_key does not match content-seed hash", row.attempts);
        lg.error(
          { event: "security_event", reason: "mention_key_mismatch" },
          "publish refused: standalone mention_key does not match content-seed hash",
        );
        return;
      }
    }
    if (approvedBy === "weekly") {
      const exists = hooks.weeklyOriginExists ? await hooks.weeklyOriginExists(row.mention_key) : false;
      if (!exists) {
        await store.markPublishRetry(
          row.id,
          "weekly approved_by requires matching weekly_posts.mention_key",
          row.attempts,
        );
        lg.error(
          { event: "security_event", reason: "weekly_origin_missing" },
          "publish deferred: approved_by=weekly without a matching weekly_posts row",
        );
        return;
      }
    }
    if (replaceId) {
      try {
        parseStandalonePostId(replaceId);
      } catch {
        await store.markPublishFailed(row.id, "invalid replace_post_id shape", row.attempts);
        lg.error(
          { event: "security_event", reason: "invalid_replace_post_id" },
          "publish refused: replace_post_id is not a valid Pubky post id",
        );
        return;
      }
    }
  }
  // A replace must PUT even though the old reply is still listed under this parent.
  // After a successful overwrite, retry still PUTs the same path (no new post id).
  let renewed = false;
  const withSession = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof WriterEpochUnavailable || !isAuthError(error)) throw error;
      if (renewed) throw new PublisherAuthError(String(error));
      renewed = true;
      try {
        await transport.reauth();
        return await operation();
      } catch (retryError) {
        if (!(retryError instanceof WriterEpochUnavailable) && isAuthError(retryError)) throw new PublisherAuthError(String(retryError));
        throw retryError;
      }
    }
  };
  const epoch = await withSession(() => getWriterEpoch(transport));
  if (!standalone && !replaceId && !row.write_target && row.check_history !== false) {
    const found = await withSession(() => existingReply(transport, row.parent_uri, epoch));
    if (found) {
      await store.markPublishDone(row.id, { attempt: row.attempts, replyUri: found });
      return;
    }
  }

  const weeklyRow = standalone && (row.approved_by ?? "").trim() === "weekly";
  const checkWriteSwitches = async () => {
    if ((await repliesBlocked(store, cfg, hooks.envSwitchOn)) || (await personaStageBlocked(hooks, "replies"))) {
      throw new Error("replies switch on");
    }
    if (weeklyRow && (await weeklyBlocked(store, cfg, hooks.envSwitchOn))) throw new Error("weekly switch on");
    if (standalone && !weeklyRow && (await proactiveBlocked(store, cfg, hooks.envSwitchOn))) throw new Error("proactive switch on");
    if (standalone && row.post_kind === "collection" && (await collectionsBlocked(store, cfg, hooks.envSwitchOn))) {
      throw new Error("collections switch on");
    }
  };
  if (!row.reconcile_only) {
    await checkWriteSwitches();
    if (row.fail_first_attempt && row.attempts <= 1) {
      await store.clearFailFirst(row.id);
      throw new Error("fail_first_attempt");
    }
  } else if (!row.write_target) {
    throw new Error("publish attempts exhausted without a matching stored post");
  }

  // Outbound gate: the LAST check before the PUT (value-matched secret
  // scrubber + prompt-echo shingles). Flagged content is never published
  // under the bot key; the deterministic decline goes out instead, tagged
  // `declined`, with rule ids (never matched text) recorded. A row already
  // marked `scrubbed` fired the gate on an earlier attempt: publish the
  // decline without re-scanning or re-appending security_event evidence.
  const collection = standalone && row.post_kind === "collection";
  const decline = hooks.secretDeclineReply ?? SECRET_DECLINE_REPLY;
  let content = row.content;
  if (row.scrubbed) {
    if (collection) {
      await store.markPublishFailed(row.id, "secret-scrubber blocked collection upsert", row.attempts);
      lg.warn({ event: "security_event" }, "secret-scrubber blocked collection; decline is not a valid collection envelope");
      return;
    }
    content = decline;
  } else {
    const scan = hooks.scanOutboundText(row.content);
    if (!scan.clean) {
      const rules = scan.hits.map((h) => h.rule);
      for (const rule of rules) hooks.incrementSecurityEvent(rule);
      lg.warn({ event: "security_event", rules }, "secret-scrubber blocked outbound reply");
      await store.markPublishScrubbed(row.id);
      await store.appendEvidenceSecurityEvents(row.evidence_id ?? null, rules);
      await store.setPublishCategories(row.id, ["declined"]);
      if (collection) {
        await store.markPublishFailed(row.id, "secret-scrubber blocked collection upsert", row.attempts);
        return;
      }
      content = decline;
    }
  }

  const putStarted = Date.now();
  let op: PostWrite;
  if (!standalone) {
    op = { type: "reply", parent: row.parent_uri, content, id: replaceId ?? undefined };
  } else {
    if (!replaceId) throw new Error("standalone publish requires replace_post_id");
    if (collection) {
      const envelope = JSON.parse(content) as { name?: string; description?: string; items?: string[]; layout?: CollectionLayout };
      if (typeof envelope.name !== "string" || !Array.isArray(envelope.items)) throw new Error("collection content is not a valid envelope");
      op = { type: "collection", id: replaceId, collection: {
        title: envelope.name, description: envelope.description ?? "", itemUris: envelope.items, layout: envelope.layout,
      } };
    } else {
      op = { type: "standalone", id: replaceId, content, kind: row.post_kind === "long" ? "long" : "short", attachments: row.attachments ?? null };
    }
  }
  // Reserve the concrete revision before the first network mutation. Reauth and reclaim use this same target.
  const candidate = row.write_target ?? await withSession(() => prepareWrite(transport, op, epoch));
  const target = row.reconcile_only ? candidate : await store.reserveWriteTarget(row.id, row.attempts, candidate);
  const moveUnusedTarget = row.resume_migration
    ? (next: WriteTarget) => store.reserveWriteTarget(row.id, row.attempts, next, target)
    : undefined;
  const published = await withSession(async () => {
    // Reauthentication may outlive the operator's decision to pause writes.
    if (!row.reconcile_only) await checkWriteSwitches();
    return writePrepared(transport, op, target, row.reconcile_only, moveUnusedTarget);
  });
  const publishMs = Date.now() - putStarted;
  const completed = await store.markPublishDone(row.id, { attempt: row.attempts, replyUri: published.uri });
  if (!completed) return;
  if (standalone) {
    const outboundDeclined = row.scrubbed === true || content === decline;
    if (outboundDeclined) await store.markLinkedDraftDeclined(row.id);
    else await store.markLinkedDraftPublished(row.id);
    if (!outboundDeclined && !collection && hooks.onStandalonePublished) {
      const kind: StandalonePostKind = row.post_kind === "long" ? "long" : "short";
      try {
        await hooks.onStandalonePublished({
          uri: published.uri,
          postId: replaceId ?? "",
          kind,
          content,
          categories: row.categories ?? [],
          requestId: row.id,
          mentionKey: row.mention_key,
        });
      } catch (e) {
        lg.warn({ err: String(e) }, "onStandalonePublished hook failed; publish already done");
      }
    }
  }
  await store.mergeEvidencePhaseMs(row.evidence_id ?? null, { publish: publishMs });
  hooks.incrementReplies(standalone ? "standalone" : "answer");
  hooks.incrementMentions("processed");
  lg.info({ reply_uri: published.uri, publish_ms: publishMs, standalone }, "published");
}

export const PUBLISH_TICK_MS = 40;
export const WRITER_EPOCH_PROBE_MS = 30_000;

export async function runPublish(cfg: PublishLoopConfig, deps: PublishLoopDeps): Promise<() => Promise<void>> {
  if (!deps.transport && !process.env.PUBKY_BOT_SECRET_KEY_HEX && !process.env.PUBKY_BOT_MNEMONIC && !cfg.secretKeyHex) {
    throw new Error("publish requires key material");
  }
  const store = deps.createStore(cfg.databaseUrl);
  await store.migrate();
  if (deps.onStart) await deps.onStart(store);
  const hooks = deps.hooks;
  let transport: Transport;
  if (deps.transport) {
    transport = deps.transport;
  } else {
    try {
      transport = await openTransport({
        secretKeyHex: cfg.secretKeyHex ?? "",
        homeserverPk: cfg.homeserverPk ?? "",
        signupToken: cfg.signupToken,
        testnet: cfg.testnet === true,
        nexusUrl: cfg.nexusUrl,
        writerEpoch: cfg.writerEpoch,
      });
    } catch (e) {
      const botPk = cfg.botPk || publicBotPk(cfg.secretKeyHex ?? "");
      log.error({ reason: classifyAuthFailure(e, botPk) }, "publisher auth failed");
      process.exit(1);
    }
  }
  let stopped = false;
  let authFailed = false;
  let epochPaused = false;
  let nextEpochProbeAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tickInFlight: Promise<void> | null = null;
  const health =
    cfg.port && Number.isFinite(cfg.port)
      ? deps.listenHealth(cfg.port + 2, () => Date.now(), cfg.bind, async () => ({
          publisher_auth: authFailed ? "failed" : "ok",
          writer_epoch: epochPaused ? "paused" : nextEpochProbeAt ? "confirmed" : "checking",
          // Held requests wait for an operator and get no fallback reply. Null means the count failed.
          held_publishes: await store.countHeldPublishes().catch(() => null),
        }))
      : null;
  // The publish process is the only one that holds secret env, so it alone
  // serves the admin listener (reason/ingest children never see ADMIN_TOKEN
  // or JEB_ADMIN_PORT under `--role all`). Bind strictly to loopback even
  // when JEB_BIND is 0.0.0.0 for /healthz.
  const admin =
    cfg.adminPort && Number.isFinite(cfg.adminPort)
      ? deps.listenAdmin(cfg.adminPort, cfg.adminToken, store, "127.0.0.1")
      : null;

  const stopping = () => stopped;

  const renewSession = async (): Promise<boolean> => {
    try {
      await transport.reauth();
      authFailed = false;
      nextEpochProbeAt = 0;
      return true;
    } catch (error) {
      if (!authFailed) {
        hooks.incrementAuthFailed();
        log.error({ reason: classifyAuthFailure(error, transport.botPk) }, "publisher reauthentication failed");
      }
      authFailed = true;
      return false;
    }
  };

  const tick = (): void => {
    if (stopped) return;
    tickInFlight = (async () => {
      try {
        if (!authFailed || await renewSession()) {
          // Bound idle polling. Active writes still verify the account immediately before the PUT.
          if (Date.now() >= nextEpochProbeAt) {
            await getWriterEpoch(transport);
            nextEpochProbeAt = Date.now() + WRITER_EPOCH_PROBE_MS;
            if (epochPaused) log.info("writer epoch confirmed; resuming publish and tag queues");
            epochPaused = false;
          }
          await store.failExhaustedPublishes(cfg.maxPublishAttempts, cfg.publishStaleMs);
          await store.failExhaustedArtifactTags(hooks.tagMaxAttempts, cfg.publishStaleMs);
          const row = (await personaStageBlocked(hooks, "replies"))
            ? null
            : await store.claimPublish(cfg.maxPublishAttempts, cfg.publishStaleMs);
          if (row) {
            try {
              await publishOne(store, transport, cfg, row, hooks);
            } catch (e) {
              if (e instanceof WriterEpochUnavailable) {
                await store.deferForWriterEpoch("publish", row.id, row.attempts, WRITER_EPOCH_PROBE_MS);
                throw e;
              }
              if (e instanceof PublishReconciliationRequired) {
                await store.holdPublish(row.id, row.attempts, e.message);
                log.warn({ request_id: row.id, err: e.message }, "publish held for operator reconciliation");
              } else if (e instanceof PublisherAuthError) {
                authFailed = true;
                hooks.incrementAuthFailed();
                log.error({ reason: classifyAuthFailure(e, transport.botPk), mention_key: row.mention_key }, "publisher auth failed");
                if (row.write_target) {
                  // An earlier write may have reached the homeserver. Losing
                  // read access cannot establish absence or allow a fallback.
                  await store.holdPublish(row.id, row.attempts, "cannot authenticate to verify a reserved post");
                } else {
                  await store.markPublishFailedAuth(row.id, e.message, row.attempts);
                }
              } else {
                await store.markPublishRetry(row.id, String(e), row.attempts);
              }
            }
          }
          // Ticket 12c: category self-tags on published replies. Independent of
          // the publish path above and never allowed to affect it; skipped
          // entirely while the replies/global switch is on or JEB_SELF_TAGS=0.
          // A tick already in flight still finishes its reply; a tag pass does
          // not start after stop() has been requested.
          if (stopped) return;
          if (
            cfg.selfTags !== false &&
            !(await repliesBlocked(store, cfg, hooks.envSwitchOn)) &&
            !(await personaStageBlocked(hooks, "tags"))
          ) {
            try {
              if (stopped) return;
              const tagRow = await store.claimPendingTags(hooks.tagMaxAttempts);
              if (tagRow && !stopped) {
                await tagOne(store, transport, cfg, tagRow, { stopping, tagVocabulary: hooks.tagVocabulary }, hooks);
              }
            } catch (e) {
              if (e instanceof WriterEpochUnavailable) throw e;
              if (!(e instanceof TagsBlockedError) && !(e instanceof StoppingError)) {
                log.warn({ err: String(e) }, "reply tag pass failed");
              }
            }
          }
          if (stopped) return;
          if (
            !(await repliesBlocked(store, cfg, hooks.envSwitchOn)) &&
            !(await proactiveBlocked(store, cfg, hooks.envSwitchOn)) &&
            !(await personaStageBlocked(hooks, "tags"))
          ) {
            try {
              const artifactRow = await store.claimPendingArtifactTag(hooks.tagMaxAttempts, cfg.publishStaleMs);
              if (artifactRow && !stopped) {
                try {
                  await applyArtifactTagOne(store, transport, cfg, artifactRow, hooks);
                } catch (e) {
                  if (e instanceof WriterEpochUnavailable) {
                    await store.deferForWriterEpoch("artifact", artifactRow.id, artifactRow.attempts, WRITER_EPOCH_PROBE_MS);
                    throw e;
                  }
                  if (e instanceof TagsBlockedError) return;
                  await store.markArtifactTagRetry(artifactRow.id, String(e), artifactRow.attempts);
                }
              }
            } catch (e) {
              if (e instanceof WriterEpochUnavailable) throw e;
              if (!(e instanceof TagsBlockedError)) {
                log.warn({ err: String(e) }, "artifact tag pass failed");
              }
            }
          }
        }
      } catch (error) {
        if (error instanceof WriterEpochUnavailable) {
          if (!epochPaused) log.warn({ err: error.message }, "writer epoch unavailable; pausing publish and tag queues");
          epochPaused = true;
          nextEpochProbeAt = 0;
          if (error.sessionAuthRequired) await renewSession();
        }
      }
    })();
    void tickInFlight.then(() => {
      if (!stopped) timer = setTimeout(tick, epochPaused || authFailed ? WRITER_EPOCH_PROBE_MS : PUBLISH_TICK_MS);
    });
  };
  tick();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await awaitWithGrace(tickInFlight);
    await deps.closeServer(health);
    await deps.closeServer(admin);
    await store.close();
  };
}
