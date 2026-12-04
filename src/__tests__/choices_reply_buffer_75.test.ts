import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { addToAllowlist, hashToken, removeFromAllowlist } from "../allowlist.js";
import { startDaemon } from "../daemon.js";
import {
  clients,
  correlator,
  deliverChoicesFrame,
  replyBuffer,
  startHttpBridge,
  type InboundHandlers,
} from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";
import { ReplyBuffer } from "../reply_buffer.js";
import type { HitlWebSocket } from "../types.js";

class FakeAcpTransport implements AcpTransport {
  readonly pid = 77875;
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
          result: { sessionId: "sess-75" },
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

async function openRealWs(
  port: number | undefined,
  query: string,
): Promise<{
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
}> {
  if (port === undefined) throw new Error("bridge port undefined");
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

function createChannelCallTool(onChoicesPresented?: (id: string, acpSessionId?: string | null) => void) {
  const mcpServer = new Server(
    { name: "hitl-channel-test-75", version: "0.1.0" },
    {
      capabilities: {
        experimental: { "claude/channel": {} },
        tools: {},
      },
    },
  );
  registerHitlTools(mcpServer, {
    mode: "channel",
    ...(onChoicesPresented ? { onChoicesPresented } : {}),
  });
  const handler = (mcpServer as unknown as {
    _requestHandlers: Map<string, (req: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>>;
  })._requestHandlers.get("tools/call");
  if (!handler) throw new Error("tools/call handler missing");
  return (name: string, args: Record<string, unknown>) =>
    handler({
      method: "tools/call",
      params: { name, arguments: args },
    });
}

describe("Issue #75: choices frames routed through ReplyBuffer", () => {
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

  it("AV1: present_choices_to_hitl & perm-* route through ReplyBuffer and ACK cleanly with zero unknown-id warnings", async () => {
    const tokenA = "av1-choices-token-A";
    const tokenB = "av1-choices-token-B";
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    const capturedStderr: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      capturedStderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    cleanups.push(() => {
      process.stderr.write = origWrite;
    });

    const bridge = startHttpBridge(
      { async onInbound() {}, async onPairingCode() {} } as unknown as InboundHandlers,
      { port: 0 },
    );
    cleanups.push(() => bridge.stop(true));

    const connA = await openRealWs(bridge.port, `token=${tokenA}`);
    const connB = await openRealWs(bridge.port, `token=${tokenB}`);
    cleanups.push(() => connA.ws.close());
    await waitFor(() => clients.size === 2);

    // Briefly disconnect Phone B before choices are sent.
    connB.ws.close();
    await waitFor(() => clients.size === 1);

    const callTool = createChannelCallTool();
    const res = await callTool("present_choices_to_hitl", {
      prompt: "Pick deployment ring",
      choices: ["Canary", "Prod"],
      multi_select: false,
    });
    expect(res.isError).not.toBe(true);
    expect(res.content[0]!.text).toBe("Choices presented to user: Canary, Prod");

    await waitFor(() => connA.frames.some((f) => f.type === "choices"));
    const choiceFrame = connA.frames.find((f) => f.type === "choices")!;
    const choiceId = String(choiceFrame.id);
    expect(choiceId.startsWith("c")).toBe(true);
    expect(choiceFrame.content).toBe("Pick deployment ring");
    expect(choiceFrame.choices).toEqual(["Canary", "Prod"]);
    expect(replyBuffer.size()).toBe(1);

    // Phone A ACKs c... -> committed for A, zero WARN ack for unknown id, retained for offline Phone B.
    connA.ws.send(JSON.stringify({ type: "ack", id: choiceId }));
    await waitFor(() => replyBuffer.peekForDevice(hashToken(tokenA)).length === 0);
    expect(replyBuffer.size()).toBe(1);
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).map((e) => e.payload.id)).toEqual([choiceId]);
    expect(capturedStderr.join("")).not.toContain("WARN ack for unknown id");

    // Permission-style perm-* choice frame also buffers and ACKs cleanly.
    const permRes = deliverChoicesFrame({
      type: "choices",
      category: "permission",
      id: "perm-75-1",
      content: "Allow file write?",
      choices: ["Allow", "Deny"],
      multiSelect: false,
      ts: new Date().toISOString(),
    });
    expect(permRes.delivered).toBe(true);
    await waitFor(() => connA.frames.some((f) => f.id === "perm-75-1"));
    connA.ws.send(JSON.stringify({ type: "ack", id: "perm-75-1" }));
    await waitFor(() => replyBuffer.peekForDevice(hashToken(tokenA)).length === 0);
    expect(capturedStderr.join("")).not.toContain("WARN ack for unknown id");

    // Phone B reconnects -> drains both un-ACKed choices (c... and perm-...), ACKs them cleanly.
    const connB2 = await openRealWs(bridge.port, `token=${tokenB}`);
    cleanups.push(() => connB2.ws.close());
    await waitFor(
      () =>
        connB2.frames.some((f) => f.id === choiceId) &&
        connB2.frames.some((f) => f.id === "perm-75-1"),
    );
    connB2.ws.send(JSON.stringify({ type: "ack", id: choiceId }));
    connB2.ws.send(JSON.stringify({ type: "ack", id: "perm-75-1" }));
    await waitFor(() => replyBuffer.size() === 0);
    expect(capturedStderr.join("")).not.toContain("WARN ack for unknown id");
  });

  it("AV2: buffers untargeted choices on 0 clients, honors explicit known vs unknown device targeting, and persists choices in outbox JSONL across daemon restart", async () => {
    const tokenA = "av2-choices-token-A";
    const tokenB = "av2-choices-token-B";
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    const presented: Array<{ id: string; acpSessionId?: string | null }> = [];
    const callTool = createChannelCallTool((id, acpSessionId) => {
      presented.push({ id, acpSessionId });
    });

    const bridge = startHttpBridge(
      { async onInbound() {}, async onPairingCode() {} } as unknown as InboundHandlers,
      { port: 0 },
    );
    cleanups.push(() => bridge.stop(true));

    // 1. Cold start (0 clients + 0 knownDevices) untargeted present_choices_to_hitl buffers wildcard.
    const coldRes = await callTool("present_choices_to_hitl", {
      prompt: "Cold start pick",
      choices: ["Alpha", "Beta"],
    });
    expect(coldRes.isError).not.toBe(true);
    expect(coldRes.content[0]!.text).toBe("Choices presented to user: Alpha, Beta");
    expect(presented.length).toBe(1);
    const coldId = presented[0]!.id;
    expect(replyBuffer.size()).toBe(1);
    expect(replyBuffer.peek()[0]!.payload.id).toBe(coldId);

    // Phone A connects and receives the cold-start buffered choice, then Phone B connects too.
    const connA = await openRealWs(bridge.port, `token=${tokenA}`);
    await waitFor(() => connA.frames.some((f) => f.id === coldId));
    connA.ws.send(JSON.stringify({ type: "ack", id: coldId }));
    await waitFor(() => replyBuffer.size() === 0);

    const connB = await openRealWs(bridge.port, `token=${tokenB}`);
    cleanups.push(() => connB.ws.close());
    await waitFor(() => clients.size === 2);

    // 2. Both devices disconnect briefly -> untargeted present_choices_to_hitl succeeds as buffered.
    connA.ws.close();
    connB.ws.close();
    await waitFor(() => clients.size === 0);

    const zeroClientsRes = await callTool("present_choices_to_hitl", {
      prompt: "During brief disconnect",
      choices: ["Proceed", "Abort"],
    });
    expect(zeroClientsRes.isError).not.toBe(true);
    expect(zeroClientsRes.content[0]!.text).toBe("Choices presented to user: Proceed, Abort");
    expect(presented.length).toBe(2);
    const briefId = presented[1]!.id;
    expect(replyBuffer.peek().map((e) => e.payload.id)).toEqual([briefId]);

    // Reconnect Phone B -> receives buffered choice and ACKs for B.
    const connB2 = await openRealWs(bridge.port, `token=${tokenB}`);
    cleanups.push(() => connB2.ws.close());
    await waitFor(() => connB2.frames.some((f) => f.id === briefId));
    connB2.ws.send(JSON.stringify({ type: "ack", id: briefId }));
    await waitFor(() => replyBuffer.peekForDevice(hashToken(tokenB)).length === 0);
    // Clean up A's pending entry by reconnecting & ACKing so next step starts cleanly.
    const connA2 = await openRealWs(bridge.port, `token=${tokenA}`);
    await waitFor(() => connA2.frames.some((f) => f.id === briefId));
    connA2.ws.send(JSON.stringify({ type: "ack", id: briefId }));
    await waitFor(() => replyBuffer.size() === 0);

    // 3. Explicit device targeting: Phone A goes offline (known), Phone B stays online ->
    // targeting Phone A buffers ONLY for Phone A and does NOT leak to Phone B.
    connA2.ws.close();
    await waitFor(() => clients.size === 1);

    const targetHashA = hashToken(tokenA);
    const targetRes = await callTool("present_choices_to_hitl", {
      prompt: "Secret choice for A",
      choices: ["Yes", "No"],
      device: targetHashA,
    });
    expect(targetRes.isError).not.toBe(true);
    expect(targetRes.content[0]!.text).toBe("Choices presented to user: Yes, No");
    const secretId = presented[2]!.id;

    // Also verify direct deliverChoicesFrame return metadata for explicit offline known device.
    const directTargetRes = deliverChoicesFrame(
      {
        type: "choices",
        category: "choice",
        id: "c-direct-target-A",
        content: "Direct targeted",
        choices: ["Only A"],
        multiSelect: false,
        ts: new Date().toISOString(),
      },
      targetHashA,
    );
    expect(directTargetRes).toEqual({
      delivered: true,
      buffered: true,
      deliveredCount: 0,
      targetDevice: targetHashA,
      targetDevices: [targetHashA],
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(connB2.frames.some((f) => f.id === secretId || f.id === "c-direct-target-A")).toBe(false);
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).length).toBe(0);
    expect(replyBuffer.peekForDevice(targetHashA).map((e) => e.payload.id)).toEqual([
      secretId,
      "c-direct-target-A",
    ]);

    const connA3 = await openRealWs(bridge.port, `token=${tokenA}`);
    cleanups.push(() => connA3.ws.close());
    await waitFor(
      () =>
        connA3.frames.some((f) => f.id === secretId) &&
        connA3.frames.some((f) => f.id === "c-direct-target-A"),
    );
    connA3.ws.send(JSON.stringify({ type: "ack", id: secretId }));
    connA3.ws.send(JSON.stringify({ type: "ack", id: "c-direct-target-A" }));
    await waitFor(() => replyBuffer.size() === 0);

    // 4. Unknown explicit device still fails closed with isError: true and does not buffer.
    const unknownRes = await callTool("present_choices_to_hitl", {
      prompt: "Should fail",
      choices: ["Ok"],
      device: "nonexistent-device-hash",
    });
    expect(unknownRes.isError).toBe(true);
    expect(unknownRes.content[0]!.text).toContain("device 'nonexistent-device-hash' not found or not connected");
    expect(replyBuffer.size()).toBe(0);

    // 5. Durable outbox JSONL persistence across real startDaemon restart.
    connA3.ws.close();
    connB2.ws.close();
    bridge.stop(true);
    clients.clear();

    const daemonDir = mkdtempSync(join(process.env.HOME!, "hitl-av2-choices-daemon-"));
    cleanups.push(() => rmSync(daemonDir, { recursive: true, force: true }));

    const d1 = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: daemonDir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: () => new FakeAcpTransport(),
    });
    const d1A = await openRealWs(d1.port, `token=${tokenA}`);
    await waitFor(() => clients.size === 1);
    d1A.ws.close();
    await waitFor(() => clients.size === 0);

    const persistedChoiceRes = deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-survives-restart",
      content: "Deploy release now?",
      choices: ["Deploy", "Wait"],
      multiSelect: false,
      ts: new Date().toISOString(),
    });
    expect(persistedChoiceRes.delivered).toBe(true);
    expect(persistedChoiceRes.buffered).toBe(true);
    expect(replyBuffer.size()).toBe(1);

