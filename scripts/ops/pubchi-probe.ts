/**
 * Signed acceptance asks against a Pubchi origin (staging or production).
 *
 * Usage:
 *   PROBE_API=https://pubchi.example \
 *   PROBE_IDENTITY_FILE=/path/to/identity.txt \
 *   PROBE_OUT=./probe.json \
 *   PROBE_CASES=normal-ask,c6-draft,c5-tags,rank-users \
 *   npx tsx scripts/ops/pubchi-probe.ts
 *
 * The identity file is the Pubky Ring export of a test owner: a line
 * `Pubky: <z32>` and a line `Recovery phrase: <12 words>`. The owner must
 * already have a `bot.json` published on its homeserver (the App writes it when
 * Pubchi is enabled for that account); the bot pubky is read from there.
 * Alternatively set PROBE_OWNER_MNEMONIC_FILE to a file holding only the phrase.
 *
 * Cases that need a public post URI are skipped unless the matching variable
 * is set: PROBE_C5_URI (a post with text, for tag suggestions) and
 * PROBE_IMAGE_ONLY_URI (a post with an image and no text).
 *
 * The request audience must equal PROBE_API exactly as listed in the service's
 * PUBCHI_AUDIENCE_ORIGINS. Output is a JSON report; no key material is written.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Keypair, Pubky } from "@synonymdev/pubky";
import * as bip39 from "bip39";
import { bodySha256, botUri, signRequestObjectV2 } from "../../packages/pubchi-schemas/src/index.js";

const API = (process.env.PROBE_API ?? "").replace(/\/+$/, "");
const OUT = process.env.PROBE_OUT ?? "";
const CASES = (process.env.PROBE_CASES ?? "normal-ask,c6-draft,rank-users").split(",").map((s) => s.trim()).filter(Boolean);
const IDENTITY_FILE = process.env.PROBE_IDENTITY_FILE ?? "";
const MNEMONIC_FILE = process.env.PROBE_OWNER_MNEMONIC_FILE ?? "";
const C5_URI = process.env.PROBE_C5_URI ?? "";
const IMAGE_ONLY_URI = process.env.PROBE_IMAGE_ONLY_URI ?? "";

type Case = { body: Record<string, unknown>; requires?: string };

const ALL: Record<string, Case> = {
  "normal-ask": { body: { question: "In one sentence, what is Pubky?" } },
  "c6-draft": { body: { question: "draft a post about Pubky web search" } },
  "c5-tags": { body: { question: "suggest tags for this post", target: { kind: "post", uri: C5_URI } }, requires: "PROBE_C5_URI" },
  "rank-users": { body: { question: "Who are the most active people I follow?" } },
  "rank-followed": { body: { question: "Who is most followed?" } },
  "web": { body: { question: "What is the latest news about Bitcoin ETFs?" } },
  "image-only": { body: { question: `Summarize this post ${IMAGE_ONLY_URI}` }, requires: "PROBE_IMAGE_ONLY_URI" },
  "image-only-thread": { body: { question: `Summarize this thread ${IMAGE_ONLY_URI}` }, requires: "PROBE_IMAGE_ONLY_URI" },
};

function loadOwnerSeed(): { seed: Uint8Array; declaredPubky: string | null } {
  let phrase = "";
  let declared: string | null = null;
  if (MNEMONIC_FILE) {
    phrase = readFileSync(MNEMONIC_FILE, "utf8").trim();
  } else if (IDENTITY_FILE) {
    const text = readFileSync(IDENTITY_FILE, "utf8");
    declared = text.match(/Pubky:\s*([a-z0-9]{52})/i)?.[1] ?? null;
    const line = text.split(/\r?\n/).find((l) => /^Recovery phrase:/i.test(l));
    phrase = line?.replace(/^Recovery phrase:\s*/i, "").trim() ?? "";
  } else {
    throw new Error("PROBE_IDENTITY_FILE or PROBE_OWNER_MNEMONIC_FILE is required");
  }
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length !== 12 && words.length !== 24) throw new Error(`recovery phrase has ${words.length} words`);
  const mnemonic = words.join(" ");
  if (!bip39.validateMnemonic(mnemonic)) throw new Error("recovery phrase is not a valid BIP39 mnemonic");
  return { seed: new Uint8Array(bip39.mnemonicToSeedSync(mnemonic).subarray(0, 32)), declaredPubky: declared };
}

async function ask(owner: string, bot: string, ownerSeed: Uint8Array, body: Record<string, unknown>) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const request = signRequestObjectV2(
    {
      schema: "pubchi-request-object-v2",
      version: 2,
      audience: API,
      asker: owner,
      bot,
      key_generation: 1,
      purpose: "ask",
      body_sha256: bodySha256(body),
      issued_at: issuedAt,
      expires_at: issuedAt + 600,
      nonce: randomBytes(32).toString("hex"),
    },
    ownerSeed,
  );
  const started = performance.now();
  const response = await fetch(`${API}/v1/query`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ request, body }),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, payload, latency_ms: Math.round(performance.now() - started) };
}

async function main(): Promise<void> {
  if (!/^https:\/\//.test(API)) throw new Error("PROBE_API must be an https origin");
  if (CASES.length === 0) throw new Error("PROBE_CASES is empty");
  const { seed, declaredPubky } = loadOwnerSeed();
  const owner = Keypair.fromSecret(seed).publicKey.z32();
  if (declaredPubky && declaredPubky !== owner) throw new Error("derived owner pubky does not match the identity file");
  const botDoc = (await new Pubky().publicStorage.getJson(botUri(owner) as never)) as Record<string, unknown> | null;
  const bot = typeof botDoc?.bot === "string" ? botDoc.bot : "";
  if (!/^[a-z0-9]{52}$/.test(bot)) throw new Error("owner has no published bot.json with a bot pubky");

  const results = [];
  for (const id of CASES) {
    const c = ALL[id];
    if (!c) throw new Error(`unknown case ${id}`);
    if (c.requires && !process.env[c.requires]) {
      results.push({ id, skipped: `${c.requires} unset`, pass: true });
      continue;
    }
    const res = await ask(owner, bot, seed, c.body);
    const p = res.payload;
    const err = p.error && typeof p.error === "object" ? (p.error as Record<string, unknown>) : null;
    const draft = p.draft_post && typeof p.draft_post === "object" ? (p.draft_post as Record<string, unknown>) : null;
    const tags = (p.tag_suggestions as { items?: unknown[] } | undefined)?.items;
    results.push({
      id,
      status: res.status,
      pass: res.status === 200,
      latency_ms: res.latency_ms,
      run_id: typeof p.run_id === "string" ? p.run_id : null,
      error_code: err?.code ?? (typeof p.code === "string" ? p.code : null),
      draft_kind: draft?.kind ?? null,
      draft_chars: typeof draft?.content === "string" ? Array.from(draft.content).length : null,
      evidence_count: Array.isArray(p.evidence) ? p.evidence.length : null,
      citations_count: Array.isArray(p.citations) ? p.citations.length : null,
      sources_count: Array.isArray(p.sources) ? p.sources.length : null,
      basis: p.basis ?? null,
      tag_count: Array.isArray(tags) ? tags.length : null,
      top_keys: Object.keys(p),
    });
  }
  const report = { generated_at: new Date().toISOString(), api: API, owner, bot, pass: results.every((r) => r.pass), asks: results };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (OUT) writeFileSync(OUT, text);
  process.stdout.write(text);
  if (!report.pass) process.exit(2);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
