import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addToAllowlist, hashToken, isTokenAllowed, loadAllowlist, removeFromAllowlist } from "../allowlist.js";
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

describe("two processes saving allowlist.json at the same moment", () => {
  /**
   * Another channel reads the file and is about to save it when this one updates
   * a phone. The other waits at its save until the update is done, or for half
   * a second, so a fix that makes writers take turns can't deadlock here.
   */
  async function removeWhileOtherChannelSaves(): Promise<void> {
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
      const { addToAllowlist } = await import(${kModule});
      await addToAllowlist("other");`;
    const child = Bun.spawn([process.execPath, "-e", code], {
      env: { ...process.env },
      stdout: "ignore",
      stderr: "ignore",
    });
    while (!existsSync(ready) && child.exitCode === null) await Bun.sleep(5);
    await removeFromAllowlist("removed");
    writeFileSync(go, "");
    expect(await child.exited).toBe(0);
  }

  it("another channel's save cannot restore a removed phone", async () => {
    await addToAllowlist("removed");
    await removeWhileOtherChannelSaves();
    expect(await isTokenAllowed("removed")).toBe(false);
    expect(await isTokenAllowed("other")).toBe(true);
  });
});

it("keeps concurrent changes and lastUsed in one process", async () => {
  await addToAllowlist("existing");
  await addToAllowlist("removed");
  await Promise.all([
    isTokenAllowed("existing"),
    removeFromAllowlist("removed"),
    addToAllowlist("new"),
  ]);
  const { entries } = await loadAllowlist();
  expect(entries[hashToken("existing")]?.lastUsed).toBeDefined();
  expect(entries[hashToken("removed")]).toBeUndefined();
  expect(entries[hashToken("new")]).toBeDefined();
});

it("retries a legacy channel's partial write before pairing", async () => {
  await addToAllowlist("existing");
  const path = inHome("allowlist.json");
  const complete = await Bun.file(path).text();
  writeFileSync(path, complete.slice(0, 30));
  const finish = Bun.sleep(30).then(() => writeFileSync(path, complete));
  await Promise.all([finish, addToAllowlist("new")]);
  expect(await isTokenAllowed("existing")).toBe(true);
  expect(await isTokenAllowed("new")).toBe(true);
});

it("never overwrites an unreadable allowlist", async () => {
  await addToAllowlist("existing");
  const path = inHome("allowlist.json");
  writeFileSync(path, '{"entries":');
  await expect(addToAllowlist("new")).rejects.toThrow();
  expect(await Bun.file(path).text()).toBe('{"entries":');
});

it.skipIf(process.platform === "win32")("preserves private permissions across replacement", async () => {
  await addToAllowlist("existing");
  const path = inHome("allowlist.json");
  chmodSync(path, 0o600);
  await isTokenAllowed("existing");
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

it("authenticates phones while a stalled writer blocks pairing", async () => {
  await addToAllowlist("paired");
  const ready = inHome("locked");
  const child = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    import { writeFileSync } from "node:fs";
    const lock = new Database(${JSON.stringify(inHome("allowlist.json.lock"))});
    lock.exec("BEGIN IMMEDIATE");
    writeFileSync(${JSON.stringify(ready)}, "");
    setInterval(() => lock.query("SELECT 1").get(), 1000);
  `]);
  try {
    const deadline = performance.now() + 2000;
    while (!existsSync(ready) && child.exitCode === null && performance.now() < deadline) await Bun.sleep(5);
    expect(existsSync(ready)).toBe(true);
    const start = performance.now();
    expect(await phoneRequest("unknown")).toBe(401);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(await phoneRequest("paired")).toBe(200);
    expect(performance.now() - start).toBeLessThan(2500);
    const pairingStart = performance.now();
    await expect(addToAllowlist("new")).rejects.toThrow("Timed out waiting for allowlist writer lock");
    expect(performance.now() - pairingStart).toBeLessThan(6000);
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill();
    await child.exited;
  }
}, 10000);

it("accepts the legacy Bearer key when the allowlist stays unreadable", async () => {
  await addToAllowlist("existing");
  writeFileSync(inHome("allowlist.json"), '{"entries":');
  const previous = process.env.HITL_CHANNEL_API_KEY;
  try {
    process.env.HITL_CHANNEL_API_KEY = "legacy-key";
    expect(await phoneRequest("legacy-key")).toBe(200);
  } finally {
    if (previous === undefined) delete process.env.HITL_CHANNEL_API_KEY;
    else process.env.HITL_CHANNEL_API_KEY = previous;
  }
});
