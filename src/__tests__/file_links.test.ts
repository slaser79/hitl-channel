import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  cleanReceivedFileName,
  fileInboxDir,
  openReceiveLink,
  openSendLink,
  tidyFileInbox,
} from "../file_links.js";
import { randomBytes, rawDownload, rawUpload, sameBytes, startHarness, until, type Harness } from "./fake_phone.js";

const MB = 1024 * 1024;

function filesUnder(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name)
    : [];
}

describe("one-time file links", () => {
  let h: Harness;
  const url = (link: { urlPath: string }) => `http://127.0.0.1:${h.port}${link.urlPath}`;
  const put = (target: string, body: Uint8Array) => fetch(target, { method: "PUT", body: Buffer.from(body) });
  const sendable = async (bytes: Uint8Array) => {
    const path = join(process.env.HOME!, "send.bin");
    writeFileSync(path, bytes);
    return openSendLink({ path, size: bytes.length });
  };

  beforeEach(() => { h = startHarness(); });
  afterEach(() => h?.stop());

  it("two uploads at once: the second is refused and the first arrives unmixed", async () => {
    const one = randomBytes(2 * MB, 1);
    const link = openReceiveLink({ name: "race.mp4", size: one.length });
    const first = await rawUpload(url(link), one.length);
    first.socket.write(one.subarray(0, MB));
    await until(() => link.started);

    expect((await put(url(link), randomBytes(2 * MB, 2))).status).toBe(409);

    first.socket.write(one.subarray(MB));
    await until(() => link.received !== undefined);
    expect(sameBytes(readFileSync(link.received!.path), one)).toBe(true);
    await until(() => first.response().includes("200 OK"));
    first.socket.destroy();
    await link.close();
  });

  it("two uploads started in the same instant: exactly one is accepted and saved", async () => {
    const bodies = [randomBytes(3 * MB, 1), randomBytes(3 * MB, 2)];
    const link = openReceiveLink({ name: "race.mp4", size: 3 * MB });
    const statuses = await Promise.all(bodies.map(async (b) => (await put(url(link), b)).status));
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    const saved = readFileSync(link.received!.path);
    expect(sameBytes(saved, bodies[statuses.indexOf(200)]!)).toBe(true);
    expect(filesUnder(fileInboxDir())).toEqual(["race.mp4"]);
    await link.close();
  });

  it("an upload cut halfway leaves nothing, and a retry on the same link succeeds", async () => {
    const bytes = randomBytes(4 * MB);
    const link = openReceiveLink({ name: "cut.mp4", size: bytes.length });
    const cut = await rawUpload(url(link), bytes.length);
    cut.socket.write(bytes.subarray(0, 2 * MB));
    await until(() => link.started);
    await Bun.sleep(100);
    cut.socket.destroy();
    await until(() => !link.busy);
    expect(link.received).toBeUndefined();
    expect(filesUnder(fileInboxDir())).toEqual([]);

    expect((await put(url(link), bytes)).status).toBe(200);
    expect(sameBytes(readFileSync(link.received!.path), bytes)).toBe(true);
    await link.close();
  });

  it("an upload link is dead after one finished upload", async () => {
    const link = openReceiveLink({ name: "a.bin", size: 10 });
    expect((await put(url(link), randomBytes(10))).status).toBe(200);
    expect((await put(url(link), randomBytes(10, 2))).status).toBe(404);
    await link.close();
  });

  it("a download link is dead after one complete download", async () => {
    const bytes = randomBytes(3 * MB);
    const link = await sendable(bytes);
    const res = await fetch(url(link));
    expect(sameBytes(new Uint8Array(await res.arrayBuffer()), bytes)).toBe(true);
    expect((await fetch(url(link))).status).toBe(409);
    await link.close();
  });

  it("a second download during the first is refused; a cut one can be retried", async () => {
    const bytes = randomBytes(30 * MB);
    const link = await sendable(bytes);
    const first = await rawDownload(url(link));
    first.socket.pause();
    await until(() => link.started);
    expect((await fetch(url(link))).status).toBe(409);
    first.socket.destroy();
    await until(() => !link.busy);

    const res = await fetch(url(link));
    expect(sameBytes(new Uint8Array(await res.arrayBuffer()), bytes)).toBe(true);
    await link.close();
  });

  it("refuses the wrong direction, a made-up link and a closed link", async () => {
    const receive = openReceiveLink({ name: "a.bin", size: 10 });
    const send = await sendable(randomBytes(10));
    expect((await fetch(url(receive))).status).toBe(405);
    expect((await put(url(send), randomBytes(10))).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${h.port}/files/${"A".repeat(43)}`)).status).toBe(404);
    await receive.close();
    await send.close();
    expect((await put(url(receive), randomBytes(10))).status).toBe(404);
    expect((await fetch(url(send))).status).toBe(404);
  });

  it("rejects an empty upload and one whose size differs from what the phone listed", async () => {
    const link = openReceiveLink({ name: "a.bin", size: 10 });
    expect((await fetch(url(link), { method: "PUT" })).status).toBe(400);
    expect(link.problem).toBe("empty_upload");
    expect((await put(url(link), randomBytes(11))).status).toBe(409);
    expect(link.problem).toBe("size_mismatch");
    expect(link.received).toBeUndefined();
    expect(filesUnder(fileInboxDir())).toEqual([]);
    await link.close();
  });

  it("accepts an upload that gives no size up front, but only if it is complete", async () => {
    const bytes = randomBytes(1000);
    const chunked = (body: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(body.subarray(0, 400));
          await Bun.sleep(20);
          c.enqueue(body.subarray(400));
          c.close();
        },
      });
    const link = openReceiveLink({ name: "a.bin", size: 1000 });
    expect((await fetch(url(link), { method: "PUT", body: chunked(bytes.subarray(0, 900)) })).status).toBe(400);
    expect(filesUnder(fileInboxDir())).toEqual([]);
    expect((await fetch(url(link), { method: "PUT", body: chunked(bytes) })).status).toBe(200);
    expect(sameBytes(readFileSync(link.received!.path), bytes)).toBe(true);
    await link.close();
  });

  it("closing a link stops an upload in progress and leaves nothing", async () => {
    const link = openReceiveLink({ name: "a.bin", size: 2 * MB });
    const up = await rawUpload(url(link), 2 * MB);
    up.socket.write(randomBytes(MB));
    await until(() => link.started);
    await link.close();
    expect(link.received).toBeUndefined();
    expect(filesUnder(fileInboxDir())).toEqual([]);
    // Bun 1.2.19 hangs if a client socket is destroyed with writes pending.
    await until(() => up.response() !== "");
    up.socket.destroy();
  });

  it("tells the phone the length, so a cut download can never look complete", async () => {
    const link = await sendable(randomBytes(MB));
    const down = await rawDownload(url(link));
    await until(() => down.body().length === MB);
    expect(down.head().toLowerCase()).toContain(`content-length: ${MB}`);
    down.socket.destroy();
    await link.close();
  });

  it.each([["shorter", 40], ["longer", 160]])("a file that became %s is not sent", async (_, size) => {
    const path = join(process.env.HOME!, "changes.bin");
    writeFileSync(path, randomBytes(100));
    const link = await openSendLink({ path, size: 100 });
    writeFileSync(path, randomBytes(size));
    expect((await fetch(url(link))).status).toBe(500);
    await link.close();
  });

  it.skipIf(process.platform === "win32")("does not open a checked path that was since replaced by a link", async () => {
    const home = process.env.HOME!;
    mkdirSync(join(home, "secret"));
    writeFileSync(join(home, "secret", "key"), randomBytes(100));
    symlinkSync(join(home, "secret", "key"), join(home, "replaced-file"));
    symlinkSync(join(home, "secret"), join(home, "replaced-folder"));
    for (const path of [join(home, "replaced-file"), join(home, "replaced-folder", "key")]) {
      await expect(openSendLink({ path, size: 100 })).rejects.toThrow("replaced");
    }
  });

  it("only the phone's own network address may use the link", async () => {
    const link = openReceiveLink({ name: "a.bin", size: 10, allowsAddress: (a) => a === "100.64.0.9" });
    expect((await put(url(link), randomBytes(10))).status).toBe(404);
    expect(link.problem).toBe("other_address");
    expect(link.received).toBeUndefined();
    await link.close();
  });

  it("survives a 25 s pause in both directions", async () => {
    const bytes = randomBytes(30 * MB);
    const receive = openReceiveLink({ name: "slow.mp4", size: 2 * MB });
    const up = await rawUpload(url(receive), 2 * MB);
    up.socket.write(bytes.subarray(0, MB));
    const send = await sendable(bytes);
    const down = await rawDownload(url(send));
    down.socket.pause();
    await Bun.sleep(25_000);
    up.socket.write(bytes.subarray(MB, 2 * MB));
    down.socket.resume();
    await until(() => receive.received !== undefined, 10_000);
    await until(() => down.body().length === bytes.length, 20_000);
    expect(sameBytes(readFileSync(receive.received!.path), bytes.subarray(0, 2 * MB))).toBe(true);
    expect(sameBytes(down.body(), bytes)).toBe(true);
    up.socket.destroy();
    down.socket.destroy();
    await receive.close();
    await send.close();
  }, 60_000);

  it("never writes a link to the log", async () => {
    const log = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const link = openReceiveLink({ name: "a.bin", size: 10 });
      await fetch(url(link), { method: "PUT" });
      await put(url(link), randomBytes(10));
      await link.close();
      const id = link.urlPath.split("/").pop()!;
      expect(id.length).toBeGreaterThanOrEqual(43);
      expect(log.mock.calls.map((c) => String(c[0])).join("")).not.toContain(id);
    } finally {
      log.mockRestore();
    }
  });
});

describe("received file names", () => {
  it.each([
    ["../../escaped.mp4", "escaped.mp4"],
    ["C:\\Users\\me\\clip.mp4", "clip.mp4"],
    ["..\\..\\clip.mp4", "clip.mp4"],
    ["", "file"],
    ["..", "file"],
    ["/", "file"],
    [".part", "part"],
    ["a\nb\u0000.mp4", "a_b.mp4"],
    ["notes.txt:hidden", "notes.txt_hidden"],
    ["Mon clip été.mp4", "Mon clip été.mp4"],
  ])("%j becomes %j", (raw, expected) => {
    expect(cleanReceivedFileName(raw)).toBe(expected);
  });

  it("shortens a very long name and keeps its extension", () => {
    const name = cleanReceivedFileName(`${"é".repeat(400)}.mp4`);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
    expect(name.endsWith(".mp4")).toBe(true);
    expect(name).not.toContain("\ufffd");
  });

  it("an unsafe name is saved inside the inbox", async () => {
    const h = startHarness();
    try {
      const link = openReceiveLink({ name: "../../escaped.mp4", size: 10 });
      await fetch(`http://127.0.0.1:${h.port}${link.urlPath}`, { method: "PUT", body: Buffer.from(randomBytes(10)) });
      const { path } = link.received!;
      expect(dirname(dirname(path))).toBe(fileInboxDir());
      expect(path.endsWith("/escaped.mp4")).toBe(true);
      expect(existsSync(join(process.env.HITL_CHANNEL_HOME!, "escaped.mp4"))).toBe(false);
      await link.close();
    } finally {
      h.stop();
    }
  });
});