    await d1.shutdown();
    expect(replyBuffer.size()).toBe(0);

    const d2 = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: daemonDir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: () => new FakeAcpTransport(),
    });
    cleanups.push(() => d2.shutdown());
    expect(replyBuffer.size()).toBe(1);
    expect(replyBuffer.peek()[0]!.payload.type).toBe("choices");

    const d2A = await openRealWs(d2.port, `token=${tokenA}`);
    cleanups.push(() => d2A.ws.close());
    await waitFor(() => d2A.frames.some((f) => f.id === "c-survives-restart"));
    const replayed = d2A.frames.find((f) => f.id === "c-survives-restart")!;
    expect(replayed.content).toBe("Deploy release now?");
    expect(replayed.choices).toEqual(["Deploy", "Wait"]);
    d2A.ws.send(JSON.stringify({ type: "ack", id: "c-survives-restart" }));
    await waitFor(() => replyBuffer.size() === 0);

    // 6. P1 guard: if an explicitly targeted client lacks a deviceKey and ws.send fails,
    // deliverChoicesFrame must NOT push a wildcard / all-knownDevices entry or leave orphans.
    replyBuffer.resetInMemory();
    replyBuffer.touchDevice("other-known-device");
    let tokenReads = 0;
    const flakyWs: HitlWebSocket = {
      readyState: 1,
      data: {
        get tokenHash() {
          tokenReads += 1;
          // Return match for getMostRecentlyActiveClient(explicit) read #1, then undefined on getClientDeviceKey.
          return tokenReads <= 1 ? "flaky-explicit-hash" : undefined;
        },
      },
      send() {
        return 0;
      },
    };
    clients.add(flakyWs);
    try {
      const noKeyFailRes = deliverChoicesFrame(
        {
          type: "choices",
          category: "choice",
          id: "c-no-key-fail",
          content: "No leak",
          choices: ["Ok"],
          multiSelect: false,
          ts: new Date().toISOString(),
        },
        "flaky-explicit-hash",
      );
      expect(noKeyFailRes.delivered).toBe(false);
      expect(replyBuffer.size()).toBe(0);
      expect(replyBuffer.peekForDevice("other-known-device")).toEqual([]);
    } finally {
      clients.delete(flakyWs);
      replyBuffer.resetInMemory();
    }
  });

  it("AV3: evicts answered/cancelled/superseded choices across devices in daemon and channel modes while preserving un-answered choices on shutdown", async () => {
    const tokenA = "av3-choices-token-A";
    const tokenB = "av3-choices-token-B";
    await addToAllowlist(tokenA);
    await addToAllowlist(tokenB);
    cleanups.push(() => removeFromAllowlist(tokenA));
    cleanups.push(() => removeFromAllowlist(tokenB));

    // --- Part A: Daemon mode (AcpSessionManager) ---
    const bridge = startHttpBridge(
      { async onInbound() {}, async onPairingCode() {} } as unknown as InboundHandlers,
      { port: 0 },
    );
    cleanups.push(() => bridge.stop(true));

    const connA = await openRealWs(bridge.port, `token=${tokenA}`);
    const connB = await openRealWs(bridge.port, `token=${tokenB}`);
    cleanups.push(() => connA.ws.close());
    await waitFor(() => clients.size === 2);

    // Offline Phone B so it never ACKs the choices below.
    connB.ws.close();
    await waitFor(() => clients.size === 1);

    const transport = new FakeAcpTransport();
    const manager = new AcpSessionManager({
      harness: "agy",
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "test-token-75",
      instanceId: "inst-av3-75",
      transportFactory: () => transport,
      auditFn: async () => {},
    });
    cleanups.push(() => manager.shutdown());
    const handlers = manager.getInboundHandlers();

    // Establish initial session "sess-75" once.
    await handlers.onInbound({ text: "hello", meta: {} });
    replyBuffer.drain();

    // 1. Exact choice_response evicts c-daemon-exact without needing ACK from Phone B.
    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-daemon-exact",
      content: "Choose region",
      choices: ["us-east1", "europe-west1"],
      multiSelect: false,
      acpSessionId: "sess-75",
      ts: new Date().toISOString(),
    });
    manager.onChoicesPresented("c-daemon-exact", "sess-75");
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).map((e) => e.payload.id)).toEqual(["c-daemon-exact"]);

    await handlers.onInbound({
      text: "us-east1",
      meta: {
        type: "choice_response",
        choices_id: "c-daemon-exact",
        option_id: "0",
        acp_session_id: "sess-75",
      },
    });
    expect(replyBuffer.peek().some((e) => e.payload.id === "c-daemon-exact")).toBe(false);
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).some((e) => e.payload.id === "c-daemon-exact")).toBe(false);
    replyBuffer.drain();

    // 2. Legacy omit-choices_id choice_response settles oldest open choice, and a subsequent
    // non-choice prompt clears/evicts any remaining superseded open choices.
    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-legacy-1",
      content: "Continue?",
      choices: ["Yes", "No"],
      multiSelect: false,
      acpSessionId: "sess-75",
      ts: new Date().toISOString(),
    });
    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-superseded-2",
      content: "Or pick color?",
      choices: ["Red", "Blue"],
      multiSelect: false,
      acpSessionId: "sess-75",
      ts: new Date().toISOString(),
    });
    manager.onChoicesPresented("c-legacy-1", "sess-75");
    manager.onChoicesPresented("c-superseded-2", "sess-75");
    expect(replyBuffer.peek().filter((e) => e.payload.type === "choices").length).toBe(2);

    await handlers.onInbound({
      text: "Yes",
      meta: { type: "choice_response", acp_session_id: "sess-75" },
    });
    expect(replyBuffer.peek().some((e) => e.payload.id === "c-legacy-1")).toBe(false);
    expect(replyBuffer.peek().some((e) => e.payload.id === "c-superseded-2")).toBe(true);

    // Follow-up regular prompt supersedes the remaining open choice via clearOpenUserChoices().
    await handlers.onInbound({
      text: "never mind, continue normally",
      meta: { acp_session_id: "sess-75" },
    });
    await waitFor(() => replyBuffer.peek().filter((e) => e.payload.type === "choices").length === 0);
    replyBuffer.drain();

    // 3. Stale choices_id answer ("approval expired or already resolved") still evicts if somehow present.
    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-stale-3",
      content: "Stale card",
      choices: ["Ok"],
      multiSelect: false,
      acpSessionId: "sess-75",
      ts: new Date().toISOString(),
    });
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).map((e) => e.payload.id)).toEqual(["c-stale-3"]);
    await handlers.onInbound({
      text: "Ok",
      meta: { type: "choice_response", choices_id: "c-stale-3", acp_session_id: "sess-75" },
    });
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).some((e) => e.payload.id === "c-stale-3")).toBe(false);
    // Drain standalone "approval expired or already resolved" reply before next check.
    replyBuffer.drain();

    // 4a. Pending ACP permission (perm-*) is buffered and evicted across devices on /cancel.
    transport.emit({
      jsonrpc: "2.0",
      id: 9001,
      method: "session/request_permission",
      params: {
        sessionId: "sess-75",
        toolCall: { toolCallId: "tc-9001", title: "Run build check" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    });
    await waitFor(() =>
      replyBuffer.peekForDevice(hashToken(tokenB)).some((e) => e.payload.id.startsWith("perm-")),
    );
    const permEntry = replyBuffer.peek().find((e) => e.payload.id.startsWith("perm-"))!;
    await handlers.onInbound({
      text: "/cancel",
      meta: { acp_session_id: "sess-75" },
    });
    await waitFor(() => !replyBuffer.peek().some((e) => e.payload.id === permEntry.payload.id));
    replyBuffer.drain();

    // 4b. /new calls clearOpenUserChoices(), evicting open c-* choices across all devices.
    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-open-on-new",
      content: "Pick before /new",
      choices: ["A", "B"],
      multiSelect: false,
      acpSessionId: "sess-75",
      ts: new Date().toISOString(),
    });
    manager.onChoicesPresented("c-open-on-new", "sess-75");
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).some((e) => e.payload.id === "c-open-on-new")).toBe(true);
    await handlers.onInbound({
      text: "/new",
      meta: {},
    });
    await waitFor(() => !replyBuffer.peek().some((e) => e.payload.id === "c-open-on-new"));
    replyBuffer.drain();

    // Now test shutdown() preserves un-answered c... entry in outbox on disk while clearing in-memory openUserChoiceIds.
    const persistBuf = new ReplyBuffer({ instanceId: "av3-shutdown-preserve" });
    persistBuf.touchDevice(hashToken(tokenB));
    persistBuf.push({
      type: "choices",
      category: "choice",
      id: "c-unanswered-shutdown",
      content: "Still awaiting answer",
      choices: ["Go", "Stop"],
      multiSelect: false,
      ts: new Date().toISOString(),
    });
    const manager2 = new AcpSessionManager({
      harness: "agy",
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "test-token-75",
      instanceId: "inst-av3-75-2",
      transportFactory: () => new FakeAcpTransport(),
      auditFn: async () => {},
      commitReplyByIdFn: (id) => persistBuf.commitById(id),
    });
    manager2.onChoicesPresented("c-unanswered-shutdown", "sess-75");
    await manager2.shutdown();
    const reloaded = new ReplyBuffer({ instanceId: "av3-shutdown-preserve" });
    expect(reloaded.peekForDevice(hashToken(tokenB)).map((e) => e.payload.id)).toEqual([
      "c-unanswered-shutdown",
    ]);

    // Phone B reconnects to bridge -> receives ZERO stale daemon choice cards from steps 1-4!
    const connB2 = await openRealWs(bridge.port, `token=${tokenB}`);
    cleanups.push(() => connB2.ws.close());
    await new Promise((r) => setTimeout(r, 40));
    expect(connB2.frames.filter((f) => f.type === "choices")).toEqual([]);

    // --- Part B: Channel mode (real MCP Server: HTTP POST / and WS choice_response evict settled choice) ---
    connB2.ws.close();
    connA.ws.close();
    bridge.stop(true);
    await waitFor(() => clients.size === 0);
    replyBuffer.resetInMemory();

    const channelNotifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    const channelMcpServer = new Server(
      { name: "hitl-channel-mode-test-75", version: "0.1.0" },
      {
        capabilities: {
          experimental: { "claude/channel": {} },
          tools: {},
        },
      },
    );
    (channelMcpServer as unknown as {
      notification: (payload: { method: string; params: Record<string, unknown> }) => Promise<void>;
    }).notification = async (payload) => {
      channelNotifications.push(payload);
    };
    const chanBridge = startHttpBridge(channelMcpServer, { port: 0 });
    cleanups.push(() => chanBridge.stop(true));

    const chanA = await openRealWs(chanBridge.port, `token=${tokenA}`);
    const chanB = await openRealWs(chanBridge.port, `token=${tokenB}`);
    cleanups.push(() => chanA.ws.close());
    await waitFor(() => clients.size === 2);

    chanB.ws.close();
    await waitFor(() => clients.size === 1);

    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-channel-ws",
      content: "Channel WS question",
      choices: ["One", "Two"],
      multiSelect: false,
      ts: new Date().toISOString(),
    });
    deliverChoicesFrame({
      type: "choices",
      category: "choice",
      id: "c-channel-http",
      content: "Channel HTTP question",
      choices: ["Three", "Four"],
      multiSelect: false,
      ts: new Date().toISOString(),
    });
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).map((e) => e.payload.id)).toEqual([
      "c-channel-ws",
      "c-channel-http",
    ]);

    // Answer first over WebSocket.
    chanA.ws.send(
      JSON.stringify({
        type: "choice_response",
        message: "One",
        choices_id: "c-channel-ws",
        option_id: "0",
      }),
    );
    // Answer second over HTTP POST /.
    const httpRes = await fetch(`http://127.0.0.1:${chanBridge.port}/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        message: "Three",
        choices_id: "c-channel-http",
        option_id: "0",
      }),
    });
    expect(httpRes.status).toBe(200);

    await waitFor(() => channelNotifications.length === 2);
    await waitFor(() => replyBuffer.size() === 0);
    expect(replyBuffer.peekForDevice(hashToken(tokenB)).length).toBe(0);

    // Offline Phone B reconnects -> receives zero stale choice cards.
    const chanB2 = await openRealWs(chanBridge.port, `token=${tokenB}`);
    cleanups.push(() => chanB2.ws.close());
    await new Promise((r) => setTimeout(r, 40));
    expect(chanB2.frames.filter((f) => f.type === "choices")).toEqual([]);
  });
});
