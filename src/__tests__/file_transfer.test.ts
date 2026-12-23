import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileInboxDir } from "../file_links.js";
import * as identity from "../identity.js";
import { isSecretPath, transferLimits } from "../file_transfer.js";
import { hashToken } from "../allowlist.js";
import { clients, correlator } from "../http_bridge.js";
import { getHitlToolDefinitions } from "../mcp_tools.js";
import { FakePhone, parseResult, randomBytes, rawUpload, sameBytes, startHarness, until, type Harness } from "./fake_phone.js";

const MB = 1024 * 1024;
const defaults = { ...transferLimits };

let h: Harness;
let phone: FakePhone;

function local(name: string, bytes: Uint8Array | string): string {
  const path = join(process.env.HOME!, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}
const inboxFiles = () =>
  existsSync(fileInboxDir())
    ? readdirSync(fileInboxDir(), { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name)
    : [];
const text = (result: any): string => result.content[0].text;

beforeEach(async () => {
  h = startHarness();
  phone = await FakePhone.connect(h.port);
});
afterEach(async () => {
  Object.assign(transferLimits, defaults);
  await phone.close();
  h.stop();
});

describe("push_file with binary files", () => {
  const push = (args: Record<string, unknown>) => h.callTool("push_file", args);

  it.each([["track.mp3", 7 * MB], ["mystery.zzz", 3000]])("%s arrives byte-identical", async (name, size) => {
    const bytes = randomBytes(size);
    const result = await push({ local_path: local(name, bytes), dest: `music/${name}` });
    expect(result.isError).toBeUndefined();
    expect(parseResult(result)).toMatchObject({ success: true, dest: `music/${name}`, size_bytes: size, approval: "user_approved" });
    expect(sameBytes(phone.files.get(`music/${name}`)!, bytes)).toBe(true);
    expect(phone.calls.map((c) => c.name)).toEqual(["download_file"]);
  });

  it("text over 5 MB goes by link too", async () => {
    const body = "line of text\n".repeat(500_000);
    const result = await push({ local_path: local("big.txt", body), dest: "big.txt" });
    expect(result.isError).toBeUndefined();
    expect(Buffer.from(phone.files.get("big.txt")!).toString()).toBe(body);
  });

  it("text up to 5 MB still goes through write_file unchanged", async () => {
    const body = "\ufeffcaf\u00e9 \u{1f3b5}\r\n";
    phone.overrides.set("write_file", () => ({ success: true, output: "written" }));
    const result = await push({ local_path: local("a.txt", body), dest: "a.txt" });
    expect(result.isError).toBeUndefined();
    expect(phone.calls.map((c) => [c.name, c.arguments])).toEqual([["write_file", { filename: "a.txt", content: body }]]);
  });

  it("keeps an existing file on the phone unless overwrite is set", async () => {
    const path = local("t.mp3", randomBytes(100, 2));
    phone.files.set("t.mp3", randomBytes(50));
    const kept = await push({ local_path: path, dest: "t.mp3" });
    expect(kept.isError).toBe(true);
    expect(parseResult(kept)).toMatchObject({ success: false, error: "file_exists" });
    expect(parseResult(kept).message).toContain("overwrite");
    expect(phone.files.get("t.mp3")!.length).toBe(50);

    expect((await push({ local_path: path, dest: "t.mp3", overwrite: true })).isError).toBeUndefined();
    expect(phone.files.get("t.mp3")!.length).toBe(100);
  });

  it("refuses a file over 50 MB before anything appears on the phone", async () => {
    const path = local("huge.mp4", "");
    truncateSync(path, 50 * MB + 1);
    const result = await push({ local_path: path, dest: "huge.mp4" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("50 MB");
    expect(phone.calls).toEqual([]);
  });

  it("refuses binary skill files instead of corrupting them", async () => {
    const result = await push({ local_path: local("logo.png", randomBytes(100)), dest: "skills/a/logo.png" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("text");
    expect(phone.calls).toEqual([]);
  });

  it.each(["./skills/a/logo.png", "SKILLS/a/logo.png", "foo/../skills/a/logo.png", "\\skills\\a\\logo.png"])(
    "applies the skill limits to %s too", async (dest) => {
      const binary = await push({ local_path: local("logo.png", randomBytes(100)), dest });
      expect(binary.isError).toBe(true);
      const big = await push({ local_path: local("big.md", "x".repeat(5 * MB + 1)), dest });
      expect(text(big)).toContain("exceeds limit of 5 MB");
      expect(phone.calls).toEqual([]);
    });

  it.skipIf(process.platform === "win32")("does not trust an inbox that is a link to a key folder", async () => {
    local(".ssh/config", randomBytes(100));
    mkdirSync(dirname(fileInboxDir()), { recursive: true });
    symlinkSync(join(process.env.HOME!, ".ssh"), fileInboxDir());
    const result = await push({ local_path: join(fileInboxDir(), "config"), dest: "x" });
    expect(text(result)).toContain("keys or secrets");
    expect(phone.calls).toEqual([]);
  });

  it.each([
    ".ssh/config", ".aws/credentials", ".gnupg/x.gpg", ".config/gcloud/x.db", ".hitl/channels/allowlist.json",
    "Library/Keychains/login.keychain-db", "project/.env", "project/.env.local", "app/upload.p8", ".claude/.credentials.json",
  ])("refuses %s before anything appears on the phone", async (name) => {
    for (const body of ["text", randomBytes(100)]) {
      const result = await push({ local_path: local(name, body), dest: "x" });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("keys or secrets");
    }
    expect(phone.calls).toEqual([]);
  });

  it("refuses a key folder reached through a link, and this channel's own state", async () => {
    local(".ssh/id_ed25519", randomBytes(100));
    symlinkSync(join(process.env.HOME!, ".ssh"), join(process.env.HOME!, "harmless"));
    const state = join(process.env.HITL_CHANNEL_HOME!, "identity.json");
    mkdirSync(dirname(state), { recursive: true });
    writeFileSync(state, "{}");
    symlinkSync(local("plain-name", "text"), join(process.env.HOME!, ".env"));
    for (const path of [join(process.env.HOME!, "harmless", "id_ed25519"), state, join(process.env.HOME!, ".env")]) {
      const result = await push({ local_path: path, dest: "x" });
      expect(text(result)).toContain("keys or secrets");
    }
    expect(phone.calls).toEqual([]);
  });

  it("a pulled file can be sent back", async () => {
    phone.files.set("a.mp4", randomBytes(1000));
    const { path } = parseResult(await h.callTool("pull_file", { path: "a.mp4" }));
    expect((await push({ local_path: path, dest: "b.mp4" })).isError).toBeUndefined();
    expect(sameBytes(phone.files.get("b.mp4")!, phone.files.get("a.mp4")!)).toBe(true);
  });

  it("is not fooled by a phone that saved only part of the file", async () => {
    phone.overrides.set("download_file", async (call) => {
      await (await fetch(call.arguments.url)).arrayBuffer();
      return { success: true, data: { size_bytes: 10 } };
    });
    const result = await push({ local_path: local("t.mp3", randomBytes(5000)), dest: "t.mp3" });
    expect(result.isError).toBe(true);
    expect(parseResult(result).error).toBe("size_mismatch");
  });

  it("two pushes at once deliver the right file to each destination", async () => {
    const [a, b] = [randomBytes(3 * MB, 1), randomBytes(3 * MB, 2)];
    const results = await Promise.all([
      push({ local_path: local("a.mp3", a), dest: "a.mp3" }),
      push({ local_path: local("b.mp3", b), dest: "b.mp3" }),
    ]);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(sameBytes(phone.files.get("a.mp3")!, a)).toBe(true);
    expect(sameBytes(phone.files.get("b.mp3")!, b)).toBe(true);
  });

  it("the link in the result and in errors is never shown", async () => {
    const ok = await push({ local_path: local("t.mp3", randomBytes(100)), dest: "t.mp3" });
    phone.overrides.set("download_file", (c) => ({ success: false, error: `ClientException, uri=${c.arguments.url}` }));
    const bad = await push({ local_path: local("u.mp3", randomBytes(100)), dest: "u.mp3" });
    for (const [i, r] of [ok, bad].entries()) {
      expect(text(r)).not.toContain(phone.calls[i]!.arguments.url.split("/").pop());
    }
  });
});

describe("pull_file", () => {
  const pull = (path: string, signal?: AbortSignal) => h.callTool("pull_file", { path }, signal);

  it("brings a 20 MB file back byte-identical and returns its path", async () => {
    const bytes = randomBytes(20 * MB);
    phone.files.set("image_studio/clip.mp4", bytes);
    const result = await pull("image_studio/clip.mp4");
    expect(result.isError).toBeUndefined();
    const out = parseResult(result);
    expect(out).toMatchObject({ success: true, size_bytes: bytes.length, approval: "user_approved" });
    expect(out.path.endsWith("/clip.mp4")).toBe(true);
    expect(sameBytes(readFileSync(out.path), bytes)).toBe(true);
    expect(out.sha256).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    expect(phone.cards.map((c) => c.arguments)).toEqual([
      { method: "PUT", url: expect.any(String), body_file: "image_studio/clip.mp4", timeout_ms: 600_000 },
    ]);
  });

  it.each(["/image_studio/a b.mp4", "agent-file:///image_studio/a%20b.mp4", "image_studio\\a b.mp4"])("accepts %s", async (path) => {
    phone.files.set("image_studio/a b.mp4", randomBytes(10));
    expect((await pull(path)).isError).toBeUndefined();
  });

  it.each(["", "../secret", "a/../../b", "linked://Folder/a.mp4", "skills/a/SKILL.md", "image_studio/"])(
    "refuses the path %j without asking the phone", async (path) => {
      expect((await pull(path)).isError).toBe(true);
      expect(phone.calls).toEqual([]);
    });

  it("checks the size first: too big, empty, missing and folders never show a card", async () => {
    phone.files.set("big.mp4", new Uint8Array(50 * MB + 1));
    phone.files.set("empty.mp4", new Uint8Array(0));
    phone.files.set("folder/x", new Uint8Array(1));
    for (const [path, code] of [
      ["big.mp4", "file_too_large"], ["empty.mp4", "file_empty"], ["none.mp4", "file_not_found"], ["folder", "not_a_file"],
    ] as const) {
      const result = await pull(path);
      expect(result.isError).toBe(true);
      expect(parseResult(result).error).toBe(code);
    }
    expect(phone.cards).toEqual([]);
  });

  it("counts as done once the whole file is here, even if the phone's reply is lost", async () => {
    transferLimits.replyGraceMs = 50;
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", async (call) => { await phone.run(call); return null; });
    const result = await pull("a.mp4");
    expect(result.isError).toBeUndefined();
    expect(existsSync(parseResult(result).path)).toBe(true);
  });

  it("does not report success when the phone says so but no file came", async () => {
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", () => ({ success: true, output: "ok" }));
    const result = await pull("a.mp4");
    expect(result.isError).toBe(true);
  });

  it("two pulls of the same name at once stay separate", async () => {
    phone.files.set("a/clip.mp4", randomBytes(2 * MB, 1));
    phone.files.set("b/clip.mp4", randomBytes(2 * MB, 2));
    const [a, b] = (await Promise.all([pull("a/clip.mp4"), pull("b/clip.mp4")])).map(parseResult);
    expect(a!.path).not.toBe(b!.path);
    expect(sameBytes(readFileSync(a!.path), phone.files.get("a/clip.mp4")!)).toBe(true);
    expect(sameBytes(readFileSync(b!.path), phone.files.get("b/clip.mp4")!)).toBe(true);
  });

  it("a file that changed size since it was listed is refused", async () => {
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", (call) => {
      phone.files.set("a.mp4", randomBytes(2000));
      return phone.run(call);
    });
    const result = await pull("a.mp4");
    expect(parseResult(result).error).toBe("file_changed");
    expect(inboxFiles()).toEqual([]);
  });

  it("the link dies with the call", async () => {
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", () => ({ success: false, error: "approval_denied", approval: "user_denied" }));
    expect(parseResult(await pull("a.mp4")).error).toBe("approval_denied");
    const { url } = phone.cards[0]!.arguments;
    expect((await fetch(url, { method: "PUT", body: Buffer.from(randomBytes(1000)) })).status).toBe(404);
    expect(inboxFiles()).toEqual([]);
  });

  it("a call the caller gives up on ends its link", async () => {
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", () => null);
    const abort = new AbortController();
    const pending = pull("a.mp4", abort.signal);
    await until(() => phone.cards.length === 1);
    abort.abort();
    expect(parseResult(await pending).error).toBe("cancelled");
    const { url } = phone.cards[0]!.arguments;
    expect((await fetch(url, { method: "PUT", body: Buffer.from(randomBytes(1000)) })).status).toBe(404);
  });

  it("a call cancelled while it is being prepared never reaches the phone", async () => {
    phone.files.set("a.mp4", randomBytes(1000));
    const real = identity.getIdentity;
    const abort = new AbortController();
    let lookups = 0;
    const spy = spyOn(identity, "getIdentity").mockImplementation(async () => {
      // 1 is for list_files, 2 for the request that shows the card.
      if (++lookups === 2) abort.abort();
      return real();
    });
    try {
      expect(parseResult(await pull("a.mp4", abort.signal)).error).toBe("cancelled");
      expect(lookups).toBe(2);
      expect(phone.cards).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  describe("plain errors", () => {
    const failing = async (reply: any) => {
      phone.files.set("a.mp4", randomBytes(1000));
      phone.overrides.set("http_request", typeof reply === "function" ? reply : () => reply);
      const result = await pull("a.mp4");
      expect(result.isError).toBe(true);
      expect(inboxFiles()).toEqual([]);
      return parseResult(result);
    };

    it("no permission", async () => {
      expect((await failing({ success: false, error: "approval_denied", approval: "user_denied" })).message).toContain("declined");
    });

    it("app too old: private addresses blocked", async () => {
      const out = await failing({ success: false, error: "ssrf_blocked" });
      expect(out.error).toBe("app_too_old");
      expect(out.message).toContain("Update the HITL app");
    });

    it("app too old: body_file unknown, so an empty upload arrives", async () => {
      const out = await failing(async (call: any) => {
        const res = await fetch(call.arguments.url, { method: "PUT" });
        return { success: false, error: `HTTP ${res.status}` };
      });
      expect(out.error).toBe("app_too_old");
    });

    it("the phone cannot reach this computer", async () => {
      const out = await failing({ success: false, error: "http_request_failed", output: "HTTP request failed: refused" });
      expect(out.error).toBe("computer_unreachable");
      expect(out.message).toContain("Tailscale");
    });

    it("cut off part-way", async () => {
      const out = await failing(async (call: any) => {
        const up = await rawUpload(call.arguments.url, 1000);
        up.socket.write(randomBytes(400));
        await Bun.sleep(100);
        up.socket.destroy();
        await Bun.sleep(50);
        return { success: false, error: "http_request_failed" };
      });
      expect(out.error).toBe("transfer_cut_off");
      expect(out.message).toContain("Nothing was kept");
    });

    it("too slow for the app's upload limit", async () => {
      const out = await failing(async (call: any) => {
        const up = await rawUpload(call.arguments.url, 1000);
        up.socket.write(randomBytes(400));
        await Bun.sleep(100);
        up.socket.destroy();
        return { success: false, error: "timeout" };
      });
      expect(out.error).toBe("too_slow");
    });

    it("nobody answered the card", async () => {
      transferLimits.callMs = 1000;
      const out = await failing(null);
      expect(out.error).toBe("no_answer");
    });

    it("time ran out while the file was still coming", async () => {
      transferLimits.callMs = 1000;
      let up: Awaited<ReturnType<typeof rawUpload>> | undefined;
      const out = await failing(async (call: any) => {
        up = await rawUpload(call.arguments.url, 1000);
        up.socket.write(randomBytes(400));
        return null;
      });
      up!.socket.destroy();
      expect(out.error).toBe("transfer_cut_off");
    });

    it("the phone was busy with another approval", async () => {
      const out = await failing({ success: false, error: "timeout_in_approval_queue", approval: "timeout" });
      expect(out.error).toBe("phone_busy");
    });

    it("no phone connected", async () => {
      await phone.close();
      const out = parseResult(await pull("a.mp4"));
      expect(out).toMatchObject({ success: false, error: "phone_offline_for_device_tool", tool: "pull_file" });
      phone = await FakePhone.connect(h.port);
    });
  });
});

describe("the time a transfer may take", () => {
  it("is 11 minutes for push_file and pull_file, and under 5 for other calls, with the phone's limit 3 seconds shorter", async () => {
    const waits = spyOn(correlator, "register");
    try {
      phone.files.set("a.mp4", randomBytes(100));
      await h.callTool("pull_file", { path: "a.mp4" });
      await h.callTool("push_file", { local_path: local("t.mp3", randomBytes(100)), dest: "t.mp3" });
      await h.callTool("call_phone_tool", { name: "list_files", arguments: {}, timeout_seconds: 900 });
      await h.callTool("call_phone_tool", { name: "list_files", arguments: {} });
      // Both what the phone is told and how long this side really waits.
      expect(phone.calls.map((c, i) => [c.name, c.timeout_seconds, waits.mock.calls[i]![1]])).toEqual([
        ["list_files", 27, 30_000],
        ["http_request", 657, 660_000],
        ["download_file", 657, 660_000],
        ["list_files", 295, 298_000],
        ["list_files", 90, 93_000],
      ]);
    } finally {
      waits.mockRestore();
    }
  });

  it("a text push keeps today's limit", async () => {
    phone.overrides.set("write_file", () => ({ success: true }));
    await h.callTool("push_file", { local_path: local("a.txt", "text"), dest: "a.txt" });
    expect(phone.calls[0]!.timeout_seconds).toBe(60);
  });
});

describe("the address in the link", () => {
  it("is each phone's own address and port, for both directions", async () => {
    const other = await FakePhone.connect(h.port, "second-phone", "192.168.1.20:9000");
    await phone.close();
    phone = await FakePhone.connect(h.port, "file-phone", "100.64.0.5:8788");
    const source = local("t.mp3", randomBytes(100));
    for (const [p, token, base] of [
      [phone, "file-phone", "http://100.64.0.5:8788/files/"],
      [other, "second-phone", "http://192.168.1.20:9000/files/"],
    ] as const) {
      p.files.set("a.mp4", randomBytes(100));
      p.overrides.set("http_request", () => ({ success: false, error: "approval_denied" }));
      p.overrides.set("download_file", () => ({ success: false, error: "approval_denied" }));
      const device = await hashToken(token);
      await h.callTool("pull_file", { path: "a.mp4", device });
      await h.callTool("push_file", { local_path: source, dest: "t.mp3", device });
      expect(p.cards.map((c) => c.name)).toEqual(["http_request", "download_file"]);
      for (const card of p.cards) expect(card.arguments.url).toStartWith(base);
    }
    await other.close();
  });

  it("is the one the phone itself connected to", async () => {
    await phone.close();
    phone = await FakePhone.connect(h.port, "file-phone", "mac.example.ts.net:8788");
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", (call) => {
      expect(call.arguments.url).toStartWith("http://mac.example.ts.net:8788/files/");
      call.arguments.url = call.arguments.url.replace("mac.example.ts.net:8788", `127.0.0.1:${h.port}`);
      return phone.run(call);
    });
    expect((await h.callTool("pull_file", { path: "a.mp4" })).isError).toBeUndefined();
  });

  it("refuses a transfer that comes from somewhere else than the phone's connection", async () => {
    await phone.close();
    phone = await FakePhone.connect(h.port, "file-phone", "mac.example.ts.net:8788");
    for (const ws of clients) ws.data!.remoteAddress = "100.64.0.9";
    phone.files.set("a.mp4", randomBytes(1000));
    phone.overrides.set("http_request", (call) => {
      call.arguments.url = call.arguments.url.replace("mac.example.ts.net:8788", `127.0.0.1:${h.port}`);
      return phone.run(call);
    });
    expect(parseResult(await h.callTool("pull_file", { path: "a.mp4" })).error).toBe("other_address");
    expect(inboxFiles()).toEqual([]);
  });

  it("is a clear error, with no card, when the phone came by loopback and there is nothing better", async () => {
    h.opts.peerUrl = null;
    phone.files.set("a.mp4", randomBytes(1000));
    for (const result of [
      await h.callTool("pull_file", { path: "a.mp4" }),
      await h.callTool("push_file", { local_path: local("t.mp3", randomBytes(10)), dest: "t.mp3" }),
    ]) {
      expect(parseResult(result).error).toBe("no_reachable_address");
    }
    expect(phone.cards).toEqual([]);
  });
});

describe("tool descriptions", () => {
  const tool = (mode: "channel" | "daemon", name: string) =>
    (getHitlToolDefinitions(mode) as any[]).find((t) => t.name === name);

  it("offers pull_file in both modes, with the warning about the 'always' choices and the reason", () => {
    for (const mode of ["channel", "daemon"] as const) {
      const { description, inputSchema } = tool(mode, "pull_file");
      expect(description).toContain("Always approve");
      expect(description).toContain("Always for this host");
      expect(description).toMatch(/because .*without asking/);
      expect(inputSchema.required).toEqual(["path"]);
    }
  });

  it("push_file no longer says text only", () => {
    expect(tool("channel", "push_file").description).not.toContain("Only text files");
    expect(tool("channel", "push_file").description).toContain("50 MB");
  });
});

describe("isSecretPath", () => {
  it.each([
    ["/Users/a/.ssh/config", true], ["/Users/a/.SSH/config", true], ["/Volumes/bak/.aws/x", true],
    ["C:\\Users\\a\\.ssh\\config", true], ["/Users/a/.docker/config.json", true], ["/Users/a/p/.env.production", true],
    ["/Users/a/.codex/auth.json", true], ["/Users/a/.config/gh/hosts.yml", true],
    ["/Users/a/p/.env.example", false], ["/Users/a/p/.docker/Dockerfile", false], ["/Users/a/ssh/notes.md", false],
    ["/Users/a/.claude/skills/x/SKILL.md", false], ["/Users/a/deck.key", false], ["/Users/a/music/env.mp3", false],
  ])("%s -> %p", (path, secret) => {
    expect(isSecretPath(path)).toBe(secret);
  });
});