describe("the file inbox", () => {
  let h: Harness;
  beforeEach(() => { h = startHarness(); });
  afterEach(() => h?.stop());
  const receive = async () => {
    const link = openReceiveLink({ name: "a.bin", size: 10 });
    const res = await fetch(`http://127.0.0.1:${h.port}${link.urlPath}`, { method: "PUT", body: Buffer.from(randomBytes(10)) });
    await link.close();
    return { status: res.status, path: link.received?.path };
  };

  it.skipIf(process.platform === "win32")("is readable by the user only, even if it was open before", async () => {
    mkdirSync(fileInboxDir(), { recursive: true });
    chmodSync(fileInboxDir(), 0o755);
    const { path } = await receive();
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(fileInboxDir())).toBe(0o700);
    expect(mode(dirname(path!))).toBe(0o700);
    expect(mode(path!)).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("is not followed when it is a link to another folder", async () => {
    const elsewhere = join(process.env.HOME!, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(dirname(fileInboxDir()), { recursive: true });
    symlinkSync(elsewhere, fileInboxDir());
    const { status, path } = await receive();
    expect(status).toBe(500);
    expect(path).toBeUndefined();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("drops transfers after 7 days and abandoned partial ones after an hour, and nothing else", async () => {
    const inbox = fileInboxDir();
    const make = (name: string, file: string, ageHours: number) => {
      mkdirSync(join(inbox, name), { recursive: true });
      writeFileSync(join(inbox, name, file), "x");
      const t = Date.now() / 1000 - ageHours * 3600;
      utimesSync(join(inbox, name), t, t);
    };
    make("pull-old", "clip.mp4", 24 * 8);
    make("pull-recent", "clip.mp4", 24 * 6);
    make("pull-crashed", ".part", 2);
    make("pull-running", ".part", 0);
    make("mine", "keep.txt", 24 * 30);
    await tidyFileInbox();
    expect(readdirSync(inbox).sort()).toEqual(["mine", "pull-recent", "pull-running"]);
  });
});
