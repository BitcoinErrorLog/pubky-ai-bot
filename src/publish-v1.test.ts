import { describe, expect, it } from "vitest";
import { buildPost, buildUri, decodeContent, decodeObject, editPost, parseUri, planPublish } from "pubky-social-specs";
import { existingReply, publishCollection, publishStandalone, type Transport } from "./homeserver.js";
import { buildV1NewPost, prepareWrite, writePrepared, type PostWrite } from "./bot-kit/publish/post-write.js";
import type { WriterEpoch } from "./bot-kit/publish/writer-epoch.js";

import { Store } from "./db.js";
import { publishOne } from "./publish.js";
import type { Config } from "./config.js";

const owner = "8kkppkmiubfq4pxn6f73nqrhhhgkb5xyfprntc9si3np9ydbotto";
const author = "dzswkfy7ek3bqnoc89jxuqqfbzhjrj6mi8qthgbxxcqkdugm3rio";
const postId = buildPost(author, { content: "A parent" }).id;
const legacyParent = `pubky://${author}/pub/pubky.app/posts/${postId}`;
const socialParent = buildUri(author, "post", postId);

class Home implements Transport {
  botPk = owner;
  epoch: WriterEpoch = "v1";
  files = new Map<string, Record<string, unknown>>();
  writes: string[] = [];
  async writerEpoch() { return this.epoch; }
  async putBytes() { throw new Error("unexpected media write"); }
  async deleteJson() { throw new Error("unexpected deletion"); }
  async reauth() {}
  async putJson(path: string, json: Record<string, unknown>) {
    this.writes.push(path);
    this.files.set(path, json);
  }
  async getJson(path: string) { return this.files.get(path) ?? null; }
  async listPosts() {
    return [...this.files].map(([path, json]) => ({ parent: json.parent as string, uri: `pubky://${owner}${path}` }));
  }
  async listPostVersions(id: string, root: "public" | "private" = "public") {
    const prefix = root === "public" ? "/pub/" : "/priv/";
    return [...this.files.keys()].filter((p) => p.startsWith(`${prefix}social/v1/posts/${id}/`)).sort().reverse();
  }
  async postHead(id: string) {
    const path = [...this.files.keys()].filter((p) => p.startsWith(`/pub/social/v1/posts/${id}/`)).sort().at(-1);
    return path ? { path, json: this.files.get(path)! } : null;
  }
}
const decode = (path: string, json: unknown) => decodeObject(`pubky://${owner}${path}`, new TextEncoder().encode(JSON.stringify(json)), "post");

