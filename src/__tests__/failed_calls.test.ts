// What an agent is told when a call to a phone fails: which phone it went to, why, and what to do next.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashToken } from "../allowlist.js";
import { transferLimits } from "../file_transfer.js";
import { FakePhone, parseResult, startHarness, until, type Harness } from "./fake_phone.js";

const defaults = { ...transferLimits };
const id = hashToken("file-phone");
const text = (result: any): string => result.content[0].text;

let h: Harness;
let phone: FakePhone;

beforeEach(async () => {
  h = startHarness();
  phone = await FakePhone.connect(h.port);
});
afterEach(async () => {
  Object.assign(transferLimits, defaults);
  await phone.close();
  h.stop();
});

const capture = (extra: Record<string, unknown> = {}) =>
  h.callTool("call_phone_tool", { name: "capture_app_screen", arguments: {}, timeout_seconds: 1, ...extra });

describe("a phone that answers when its own time is up", () => {
  it.each([
    ["timeout_in_approval_queue", "earlier card"],
    ["execution_timeout", "nobody answered the card"],
  ])("%s reaches the agent, in plain words", async (error, words) => {
    phone.overrides.set("capture_app_screen", async (call) => {
      // The app's timer ends at its limit; the answer still has to travel.
      await Bun.sleep(call.timeout_seconds * 1000 + 150);
      return { success: false, error, approval: "timeout" };
    });
    const result = await capture();
    expect(result.isError).toBe(true);
    const out = parseResult(result);
    expect(out).toMatchObject({ success: false, data: null, error, approval: "timeout", phone: { device_id: id } });
    expect(out.message).toContain("The phone answered: time ran out after 1 second");
    expect(out.message).toContain(words);
  });

  it("an app that explains itself is passed on, not talked over", async () => {
    phone.overrides.set("capture_app_screen", () => ({
      success: false,
      error: "execution_timeout",
      approval: "timeout",
      output: "The card was on screen and nobody answered it.",
      data: { stage: "card_on_screen" },
    }));
    const out = parseResult(await capture());
    expect(out.output).toBe("The card was on screen and nobody answered it.");
    expect(out.data).toEqual({ stage: "card_on_screen" });
    expect(out.message).toBeUndefined();
  });
});

