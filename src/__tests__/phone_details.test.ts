// `list_devices` tells phones apart, and only real use of a phone makes it the default one.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { hashToken } from "../allowlist.js";
import { getAuditDir } from "../audit.js";
import { transferLimits } from "../file_transfer.js";
import { clients } from "../http_bridge.js";
import { FakePhone, parseResult, startHarness, until, type Harness } from "./fake_phone.js";

const defaults = { ...transferLimits };
/** The app's real answer, shortened: far more than the channel needs. */
const context = {
  time_of_day: "evening", local_time: "2026-12-23T19:00:00.000", locale: "fr_CH", platform: "android",
  battery_level: 41, battery_state: "charging", connectivity: ["wifi"], email_pull_providers: "gmail,outlook",
  app_version: "1.0.0+262", update_available: false,
};
const details = (output: unknown) => () => ({ success: true, approval: "auto", output });

let h: Harness;
let open: FakePhone[] = [];

async function phoneNamed(token: string, answer?: () => any): Promise<FakePhone> {
  const phone = await FakePhone.connect(h.port, token);
  if (answer) phone.overrides.set("get_device_context", answer);
  open.push(phone);
  return phone;
}
const list = async (): Promise<any[]> => parseResult(await h.callTool("list_devices", {})).devices;
const entry = async (token: string) => (await list()).find((d) => d.device_id === hashToken(token));
const defaultPhone = async () => (await list()).find((d) => d.is_active).device_id;
const asked = (phone: FakePhone) => phone.calls.filter((c) => c.name === "get_device_context").length;

beforeEach(() => {
  h = startHarness();
});
afterEach(async () => {
  Object.assign(transferLimits, defaults);
  for (const phone of open) await phone.close();
  open = [];
  h.stop();
});

describe("which phone is which", () => {
  it("shows each phone's platform and app version, next to every field there was", async () => {
    // The app sends its answer as JSON text; an object works too.
    const android = await phoneNamed("android", details(JSON.stringify(context)));
    const iphone = await phoneNamed("iphone", details({ ...context, platform: "ios", app_version: "1.0.0+260" }));
    android.hello();
    iphone.hello();
    await until(() => asked(android) === 1 && asked(iphone) === 1, 1000);
    await Bun.sleep(30);
    expect(await entry("android")).toEqual({
      token_hash: hashToken("android"), device_id: hashToken("android"), platform: "android", app_version: "1.0.0+262",
      connected_at: expect.any(String), last_seen: expect.any(String), last_interaction_at: null, is_active: expect.any(Boolean),
    });
    expect(await entry("iphone")).toMatchObject({ platform: "ios", app_version: "1.0.0+260" });
  });

  it("asks once per connection, and again when the phone reconnects", async () => {
    let phone = await phoneNamed("p", details(JSON.stringify(context)));
    phone.hello();
    phone.hello();
    await until(() => asked(phone) > 0, 1000);
    await list();
    await list();
    await Bun.sleep(30);
    expect(asked(phone)).toBe(1);

    await phone.close();
    open = [];
    phone = await phoneNamed("p", details(JSON.stringify({ ...context, app_version: "1.0.0+263" })));
    phone.hello();
    await until(() => asked(phone) === 1, 1000);
    await Bun.sleep(30);
    expect(await entry("p")).toMatchObject({ app_version: "1.0.0+263" });
  });

  it("keeps nothing else from the answer, in memory or in the log", async () => {
    const phone = await phoneNamed("p", details(JSON.stringify(context)));
    phone.hello();
    await until(() => asked(phone) === 1, 1000);
    await Bun.sleep(50);
    const [ws] = [...clients];
    const { features: _, ...data } = ws!.data!;
    const kept = JSON.stringify(data);
    expect(kept).toContain("1.0.0+262");
    const logged = readdirSync(getAuditDir()).map((f) => readFileSync(`${getAuditDir()}/${f}`, "utf8")).join("");
    expect(logged.split("\n").filter((l) => l.includes("get_device_context")).length).toBe(1);
    expect(logged).not.toContain("phone_returns_to_cc");
    for (const text of [kept, logged, JSON.stringify(await list())]) {
      for (const word of ["fr_CH", "battery", "gmail", "wifi", "evening"]) expect(text).not.toContain(word);
    }
  });

  it("a failed call names the phone", async () => {
    transferLimits.replyGraceMs = 50;
    const phone = await phoneNamed("p", details(JSON.stringify(context)));
    phone.overrides.set("slow", () => null);
    phone.hello();
    await until(() => asked(phone) === 1, 1000);
    await Bun.sleep(30);
    const silent = await h.callTool("call_phone_tool", { name: "slow", timeout_seconds: 1 });
    expect(silent.content[0].text).toContain("The phone (android, app 1.0.0+262) never answered");
    const refused = await h.callTool("call_phone_tool", { name: "nonsense" });
    expect(parseResult(refused).phone).toEqual({ device_id: hashToken("p"), platform: "android", app_version: "1.0.0+262" });
  });
});

