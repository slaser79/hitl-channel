import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { resolveSpawnTarget, type AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { processAttachments } from "../http_bridge.js";
import { attachmentRoots, isPathAllowed } from "../mcp_tools.js";

class FakePeerTransport implements AcpTransport {
  readonly pid = 88999;
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<
    (code: number | null, signal: NodeJS.Signals | null) => void
  > = [];
  closed = false;

  constructor(
    private readonly onOutbound: (
      msg: Record<string, unknown>,
      peer: FakePeerTransport,
    ) => void,
  ) {}

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    queueMicrotask(() => this.onOutbound(parsed, this));
  }

  onLine(cb: (line: string) => void): void {
    this.lineCbs.push(cb);
  }

  onClose(
    cb: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void {
    this.closeCbs.push(cb);
  }

  emit(obj: Record<string, unknown>): void {
    const line = JSON.stringify(obj);
    for (const cb of this.lineCbs) cb(line);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const cb of this.closeCbs) cb(0, null);
  }
}

describe("Windows compatibility fixes", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("resolveSpawnTarget wraps .cmd and .bat commands with cmd.exe /d /c on win32", () => {
    expect(
      resolveSpawnTarget(
        "C:\\Program Files\\nodejs\\npx.cmd",
        ["-y", "@agentclientprotocol/codex-acp"],
        undefined,
        "win32",
        () => null,
      ),
    ).toEqual({
      spawnCmd: "cmd.exe",
      spawnArgs: [
        "/d",
        "/c",
        "C:\\Program Files\\nodejs\\npx.cmd",
        "-y",
        "@agentclientprotocol/codex-acp",
      ],
    });

    expect(
      resolveSpawnTarget(
        "npx",
        ["--version"],
        undefined,
        "win32",
        () => "C:\\Program Files\\nodejs\\npx.cmd",
      ),
    ).toEqual({
      spawnCmd: "cmd.exe",
      spawnArgs: ["/d", "/c", "C:\\Program Files\\nodejs\\npx.cmd", "--version"],
    });

    expect(
      resolveSpawnTarget(
        "script.BAT",
        ["arg1"],
        undefined,
        "win32",
        () => null,
      ),
    ).toEqual({
      spawnCmd: "cmd.exe",
      spawnArgs: ["/d", "/c", "script.BAT", "arg1"],
    });
  });

  it("resolveSpawnTarget passes .exe, unresolved commands, and POSIX targets through directly", () => {
    expect(
      resolveSpawnTarget(
        "agy",
        ["acp"],
        undefined,
        "win32",
        () => "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links\\agy.exe",
      ),
    ).toEqual({ spawnCmd: "agy", spawnArgs: ["acp"] });

    expect(
      resolveSpawnTarget(
        "missing-binary",
        ["--flag"],
        undefined,
        "win32",
        () => null,
      ),
    ).toEqual({ spawnCmd: "missing-binary", spawnArgs: ["--flag"] });

    expect(
      resolveSpawnTarget(
        "npx.cmd",
        ["--version"],
        undefined,
        "linux",
        () => "/usr/local/bin/npx.cmd",
      ),
    ).toEqual({ spawnCmd: "npx.cmd", spawnArgs: ["--version"] });
  });

  it("isPathAllowed enforces separator boundaries and attachmentRoots splits on path.delimiter", () => {
    const root = resolve(process.env.HOME || homedir(), "allowed-dir");
    const child = join(root, "sub", "file.txt");
    const sibling = `${root}-evil${sep}file.txt`;

    expect(isPathAllowed(root, [root])).toBe(true);
    expect(isPathAllowed(child, [root])).toBe(true);
    expect(isPathAllowed(sibling, [root])).toBe(false);

    if (process.platform === "win32") {
      expect(isPathAllowed(child.toLowerCase(), [root.toUpperCase()])).toBe(true);
    }

    const prevRoots = process.env.HITL_CHANNEL_ATTACHMENT_ROOTS;
    cleanups.push(() => {
      if (prevRoots !== undefined) {
        process.env.HITL_CHANNEL_ATTACHMENT_ROOTS = prevRoots;
      } else {
        delete process.env.HITL_CHANNEL_ATTACHMENT_ROOTS;
      }
    });

    const dirA = join(process.env.HOME!, "root-a");
    const dirB = join(process.env.HOME!, "root-b");
    process.env.HITL_CHANNEL_ATTACHMENT_ROOTS = `${dirA}${delimiter}${dirB}`;
    const roots = attachmentRoots();
    expect(roots).toContain(resolve(dirA));
    expect(roots).toContain(resolve(dirB));
  });

  it("processAttachments falls back to homedir() when HOME is unset", async () => {
    const prevHome = process.env.HOME;
    cleanups.push(() => {
      if (prevHome !== undefined) {
        process.env.HOME = prevHome;
      } else {
        delete process.env.HOME;
      }
    });

    delete process.env.HOME;
    const expectedInbox = join(
      homedir(),
      ".claude",
      "channels",
      "hitl-channel",
      "inbox",
    );
    const body = "windows home fallback";
    const fileName = `win-home-fallback-${Date.now()}.txt`;
    const result = await processAttachments("hi", [
      {
        type: "file",
        media_type: "text/plain",
        data: Buffer.from(body, "utf8").toString("base64"),
        fileName,
      },
    ]);

    const expectedPath = join(expectedInbox, fileName);
    cleanups.push(() => {
      rmSync(expectedPath, { force: true });
    });

    expect(result).toContain(`[File: ${expectedPath}]`);
    expect(await readFile(expectedPath, "utf8")).toBe(body);
  });

  it("/new recognizes Windows-style drive and UNC paths as cwd rather than harness name", async () => {
    const root = mkdtempSync(join(process.env.HOME!, "hitl-win-new-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const replies: string[] = [];
    const requestedCwds: string[] = [];
    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: root,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok",
      instanceId: "inst-win-compat",
      agyConversationsDir: null,
      transportFactory: () =>
        new FakePeerTransport((msg, peer) => {
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { mcpCapabilities: { http: true } },
              },
            });
          } else if (msg.method === "session/new") {
            const params = msg.params as { cwd: string };
            requestedCwds.push(params.cwd);
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "sess-win" },
            });
          }
        }),
      broadcastReplyFn: (text) => {
        replies.push(text);
        return `r-${replies.length}`;
      },
    });
    cleanups.push(() => manager.shutdown());

    const handlers = manager.getInboundHandlers();
    // Should be treated as a directory path (producing "Directory does not exist"), NOT "Unsupported harness"
    await handlers.onInbound({
      text: "/new Z:\\nonexistent-win-dir-99999",
      meta: {},
    });
    expect(replies.some((r) => r.includes("Unsupported harness"))).toBe(false);
    expect(
      replies.some((r) => r.includes("Directory does not exist")),
    ).toBe(true);

    // And on Windows, a real drive path succeeds in /new
    if (process.platform === "win32") {
      await handlers.onInbound({ text: `/new ${root}`, meta: {} });
      expect(requestedCwds).toEqual([root]);
      expect(manager.getStateSnapshot().activeSessionId).toBe("sess-win");
    }
  });
});
