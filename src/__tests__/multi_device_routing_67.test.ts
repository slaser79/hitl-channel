import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { addToAllowlist, hashToken, removeFromAllowlist } from "../allowlist.js";
import { startDaemon } from "../daemon.js";
import {
  broadcastReply,
  clients,
  correlator,
  getMostRecentlyActiveClient,
  replyBuffer,
  startHttpBridge,
  type InboundMessage,
} from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";
import type { HitlWebSocket } from "../types.js";

class FakeAcpTransport implements AcpTransport {
  readonly pid = 88888;
  sent: Array<Record<string, unknown>> = [];
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  closed = false;

  constructor(
    private readonly onOutbound: (msg: Record<string, unknown>, peer: FakeAcpTransport) => void,
  ) {}

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    queueMicrotask(() => this.onOutbound(parsed, this));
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function makeMockWs(opts: {
  tokenHash: string;
  lastSeenMs?: number;
  lastInteractionMs?: number;
  features?: string[];
}): HitlWebSocket & { frames: Array<Record<string, unknown>>; sent: string[] } {
  const sent: string[] = [];
  const frames: Array<Record<string, unknown>> = [];
  return {
    readyState: 1,
    data: {
      tokenHash: opts.tokenHash,
      connectedAt: new Date(opts.lastSeenMs ?? Date.now()).toISOString(),
      lastSeen: new Date(opts.lastSeenMs ?? Date.now()).toISOString(),
      ...(opts.lastInteractionMs !== undefined
        ? { lastInteractionAt: new Date(opts.lastInteractionMs).toISOString() }
        : {}),
      ...(opts.features ? { proto: 3, features: new Set(opts.features) } : {}),
    },
    send(raw: string) {
      sent.push(raw);
      frames.push(JSON.parse(raw) as Record<string, unknown>);
      return 1;
    },
    sent,
    frames,
  };
}

async function openRealWs(
  port: number,
  token: string,
): Promise<{
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
}> {
  const frames: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
    ws.onmessage = (ev) => {
      frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
  });
  return { ws, frames };
}

function callMcpTool(server: Server, name: string, args: Record<string, unknown> = {}) {
  const handler = (server as any)._requestHandlers.get("tools/call");
  if (!handler) throw new Error("tools/call not registered");
  return handler({
    method: "tools/call",
    params: { name, arguments: args },
  });
}

