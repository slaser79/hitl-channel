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

/** Phones by name, and which of them gets the calls that name no phone. */
class Phones {
  readonly all = new Map<string, FakePhone>();

  static async connect(...names: string[]): Promise<Phones> {
    const phones = new Phones();
    for (const name of names) await phones.connect(name);
    return phones;
  }

  async connect(name: string): Promise<void> {
    const phone = await phoneNamed(name);
    phone.overrides.set("view_semantic_snapshot", () => ({ success: true, output: "x", approval: "auto" }));
    phone.overrides.set("tap", () => ({ success: true, output: "x", approval: "user_approved" }));
    this.all.set(name, phone);
    await Bun.sleep(5); // So that no two connect at the same moment.
  }

  async drop(name: string): Promise<void> {
    const phone = this.all.get(name)!;
    await phone.close();
    open = open.filter((p) => p !== phone);
    this.all.delete(name);
  }

  async reconnect(name: string): Promise<void> {
    await this.drop(name);
    await this.connect(name);
  }

  async write(name: string): Promise<void> {
    const before = Date.now();
    this.all.get(name)!.send({ type: "user_message", message: "hello" });
    await until(() => [...clients].some(
      (c) => c.data?.tokenHash === hashToken(name) && Date.parse(c.data.lastInteractionAt ?? "") >= before,
    ));
    await Bun.sleep(5);
  }

  /** Where the next calls go, one per phone, each after a heartbeat from another phone. */
  async next(): Promise<string> {
    const went = new Set<string>();
    for (const phone of [...this.all.values()]) {
      phone.send({ type: "heartbeat" });
      await Bun.sleep(8);
      const count = (p: FakePhone) => p.calls.filter((c) => c.name === "view_semantic_snapshot").length;
      const before = new Map([...this.all].map(([name, p]) => [name, count(p)]));
      await h.callTool("call_phone_tool", { name: "view_semantic_snapshot" });
      for (const [name, p] of this.all) if (count(p) > before.get(name)!) went.add(name);
    }
    return [...went].join(" then ");
  }
}

describe("the default phone while nobody has written or tapped", () => {
  it("is the first one, whichever was heard from last, and a new one does not take over", async () => {
    const phones = await Phones.connect("a", "b", "c", "d");
    expect(await phones.next()).toBe("a");
    await phones.connect("e");
    expect(await phones.next()).toBe("a");
    await phones.reconnect("c");
    expect(await phones.next()).toBe("a");
  });

  it("moves only when the first one drops, and then stays", async () => {
    const phones = await Phones.connect("a", "b", "c");
    await phones.drop("a");
    expect(await phones.next()).toBe("b");
    await phones.connect("a");
    expect(await phones.next()).toBe("b");
  });

  it("is the first one back after a restart", async () => {
    const before = await Phones.connect("a", "b", "c", "d");
    await before.write("a");
    for (const name of ["a", "b", "c", "d"]) await before.drop(name);
    h.stop();
    h = startHarness();
    const phones = new Phones();
    const went: string[] = [];
    for (const name of ["d", "b", "a", "c"]) {
      await phones.connect(name);
      went.push(await phones.next());
    }
    expect(went).toEqual(["d", "d", "d", "d"]);
  });

  it("keeps its place when its new connection opens before the old one closes", async () => {
    const phones = await Phones.connect("a", "b");
    const old = phones.all.get("a")!;
    await phones.connect("a");
    // The new connection gets the calls: the old one may be dead already.
    expect(await phones.next()).toBe("a");
    await old.close();
    open = open.filter((p) => p !== old);
    expect(await phones.next()).toBe("a");
  });
});

describe("the default phone after it was used", () => {
  it("stays the default through its own reconnect and through another phone's", async () => {
    const phones = await Phones.connect("pc1", "pc2", "iphone");
    await phones.write("iphone");
    expect(await phones.next()).toBe("iphone");
    await phones.drop("iphone");
    expect(await phones.next()).toBe("pc1");
    await phones.connect("iphone");
    expect(await phones.next()).toBe("iphone");
    await phones.reconnect("pc2");
    expect(await phones.next()).toBe("iphone");
  });

  it("does not lose out to a phone that was used earlier", async () => {
    const phones = await Phones.connect("pc1", "pc2", "iphone");
    await phones.write("pc2");
    await phones.write("iphone");
    await phones.reconnect("iphone");
    expect(await phones.next()).toBe("iphone");
    await phones.reconnect("pc2");
    expect(await phones.next()).toBe("iphone");
    // While it is away, the one used before it is next.
    await phones.drop("iphone");
    expect(await phones.next()).toBe("pc2");
  });

  it("remembers a tap the same way", async () => {
    const phones = await Phones.connect("a", "b", "c");
    await h.callTool("call_phone_tool", { name: "tap", device: hashToken("b") });
    await phones.reconnect("b");
    await phones.reconnect("c");
    expect(await phones.next()).toBe("b");
    expect((await entry("b")).last_interaction_at).toEqual(expect.any(String));
    expect((await entry("c")).last_interaction_at).toBeNull();
  });

  it("remembers a message sent over HTTP while the phone was not connected", async () => {
    const phones = await Phones.connect("a", "b");
    await phones.drop("b");
    const sent = await fetch(`http://127.0.0.1:${h.port}/`, {
      method: "POST",
      headers: { authorization: "Bearer b", "content-type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    expect(sent.status).toBe(200);
    await phones.connect("b");
    expect(await phones.next()).toBe("b");
  });

  it("is not taken over by a phone whose app reports its voice mode by itself", async () => {
    const phones = await Phones.connect("a", "b");
    await phones.write("a");
    await phones.reconnect("b");
    // Sent on every reconnect while a voice chat is open, and again when that ends by itself.
    for (const enabled of [true, false]) phones.all.get("b")!.send({ type: "session_voice_mode", enabled });
    await Bun.sleep(20);
    expect(await phones.next()).toBe("a");
  });

  it("does not mix up phones that share the old API key", async () => {
    process.env.HITL_CHANNEL_API_KEY = "shared-key";
    const sockets: WebSocket[] = [];
    try {
      const got = [0, 0];
      const connect = async (i: number) => {
        const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws?token=shared-key`);
        sockets.push(ws);
        ws.onmessage = (e) => {
          const frame = JSON.parse(String(e.data));
          if (frame.type !== "tool_call_request") return;
          got[i]!++;
          ws.send(JSON.stringify({ type: "tool_call_result", request_id: frame.request_id, success: true, approval: "auto" }));
        };
        await until(() => clients.size === sockets.length);
        await Bun.sleep(5);
        return ws;
      };
      const first = await connect(0);
      await connect(1);
      first.send(JSON.stringify({ type: "user_message", message: "hello" }));
      await until(() => [...clients].some((c) => c.data?.lastInteractionAt));
      await h.callTool("call_phone_tool", { name: "x" });
      await connect(1);
      await h.callTool("call_phone_tool", { name: "x" });
      expect(got).toEqual([2, 0]);
    } finally {
      delete process.env.HITL_CHANNEL_API_KEY;
      for (const ws of sockets) ws.close();
      await until(() => clients.size === 0);
    }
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
