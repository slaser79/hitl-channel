import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addToAllowlist, isTokenAllowed } from "../allowlist.js";
import { startHttpBridge } from "../http_bridge.js";

// Several channel processes share one allowlist.json. These tests use a real
// second process and the temporary home from preload.ts.
const kModule = JSON.stringify(join(import.meta.dir, "..", "allowlist.ts"));
const inHome = (name: string) => join(process.env.HITL_CHANNEL_HOME!, name);

let server: ReturnType<typeof startHttpBridge> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

/** The status a phone with this token gets from a running channel. */
async function phoneRequest(token: string): Promise<number> {
  server ??= startHttpBridge({ notification: async () => {} } as never, { port: 0 } as never);
  const res = await fetch(`http://127.0.0.1:${server.port}/`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ message: "hi" }),
  });
  return res.status;
}

describe.skipIf(process.platform === "win32")("allowlist.json half-written by another process", () => {
  /**
   * Another channel checks phone-0 for the first time, which rewrites the file.
   * With a limit, the system stops that write after the first block, so the
   * file stays as a reader would find it in the middle of a save.
   */
  async function otherChannelSaves(limited: boolean): Promise<void> {
    for (let i = 0; i < 20; i++) await addToAllowlist(`phone-${i}`);
    expect(statSync(inHome("allowlist.json")).size).toBeGreaterThan(2048);
    const code = `const { isTokenAllowed } = await import(${kModule}); await isTokenAllowed("phone-0");`;
    const child = Bun.spawn(
      ["sh", "-c", `${limited ? "ulimit -f 1; " : ""}exec "$0" -e "$1"`, process.execPath, code],
      { env: { ...process.env }, stdout: "ignore", stderr: "ignore" },
    );
    await child.exited;
  }

  it("control: a complete save keeps every phone paired", async () => {
    await otherChannelSaves(false);
    expect(await phoneRequest("phone-5")).toBe(200);
  });

  it("a paired phone is not rejected", async () => {
    await otherChannelSaves(true);
    expect(await phoneRequest("phone-5")).toBe(200);
  });

  it("pairing a new phone keeps the phones that were already paired", async () => {
    await otherChannelSaves(true);
    await addToAllowlist("new-phone");
    expect(await isTokenAllowed("new-phone")).toBe(true);
    expect(await isTokenAllowed("phone-5")).toBe(true);
  });
});

describe("two processes saving allowlist.json at the same moment", () => {
  /**
   * Another channel reads the file and is about to save it when this one pairs
   * a phone. The other waits at its save until the pairing is done, or for half
   * a second, so a fix that makes writers take turns can't deadlock here.
   */
  async function pairWhileOtherChannelSaves(otherCall: string): Promise<void> {
    const [ready, go] = [inHome("ready"), inHome("go")];
    const code = `
      const { existsSync, writeFileSync } = require("node:fs");
      const save = Bun.write;
      Bun.write = async (...args) => {
        writeFileSync(${JSON.stringify(ready)}, "");
        const until = Date.now() + 500;
        while (!existsSync(${JSON.stringify(go)}) && Date.now() < until) await Bun.sleep(5);
        return save(...args);
      };
      const { addToAllowlist, isTokenAllowed } = await import(${kModule});
      await ${otherCall};`;
    const child = Bun.spawn([process.execPath, "-e", code], {
      env: { ...process.env },
      stdout: "ignore",
      stderr: "ignore",
    });
    while (!existsSync(ready) && child.exitCode === null) await Bun.sleep(5);
    await addToAllowlist("new-phone");
    writeFileSync(go, "");
    expect(await child.exited).toBe(0);
  }

  it("a new pairing survives another channel checking a paired phone", async () => {
    await addToAllowlist("old-phone");
    await pairWhileOtherChannelSaves(`isTokenAllowed("old-phone")`);
    expect(await phoneRequest("old-phone")).toBe(200);
    expect(await phoneRequest("new-phone")).toBe(200);
  });

  it("two phones paired at once on two channels both stay paired", async () => {
    await addToAllowlist("old-phone");
    await pairWhileOtherChannelSaves(`addToAllowlist("other-phone")`);
    expect(await phoneRequest("other-phone")).toBe(200);
    expect(await phoneRequest("new-phone")).toBe(200);
  });
});