describe("Social v1 post publishing", () => {
  it("pins the exact revision across a lost acknowledgement and a fresh process", async () => {
    const home = new Home();
    const op: PostWrite = { type: "reply", parent: legacyParent, content: "Hello" };
    const target = await prepareWrite(home, op, "v1");
    const put = home.putJson.bind(home);
    home.putJson = async (path, json) => {
      await put(path, json);
      throw new Error("lost response");
    };
    await expect(writePrepared(home, op, target)).rejects.toThrow("lost response");
    const recovered = await writePrepared(home, op, JSON.parse(JSON.stringify(target)));
    expect(home.writes).toEqual([`/pub/social/v1/posts/${target.id}/${target.editId}.json`]);
    expect(recovered.uri).toBe(buildUri(owner, "post", target.id));
    expect(decode(recovered.path, recovered.json).parent).toBe(legacyParent);
    await expect(writePrepared(home, { ...op, content: "Changed" }, target)).rejects.toThrow("approved content");
  });

  it("keeps a v0 writer and recognises its reply to a fresh v1 parent by either parent spelling", async () => {
    const home = new Home();
    home.epoch = "v0";
    const op: PostWrite = { type: "reply", parent: socialParent, content: "Reply" };
    const target = await prepareWrite(home, op, "v0");
    const post = await writePrepared(home, op, target);
    expect(post.path).toBe(`/pub/pubky.app/posts/${target.id}`);
    expect(post.json.parent).toBe(socialParent);
    await expect(existingReply(home, legacyParent, "v0")).resolves.toBe(post.uri);
    home.epoch = "v1";
    await expect(writePrepared(home, op, target)).rejects.toThrow("epoch changed");
    expect(home.writes).toHaveLength(1);
  });

  it("reclaims a crashed v1 database row and confirms its original PUT without a second write", async () => {
    const store = new Store(process.env.DATABASE_URL!);
    const home = new Home();
    const parent = buildUri(author, "post", buildPost(author, { content: "Crash recovery" }).id);
    const config = { disabledEnv: false } as Config;
    try {
      await store.migrate();
      await store.pool.query("UPDATE publish_requests SET status = 'failed' WHERE status IN ('queued', 'retry', 'publishing')");
      await store.claim(parent, author, owner);
      await store.insertPublishRequest({ mentionKey: parent, parentUri: parent, content: "Durable reply", evidenceId: null });
      const first = await store.claimPublish(1);
      expect(first?.mention_key).toBe(parent);
      const put = home.putJson.bind(home);
      home.putJson = async (path, json) => {
        await put(path, json);
        throw new Error("worker disconnected after PUT");
      };
      await expect(publishOne(store, home, config, first!)).rejects.toThrow("disconnected");
      await store.pool.query("UPDATE publish_requests SET updated_at = now() - interval '5 minutes' WHERE id = $1", [first!.id]);
      await store.failExhaustedPublishes(1);
      const reclaimed = await store.claimPublish(1);
      expect(reclaimed?.reconcile_only).toBe(true);
      expect(reclaimed?.write_target).toMatchObject({ owner, epoch: "v1" });
      await publishOne(store, home, config, reclaimed!);
      expect(home.writes).toHaveLength(1);
      expect((await store.get(parent))?.reply_uri).toBe(buildUri(owner, "post", reclaimed!.write_target!.id));
    } finally {
      await store.pool.query("DELETE FROM publish_requests WHERE mention_key = $1", [parent]);
      await store.pool.query("DELETE FROM handled_mentions WHERE mention_key = $1", [parent]);
      await store.close();
    }
  });

  it("confirms an interrupted old-epoch write only when its migrated copy matches", async () => {
    const home = new Home();
    home.epoch = "v0";
    const op: PostWrite = { type: "reply", parent: legacyParent, content: "Before migration" };
    const target = await prepareWrite(home, op, "v0");
    await writePrepared(home, op, target);
    const post = { ...buildV1NewPost(owner, op).object, parent: socialParent };
    const copy = planPublish(owner, { id: target.id, editId: target.id, post }).put;
    home.files.set(copy.path, JSON.parse(new TextDecoder().decode(copy.body)));
    home.epoch = "v1";
    expect((await writePrepared(home, op, target)).uri).toBe(buildUri(owner, "post", target.id));
    expect(home.writes).toHaveLength(1);
  });

  it("edits the latest collection revision, keeping its public id, slugged version, cover and item notes", async () => {
    const home = new Home();
    const original = buildPost(owner, { kind: "collection", name: "Weekly", slug: "weekly",
      cover_image: "https://example.com/cover", items: [{ uri: socialParent, note: "Saved" }] });
    home.files.set(original.path, JSON.parse(new TextDecoder().decode(original.body)));
    const collection = { title: "Weekly", description: "Updated", itemUris: [legacyParent, socialParent] };
    const result = await publishCollection(home, collection, original.id);
    expect(result.uri).toBe(buildUri(owner, "post", original.id));
    expect(result.path).not.toBe(original.path);
    const post = decode(result.path, result.json);
    expect(decodeContent(post)?.content).toMatchObject({ cover_image: "https://example.com/cover", items: [{ uri: socialParent, note: "Saved" }] });
    await publishCollection(home, collection, original.id);
    expect(home.writes).toHaveLength(1);

    const stale: PostWrite = { type: "collection", id: original.id, collection: { ...collection, description: "Pending" } };
    const target = await prepareWrite(home, stale, "v1");
    const newer = editPost(owner, `pubky://${owner}${result.path}`, post);
    home.files.set(newer.path, JSON.parse(new TextDecoder().decode(newer.body)));
    await expect(writePrepared(home, stale, target)).rejects.toThrow("head changed");
    expect(home.writes).toHaveLength(1);
  });

  it("keeps unknown JSON values lossless through an edit and checks the bytes accepted by the homeserver", async () => {
    const home = new Home();
    const existing = buildPost(owner, { content: "Before" });
    const payload = new TextDecoder().decode(existing.body).replace(/}$/, ',"future_counter":42.0}');
    const raw = new Map([[existing.path as string, new TextEncoder().encode(payload)]]);
    home.files.set(existing.path, JSON.parse(payload));
    const signed: Transport = {
      botPk: owner, getJson: home.getJson.bind(home), putJson: home.putJson.bind(home),
      getBytes: async (path) => {
        if (!raw.has(path)) throw Object.assign(new Error("object missing"), { status: 404 });
        return raw.get(path)!;
      },
      putBytes: async (path, body) => { raw.set(path, new Uint8Array(body)); home.files.set(path, JSON.parse(new TextDecoder().decode(body))); },
      listPosts: home.listPosts.bind(home), listPostVersions: home.listPostVersions.bind(home),
      writerEpoch: home.writerEpoch.bind(home), reauth: home.reauth.bind(home), deleteJson: home.deleteJson.bind(home),
      postHead: async (id) => {
        const head = await home.postHead(id);
        return head && { ...head, body: raw.get(head.path)! };
      },
    };
    const edited = await publishStandalone(signed, "After", "short", existing.id, null, true);
    expect(new TextDecoder().decode(raw.get(edited.path))).toContain('"future_counter":42.0');
  });

  it("leaves a private draft with the reserved id private", async () => {
    const home = new Home();
    const draft = buildPost(owner, { content: "Private", root: "private" });
    home.files.set(draft.path, JSON.parse(new TextDecoder().decode(draft.body)));
    await expect(publishStandalone(home, "Public", "short", draft.id, null)).rejects.toThrow("private draft");
    expect(home.writes).toEqual([]);
  });

  it("publishes a reserved weekly id as an article with first-class attachments", async () => {
    const home = new Home();
    const id = buildPost(owner, { content: "reserved" }).id;
    const media = "https://example.com/image.png";
    const result = await publishStandalone(home, JSON.stringify({ title: "Weekly", body: "The week" }), "long", id, [media]);
    const post = decode(result.path, result.json);
    expect(parseUri(result.uri)).toMatchObject({ owner, id });
    expect(decodeContent(post)?.content).toMatchObject({ title: "Weekly", body: "The week" });
    expect(post.attachments).toMatchObject([{ uri: media }]);
    expect(home.writes).toEqual([`/pub/social/v1/posts/${id}/${id}.json`]);
  });
});
