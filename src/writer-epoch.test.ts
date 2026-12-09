import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUri, buildUser } from "pubky-social-specs";
import { configuredWriterEpoch, resolveWriterEpoch, WriterEpochUnavailable } from "./bot-kit/publish/writer-epoch.js";

const botPk = "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";
const profile = buildUser(botPk, { name: "Jeb" }).object;
const flag = { migrated_at: 1, transform_rev: 4, migrated: [], skipped: {} };
const missing = { name: "RequestError", data: { statusCode: 404 } };
const localNexus = "http://localhost:16661";
function nexus(epoch: string) {
  return vi.stubGlobal("fetch", vi.fn(async () => Response.json({ details: { id: botPk, epoch } })));
}

afterEach(() => vi.unstubAllGlobals());

describe("the account writer gate", () => {
  it("rejects unknown configuration", () => {
    expect(() => configuredWriterEpoch("auto")).toThrow("JEB_WRITER_EPOCH");
  });

  it("allows a confirmed v0 owner only after its v1 profile is known absent", async () => {
    nexus("v0");
    const getJson = vi.fn(async () => { throw missing; });
    await expect(resolveWriterEpoch({ botPk, getJson }, "v0", localNexus)).resolves.toBe("v0");
    expect(getJson).toHaveBeenCalledTimes(1);
    expect(getJson).toHaveBeenCalledWith("/pub/social/v1/profile.json");
  });

  it("requires both the completed private flag and a matching index for v1", async () => {
    nexus("v1");
    const getJson = vi.fn(async (path: string) => path.startsWith("/priv/") ? flag : profile);
    await expect(resolveWriterEpoch({ botPk, getJson }, "v1", localNexus)).resolves.toBe("v1");
    expect(getJson).toHaveBeenCalledWith("/priv/social/v1/_migrated.json");
    nexus("v0");
    await expect(resolveWriterEpoch({ botPk, getJson }, "v1", localNexus)).rejects.toThrow("Nexus");
  });

  it("validates a v1 profile from its original bytes, preserving future numeric fields", async () => {
    nexus("v1");
    // This is a valid float. Parsing then stringifying spells it as an out-of-range integer.
    const raw = new TextEncoder().encode('{"name":"Jeb","future_measurement":1e18}');
    const getBytes = vi.fn(async () => raw);
    const getJson = vi.fn(async () => flag);
    await expect(resolveWriterEpoch({ botPk, getBytes, getJson }, "v1", localNexus)).resolves.toBe("v1");
    expect(getBytes).toHaveBeenCalledWith("/pub/social/v1/profile.json");
    expect(getJson.mock.calls).toEqual([["/priv/social/v1/_migrated.json"]]);
  });

  it("holds all writes between profile publication and migration completion", async () => {
    nexus("v1");
    const getJson = async (path: string) => {
      if (path === new URL(buildUri(botPk, "user")).pathname) return profile;
      throw missing;
    };
    await expect(resolveWriterEpoch({ botPk, getJson }, "v0", localNexus)).rejects.toThrow("epoch");
    await expect(resolveWriterEpoch({ botPk, getJson }, "v1", localNexus)).rejects.toMatchObject({ name: "WriterEpochUnavailable", cause: missing });
  });

  it.each([{ data: { statusCode: 403 } }, Error("404 during name lookup"), Error("timed out")])(
    "propagates failed profile reads without downgrading", async (error) => {
      const getJson = async () => { throw error; };
      await expect(resolveWriterEpoch({ botPk, getJson }, "v0", localNexus)).rejects.toMatchObject({ name: WriterEpochUnavailable.name, cause: error });
    },
  );
});