describe("Issue #67: Multi-device liveness vs interaction, per-session affinity, and choices mirror/settle", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  let prevIdentityFile: string | undefined;

  beforeEach(() => {
    prevIdentityFile = process.env.HITL_CHANNEL_IDENTITY_FILE;
    delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    delete process.env.HITL_CHANNEL_ATTACHMENT_ROOTS;
    clients.clear();
    replyBuffer.drain();
    correlator.rejectAll(new Error("test cleanup"));
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    clients.clear();
    replyBuffer.drain();
    correlator.rejectAll(new Error("test cleanup"));
    if (prevIdentityFile !== undefined) {
      process.env.HITL_CHANNEL_IDENTITY_FILE = prevIdentityFile;
    } else {
      delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    }
  });

  it("AV1: heartbeat, ack, client_hello, session_list_request, host_run_ack, and WS open never hijack is_active or last_interaction_at", async () => {
    const tokenA = "device-token-A-av1";
    const tokenB = "device-token-B-av1";
    const hashA = hashToken(tokenA);
    const hashB = hashToken(tokenB);
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    const inbound: InboundMessage[] = [];
    const controlFrames: string[] = [];
    const bridge = startHttpBridge(
      {
        async onInbound(msg) {
          inbound.push(msg);
        },
        async onPairingCode() {},
        onControlFrame(_ws, frame) {
          controlFrames.push(String(frame.type));
        },
      },
      { port: 0, mode: "daemon" },
    );
    cleanups.push(() => bridge.stop(true));

    const mcpServer = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcpServer, { mode: "daemon" });

    // Connect Phone B then Phone A (neither has interacted yet -> the one that connected first)
    const connB = await openRealWs(bridge.port!, tokenB);
    cleanups.push(() => connB.ws.close());
    await new Promise((r) => setTimeout(r, 15));
    const connA = await openRealWs(bridge.port!, tokenA);
    cleanups.push(() => connA.ws.close());
    await waitFor(() => clients.size === 2);

    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashB);

    // Phone A sends a real interactive user message -> Phone A takes interactive focus
    await new Promise((r) => setTimeout(r, 15));
    connA.ws.send(JSON.stringify({ type: "user_message", message: "hello from A" }));
    await waitFor(() => inbound.length === 1);
    expect(inbound[0]!.senderDeviceId).toBe(hashA);

    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashA);

    // Broadcast a reply so Phone B can send a valid `ack`, plus reconnect a new socket on Phone B
    const replyId = broadcastReply("broadcast to both");
    await waitFor(() => connB.frames.some((f) => f.id === replyId));

    await new Promise((r) => setTimeout(r, 15));
    // Connect another Phone B socket (WS open must NOT update lastInteractionAt)
    const connB2 = await openRealWs(bridge.port!, tokenB);
    cleanups.push(() => connB2.ws.close());
    await waitFor(() => clients.size === 3);

    // Phone B sends every passive frame type
    connB2.ws.send(JSON.stringify({ type: "heartbeat" }));
    connB2.ws.send(JSON.stringify({ type: "ack", id: replyId }));
    connB2.ws.send(JSON.stringify({ type: "client_hello", proto: 3, features: ["sessions"] }));
    connB2.ws.send(JSON.stringify({ type: "session_list_request", requestId: "sl-1" }));
    connB2.ws.send(JSON.stringify({ type: "host_run_ack", event_id: "evt-1" }));
    // Unsolicited/unknown tool_call_result must also NOT update lastInteractionAt
    connB2.ws.send(
      JSON.stringify({
        type: "tool_call_result",
        request_id: "unknown-req",
        success: true,
      }),
    );

    // Mismatched-device tool_call_result for a LIVE request_id targeted to Phone A
    // must be dropped and MUST NOT update Phone B's lastInteractionAt.
    const liveWaiter = correlator.register<{ success: boolean }>("req-target-a", 5000, hashA);
    connB2.ws.send(
      JSON.stringify({
        type: "tool_call_result",
        request_id: "req-target-a",
        success: true,
      }),
    );

    await waitFor(
      () =>
        controlFrames.includes("session_list_request") &&
        controlFrames.includes("host_run_ack"),
    );
    await new Promise((r) => setTimeout(r, 30));

    // Phone B's lastSeen is newer than Phone A's, but Phone A remains active!
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashA);
    expect(
      correlator.resolve("req-target-a", { success: true }, hashA),
    ).toBe(true);
    await liveWaiter;

    const listRes = await callMcpTool(mcpServer, "list_devices", {});
    const { devices } = JSON.parse((listRes.content[0] as { text: string }).text) as {
      devices: Array<{
        token_hash: string;
        last_seen: string | null;
        last_interaction_at: string | null;
        is_active: boolean;
      }>;
    };

    const devA = devices.find((d) => d.token_hash === hashA)!;
    const devB2 = devices.filter((d) => d.token_hash === hashB).at(-1)!;
    expect(devA.is_active).toBe(true);
    expect(devA.last_interaction_at).toBeTruthy();
    expect(devB2.is_active).toBe(false);
    expect(devB2.last_interaction_at).toBeNull();
    expect(Date.parse(devB2.last_seen!)).toBeGreaterThan(Date.parse(devA.last_seen!));

    // Confirm genuine interactive frames on Phone B DO update lastInteractionAt and flip active device
    await new Promise((r) => setTimeout(r, 15));
    connB2.ws.send(JSON.stringify({ type: "session_new", requestId: "sn-1" }));
    await waitFor(() => controlFrames.includes("session_new"));
    await new Promise((r) => setTimeout(r, 20));

    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashB);

    // Phone A sends a valid correlated tool_call_result -> Phone A regains interactive focus
    await new Promise((r) => setTimeout(r, 15));
    const waiter = correlator.register<{ success: boolean }>("req-valid-1", 5000, hashA);
    connA.ws.send(
      JSON.stringify({
        type: "tool_call_result",
        request_id: "req-valid-1",
        success: true,
      }),
    );
    await waiter;
    // Leave the server's socket callback before the test ends and closes its
    // sockets; Bun 1.2.19's test runner crashes otherwise.
    await new Promise((r) => setTimeout(r, 1));
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashA);
  });

  it("AV2: Per-session device affinity routes Session 1 Class B RPCs to Phone A even while Phone B drives Session 2, and falls back only when Phone A disconnects", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-av2-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const localPushFile = join(dir, "note.txt");
    writeFileSync(localPushFile, "session 1 payload", "utf8");

    const now = Date.now();
    const wsA = makeMockWs({
      tokenHash: "hash-phone-A",
      lastSeenMs: now - 10_000,
      lastInteractionMs: now - 10_000,
      features: ["sessions", "choices_settled", "streaming"],
    });
    const wsB = makeMockWs({
      tokenHash: "hash-phone-B",
      lastSeenMs: now,
      lastInteractionMs: now,
      features: ["sessions", "choices_settled", "streaming"],
    });
    clients.add(wsA);
    clients.add(wsB);

    let sessionSeq = 0;
    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:45901/mcp",
      mcpToken: "tok",
      instanceId: "inst-av2",
      transportFactory: () =>
        new FakeAcpTransport((msg, peer) => {
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } },
              },
            });
          } else if (msg.method === "session/new") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: `sess-${++sessionSeq}` },
            });
          } else if (msg.method === "session/resume" || msg.method === "session/set_model") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/list") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } });
          } else if (msg.method === "session/prompt") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
      auditFn: async () => {},
    });
    cleanups.push(() => manager.shutdown());

    const handlers = manager.getInboundHandlers();

    // Phone A drives Session 1
    const r1 = await handlers.onInbound({
      text: "Hello in session 1",
      meta: {},
      senderDeviceId: "hash-phone-A",
    });
    expect(r1?.acpSessionId).toBe("sess-1");
    await waitFor(() => !manager.getStateSnapshot().turnBusy);
    expect(manager.getSessionDeviceId("sess-1")).toBe("hash-phone-A");

    // Phone B creates and drives Session 2 (and is globally most active!)
    await handlers.onControlFrame!(wsB, { type: "session_new", requestId: "new-2" });
    await waitFor(() => manager.getStateSnapshot().activeSessionId === "sess-2");
    await handlers.onInbound({
      text: "Hello in session 2",
      meta: {},
      senderDeviceId: "hash-phone-B",
    });
    await waitFor(() => !manager.getStateSnapshot().turnBusy);
    expect(manager.getSessionDeviceId("sess-2")).toBe("hash-phone-B");
    expect(manager.getSessionDeviceId("sess-1")).toBe("hash-phone-A");

    // Passive session_list_request from Phone B does NOT steal Session 1 or Session 2 affinity
    await handlers.onControlFrame!(wsA, { type: "session_list_request" });
    expect(manager.getSessionDeviceId("sess-2")).toBe("hash-phone-B");

    // Bound MCP Server for Session 1 (sess-1)
    const mcpSess1 = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcpSess1, {
      mode: "daemon",
      requestAcpSessionId: "sess-1",
      getFallbackAcpSessionId: () => manager.getAttributionSessionId(),
      getSessionDeviceId: (sid) => manager.getSessionDeviceId(sid),
    });

    // Bound MCP Server for Session 2 (sess-2)
    const mcpSess2 = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcpSess2, {
      mode: "daemon",
      requestAcpSessionId: "sess-2",
      getFallbackAcpSessionId: () => manager.getAttributionSessionId(),
      getSessionDeviceId: (sid) => manager.getSessionDeviceId(sid),
    });

    wsA.frames.length = 0;
    wsB.frames.length = 0;

    // 1. Untargeted call_phone_tool on sess-1 routes to Phone A (even though wsB is globally active)
    const callP = callMcpTool(mcpSess1, "call_phone_tool", {
      name: "list_events",
      arguments: {},
    });
    await waitFor(() => wsA.frames.some((f) => f.type === "tool_call_request"));
    expect(wsB.frames.some((f) => f.type === "tool_call_request")).toBe(false);
    const reqCall = wsA.frames.find((f) => f.type === "tool_call_request")!;
    correlator.resolve(
      String(reqCall.request_id),
      { type: "tool_call_result", request_id: reqCall.request_id, success: true, output: [] },
      "hash-phone-A",
    );
    await callP;

    // 2. Untargeted list_phone_tools on sess-1 routes to Phone A
    const listP = callMcpTool(mcpSess1, "list_phone_tools", {});
    await waitFor(() => wsA.frames.some((f) => f.type === "list_tools_request"));
    expect(wsB.frames.some((f) => f.type === "list_tools_request")).toBe(false);
    const reqList = wsA.frames.find((f) => f.type === "list_tools_request")!;
    correlator.resolve(
      String(reqList.request_id),
      { type: "list_tools_result", request_id: reqList.request_id, tools: [] },
      "hash-phone-A",
    );
    await listP;

    // 3. Untargeted push_file on sess-1 routes to Phone A
    const pushP = callMcpTool(mcpSess1, "push_file", {
      local_path: localPushFile,
      dest: "documents/note.txt",
    });
    await waitFor(
      () => wsA.frames.filter((f) => f.type === "tool_call_request").length === 2,
    );
    expect(wsB.frames.some((f) => f.type === "tool_call_request")).toBe(false);
    const reqPush = wsA.frames.filter((f) => f.type === "tool_call_request")[1]!;
    correlator.resolve(
      String(reqPush.request_id),
      { type: "tool_call_result", request_id: reqPush.request_id, success: true },
      "hash-phone-A",
    );
    await pushP;

    // 4. Untargeted present_questions_to_hitl on sess-1 routes to Phone A
    const qRes = await callMcpTool(mcpSess1, "present_questions_to_hitl", {
      questions: [{ header: "Env", question: "Target?", choices: ["Dev", "Prod"] }],
    });
    expect(qRes.isError).toBeUndefined();
    expect(wsA.frames.some((f) => f.type === "questions_batch_request")).toBe(true);
    expect(wsB.frames.some((f) => f.type === "questions_batch_request")).toBe(false);

    // 5. Untargeted list_phone_agents on sess-1 routes to Phone A
    const agentListP = callMcpTool(mcpSess1, "list_phone_agents", {});
    await waitFor(
      () => wsA.frames.filter((f) => f.type === "tool_call_request").length === 3,
    );
    const reqAgents = wsA.frames.filter((f) => f.type === "tool_call_request")[2]!;
    correlator.resolve(
      String(reqAgents.request_id),
      { type: "tool_call_result", request_id: reqAgents.request_id, success: true, output: [] },
      "hash-phone-A",
    );
    await agentListP;

    // 6. Untargeted call_phone_tool on sess-2 routes to Phone B
    const call2P = callMcpTool(mcpSess2, "call_phone_tool", {
      name: "get_contacts",
      arguments: {},
    });
    await waitFor(() => wsB.frames.some((f) => f.type === "tool_call_request"));
    const reqCall2 = wsB.frames.find((f) => f.type === "tool_call_request")!;
    correlator.resolve(
      String(reqCall2.request_id),
      { type: "tool_call_result", request_id: reqCall2.request_id, success: true, output: [] },
      "hash-phone-B",
    );
    await call2P;

    // 7. Disconnect Phone A -> sess-1 untargeted call falls back to getMostRecentlyActiveClient (Phone B)
    wsA.readyState = 3;
    clients.delete(wsA);
    wsB.frames.length = 0;

    const fallbackP = callMcpTool(mcpSess1, "call_phone_tool", {
      name: "fallback_after_disconnect",
      arguments: {},
    });
    await waitFor(() => wsB.frames.some((f) => f.type === "tool_call_request"));
    const reqFallback = wsB.frames.find((f) => f.type === "tool_call_request")!;
    expect(reqFallback.name).toBe("fallback_after_disconnect");
    correlator.resolve(
      String(reqFallback.request_id),
      { type: "tool_call_result", request_id: reqFallback.request_id, success: true },
      "hash-phone-B",
    );
    await fallbackP;
  });

  it("AV2 E2E (startDaemon + real paired WS phones): loopback MCP routes per-session even under Phone B heartbeats", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-av2-e2e-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let sessSeq = 0;
    const bindingBySession = new Map<string, string>();
    const daemon = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: dir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: () =>
        new FakeAcpTransport((msg, peer) => {
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            const sid = `e2e-sess-${++sessSeq}`;
            const mcpServers = (
              msg.params as {
                mcpServers?: Array<{
                  headers?: Array<{ name: string; value: string }>;
                }>;
              }
            )?.mcpServers;
            const bindingId = mcpServers?.[0]?.headers?.find(
              (h) => h.name === "X-Hitl-Acp-Session-Id",
            )?.value;
            if (bindingId) {
              bindingBySession.set(sid, bindingId);
            }
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: sid },
            });
          } else if (msg.method === "session/prompt") {
            const sid = String((msg.params as { sessionId?: string })?.sessionId ?? "");
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ok" },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        }),
    });
    cleanups.push(() => daemon.shutdown());

    const tokenA = "paired-e2e-token-A";
    const tokenB = "paired-e2e-token-B";
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    const phoneA = await openRealWs(daemon.port, tokenA);
    const phoneB = await openRealWs(daemon.port, tokenB);
    cleanups.push(() => phoneA.ws.close());
    cleanups.push(() => phoneB.ws.close());

    // Phone A initiates Session 1
    phoneA.ws.send(JSON.stringify({ type: "user_message", message: "start sess 1" }));
    await waitFor(() =>
      phoneA.frames.some((f) => f.type === "session_switched" || f.type === "reply"),
    );
    await waitFor(() => daemon.manager.getAttributionSessionId() === "e2e-sess-1");

    // Phone B starts Session 2 and sends heartbeats
    phoneB.ws.send(JSON.stringify({ type: "session_new", requestId: "e2e-new-2" }));
    await waitFor(() => daemon.manager.getAttributionSessionId() === "e2e-sess-2");
    phoneB.ws.send(JSON.stringify({ type: "user_message", message: "chat in sess 2" }));
    await waitFor(() =>
      phoneB.frames.some((f) => f.type === "reply" && f.acpSessionId === "e2e-sess-2"),
    );
    phoneB.ws.send(JSON.stringify({ type: "heartbeat" }));

    phoneA.frames.length = 0;
    phoneB.frames.length = 0;

    // Auto-respond from whichever phone receives tool_call_request
    phoneA.ws.onmessage = (ev) => {
      const f = JSON.parse(String(ev.data)) as Record<string, unknown>;
      phoneA.frames.push(f);
      if (f.type === "tool_call_request") {
        phoneA.ws.send(
          JSON.stringify({
            type: "tool_call_result",
            request_id: f.request_id,
            success: true,
            output: { from: "phoneA" },
          }),
        );
      }
    };
    phoneB.ws.onmessage = (ev) => {
      const f = JSON.parse(String(ev.data)) as Record<string, unknown>;
      phoneB.frames.push(f);
      if (f.type === "tool_call_request") {
        phoneB.ws.send(
          JSON.stringify({
            type: "tool_call_result",
            request_id: f.request_id,
            success: true,
            output: { from: "phoneB" },
          }),
        );
      }
    };

    // Invoke loopback HTTP MCP server bound to e2e-sess-1!
    const sess1Binding = bindingBySession.get("e2e-sess-1");
    expect(sess1Binding).toBeTruthy();
    const mcpRes = await fetch(daemon.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.mcpToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-hitl-acp-session-id": sess1Binding!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "call_phone_tool",
          arguments: { name: "ping_session_1", arguments: {} },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(mcpJson.result.content[0]!.text).toContain("phoneA");
    expect(phoneA.frames.some((f) => f.type === "tool_call_request")).toBe(true);
    expect(phoneB.frames.some((f) => f.type === "tool_call_request")).toBe(false);

    // Now disconnect Phone A and confirm sess-1 falls back to Phone B
    phoneA.ws.close();
    await waitFor(() => clients.size === 1);
    phoneB.frames.length = 0;

    const fallbackMcpRes = await fetch(daemon.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.mcpToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-hitl-acp-session-id": sess1Binding!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "call_phone_tool",
          arguments: { name: "ping_session_1_fallback", arguments: {} },
        },
      }),
    });
    expect(fallbackMcpRes.status).toBe(200);
    const fallbackJson = (await fallbackMcpRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(fallbackJson.result.content[0]!.text).toContain("phoneB");
    expect(phoneB.frames.some((f) => f.type === "tool_call_request")).toBe(true);
  });

  it("AV3: untargeted choices and ACP permissions mirror across open phones, explicit device overrides, and openUserChoiceIds emits choices_settled", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-av3-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const wsA = makeMockWs({
      tokenHash: "hash-cap-A",
      lastSeenMs: Date.now() - 5000,
      lastInteractionMs: Date.now() - 5000,
      features: ["sessions", "choices_settled"],
    });
    const wsB = makeMockWs({
      tokenHash: "hash-cap-B",
      lastSeenMs: Date.now(),
      lastInteractionMs: Date.now(),
      features: ["sessions", "choices_settled"],
    });
    const wsLegacy = makeMockWs({
      tokenHash: "hash-legacy-C",
      lastSeenMs: Date.now() - 9000,
    });
    clients.add(wsA);
    clients.add(wsB);
    clients.add(wsLegacy);

    const permOutcomes: Array<Record<string, unknown>> = [];
    let releasePermPrompt: (() => void) | null = null;
    const setReleasePermPrompt = (fn: () => void) => {
      releasePermPrompt = fn;
    };

    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:45902/mcp",
      mcpToken: "tok",
      instanceId: "inst-av3",
      transportFactory: () =>
        new FakeAcpTransport((msg, peer) => {
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-ch" } });
          } else if (msg.method === "session/prompt") {
            const promptText = String(((msg.params as any).prompt[0] as any).text);
            if (promptText === "need-perm") {
              peer.emit({
                jsonrpc: "2.0",
                id: 301,
                method: "session/request_permission",
                params: {
                  sessionId: "sess-ch",
                  toolCall: { toolCallId: "tc-p", name: "bash", title: "Run pwd" },
                  options: [
                    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                  ],
                },
              });
              setReleasePermPrompt(() =>
                peer.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }),
              );
              return;
            }
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          } else if ("id" in msg && msg.id === 301) {
            permOutcomes.push(msg);
          }
        }),
      auditFn: async () => {},
    });
    cleanups.push(() => manager.shutdown());

    const handlers = manager.getInboundHandlers();
    await handlers.onInbound({
      text: "boot session",
      meta: {},
      senderDeviceId: "hash-cap-A",
    });
    await waitFor(() => !manager.getStateSnapshot().turnBusy);

    const mcpServer = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcpServer, {
      mode: "daemon",
      requestAcpSessionId: "sess-ch",
      getFallbackAcpSessionId: () => manager.getAttributionSessionId(),
      getSessionDeviceId: (sid) => manager.getSessionDeviceId(sid),
      onChoicesPresented: (choiceId, sid) => manager.onChoicesPresented(choiceId, sid),
    });

    wsA.frames.length = 0;
    wsB.frames.length = 0;
    wsLegacy.frames.length = 0;

    // 1. Untargeted present_choices_to_hitl mirrors to ALL 3 sockets
    const res1 = await callMcpTool(mcpServer, "present_choices_to_hitl", {
      prompt: "Deploy now?",
      choices: ["Ship", "Hold"],
    });
    expect(res1.isError).toBeUndefined();

    const choiceA = wsA.frames.find((f) => f.type === "choices")!;
    const choiceB = wsB.frames.find((f) => f.type === "choices")!;
    const choiceL = wsLegacy.frames.find((f) => f.type === "choices")!;
    expect(choiceA).toBeDefined();
    expect(choiceB).toBeDefined();
    expect(choiceL).toBeDefined();
    expect(choiceA.id).toBe(choiceB.id);
    expect(choiceA.id).toBe(choiceL.id);
    expect(choiceA.acpSessionId).toBe("sess-ch");

    // 2. Answering exact choices_id on Phone A settles ALL capable phones (A + B), never legacy C
    await handlers.onInbound({
      text: "Ship",
      meta: {
        type: "choice_response",
        choices_id: String(choiceA.id),
        selections: ["Ship"],
      },
      senderDeviceId: "hash-cap-A",
    });
    await waitFor(() => !manager.getStateSnapshot().turnBusy);

    const settledA = wsA.frames.find((f) => f.type === "choices_settled");
    const settledB = wsB.frames.find((f) => f.type === "choices_settled");
    expect(settledA).toEqual({
      type: "choices_settled",
      frameIds: [String(choiceA.id)],
      acpSessionId: "sess-ch",
      reason: "answered",
      selectedLabel: "Ship",
    });
    expect(settledB).toEqual(settledA);
    expect(wsLegacy.frames.some((f) => f.type === "choices_settled")).toBe(false);

    // Tapping the same card from Phone B fails closed
    wsB.frames.length = 0;
    await handlers.onInbound({
      text: "Hold",
      meta: { type: "choice_response", choices_id: String(choiceB.id) },
      senderDeviceId: "hash-cap-B",
    });
    expect(
      wsB.frames.some(
        (f) => f.type === "reply" && f.text === "approval expired or already resolved",
      ),
    ).toBe(true);

    // 3. Legacy omit choices_id fallback ALSO emits choices_settled for openUserChoiceIds
    wsA.frames.length = 0;
    wsB.frames.length = 0;
    await callMcpTool(mcpServer, "present_choices_to_hitl", {
      prompt: "Legacy card",
      choices: ["Yes", "No"],
    });
    const legacyChoiceId = String(wsA.frames.find((f) => f.type === "choices")!.id);
    await handlers.onInbound({
      text: "Yes",
      meta: { type: "choice_response" },
      senderDeviceId: "hash-cap-B",
    });
    await waitFor(() => !manager.getStateSnapshot().turnBusy);

    expect(wsA.frames.find((f) => f.type === "choices_settled")).toEqual({
      type: "choices_settled",
      frameIds: [legacyChoiceId],
      acpSessionId: "sess-ch",
      reason: "answered",
      selectedLabel: "Yes",
    });
    expect(wsB.frames.find((f) => f.type === "choices_settled")).toEqual({
      type: "choices_settled",
      frameIds: [legacyChoiceId],
      acpSessionId: "sess-ch",
      reason: "answered",
      selectedLabel: "Yes",
    });

    // 4. Explicit device override on present_choices_to_hitl unicasts ONLY to target
    wsA.frames.length = 0;
    wsB.frames.length = 0;
    wsLegacy.frames.length = 0;
    const targetedRes = await callMcpTool(mcpServer, "present_choices_to_hitl", {
      prompt: "Only B",
      choices: ["OK", "Cancel"],
      device: "hash-cap-B",
    });
    expect(targetedRes.isError).toBeUndefined();
    expect(wsA.frames.some((f) => f.type === "choices")).toBe(false);
    expect(wsB.frames.some((f) => f.type === "choices")).toBe(true);
    expect(wsLegacy.frames.some((f) => f.type === "choices")).toBe(false);

    // 5. ACP session/request_permission mirrors to ALL open sockets and settles across capable phones
    wsA.frames.length = 0;
    wsB.frames.length = 0;
    wsLegacy.frames.length = 0;
    await handlers.onInbound({
      text: "need-perm",
      meta: {},
      senderDeviceId: "hash-cap-A",
    });
    await waitFor(() => wsA.frames.some((f) => f.category === "permission"));
    expect(wsB.frames.some((f) => f.category === "permission")).toBe(true);
    expect(wsLegacy.frames.some((f) => f.category === "permission")).toBe(true);

    const permId = String(wsB.frames.find((f) => f.category === "permission")!.id);
    await handlers.onInbound({
      text: "Allow",
      meta: { type: "choice_response", choices_id: permId, option_id: "allow_once" },
      senderDeviceId: "hash-cap-B",
    });
    expect(permOutcomes.length).toBe(1);
    expect(wsA.frames.find((f) => f.type === "choices_settled")).toEqual({
      type: "choices_settled",
      frameIds: [permId],
      acpSessionId: "sess-ch",
      reason: "answered",
      selectedLabel: "Allow",
    });
    expect(wsB.frames.find((f) => f.type === "choices_settled")).toBeDefined();
    expect(wsLegacy.frames.some((f) => f.type === "choices_settled")).toBe(false);
    (releasePermPrompt as (() => void) | null)?.();
    await waitFor(() => !manager.getStateSnapshot().turnBusy);
  });

  it("AV4: Issue #40 RPC unicast invariants remain intact — single socket only, target correlator enforced, no re-broadcast on timeout", async () => {
    const wsA = makeMockWs({
      tokenHash: "hash-rpc-A",
      lastSeenMs: Date.now() - 5000,
      lastInteractionMs: Date.now(), // A is active via interaction
    });
    const wsB = makeMockWs({
      tokenHash: "hash-rpc-B",
      lastSeenMs: Date.now() + 5000, // B has newer lastSeen, no interaction
    });
    clients.add(wsA);
    clients.add(wsB);

    const mcpServer = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcpServer, { mode: "channel" });

    // Timeout on wsA must NOT re-broadcast to wsB
    const callP = callMcpTool(mcpServer, "call_phone_tool", {
      name: "slow_tool",
      timeout_seconds: 0.1,
    });
    await waitFor(() => wsA.frames.length === 1);
    const req = wsA.frames[0]!;
    expect(wsB.frames.length).toBe(0);

    // Non-target device wsB cannot resolve wsA's request
    expect(
      correlator.resolve(
        String(req.request_id),
        { type: "tool_call_result", request_id: req.request_id, success: true },
        "hash-rpc-B",
      ),
    ).toBe(false);

    const timeoutRes = await callP;
    expect(timeoutRes.isError).toBe(true);
    expect((timeoutRes.content[0] as { text: string }).text).toContain("hash-rpc-A");
    expect(wsA.frames.length).toBe(1);
    expect(wsB.frames.length).toBe(0);
  });

  it("AV1 & AV2 control/HTTP edge cases: session_resume, session_set_model, cancel_turn, questions_batch_result, host_run_*, and POST / update affinity/interaction; list_tools_result and mismatched cancel_turn do not", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-av2-ctrl-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const tokenA = "ctrl-token-A";
    const tokenB = "ctrl-token-B";
    const hashA = hashToken(tokenA);
    const hashB = hashToken(tokenB);
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    let sessSeq = 0;
    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:45903/mcp",
      mcpToken: "tok",
      instanceId: "inst-av2-ctrl",
      transportFactory: () =>
        new FakeAcpTransport((msg, peer) => {
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } },
              },
            });
          } else if (msg.method === "session/new") {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: `ctrl-sess-${++sessSeq}`,
                models: {
                  currentModelId: "m1",
                  availableModels: [
                    { modelId: "m1", name: "Model 1" },
                    { modelId: "m2", name: "Model 2" },
                  ],
                },
              },
            });
          } else if (msg.method === "session/resume") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/set_model") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/list") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } });
          } else if (msg.method === "session/prompt") {
            peer.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }),
      auditFn: async () => {},
    });
    cleanups.push(() => manager.shutdown());

    const bridge = startHttpBridge(manager.getInboundHandlers(), {
      port: 0,
      mode: "daemon",
    });
    cleanups.push(() => bridge.stop(true));

    const connA = await openRealWs(bridge.port!, tokenA);
    await new Promise((r) => setTimeout(r, 15));
    const connB = await openRealWs(bridge.port!, tokenB);
    cleanups.push(() => connA.ws.close());
    cleanups.push(() => connB.ws.close());
    await waitFor(() => clients.size === 2);

    // 1. session_new on Phone A -> ctrl-sess-1 belongs to hashA
    connA.ws.send(JSON.stringify({ type: "session_new", requestId: "cn-1" }));
    await waitFor(() => manager.getAttributionSessionId() === "ctrl-sess-1");
    expect(manager.getSessionDeviceId("ctrl-sess-1")).toBe(hashA);
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashA);

    // 2. session_set_model on Phone B -> switches affinity for ctrl-sess-1 to hashB & updates lastInteractionAt
    await new Promise((r) => setTimeout(r, 15));
    connB.ws.send(
      JSON.stringify({
        type: "session_set_model",
        sessionId: "ctrl-sess-1",
        modelId: "m2",
        requestId: "cm-1",
      }),
    );
    await waitFor(() => manager.getSessionDeviceId("ctrl-sess-1") === hashB);
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashB);

    // 3. Mismatched cancel_turn from Phone A must NOT steal ctrl-sess-1 affinity
    await new Promise((r) => setTimeout(r, 15));
    connA.ws.send(
      JSON.stringify({ type: "cancel_turn", sessionId: "wrong-session" }),
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(manager.getSessionDeviceId("ctrl-sess-1")).toBe(hashB);

    // Matching cancel_turn from Phone A updates ctrl-sess-1 affinity to hashA
    connA.ws.send(
      JSON.stringify({ type: "cancel_turn", sessionId: "ctrl-sess-1" }),
    );
    await waitFor(() => manager.getSessionDeviceId("ctrl-sess-1") === hashA);

    // 4. session_resume from Phone B updates affinity for resumed session to hashB
    await new Promise((r) => setTimeout(r, 15));
    connB.ws.send(
      JSON.stringify({
        type: "session_resume",
        sessionId: "ctrl-sess-1",
        requestId: "cr-1",
      }),
    );
    await waitFor(() => manager.getSessionDeviceId("ctrl-sess-1") === hashB);

    // 5. list_tools_result on Phone A must NOT update lastInteractionAt
    await new Promise((r) => setTimeout(r, 15));
    const listWaiter = correlator.register("lt-1", 5000, hashA);
    connA.ws.send(
      JSON.stringify({
        type: "list_tools_result",
        request_id: "lt-1",
        tools: [],
      }),
    );
    await listWaiter;
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashB);

    // 6. questions_batch_result on Phone A DOES update lastInteractionAt
    await new Promise((r) => setTimeout(r, 15));
    const qbWaiter = correlator.register("qb-1", 5000, hashA);
    connA.ws.send(
      JSON.stringify({
        type: "questions_batch_result",
        request_id: "qb-1",
        answers: [{ header: "Q", selected: ["A"] }],
        cancelled: false,
      }),
    );
    await qbWaiter;
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashA);

    // 7. HTTP POST / with Bearer tokenB updates lastInteractionAt & session affinity
    await new Promise((r) => setTimeout(r, 15));
    const postRes = await fetch(`http://127.0.0.1:${bridge.port}/`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ message: "http turn from B" }),
    });
    expect(postRes.status).toBe(200);
    await waitFor(() => manager.getSessionDeviceId("ctrl-sess-1") === hashB);
    expect(getMostRecentlyActiveClient()?.data?.tokenHash).toBe(hashB);

    // 8. Explicit unknown device fails closed even when session affinity exists
    const mcpServer = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcpServer, {
      mode: "daemon",
      requestAcpSessionId: "ctrl-sess-1",
      getSessionDeviceId: (sid) => manager.getSessionDeviceId(sid),
    });
    const badTarget = await callMcpTool(mcpServer, "call_phone_tool", {
      name: "list_events",
      device: "missing-device-hash",
    });
    expect(badTarget.isError).toBe(true);
    expect((badTarget.content[0] as { text: string }).text).toContain(
      "device 'missing-device-hash' not found",
    );
  });
});
