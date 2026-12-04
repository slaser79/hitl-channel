import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AcpTransport } from "../acp_client.js";
import { addToAllowlist, hashToken, removeFromAllowlist } from "../allowlist.js";
import { getAuditDir, type BufferDrainAuditLine } from "../audit.js";
import { startDaemon } from "../daemon.js";
import {
  broadcastReply,
  clients,
  correlator,
  drainBufferToClient,
  drainBufferToClientSync,
  replyBuffer,
  startHttpBridge,
} from "../http_bridge.js";
import {
  REPLY_BUFFER_DEFAULT_MAX_TOTAL_BYTES,
  ReplyBuffer,
} from "../reply_buffer.js";
import type { HitlAttachment, HitlWebSocket, ReplyPayload } from "../types.js";

class FakeAcpTransport implements AcpTransport {
  readonly pid = 77777;
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  closed = false;

  send(line: string): void {
    const msg = JSON.parse(line) as Record<string, unknown>;
    queueMicrotask(() => {
      if (msg.method === "initialize") {
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: {} },
        });
      } else if (msg.method === "session/new") {
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "sess-71" },
        });
      } else if (msg.method === "session/prompt") {
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }
    });
  }

  onLine(cb: (line: string) => void): void {
    this.lineCbs.push(cb);
  }

  onClose(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void {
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

function makeReply(
  text: string,
  id: string,
  opts?: { agentId?: string; messageId?: string; attachments?: HitlAttachment[] },
): ReplyPayload {
  return {
    type: "reply",
    text,
    content: text,
    id,
    ts: "2026-12-04T06:00:00.000Z",
    ...(opts?.agentId ? { agent_id: opts.agentId } : {}),
    ...(opts?.messageId ? { message_id: opts.messageId } : {}),
    ...(opts?.attachments ? { attachments: opts.attachments } : {}),
  };
}

function makeMockDeviceWs(tokenHash: string): HitlWebSocket & { sent: string[]; frames: ReplyPayload[] } {
  const sent: string[] = [];
  const frames: ReplyPayload[] = [];
  return {
    readyState: 1,
    data: { tokenHash },
    send(data: string) {
      sent.push(data);
      frames.push(JSON.parse(data) as ReplyPayload);
      return data.length;
    },
    sent,
    frames,
  };
}

async function openRealWs(
  port: number,
  query: string,
): Promise<{
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
}> {
  const frames: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
    ws.onmessage = (ev) => {
      frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
  });
  return { ws, frames };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Issue #71: Per-device ACK tracking & durable JSONL ReplyBuffer", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  let prevEnv: {
    HITL_CHANNEL_IDENTITY_FILE?: string;
    HITL_INSTANCE_ID?: string;
    HITL_CHANNEL_API_KEY?: string;
  };

  beforeEach(() => {
    prevEnv = {
      HITL_CHANNEL_IDENTITY_FILE: process.env.HITL_CHANNEL_IDENTITY_FILE,
      HITL_INSTANCE_ID: process.env.HITL_INSTANCE_ID,
      HITL_CHANNEL_API_KEY: process.env.HITL_CHANNEL_API_KEY,
    };
    delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    delete process.env.HITL_INSTANCE_ID;
    clients.clear();
    replyBuffer.resetInMemory();
    correlator.rejectAll(new Error("test cleanup"));
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    clients.clear();
    replyBuffer.resetInMemory();
    correlator.rejectAll(new Error("test cleanup"));
    if (prevEnv.HITL_CHANNEL_IDENTITY_FILE !== undefined) {
      process.env.HITL_CHANNEL_IDENTITY_FILE = prevEnv.HITL_CHANNEL_IDENTITY_FILE;
    } else {
      delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    }
    if (prevEnv.HITL_INSTANCE_ID !== undefined) {
      process.env.HITL_INSTANCE_ID = prevEnv.HITL_INSTANCE_ID;
    } else {
      delete process.env.HITL_INSTANCE_ID;
    }
    if (prevEnv.HITL_CHANNEL_API_KEY !== undefined) {
      process.env.HITL_CHANNEL_API_KEY = prevEnv.HITL_CHANNEL_API_KEY;
    } else {
      delete process.env.HITL_CHANNEL_API_KEY;
    }
  });

  it("AV1 (unit): shared payload copy retains entries until every registered device ACKs and avoids duplicates", () => {
    let now = 1_000_000;
    const buf = new ReplyBuffer({ now: () => now });
    buf.touchDevice("devA");
    buf.touchDevice("devB");

    const attachment: HitlAttachment = {
      type: "image",
      media_type: "image/png",
      data: Buffer.from("fake-png-bytes").toString("base64"),
      fileName: "shot.png",
    };

    buf.push(makeReply("msg-1", "r1", { messageId: "m1" }));
    now += 10;
    buf.push(makeReply("msg-2", "r2", { messageId: "m2", attachments: [attachment] }));
    now += 10;
    buf.push(makeReply("msg-3", "r3", { messageId: "m3" }));

    expect(buf.size()).toBe(3);

    // Confirm a single shared payload object is stored per entry (no per-device cloning).
    const peekAll = buf.peek();
    expect(peekAll.length).toBe(3);
    expect(
      (peekAll[1]!.payload as Extract<(typeof peekAll)[number]["payload"], { type: "reply" }>)
        .attachments?.[0],
    ).toBe(attachment);

    // Device B ACKs all 3 replies.
    expect(buf.commitByIdForDevice("r1", "devB")).toBe(true);
    expect(buf.commitByIdForDevice("r2", "devB")).toBe(true);
    expect(buf.commitByIdForDevice("r3", "devB")).toBe(true);
    // Duplicate ACK from devB is idempotent (returns false).
    expect(buf.commitByIdForDevice("r1", "devB")).toBe(false);

    // All 3 remain buffered for Device A.
    expect(buf.size()).toBe(3);

    // Reconnecting Device B receives 0 duplicates.
    const mockB = makeMockDeviceWs("devB");
    expect(drainBufferToClientSync(mockB, buf).sent).toBe(0);
    expect(mockB.sent.length).toBe(0);

    // Reconnecting Device A receives all 3 in arrival order with attachment intact.
    const mockA = makeMockDeviceWs("devA");
    expect(drainBufferToClientSync(mockA, buf).sent).toBe(3);
    expect(mockA.frames.map((f) => f.id)).toEqual(["r1", "r2", "r3"]);
    expect(mockA.frames[1]!.attachments?.[0]?.fileName).toBe("shot.png");

    // Device A ACKs reduce buffer size to 0.
    expect(buf.commitByIdForDevice("r1", "devA")).toBe(true);
    expect(buf.size()).toBe(2);
    expect(buf.commitByIdForDevice("r2", "devA")).toBe(true);
    expect(buf.commitByIdForDevice("r3", "devA")).toBe(true);
    expect(buf.size()).toBe(0);
  });

  it("AV1 (E2E over real HTTP/WS): Device B ACKing while Device A is backgrounded preserves 3 replies + attachment for Device A reconnect", async () => {
    const tokenA = "issue71-phone-A";
    const tokenB = "issue71-phone-B";
    const hashA = hashToken(tokenA);
    const hashB = hashToken(tokenB);
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    const bridge = startHttpBridge(
      {
        async onInbound() {},
        async onPairingCode() {},
      },
      { port: 0, mode: "daemon" },
    );
    cleanups.push(() => bridge.stop(true));

    // Both phones connect initially (registers both in knownDevices).
    const connA = await openRealWs(bridge.port!, `token=${tokenA}`);
    const connB = await openRealWs(bridge.port!, `token=${tokenB}`);
    cleanups.push(() => connA.ws.close());
    cleanups.push(() => connB.ws.close());
    await waitFor(() => clients.size === 2);

    // Phone A backgrounds and drops its WS connection.
    connA.ws.close();
    await waitFor(() => clients.size === 1);

    // 3 replies (including attachment) broadcast while Phone A is offline.
    const att: HitlAttachment = {
      type: "image",
      media_type: "image/png",
      data: Buffer.from("hello-img").toString("base64"),
      fileName: "chart.png",
    };
    const r1 = broadcastReply("step 1");
    const r2 = broadcastReply("step 2 with image", undefined, undefined, [att]);
    const r3 = broadcastReply("final answer");

    await waitFor(
      () =>
        connB.frames.some((f) => f.id === r1) &&
        connB.frames.some((f) => f.id === r2) &&
        connB.frames.some((f) => f.id === r3),
    );

    // Phone B ACKs all 3 replies.
    for (const id of [r1, r2, r3]) {
      connB.ws.send(JSON.stringify({ type: "ack", id }));
    }
    await waitFor(() => replyBuffer.peekForDevice(hashB).length === 0);

    // Entries MUST still be retained for Phone A!
    expect(replyBuffer.size()).toBe(3);

    // Phone B disconnects and reconnects -> receives 0 duplicate replies.
    connB.ws.close();
    await waitFor(() => clients.size === 0);
    const connB2 = await openRealWs(bridge.port!, `token=${tokenB}`);
    cleanups.push(() => connB2.ws.close());
    await new Promise((r) => setTimeout(r, 40));
    expect(connB2.frames.filter((f) => f.type === "reply").length).toBe(0);

    // Phone A returns to foreground and reconnects -> receives all 3 in arrival order.
    const connA2 = await openRealWs(bridge.port!, `token=${tokenA}`);
    cleanups.push(() => connA2.ws.close());
    await waitFor(() => connA2.frames.filter((f) => f.type === "reply").length === 3);

    const drainedReplies = connA2.frames.filter((f) => f.type === "reply");
    expect(drainedReplies.map((f) => f.id)).toEqual([r1, r2, r3]);
    expect((drainedReplies[1]!.attachments as HitlAttachment[])[0]?.fileName).toBe("chart.png");

    // Phone A ACKs all 3 -> buffer drops to 0.
    for (const id of [r1, r2, r3]) {
      connA2.ws.send(JSON.stringify({ type: "ack", id }));
    }
    await waitFor(() => replyBuffer.size() === 0);
    expect(replyBuffer.peekForDevice(hashA).length).toBe(0);
  });

  it("AV2: wildcard cold-start (no known devices) and excludeFeature streaming isolation work cleanly", () => {
    const buf = new ReplyBuffer();
    buf.push(makeReply("cold-start", "r-cold"));
    expect(buf.size()).toBe(1);
    expect(buf.peek()[0]!.pendingDevices).toBeNull();

    // First client without device key OR with a newly connected device key drains and clears wildcard.
    const anonWs = { readyState: 1, send: () => 1 } as HitlWebSocket;
    expect(drainBufferToClientSync(anonWs, buf).sent).toBe(1);
    expect(buf.commitByIdForDevice("r-cold", undefined)).toBe(true);
    expect(buf.size()).toBe(0);

    // Streaming excludeFeature in broadcastReply skips streaming-only device from pendingDevices.
    replyBuffer.touchDevice("stream-dev");
    replyBuffer.touchDevice("legacy-dev");
    const streamSent: string[] = [];
    const legacySent: string[] = [];
    const streamWs: HitlWebSocket = {
      readyState: 1,
      data: { tokenHash: "stream-dev", features: new Set(["streaming"]) },
      send: (d) => {
        streamSent.push(d);
        return d.length;
      },
    };
    const legacyWs: HitlWebSocket = {
      readyState: 1,
      data: { tokenHash: "legacy-dev" },
      send: (d) => {
        legacySent.push(d);
        return d.length;
      },
    };
    clients.add(streamWs);
    clients.add(legacyWs);

    const qId = broadcastReply("⏳ queued (1 ahead)", undefined, undefined, undefined, {
      excludeFeature: "streaming",
    });
    expect(streamSent.length).toBe(0);
    expect(legacySent.length).toBe(1);
    expect(replyBuffer.peekForDevice("stream-dev").length).toBe(0);
    expect(replyBuffer.peekForDevice("legacy-dev").length).toBe(1);
    expect(replyBuffer.commitByIdForDevice(qId, "legacy-dev")).toBe(true);
    expect(replyBuffer.size()).toBe(0);
  });

  it("AV2 (P2): push(..., { excludeDevices }) excluding all known devices does not fall back to wildcard or replay on reconnect", () => {
    let now = 1_000_000;
    const buf = new ReplyBuffer({
      instanceId: "inst-p2-exclude-all",
      ttlMs: 10_000,
      now: () => now,
    });
    buf.touchDevice("devA");
    buf.touchDevice("devB");

    // Push while both known, excluding all known devices -> must NOT buffer a wildcard entry
    buf.push(makeReply("excluded-all", "r-excl-1", { agentId: "ag-excl" }), {
      excludeDevices: new Set(["devA", "devB"]),
    });
    expect(buf.size()).toBe(0);
    expect(buf.peek()).toEqual([]);
    expect(buf.peekForDevice("devA")).toEqual([]);
    expect(buf.peekForDevice("devB")).toEqual([]);
    expect(drainBufferToClientSync(makeMockDeviceWs("devA"), buf).sent).toBe(0);
    expect(drainBufferToClientSync(makeMockDeviceWs("devB"), buf).sent).toBe(0);

    // Push one real entry that will expire, then advance past TTL so only devA stays active;
    // early-return push excluding devA must still persist the TTL-pruned disk state.
    buf.push(makeReply("will-expire", "r-exp"));
    expect(buf.size()).toBe(1);
    now += 6_000;
    buf.touchDevice("devA");
    now += 5_000; // r-exp (queued at 1_000_000) and devB (touched at 1_000_000) are >10s expired
    buf.push(makeReply("excluded-after-prune", "r-excl-2"), {
      excludeDevices: new Set(["devA"]),
    });
    expect(buf.size()).toBe(0);

    const reloaded = new ReplyBuffer({
      instanceId: "inst-p2-exclude-all",
      ttlMs: 10_000,
      now: () => now,
    });
    expect(reloaded.size()).toBe(0);
    expect(reloaded.getKnownDevices().has("devA")).toBe(true);
    expect(reloaded.getKnownDevices().has("devB")).toBe(false);
  });

  it("AV3: dormant device TTL pruning, heartbeat non-refresh, default cap 64, and 32MB byte cap retaining newest", async () => {
    // 1. Default capPerAgent = 64
    const capBuf = new ReplyBuffer();
    for (let i = 1; i <= 70; i++) {
      capBuf.push(makeReply(`m-${i}`, `id-${i}`, { agentId: "agent-cap" }));
    }
    const capPeek = capBuf.peek();
    expect(capPeek.length).toBe(64);
    expect(capPeek[0]!.payload.id).toBe("id-7");
    expect(capPeek[63]!.payload.id).toBe("id-70");

    // 2. Dormant device pruning (both before push and scrubbing pending entries)
    let now = 1_000_000;
    const ttlMs = 10_000;
    const ttlBuf = new ReplyBuffer({ ttlMs, now: () => now });
    ttlBuf.touchDevice("devA");
    ttlBuf.touchDevice("devB");

    now += 6_000;
    ttlBuf.touchDevice("devA");
    // Entry pushed while devB is still within TTL (4s left)
    ttlBuf.push(makeReply("overlap", "r-overlap"));
    expect(ttlBuf.size()).toBe(1);

    // Advance past devB's TTL (devB inactive 11s > 10s; devA inactive 5s < 10s; entry age 5s < 10s)
    now += 5_000;
    const known = ttlBuf.getKnownDevices();
    expect(known.has("devA")).toBe(true);
    expect(known.has("devB")).toBe(false);

    // Pushing new entry only targets devA; ACKing both entries as devA cleans everything to 0.
    ttlBuf.push(makeReply("after-prune", "r-after"));
    expect(ttlBuf.commitByIdForDevice("r-overlap", "devA")).toBe(true);
    expect(ttlBuf.commitByIdForDevice("r-after", "devA")).toBe(true);
    expect(ttlBuf.size()).toBe(0);

    // 3. Heartbeat frames over real WS must NOT refresh knownDevices
    process.env.HITL_CHANNEL_API_KEY = "hb-key";
    const hbBridge = startHttpBridge(
      { async onInbound() {}, async onPairingCode() {} },
      { port: 0 },
    );
    cleanups.push(() => hbBridge.stop(true));
    const hbConn = await openRealWs(hbBridge.port!, "api_key=hb-key");
    cleanups.push(() => hbConn.ws.close());
    await waitFor(() => clients.size === 1);
    const initialTs = replyBuffer.getKnownDevices().get("__api_key__")!;
    expect(initialTs).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 25));
    hbConn.ws.send(JSON.stringify({ type: "heartbeat" }));
    await new Promise((r) => setTimeout(r, 25));
    expect(replyBuffer.getKnownDevices().get("__api_key__")).toBe(initialTs);
    // Non-heartbeat frame DOES refresh knownDevices
    hbConn.ws.send(JSON.stringify({ type: "ack", id: "nonexistent" }));
    await waitFor(() => replyBuffer.getKnownDevices().get("__api_key__")! > initialTs);

    // 4. Byte budget cap (default constant = 32 MB, enforced FIFO across buckets while retaining newest)
    expect(REPLY_BUFFER_DEFAULT_MAX_TOTAL_BYTES).toBe(32 * 1024 * 1024);
    const byteBuf = new ReplyBuffer({ maxTotalBytes: 600 });
    byteBuf.push(makeReply("a".repeat(80), "b1", { agentId: "ag1" }));
    byteBuf.push(makeReply("b".repeat(80), "b2", { agentId: "ag2" }));
    expect(byteBuf.size()).toBe(2);
    expect(byteBuf.byteSize()).toBeLessThanOrEqual(600);

    // Pushing b3 pushes total over 600B -> evicts oldest (b1 from ag1)
    byteBuf.push(makeReply("c".repeat(80), "b3", { agentId: "ag1" }));
    expect(byteBuf.peek().map((e) => e.payload.id)).toEqual(["b2", "b3"]);
    expect(byteBuf.byteSize()).toBeLessThanOrEqual(600);

    // Pushing a single reply larger than maxTotalBytes evicts older backlog and retains newest!
    byteBuf.push(makeReply("z".repeat(400), "b4-huge", { agentId: "ag3" }));
    expect(byteBuf.size()).toBe(1);
    expect(byteBuf.peek().map((e) => e.payload.id)).toEqual(["b4-huge"]);
  });

  it("AV4: durable JSONL persistence (0o600, reload, corrupt quarantine, assertTestStatePath, daemon restart)", async () => {
    let now = 5_000_000;
    const buf1 = new ReplyBuffer({
      instanceId: "inst-av4-unit",
      now: () => now,
    });
    const outboxPath = buf1.getFilePath()!;
    expect(outboxPath.endsWith("reply-outbox-inst-av4-unit.jsonl")).toBe(true);

    buf1.touchDevice("devA");
    buf1.touchDevice("devB");
    now += 100;
    buf1.push(makeReply("first", "r1", { agentId: "ag1" }));
    now += 100;
    buf1.push(makeReply("second", "r2", { agentId: "ag2" }));
    // devB ACKs r1 before crash
    expect(buf1.commitByIdForDevice("r1", "devB")).toBe(true);

    expect(existsSync(outboxPath)).toBe(true);
    expect(statSync(outboxPath).mode & 0o777).toBe(0o600);
    const parentFiles = readdirSync(process.env.HITL_CHANNEL_HOME!);
    expect(parentFiles.some((f) => f.includes(".tmp-"))).toBe(false);

    // Append corrupt trailing lines simulating crash mid-write
    const diskBefore = readFileSync(outboxPath, "utf8");
    writeFileSync(
      outboxPath,
      diskBefore + '{"type":"reply_entry","broken"\n{"type":"unknown_rec"}\n',
      "utf8",
    );

    // Reload into a fresh ReplyBuffer
    const buf2 = new ReplyBuffer({
      instanceId: "inst-av4-unit",
      now: () => now + 500,
    });
    expect(buf2.getKnownDevices().has("devA")).toBe(true);
    expect(buf2.getKnownDevices().has("devB")).toBe(true);
    expect(buf2.peekForDevice("devB").map((e) => e.payload.id)).toEqual(["r2"]);
    expect(buf2.peekForDevice("devA").map((e) => e.payload.id)).toEqual(["r1", "r2"]);

    const afterQuarantine = readdirSync(process.env.HITL_CHANNEL_HOME!);
    expect(afterQuarantine.some((f) => f.includes(".corrupt-"))).toBe(true);
    expect(statSync(outboxPath).mode & 0o777).toBe(0o600);

    // assertTestStatePath rejects path outside HITL_CHANNEL_TEST_ROOT
    const outsideDir = mkdtempSync(join(tmpdir(), "hitl-outside-reply-outbox-"));
    try {
      expect(
        () => new ReplyBuffer({ filePath: join(outsideDir, "bad-outbox.jsonl") }),
      ).toThrow("outside the temporary test directory");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // E2E daemon restart persistence: un-ACKed reply for offline Phone A survives restart
    const daemonDir = mkdtempSync(join(process.env.HOME!, "hitl-av4-daemon-"));
    cleanups.push(() => rmSync(daemonDir, { recursive: true, force: true }));
    const tokenA = "restart-phone-A";
    const tokenB = "restart-phone-B";
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    const d1 = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: daemonDir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: () => new FakeAcpTransport(),
    });
    const d1A = await openRealWs(d1.port, `token=${tokenA}`);
    const d1B = await openRealWs(d1.port, `token=${tokenB}`);
    await waitFor(() => clients.size === 2);

    // Phone A disconnects before reply
    d1A.ws.close();
    await waitFor(() => clients.size === 1);

    const persistedReplyId = broadcastReply("survives daemon restart", "m-restart");
    await waitFor(() => d1B.frames.some((f) => f.id === persistedReplyId));
    d1B.ws.send(JSON.stringify({ type: "ack", id: persistedReplyId }));
    await waitFor(() => replyBuffer.peekForDevice(hashToken(tokenB)).length === 0);
    expect(replyBuffer.size()).toBe(1);

    // Close B and shut down daemon 1 (resets singleton memory; file stays on disk)
    d1B.ws.close();
    await d1.shutdown();
    expect(replyBuffer.size()).toBe(0);

    // Boot daemon 2 with same HITL_CHANNEL_HOME -> restores outbox from disk
    const d2 = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: daemonDir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: () => new FakeAcpTransport(),
    });
    cleanups.push(() => d2.shutdown());
    expect(d2.instanceId).toBe(d1.instanceId);
    expect(replyBuffer.size()).toBe(1);

    // Phone B reconnects on daemon 2 -> gets 0 duplicates
    const d2B = await openRealWs(d2.port, `token=${tokenB}`);
    cleanups.push(() => d2B.ws.close());
    await new Promise((r) => setTimeout(r, 40));
    expect(d2B.frames.filter((f) => f.type === "reply").length).toBe(0);

    // Phone A reconnects on daemon 2 -> drains persisted reply and ACKs it to 0
    const d2A = await openRealWs(d2.port, `token=${tokenA}`);
    cleanups.push(() => d2A.ws.close());
    await waitFor(() => d2A.frames.some((f) => f.id === persistedReplyId));
    d2A.ws.send(JSON.stringify({ type: "ack", id: persistedReplyId }));
    await waitFor(() => replyBuffer.size() === 0);

    // Calling startHttpBridge without replyOutboxInstanceId resets in-memory without touching disk
    const bridgeNoPersist = startHttpBridge(
      { async onInbound() {}, async onPairingCode() {} } as unknown as Server,
      { port: 0 },
    );
    cleanups.push(() => bridgeNoPersist.stop(true));
    expect(replyBuffer.getFilePath()).toBeUndefined();
  });

  it("AV5: drainBufferToClient records device_id on phone_offline_buffer_drain audit lines when available", async () => {
    let now = 2_000_000;
    const buf = new ReplyBuffer({ now: () => now });
    buf.touchDevice("hash-audit-A");
    buf.push(makeReply("missed", "r-audit"));

    const auditCalls: BufferDrainAuditLine[] = [];
    const wsA = makeMockDeviceWs("hash-audit-A");
    const n = await drainBufferToClient(
      wsA,
      buf,
      async (line) => {
        auditCalls.push(line);
      },
      () => now + 4_000,
    );
    expect(n).toBe(1);
    expect(auditCalls.length).toBe(1);
    expect(auditCalls[0]!.event).toBe("phone_offline_buffer_drain");
    expect(auditCalls[0]!.replies_drained).toBe(1);
    expect(auditCalls[0]!.oldest_buffered_seconds).toBe(4);
    expect(auditCalls[0]!.device_id).toBe("hash-audit-A");

    // E2E audit write into daily audit JSONL
    const token = "audit-drain-token";
    const expectedHash = hashToken(token);
    await addToAllowlist(token);
    cleanups.push(() => removeFromAllowlist(token));

    process.env.HITL_INSTANCE_ID = "inst-audit-e2e";
    const bridge = startHttpBridge(
      { async onInbound() {}, async onPairingCode() {} },
      { port: 0 },
    );
    cleanups.push(() => bridge.stop(true));

    const conn1 = await openRealWs(bridge.port!, `token=${token}`);
    await waitFor(() => clients.size === 1);
    conn1.ws.close();
    await waitFor(() => clients.size === 0);

    const rid = broadcastReply("for audit drain");
    const conn2 = await openRealWs(bridge.port!, `token=${token}`);
    cleanups.push(() => conn2.ws.close());
    await waitFor(() => conn2.frames.some((f) => f.id === rid));

    const todayAuditFile = join(
      getAuditDir(),
      `${new Date().toISOString().slice(0, 10)}.jsonl`,
    );
    await waitFor(() => {
      try {
        const rows = readFileSync(todayAuditFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as BufferDrainAuditLine);
        return rows.some(
          (r) =>
            r.event === "phone_offline_buffer_drain" &&
            r.instance_id === "inst-audit-e2e" &&
            r.device_id === expectedHash,
        );
      } catch {
        return false;
      }
    });
  });
});
