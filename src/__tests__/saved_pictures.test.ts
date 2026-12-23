// A picture in a phone's answer, such as a screenshot, is also saved as a file in the private inbox.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileInboxDir } from "../file_links.js";
import { FakePhone, parseResult, randomBytes, sameBytes, startHarness, type Harness } from "./fake_phone.js";

const picture = (bytes: Uint8Array, media_type = "image/png") => ({
  type: "image", media_type, data: Buffer.from(bytes).toString("base64"), fileName: "screen.png",
});

let h: Harness;
let phone: FakePhone;

beforeEach(async () => {
  h = startHarness();
  phone = await FakePhone.connect(h.port);
});
afterEach(async () => {
  await phone.close();
  h.stop();
});

const capture = (attachments?: unknown[], name = "capture_app_screen") => {
  phone.overrides.set(name, () => ({ success: true, output: "Captured.", data: { screen: "home" }, ...(attachments ? { attachments } : {}) }));
  return h.callTool("call_phone_tool", { name });
};

describe("a returned screenshot", () => {
  const bytes = randomBytes(50_000);

  it("is a file with the same bytes, and the picture is still in the reply", async () => {
    const result = await capture([picture(bytes)]);
    const out = parseResult(result);
    expect(out).toMatchObject({
      success: true, output: "Captured.", data: { screen: "home" }, approval: "user_approved",
      attachment_count: 1, attachment_bytes: bytes.length,
      saved_files: [{ media_type: "image/png", size_bytes: bytes.length }],
    });
    expect(out.saved_files_note).toContain("7 days");
    const { path } = out.saved_files[0];
    expect(dirname(dirname(path))).toBe(fileInboxDir());
    expect(basename(path)).toBe("capture_app_screen.png");
    expect(sameBytes(readFileSync(path), bytes)).toBe(true);
    expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: picture(bytes).data });
  });

  it.skipIf(process.platform === "win32")("can be read by the user only", async () => {
    const { path } = parseResult(await capture([picture(bytes)])).saved_files[0];
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect([mode(fileInboxDir()), mode(dirname(path)), mode(path)]).toEqual([0o700, 0o700, 0o600]);
  });

  it("never replaces an earlier one, and several in one answer are all saved", async () => {
    const first = parseResult(await capture([picture(bytes)])).saved_files;
    const next = parseResult(await capture([picture(randomBytes(10, 2)), picture(randomBytes(20, 3), "image/jpeg")])).saved_files;
    expect(new Set([...first, ...next].map((f: any) => f.path)).size).toBe(3);
    expect(next.map((f: any) => basename(f.path))).toEqual(["capture_app_screen.png", "capture_app_screen.jpg"]);
    expect(sameBytes(readFileSync(first[0].path), bytes)).toBe(true);
  });

  it("clears out what is older than 7 days", async () => {
    const old = join(fileInboxDir(), "pull-old");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "capture_app_screen.png"), "x");
    const t = Date.now() / 1000 - 8 * 24 * 3600;
    utimesSync(old, t, t);
    await capture([picture(bytes)]);
    expect(readdirSync(fileInboxDir())).not.toContain("pull-old");
  });

  it("stays inside the inbox whatever the names say", async () => {
    const { path } = parseResult(await capture([{ ...picture(bytes, "image/../../x"), fileName: "../../x" }], "../../evil")).saved_files[0];
    expect(dirname(dirname(path))).toBe(fileInboxDir());
  });

  it.skipIf(process.platform === "win32")("still arrives when it cannot be saved", async () => {
    const elsewhere = join(process.env.HOME!, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(dirname(fileInboxDir()), { recursive: true });
    symlinkSync(elsewhere, fileInboxDir());
    const result = await capture([picture(bytes)]);
    expect(result.isError).toBeUndefined();
    expect(parseResult(result)).toMatchObject({ success: true, saved_files: [] });
    expect(parseResult(result).saved_files_note).toContain("still in this reply");
    expect(result.content[1].data).toBe(picture(bytes).data);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

it("an answer without a picture is as before", async () => {
  for (const attachments of [undefined, [], [{ type: "file", media_type: "text/plain", data: "eA==" }]]) {
    const result = await capture(attachments);
    expect(result.content.length).toBe(1);
    expect(Object.keys(parseResult(result))).toEqual(["success", "output", "data", "approval", "attachment_count", "attachment_bytes"]);
  }
});