describe("a phone that never answers", () => {
  beforeEach(() => {
    transferLimits.replyGraceMs = 50;
    for (const name of ["capture_app_screen", "write_file", "list_phone_agents", "list_files"]) {
      phone.overrides.set(name, () => null);
    }
  });

  it("is named, with when it was last heard from", async () => {
    const result = await capture();
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(new RegExp(`^call_phone_tool got no answer, so its outcome is unknown: timeout after \\d+ms on device ${id} \\(request_id=[^)]+\\)`));
    expect(text(result)).toMatch(/The phone never answered\. It was last heard from \d seconds? ago and is still connected\./);
  });

  it("and has disconnected", async () => {
    const pending = capture();
    await until(() => phone.calls.length === 1);
    await phone.close();
    const result = await pending;
    expect(text(result)).toMatch(/never answered and has disconnected\. It was last heard from \d seconds? ago/);
    expect(text(result)).toContain("list_devices");
    phone = await FakePhone.connect(h.port);
  });

  it("and lost its connection for a moment", async () => {
    const pending = capture();
    await until(() => phone.calls.length === 1);
    await phone.close();
    phone = await FakePhone.connect(h.port);
    expect(text(await pending)).toContain("has connected again");
  });

  it.each(["stays connected", "goes away", "comes back"])("is not said to have failed when it %s, since a clip may still be rendering", async (what) => {
    phone.overrides.set("image_animate", () => null);
    const pending = h.callTool("call_phone_tool", { name: "image_animate", timeout_seconds: 1 });
    await until(() => phone.calls.length === 1);
    if (what !== "stays connected") await phone.close();
    if (what === "comes back") phone = await FakePhone.connect(h.port);
    const said = text(await pending);
    if (what === "goes away") phone = await FakePhone.connect(h.port);
    expect(said).not.toContain("failed");
    expect(said).toContain("outcome is unknown");
    expect(said).toContain("rendering a clip, may still be running on the phone");
    expect(said).toContain("list_files");
    expect(said).toContain("a listed file may still be unfinished");
    // Checking comes before any advice to repeat the call.
    const again = said.search(/try again/i);
    expect(said.indexOf("check before you repeat")).toBeGreaterThan(0);
    if (again >= 0) expect(again).toBeGreaterThan(said.indexOf("check before you repeat"));
  });

  it("an answer that arrives after a reconnect, in time, still counts", async () => {
    transferLimits.replyGraceMs = 3000;
    phone.overrides.set("image_animate", () => null);
    const pending = h.callTool("call_phone_tool", { name: "image_animate", timeout_seconds: 1 });
    await until(() => phone.calls.length === 1);
    const { request_id } = phone.calls[0]!;
    await phone.close();
    phone = await FakePhone.connect(h.port);
    phone.send({ type: "tool_call_result", request_id, success: true, approval: "user_approved", output: "Handle: run-1." });
    expect(parseResult(await pending)).toMatchObject({ success: true, output: "Handle: run-1." });
  });

  it("says the same for the other tools that call the phone", async () => {
    transferLimits.listMs = 200;
    const agents = await h.callTool("list_phone_agents", { timeout_seconds: 1 });
    expect(text(agents)).toContain("list_phone_agents got no answer, so its outcome is unknown: timeout after");
    expect(text(agents)).toContain("still connected");
    const { correlator } = await import("../http_bridge.js");
    const tools = h.callTool("list_phone_tools", {});
    await until(() => correlator.size === 1);
    correlator.rejectAll(new Error("timeout after 33000ms")); // Its own limit is 30 seconds.
    expect(text(await tools)).toContain("list_phone_tools got no answer, so its outcome is unknown: timeout after");
    const pull = parseResult(await h.callTool("pull_file", { path: "a.mp4" }));
    expect(pull).toMatchObject({ success: false, error: "phone_unreachable", phone: { device_id: id } });
    expect(pull.message).toContain("still connected");
  });
});

describe("a call that failed for another reason", () => {
  it("keeps the phone's own explanation, which used to be dropped", async () => {
    phone.overrides.set("capture_app_screen", () => ({
      success: false, error: "screen_not_allowed", output: "This screen cannot be captured.", approval: "auto",
    }));
    expect(parseResult(await capture())).toEqual({
      success: false,
      data: null,
      error: "screen_not_allowed",
      approval: "auto",
      output: "This screen cannot be captured.",
      phone: expect.objectContaining({ device_id: id }),
    });
  });

  it("a declined card says so, for a text push too", async () => {
    const declined = () => ({ success: false, error: "approval_denied", approval: "user_denied" });
    phone.overrides.set("capture_app_screen", declined);
    phone.overrides.set("write_file", declined);
    const path = join(process.env.HOME!, "note.txt");
    writeFileSync(path, "note");
    for (const result of [await capture(), await h.callTool("push_file", { local_path: path, dest: "note.txt" })]) {
      expect(parseResult(result)).toMatchObject({ error: "approval_denied", approval: "user_denied", phone: { device_id: id } });
      expect(parseResult(result).message).toContain("declined");
    }
  });

  it("a phone that is not connected points to list_devices", async () => {
    const result = await capture({ device: "nobody" });
    expect(text(result)).toContain("call_phone_tool failed: device 'nobody' not found or not connected");
    expect(text(result)).toContain("list_devices");
  });
});

it("a call that works is answered as before", async () => {
  phone.overrides.set("capture_app_screen", () => ({ success: true, output: "ok", approval: "auto" }));
  expect(parseResult(await capture())).toEqual({
    success: true, output: "ok", data: null, approval: "auto", attachment_count: 0, attachment_bytes: 0,
  });
});