describe("an old app", () => {
  it.each<[string, () => any]>([
    ["never answers", () => null],
    ["does not know the tool", () => ({ success: false, error: "unknown_tool", output: "Unknown tool", approval: "auto" })],
    ["answers without a version", details(JSON.stringify({ locale: "fr_CH" }))],
    ["answers with something else", details("not JSON {")],
    ["answers with odd values", details(JSON.stringify({ platform: 7, app_version: "x\n".repeat(90) }))],
  ])("that %s is still listed at once, and still takes calls", async (_, answer) => {
    const phone = await phoneNamed("old", answer);
    phone.overrides.set("list_events", () => ({ success: true, output: "ok", approval: "auto" }));
    phone.hello();
    await until(() => asked(phone) === 1, 1000);
    const before = performance.now();
    expect(await list()).toEqual([expect.objectContaining({ device_id: hashToken("old"), platform: null, app_version: null })]);
    expect(performance.now() - before).toBeLessThan(200);
    expect(parseResult(await h.callTool("call_phone_tool", { name: "list_events" }))).toMatchObject({ success: true, output: "ok" });
  });

  it.each([["no hello"], ["an older hello"]])("that sends %s is not asked anything", async (kind) => {
    const phone = await phoneNamed("older");
    if (kind === "an older hello") phone.send({ type: "client_hello", proto: 3, features: ["sessions"] });
    await Bun.sleep(30);
    expect(await entry("older")).toMatchObject({ platform: null, app_version: null, is_active: true });
    expect(phone.calls).toEqual([]);
  });
});

describe("the default phone while nobody has written or tapped", () => {
  const reached = async (phones: FakePhone[]) => {
    const before = phones.map((p) => p.calls.length);
    await h.callTool("call_phone_tool", { name: "view_semantic_snapshot" });
    return phones.findIndex((p, i) => p.calls.length > before[i]!);
  };
  async function phones(...tokens: string[]) {
    const all: FakePhone[] = [];
    for (const token of tokens) {
      const phone = await phoneNamed(token);
      phone.overrides.set("view_semantic_snapshot", () => ({ success: true, output: "x", approval: "auto" }));
      all.push(phone);
      await Bun.sleep(5); // Connected at different times.
    }
    return all;
  }

  it("stays the same one, whichever phone was heard from last", async () => {
    const all = await phones("a", "b", "c", "d");
    const went: number[] = [];
    for (let i = 0; i < 8; i++) {
      all[i % 4]!.send({ type: "heartbeat" });
      await Bun.sleep(8);
      went.push(await reached(all));
    }
    expect(went).toEqual(Array(8).fill(3)); // The one that connected last.
  });

  it("is the phone the person was using, once that has reconnected", async () => {
    const all = await phones("a", "b", "c");
    all[0]!.send({ type: "user_message", message: "hello from A" });
    await until(() => [...clients].some((c) => c.data?.lastInteractionAt));
    await all[0]!.close();
    open = open.filter((p) => p !== all[0]);
    [all[0]] = await phones("a") as [FakePhone];
    const went: number[] = [];
    for (const i of [1, 2, 1, 2]) {
      all[i]!.send({ type: "heartbeat" });
      await Bun.sleep(8);
      went.push(await reached(all));
    }
    expect(went).toEqual([0, 0, 0, 0]);
  });
});

describe("the default phone", () => {
  /** The person writes from A; the agent then calls B by name. */
  async function afterACallToB(reply: Record<string, unknown> | null) {
    const a = await phoneNamed("a");
    const b = await phoneNamed("b", details(JSON.stringify(context)));
    b.overrides.set("some_tool", () => reply);
    a.send({ type: "user_message", message: "hello from A" });
    await until(() => [...clients].some((c) => c.data?.lastInteractionAt));
    b.hello();
    await Bun.sleep(50); // Long enough for the question about its details to be answered.
    expect(await defaultPhone()).toBe(hashToken("a"));
    await h.callTool("call_phone_tool", { name: "some_tool", device: hashToken("b"), timeout_seconds: 1 });
    await Bun.sleep(10);
    return { a, b };
  }

  it.each(["auto", "timeout"])("stays put after a call nobody tapped for (%s)", async (approval) => {
    await afterACallToB({ success: approval === "auto", output: "x", approval });
    expect(await defaultPhone()).toBe(hashToken("a"));
    expect(await entry("b")).toMatchObject({ last_interaction_at: null });
  });

  // An app that leaves `approval` out is treated as before.
  it.each(["user_approved", "user_denied", undefined])("follows a real tap (approval: %p), and then a message", async (approval) => {
    const { a } = await afterACallToB({ success: true, output: "x", approval });
    expect(await defaultPhone()).toBe(hashToken("b"));
    await Bun.sleep(10);
    a.send({ type: "user_message", message: "back on A" });
    await Bun.sleep(30);
    expect(await defaultPhone()).toBe(hashToken("a"));
  });
});
