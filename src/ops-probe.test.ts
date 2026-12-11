import { describe, expect, it } from "vitest";
import {
  C6_DRAFT_DEADLINE_MS,
  DEFAULT_PROBE_CASES,
  evaluateProbeCase,
  extractErrorCode,
  resolveKeyGeneration,
} from "../scripts/ops/pubchi-probe.js";

describe("scripts/ops/pubchi-probe evaluation helpers", () => {
  it("defaults to the full acceptance case set", () => {
    expect([...DEFAULT_PROBE_CASES]).toEqual([
      "normal-ask",
      "c5-tags",
      "c6-draft",
      "web",
      "rank-users",
      "image-only-thread",
    ]);
  });

  it("reads top-level string error codes and legacy nested codes", () => {
    expect(extractErrorCode({ error: "UPSTREAM_UNAVAILABLE" })).toBe("UPSTREAM_UNAVAILABLE");
    expect(extractErrorCode({ error: { code: "RATE_LIMITED" } })).toBe("RATE_LIMITED");
    expect(extractErrorCode({ code: "SCHEMA_INVALID" })).toBe("SCHEMA_INVALID");
    expect(extractErrorCode({ summary: "ok" })).toBeNull();
  });

  it("reads key_generation from bot.json with safe fallback to 1", () => {
    expect(resolveKeyGeneration({ bot: "a".repeat(52), key_generation: 3 })).toBe(3);
    expect(resolveKeyGeneration({ bot: "a".repeat(52), key_generation: 0 })).toBe(1);
    expect(resolveKeyGeneration({ bot: "a".repeat(52) })).toBe(1);
    expect(resolveKeyGeneration(null)).toBe(1);
  });

  it("parses tag_suggestions as a top-level array and enforces c5-tags semantics", () => {
    const pass = evaluateProbeCase("c5-tags", 200, 1200, {
      run_id: "r1",
      summary: "Suggested tags.",
      section: "tag_suggestions",
      tag_suggestions: [{ label: "pubky" }, { label: "bitcoin" }],
    });
    expect(pass.pass).toBe(true);
    expect(pass.tag_count).toBe(2);

    const legacyWrongShape = evaluateProbeCase("c5-tags", 200, 1200, {
      run_id: "r2",
      summary: "Empty.",
      section: "tag_suggestions",
      tag_suggestions: { items: [{ label: "pubky" }] },
    });
    expect(legacyWrongShape.pass).toBe(false);
    expect(legacyWrongShape.tag_count).toBeNull();
  });

  it("fails normal-ask on HTTP 200 without knowledge citations", () => {
    const missing = evaluateProbeCase("normal-ask", 200, 800, {
      run_id: "r3",
      summary: "Pubky is a protocol.",
      citations: [],
    });
    expect(missing.pass).toBe(false);

    const present = evaluateProbeCase("normal-ask", 200, 800, {
      run_id: "r4",
      summary: "Pubky is a decentralized protocol.",
      citations: [{ kind: "knowledge", title: "Pubky", url: "https://pubky.org" }],
    });
    expect(present.pass).toBe(true);
    expect(present.citations_count).toBe(1);
  });

  it("enforces c6-draft kind, content, and 30s latency ceiling", () => {
    const ok = evaluateProbeCase("c6-draft", 200, 5000, {
      run_id: "r5",
      summary: "Draft ready.",
      section: "draft_post",
      draft_post: { kind: "short", content: "Hello Pubky." },
    });
    expect(ok.pass).toBe(true);
    expect(ok.draft_kind).toBe("short");
    expect(ok.draft_chars).toBe(12);

    const slow = evaluateProbeCase("c6-draft", 200, C6_DRAFT_DEADLINE_MS, {
      run_id: "r6",
      summary: "Draft ready.",
      section: "draft_post",
      draft_post: { kind: "short", content: "Too slow." },
    });
    expect(slow.pass).toBe(false);
    expect(slow.failure_reason).toMatch(/exceeded/);

    const fallbackUsed = evaluateProbeCase(
      "c6-draft",
      200,
      5000,
      {
        run_id: "r6b",
        summary: "Draft ready.",
        section: "draft_post",
        draft_post: { kind: "short", content: "Fallback draft." },
      },
      { fallbackDelta: 1, lastAnsweredRole: "fallback" },
    );
    expect(fallbackUsed.pass).toBe(false);
    expect(fallbackUsed.failure_reason).toMatch(/primaryOnly/);
  });

  it("validates web (rejecting graph sources-only responses), rank-users, and non-200 error capture", () => {
    const webOk = evaluateProbeCase("web", 200, 2000, {
      run_id: "r7",
      summary: "Recent ETF flows.",
      basis: "web",
      citations: [{ kind: "web", title: "News", url: "https://example.com" }],
    });
    expect(webOk.pass).toBe(true);

    const webGraphOnly = evaluateProbeCase("web", 200, 2000, {
      run_id: "r8",
      summary: "Graph only response.",
      basis: "graph",
      citations: [],
      sources: ["pubky://9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y/pub/pubky.app/posts/ABC1234567890"],
    });
    expect(webGraphOnly.pass).toBe(false);

    const rankErr = evaluateProbeCase("rank-users", 503, 500, {
      error: "UPSTREAM_UNAVAILABLE",
    });
    expect(rankErr.pass).toBe(false);
    expect(rankErr.error_code).toBe("UPSTREAM_UNAVAILABLE");
  });
});
