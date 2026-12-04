import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { addToAllowlist, hashToken, removeFromAllowlist } from "../allowlist.js";
import {
  clients,
  isVoiceModeActive,
  normalizeInboundPayload,
  replyBuffer,
  resetVoiceModeStateForTests,
  setVoiceModeState,
  startHttpBridge,
  type InboundMessage,
} from "../http_bridge.js";
import {
  prependVoiceModePrefix,
  sendChannelNotification,
  VOICE_MODE_PREFIX,
} from "../notification.js";
import type { HitlWebSocket } from "../types.js";

class MockAcpTransport implements AcpTransport {
  readonly pid = 77777;
  sent: Array<Record<string, unknown>> = [];
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<
    (code: number | null, signal: NodeJS.Signals | null) => void
  > = [];
  closed = false;

  constructor(
    private readonly onOutbound: (
      msg: Record<string, unknown>,
      peer: MockAcpTransport,
    ) => void,
  ) {}

  send(line: string): void {
    if (this.closed) return;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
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

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for predicate");
}

async function openWs(port: number, token: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (err) => reject(err);
  });
  return ws;
}

describe("SPEC-HITL-APP-10841 Phase 3 — voice mode propagation, async wake-ups & multi-device isolation (AV9)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "hitl-voice-10841-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    resetVoiceModeStateForTests();
    replyBuffer.drain();
    clients.clear();
  });

  describe("normalizeInboundPayload interaction_mode extraction", () => {
    it("preserves top-level interaction_mode on user_message even when body.metadata is absent", () => {
      const voiceRes = normalizeInboundPayload({
        type: "user_message",
        content: "What is the deploy status?",
        id: "msg-1",
        interaction_mode: "voice",
      });
      expect(voiceRes.metadata).toBeUndefined();
      expect(voiceRes.meta.interaction_mode).toBe("voice");
      expect(voiceRes.text).toBe("What is the deploy status?");

      const textRes = normalizeInboundPayload({
        type: "user_message",
        content: "Typed follow-up",
        interaction_mode: "  Text  ",
      });
      expect(textRes.meta.interaction_mode).toBe("text");
    });

    it("extracts nested metadata.interaction_mode and voice_mode boolean fallback cleanly", () => {
      const nestedRes = normalizeInboundPayload({
        type: "user_message",
        content: "From nested meta",
        metadata: { interaction_mode: "VOICE" },
      });
      expect(nestedRes.meta.interaction_mode).toBe("voice");

      const boolRes = normalizeInboundPayload({
        type: "user_message",
        content: "Legacy voice flag",
        voice_mode: true,
      });
      expect(boolRes.meta.interaction_mode).toBe("voice");

      const nestedBoolRes = normalizeInboundPayload({
        type: "user_message",
        content: "Nested legacy voice flag",
        metadata: { voice_mode: true },
      });
      expect(nestedBoolRes.meta.interaction_mode).toBe("voice");

      // Top-level explicit text takes precedence over legacy voice_mode / nested voice
      const overrideRes = normalizeInboundPayload({
        type: "user_message",
        content: "Explicit text override",
        interaction_mode: "text",
        voice_mode: true,
        metadata: { interaction_mode: "voice" },
      });
      expect(overrideRes.meta.interaction_mode).toBe("text");

      // Invalid values are dropped rather than leaked into meta
      const invalidRes = normalizeInboundPayload({
        type: "user_message",
        content: "Bogus mode",
        interaction_mode: "telepathy",
        metadata: { interaction_mode: "whisper" },
      });
      expect(invalidRes.meta.interaction_mode).toBeUndefined();
    });
  });

  describe("channel mode (http_bridge -> sendChannelNotification)", () => {
    it("sendChannelNotification sets interaction_mode='voice' and prepends prefix without double-prepending", async () => {
      const sent: Array<{ method: string; params: any }> = [];
      const mockMcp = {
        notification: async (payload: { method: string; params: any }) => {
          sent.push(payload);
        },
      } as unknown as Server;

      await sendChannelNotification(mockMcp, "Hello from voice", {
        sender_id: "phone",
        interaction_mode: "voice",
      });
      await sendChannelNotification(
        mockMcp,
        `${VOICE_MODE_PREFIX}Already prefixed`,
        {
          sender_id: "phone",
          interaction_mode: "voice",
        },
      );
      await sendChannelNotification(mockMcp, "Plain text", {
        sender_id: "phone",
      });

      expect(sent.length).toBe(3);
      expect(sent[0]!.params.meta.interaction_mode).toBe("voice");
      expect(sent[0]!.params.content).toBe(
        "[INTERACTION_MODE: voice]\nHello from voice",
      );

      expect(sent[1]!.params.meta.interaction_mode).toBe("voice");
      expect(sent[1]!.params.content).toBe(
        "[INTERACTION_MODE: voice]\nAlready prefixed",
      );

      expect(sent[2]!.params.meta.interaction_mode).toBeUndefined();
      expect(sent[2]!.params.content).toBe("Plain text");
    });

    it("injects interaction_mode='voice' & prefix on inbound interaction_mode='voice' and active session_voice_mode, and clears on disable/text", async () => {
      const tokenA = `tok-ch-a-${crypto.randomUUID()}`;
      const tokenB = `tok-ch-b-${crypto.randomUUID()}`;
      await addToAllowlist(tokenA);
      await addToAllowlist(tokenB);
      cleanups.push(async () => {
        await removeFromAllowlist(tokenA);
        await removeFromAllowlist(tokenB);
      });

      const notifications: Array<{ content: string; meta: Record<string, string> }> =
        [];
      const mockMcp = {
        notification: async (payload: {
          method: string;
          params: { content: string; meta: Record<string, string> };
        }) => {
          notifications.push(payload.params);
        },
      } as unknown as Server;

      const server = startHttpBridge(mockMcp, { port: 0, mode: "channel" });
      cleanups.push(() => server.stop(true));
      const port = server.port!;

      const wsA = await openWs(port, tokenA);
      const wsB = await openWs(port, tokenB);
      cleanups.push(() => {
        wsA.close();
        wsB.close();
      });

      // 1. Direct per-turn interaction_mode: "voice" on user_message (no metadata)
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "One-off voice query",
          interaction_mode: "voice",
        }),
      );
      await waitFor(() => notifications.length === 1);
      expect(notifications[0]!.meta.interaction_mode).toBe("voice");
      expect(notifications[0]!.content).toBe(
        "[INTERACTION_MODE: voice]\nOne-off voice query",
      );

      // 2. Enable session_voice_mode on Device A (should NOT emit a chat notification itself)
      wsA.send(JSON.stringify({ type: "session_voice_mode", enabled: true }));
      await waitFor(() => isVoiceModeActive(undefined, hashToken(tokenA)));
      expect(notifications.length).toBe(1);

      // Subsequent message from Device A without interaction_mode gets voice attribute + prefix
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Follow-up in voice loop",
        }),
      );
      await waitFor(() => notifications.length === 2);
      expect(notifications[1]!.meta.interaction_mode).toBe("voice");
      expect(notifications[1]!.content).toBe(
        "[INTERACTION_MODE: voice]\nFollow-up in voice loop",
      );

      // Device B (not in voice mode) sending a plain message does NOT inherit Device A's voice mode
      wsB.send(
        JSON.stringify({
          type: "user_message",
          content: "Plain message from Device B",
        }),
      );
      await waitFor(() => notifications.length === 3);
      expect(notifications[2]!.meta.interaction_mode).toBeUndefined();
      expect(notifications[2]!.content).toBe("Plain message from Device B");

      // Device A disables voice mode via explicit interaction_mode: "text"
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Back to typing",
          interaction_mode: "text",
        }),
      );
      await waitFor(() => notifications.length === 4);
      expect(isVoiceModeActive(undefined, hashToken(tokenA))).toBe(false);
      expect(notifications[3]!.meta.interaction_mode).toBe("text");
      expect(notifications[3]!.content).toBe("Back to typing");

      // Next message from Device A without interaction_mode stays plain text
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Still plain text",
        }),
      );
      await waitFor(() => notifications.length === 5);
      expect(notifications[4]!.meta.interaction_mode).toBeUndefined();
      expect(notifications[4]!.content).toBe("Still plain text");

      // POST / fallback also respects interaction_mode: "voice"
      const postRes = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "user_message",
          content: "Voice over HTTP",
          interaction_mode: "voice",
        }),
      });
      expect(postRes.status).toBe(200);
      await waitFor(() => notifications.length === 6);
      expect(notifications[5]!.meta.interaction_mode).toBe("voice");
      expect(notifications[5]!.content).toBe(
        "[INTERACTION_MODE: voice]\nVoice over HTTP",
      );

      // Channel mode respects per-session text opt-out when wildcard voice mode is active
      wsA.send(JSON.stringify({ type: "session_voice_mode", enabled: true }));
      await waitFor(() => isVoiceModeActive("ch-sess-1", hashToken(tokenA)));
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Opt ch-sess-1 into text",
          interaction_mode: "text",
          sessionId: "ch-sess-1",
        }),
      );
      await waitFor(() => notifications.length === 7);
      expect(notifications[6]!.content).toBe("Opt ch-sess-1 into text");

      // Subsequent plain message in opted-out ch-sess-1 stays plain text
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Still plain in ch-sess-1",
          sessionId: "ch-sess-1",
        }),
      );
      await waitFor(() => notifications.length === 8);
      expect(notifications[7]!.meta.interaction_mode).toBeUndefined();
      expect(notifications[7]!.content).toBe("Still plain in ch-sess-1");

      // Another session (ch-sess-2) still inherits the device wildcard voice mode
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Voice in ch-sess-2",
          sessionId: "ch-sess-2",
        }),
      );
      await waitFor(() => notifications.length === 9);
      expect(notifications[8]!.meta.interaction_mode).toBe("voice");
      expect(notifications[8]!.content).toBe(
        "[INTERACTION_MODE: voice]\nVoice in ch-sess-2",
      );
    });
  });

  describe("daemon mode (buildPromptBlocks, handlePhoneRunWake, drainInteractiveSessionQueue, worker isolation)", () => {
    it("injects [INTERACTION_MODE: voice] on active turns, active wake-ups, and non-active interactive wake-ups, and NEVER on Team Channel workers", async () => {
      const dir = makeTempDir();
      let sessCounter = 0;
      const prompts: Array<{ sessionId: string; text: string }> = [];

      const manager = new AcpSessionManager({
        harness: "agy",
        defaultCwd: dir,
        mcpUrl: "http://127.0.0.1:41999/mcp",
        mcpToken: "tok",
        instanceId: "inst-voice-test",
        transportFactory: () =>
          new MockAcpTransport((msg, peer) => {
            if (msg.method === "initialize") {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            } else if (msg.method === "session/new") {
              sessCounter++;
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: `sess-${sessCounter}` },
              });
            } else if (msg.method === "session/prompt") {
              const params = msg.params as {
                sessionId: string;
                prompt: Array<{ type: string; text?: string }>;
              };
              const text = params.prompt
                .filter((b) => b.type === "text")
                .map((b) => b.text ?? "")
                .join("\n");
              prompts.push({ sessionId: params.sessionId, text });
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            }
          }),
        broadcastToCapableFn: () => 1,
      });
      cleanups.push(() => manager.shutdown());

      const handlers = manager.getInboundHandlers();

      // (a1) Active turn with voice mode OFF -> no prefix
      await handlers.onInbound({
        text: "First text turn",
        meta: {},
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 1);
      expect(prompts[0]!.sessionId).toBe("sess-1");
      expect(prompts[0]!.text).toBe("First text turn");
      expect(prompts[0]!.text).not.toContain("[INTERACTION_MODE: voice]");

      // (a2) Active turn with explicit inbound interaction_mode="voice" -> prefixed once
      await handlers.onInbound({
        text: "Direct voice turn",
        meta: { interaction_mode: "voice" },
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 2);
      expect(prompts[1]!.sessionId).toBe("sess-1");
      expect(prompts[1]!.text).toBe(
        "[INTERACTION_MODE: voice]\nDirect voice turn",
      );

      // (a3) Enable session_voice_mode on (dev-A, sess-1); turn without interaction_mode gets prefix
      setVoiceModeState("dev-A", true, "sess-1");
      await handlers.onInbound({
        text: "Session voice turn",
        meta: {},
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 3);
      expect(prompts[2]!.text).toBe(
        "[INTERACTION_MODE: voice]\nSession voice turn",
      );

      // Already-prefixed message is not double-prepended
      await handlers.onInbound({
        text: prependVoiceModePrefix("Already tagged"),
        meta: { interaction_mode: "voice" },
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 4);
      expect(prompts[3]!.text).toBe("[INTERACTION_MODE: voice]\nAlready tagged");
      expect(
        prompts[3]!.text.split("[INTERACTION_MODE: voice]").length - 1,
      ).toBe(1);

      // Device B (not in voice mode) sending on sess-1 does NOT get prefix
      await handlers.onInbound({
        text: "Device B text turn",
        meta: {},
        senderDeviceId: "dev-B",
        senderDeviceKey: "dev-B",
      });
      await waitFor(() => prompts.length === 5);
      expect(prompts[4]!.text).toBe("Device B text turn");

      // Inbound user turn WITHOUT device identity also must NOT inherit Device A's voice mode
      await handlers.onInbound({
        text: "Unidentified device turn",
        meta: {},
      });
      await waitFor(() => prompts.length === 6);
      expect(prompts[5]!.text).toBe("Unidentified device turn");

      // (b1) handlePhoneRunWake on ACTIVE session (sess-1) with voice mode ON for dev-A -> prefixed ONCE
      const ackFrames: Array<Record<string, unknown>> = [];
      const mockWs: HitlWebSocket = {
        readyState: 1,
        data: {
          tokenHash: "dev-A",
          deviceKey: "dev-A",
          features: new Set(["peer_orchestration"]),
        },
        send: (raw: string) => {
          ackFrames.push(JSON.parse(raw) as Record<string, unknown>);
          return raw.length;
        },
      };
      const mockWsB: HitlWebSocket = {
        readyState: 1,
        data: {
          tokenHash: "dev-B",
          deviceKey: "dev-B",
          features: new Set(["peer_orchestration"]),
        },
        send: () => 1,
      };

      // Wake from Device B (not in voice mode) on active sess-1 does NOT inherit Device A's voice mode
      await handlers.onControlFrame!(mockWsB, {
        type: "phone_run_wake",
        event_id: "wake-active-devB",
        run_id: "child-run-b1",
        acp_session_id: "sess-1",
        status: "completed",
        output: "Device B active wake",
      });
      await waitFor(() => prompts.length === 7);
      expect(prompts[6]!.sessionId).toBe("sess-1");
      expect(prompts[6]!.text.startsWith("<phone_agent_event")).toBe(true);
      expect(prompts[6]!.text).not.toContain("[INTERACTION_MODE: voice]");

      await handlers.onControlFrame!(mockWs, {
        type: "phone_run_wake",
        event_id: "wake-active-voice",
        run_id: "child-run-1",
        acp_session_id: "sess-1",
        status: "completed",
        output: "Research finished",
      });
      await waitFor(() => prompts.length === 8);
      expect(prompts[7]!.sessionId).toBe("sess-1");
      expect(prompts[7]!.text.startsWith("[INTERACTION_MODE: voice]\n<phone_agent_event")).toBe(
        true,
      );
      expect(prompts[7]!.text).toContain("Research finished");
      expect(
        prompts[7]!.text.split("[INTERACTION_MODE: voice]").length - 1,
      ).toBe(1);
      expect(
        ackFrames.some(
          (f) => f.type === "host_run_ack" && f.event_id === "wake-active-voice",
        ),
      ).toBe(true);

      // (b2) handlePhoneRunWake on ACTIVE session (sess-1) with voice mode OFF -> no prefix
      setVoiceModeState("dev-A", false, "sess-1");
      await handlers.onControlFrame!(mockWs, {
        type: "phone_run_wake",
        event_id: "wake-active-text",
        run_id: "child-run-2",
        acp_session_id: "sess-1",
        status: "completed",
        output: "Silent research finished",
      });
      await waitFor(() => prompts.length === 9);
      expect(prompts[8]!.sessionId).toBe("sess-1");
      expect(prompts[8]!.text.startsWith("<phone_agent_event")).toBe(true);
      expect(prompts[8]!.text).not.toContain("[INTERACTION_MODE: voice]");

      // (c) Create sess-2 so sess-1 becomes a NON-ACTIVE interactive session, then test drainInteractiveSessionQueue
      await handlers.onInbound({ text: "/new", meta: {} });
      await handlers.onInbound({
        text: "Activate sess-2",
        meta: {},
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 10);
      expect(prompts[9]!.sessionId).toBe("sess-2");

      // Enable voice mode specifically for non-active sess-1 on dev-A
      setVoiceModeState("dev-A", true, "sess-1");
      // Wake from dev-B (not in voice mode) on non-active sess-1 stays plain
      await handlers.onControlFrame!(mockWsB, {
        type: "phone_run_wake",
        event_id: "wake-nonactive-devB",
        run_id: "child-run-b2",
        acp_session_id: "sess-1",
        status: "completed",
        output: "Device B non-active wake",
      });
      await waitFor(() => prompts.length === 11);
      expect(prompts[10]!.sessionId).toBe("sess-1");
      expect(prompts[10]!.text.startsWith("<phone_agent_event")).toBe(true);
      expect(prompts[10]!.text).not.toContain("[INTERACTION_MODE: voice]");

      await handlers.onControlFrame!(mockWs, {
        type: "phone_run_wake",
        event_id: "wake-nonactive-voice",
        run_id: "child-run-3",
        acp_session_id: "sess-1",
        status: "completed",
        output: "Background interactive wake with voice",
      });
      await waitFor(() => prompts.length === 12);
      expect(prompts[11]!.sessionId).toBe("sess-1");
      expect(
        prompts[11]!.text.startsWith(
          "[INTERACTION_MODE: voice]\n<phone_agent_event",
        ),
      ).toBe(true);
      expect(prompts[11]!.text).toContain("Background interactive wake with voice");

      // Non-active interactive session wake-up with voice OFF -> no prefix
      setVoiceModeState("dev-A", false, "sess-1");
      await handlers.onControlFrame!(mockWs, {
        type: "phone_run_wake",
        event_id: "wake-nonactive-text",
        run_id: "child-run-4",
        acp_session_id: "sess-1",
        status: "completed",
        output: "Background interactive wake without voice",
      });
      await waitFor(() => prompts.length === 13);
      expect(prompts[12]!.sessionId).toBe("sess-1");
      expect(prompts[12]!.text.startsWith("<phone_agent_event")).toBe(true);
      expect(prompts[12]!.text).not.toContain("[INTERACTION_MODE: voice]");

      // (d) Team Channel worker sessions MUST NEVER receive [INTERACTION_MODE: voice]
      // even when wildcard voice mode is active on a connected interactive device!
      setVoiceModeState("dev-A", true); // wildcard "*"
      expect(isVoiceModeActive("any-session", "dev-A")).toBe(true);

      await handlers.onControlFrame!(mockWs, {
        type: "host_run_start",
        run_id: "worker-run-1",
        prompt: "Team channel task",
        dispatch_depth: 1,
        message_hop: 0,
      });
      await waitFor(() => prompts.length === 14);
      const workerSessionId = prompts[13]!.sessionId;
      expect(prompts[13]!.text).toBe("Team channel task");
      expect(prompts[13]!.text).not.toContain("[INTERACTION_MODE: voice]");

      // Follow-up phone_run_wake targeting the worker session ALSO must NOT get voice prefix
      await handlers.onControlFrame!(mockWs, {
        type: "phone_run_wake",
        event_id: "wake-worker-1",
        run_id: "worker-child-1",
        acp_session_id: workerSessionId,
        status: "completed",
        output: "Worker subagent done",
      });
      await waitFor(() => prompts.length === 15);
      expect(prompts[14]!.sessionId).toBe(workerSessionId);
      expect(prompts[14]!.text.startsWith("<phone_agent_event")).toBe(true);
      expect(prompts[14]!.text).not.toContain("[INTERACTION_MODE: voice]");

      // Explicit interaction_mode: "text" in daemon mode clears only sender's session voice state
      resetVoiceModeStateForTests();
      setVoiceModeState("dev-A", true, "sess-2");
      setVoiceModeState("dev-B", true, "sess-2");
      await handlers.onInbound({
        text: "Device A exits voice",
        meta: { interaction_mode: "text" },
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 16);
      expect(prompts[15]!.sessionId).toBe("sess-2");
      expect(prompts[15]!.text).toBe("Device A exits voice");
      expect(isVoiceModeActive("sess-2", "dev-A")).toBe(false);
      expect(isVoiceModeActive("sess-2", "dev-B")).toBe(true);
    });

    it("prepends [INTERACTION_MODE: voice] on mid-turn steered voice turns (agy concurrent_prompt)", async () => {
      const dir = makeTempDir();
      const prompts: Array<{ sessionId: string; text: string }> = [];
      const releaseHolder: { fn?: () => void } = {};

      const manager = new AcpSessionManager({
        harness: "agy",
        defaultCwd: dir,
        mcpUrl: "http://127.0.0.1:41998/mcp",
        mcpToken: "tok",
        instanceId: "inst-voice-steer",
        transportFactory: () =>
          new MockAcpTransport((msg, peer) => {
            if (msg.method === "initialize") {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            } else if (msg.method === "session/new") {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: "sess-steer-1" },
              });
            } else if (msg.method === "session/prompt") {
              const params = msg.params as {
                sessionId: string;
                prompt: Array<{ type: string; text?: string }>;
              };
              const text = params.prompt
                .filter((b) => b.type === "text")
                .map((b) => b.text ?? "")
                .join("\n");
              prompts.push({ sessionId: params.sessionId, text });
              if (prompts.length === 1) {
                releaseHolder.fn = () =>
                  peer.emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { stopReason: "end_turn" },
                  });
              } else {
                peer.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { stopReason: "end_turn" },
                });
              }
            }
          }),
        broadcastToCapableFn: () => 1,
      });
      cleanups.push(() => manager.shutdown());

      const handlers = manager.getInboundHandlers();
      setVoiceModeState("dev-A", true);

      // Start first turn (held open)
      void handlers.onInbound({
        text: "Start long task",
        meta: {},
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 1);
      expect(prompts[0]!.text).toBe(
        "[INTERACTION_MODE: voice]\nStart long task",
      );

      // Steer mid-turn while voice mode is active
      await handlers.onInbound({
        text: "Actually prioritize the bug fix",
        meta: {},
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => prompts.length === 2);
      expect(prompts[1]!.text).toBe(
        "[INTERACTION_MODE: voice]\nActually prioritize the bug fix",
      );
      releaseHolder.fn?.();
    });

    it("guards applyInteractiveVoiceMode clear against delayed attachment text turns overwriting newer voice enable", async () => {
      const dir = makeTempDir();
      const prompts: Array<{ sessionId: string; text: string }> = [];
      let attachmentStarted = false;
      const releaseAttachment: { fn?: () => void } = {};

      const manager = new AcpSessionManager({
        harness: "agy",
        defaultCwd: dir,
        mcpUrl: "http://127.0.0.1:41997/mcp",
        mcpToken: "tok",
        instanceId: "inst-voice-att-race",
        processAttachmentsFn: async (text) => {
          attachmentStarted = true;
          await new Promise<void>((resolve) => {
            releaseAttachment.fn = resolve;
          });
          return `${text}\n\n[File: /tmp/doc.txt]`;
        },
        transportFactory: () =>
          new MockAcpTransport((msg, peer) => {
            if (msg.method === "initialize") {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            } else if (msg.method === "session/new") {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: "sess-att-1" },
              });
            } else if (msg.method === "session/prompt") {
              const params = msg.params as {
                sessionId: string;
                prompt: Array<{ type: string; text?: string }>;
              };
              const text = params.prompt
                .filter((b) => b.type === "text")
                .map((b) => b.text ?? "")
                .join("\n");
              prompts.push({ sessionId: params.sessionId, text });
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            }
          }),
        broadcastToCapableFn: () => 1,
      });
      cleanups.push(() => manager.shutdown());

      const handlers = manager.getInboundHandlers();
      // Start with voice mode active on sess-att-1
      setVoiceModeState("dev-A", true, "sess-att-1");

      // Send a text turn with a non-image attachment (blocks in processAttachmentsFn)
      const delayedTurnP = handlers.onInbound({
        text: "Delayed text with attachment",
        attachments: [
          {
            type: "file",
            media_type: "text/plain",
            data: Buffer.from("hello").toString("base64"),
            fileName: "doc.txt",
          },
        ],
        meta: { interaction_mode: "text" },
        senderDeviceId: "dev-A",
        senderDeviceKey: "dev-A",
      });
      await waitFor(() => attachmentStarted);

      // User re-enables voice mode while attachment processing is still pending
      setVoiceModeState("dev-A", true, "sess-att-1");

      // Let attachment processing finish; turn stays text, but newer voice mode stays ON
      releaseAttachment.fn?.();
      await delayedTurnP;
      await waitFor(() => prompts.length === 1);
      expect(prompts[0]!.text).toContain("Delayed text with attachment");
      expect(prompts[0]!.text).not.toContain("[INTERACTION_MODE: voice]");
      expect(isVoiceModeActive("sess-att-1", "dev-A")).toBe(true);
    });
  });

  describe("multi-device isolation over live WebSockets", () => {
    it("isolates per-(deviceKey, sessionId) state across disconnect, disable, and explicit interaction_mode='text'", async () => {
      const tokenA = `tok-iso-a-${crypto.randomUUID()}`;
      const tokenB = `tok-iso-b-${crypto.randomUUID()}`;
      const keyA = hashToken(tokenA);
      const keyB = hashToken(tokenB);
      await addToAllowlist(tokenA);
      await addToAllowlist(tokenB);
      cleanups.push(async () => {
        await removeFromAllowlist(tokenA);
        await removeFromAllowlist(tokenB);
      });

      const received: InboundMessage[] = [];
      const server = startHttpBridge(
        {
          async onInbound(input) {
            received.push(input);
            return { acpSessionId: "sess-1" };
          },
          onPairingCode() {},
        },
        { port: 0, mode: "daemon" },
      );
      cleanups.push(() => server.stop(true));
      const port = server.port!;

      const wsA = await openWs(port, tokenA);
      let wsB = await openWs(port, tokenB);
      cleanups.push(() => {
        wsA.close();
        wsB.close();
      });

      // Device A enables session_voice_mode for sess-1
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => isVoiceModeActive("sess-1", keyA));

      expect(isVoiceModeActive("sess-1", keyA)).toBe(true);
      expect(isVoiceModeActive("sess-1", keyB)).toBe(false);
      expect(isVoiceModeActive("sess-2", keyA)).toBe(false);
      expect(isVoiceModeActive("sess-1")).toBe(true);

      // Malformed session_voice_mode (non-boolean enabled) is ignored safely
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: "yes",
          sessionId: "sess-2",
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(isVoiceModeActive("sess-2", keyA)).toBe(false);
      expect(received.length).toBe(0);

      // Device B sends explicit interaction_mode: "text" -> Device A MUST stay voice-active!
      wsB.send(
        JSON.stringify({
          type: "user_message",
          content: "Device B typing",
          interaction_mode: "text",
        }),
      );
      await waitFor(() => received.length === 1);
      expect(received[0]!.meta.interaction_mode).toBe("text");
      expect(isVoiceModeActive("sess-1", keyA)).toBe(true);
      expect(isVoiceModeActive("sess-1")).toBe(true);

      // Device B disconnects -> Device A MUST stay voice-active!
      wsB.close();
      await waitFor(() => clients.size === 1);
      expect(isVoiceModeActive("sess-1", keyA)).toBe(true);
      expect(isVoiceModeActive("sess-1")).toBe(true);

      // Device B reconnects and enables voice on sess-2; disconnecting B clears ONLY B
      wsB = await openWs(port, tokenB);
      wsB.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-2",
        }),
      );
      await waitFor(() => isVoiceModeActive("sess-2", keyB));
      wsB.close();
      await waitFor(() => !isVoiceModeActive("sess-2", keyB));
      expect(isVoiceModeActive("sess-1", keyA)).toBe(true);

      // Device A sends enabled: false -> clears Device A cleanly
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: false,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => !isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-1")).toBe(false);

      // Device A re-enables voice, then sends explicit interaction_mode: "text" -> clears cleanly
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => isVoiceModeActive("sess-1", keyA));
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Device A switching to text",
          interaction_mode: "text",
        }),
      );
      await waitFor(() => received.length === 2 && !isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-1")).toBe(false);

      // Device A re-enables voice, then disconnects -> clears cleanly on WS close
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => isVoiceModeActive("sess-1", keyA));
      wsA.close();
      await waitFor(() => !isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-1")).toBe(false);
    });

    it("preserves device wildcard voice state while opting out a single session to text", async () => {
      const tokenA = `tok-wild-a-${crypto.randomUUID()}`;
      const keyA = hashToken(tokenA);
      await addToAllowlist(tokenA);
      cleanups.push(async () => {
        await removeFromAllowlist(tokenA);
      });

      const received: InboundMessage[] = [];
      const server = startHttpBridge(
        {
          async onInbound(input) {
            received.push(input);
            return { acpSessionId: "sess-1" };
          },
          onPairingCode() {},
        },
        { port: 0, mode: "daemon" },
      );
      cleanups.push(() => server.stop(true));
      const port = server.port!;

      const wsA = await openWs(port, tokenA);
      cleanups.push(() => wsA.close());

      // Enable device-wide wildcard voice mode (no sessionId)
      wsA.send(JSON.stringify({ type: "session_voice_mode", enabled: true }));
      await waitFor(() => isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-2", keyA)).toBe(true);

      // Switching sess-1 to text via interaction_mode: "text" opts out sess-1 ONLY,
      // preserving wildcard voice mode for other sessions (sess-2) on the same device.
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Text only in sess-1",
          interaction_mode: "text",
        }),
      );
      await waitFor(() => received.length === 1 && !isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-1", keyA)).toBe(false);
      expect(isVoiceModeActive("sess-2", keyA)).toBe(true);

      // Re-enabling sess-1 specifically overrides the text opt-out
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-2", keyA)).toBe(true);

      // Disabling sess-1 explicitly opts out sess-1 again while preserving sess-2
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: false,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => !isVoiceModeActive("sess-1", keyA));
      expect(isVoiceModeActive("sess-2", keyA)).toBe(true);

      // Disabling without sessionId clears all sessions (including wildcard) on Device A
      wsA.send(JSON.stringify({ type: "session_voice_mode", enabled: false }));
      await waitFor(() => !isVoiceModeActive("sess-2", keyA));
      expect(isVoiceModeActive("sess-1", keyA)).toBe(false);
      expect(isVoiceModeActive(undefined, keyA)).toBe(false);
    });

    it("does not let a slow text turn completion overwrite a newer session_voice_mode re-enable", async () => {
      const tokenA = `tok-race-a-${crypto.randomUUID()}`;
      const keyA = hashToken(tokenA);
      await addToAllowlist(tokenA);
      cleanups.push(async () => {
        await removeFromAllowlist(tokenA);
      });

      let inboundStarted = false;
      const releaseInbound: { fn?: () => void } = {};
      const server = startHttpBridge(
        {
          async onInbound() {
            inboundStarted = true;
            await new Promise<void>((resolve) => {
              releaseInbound.fn = resolve;
            });
            return { acpSessionId: "sess-1" };
          },
          onPairingCode() {},
        },
        { port: 0, mode: "daemon" },
      );
      cleanups.push(() => server.stop(true));
      const port = server.port!;

      const wsA = await openWs(port, tokenA);
      cleanups.push(() => wsA.close());

      // Start with voice mode active on sess-1
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-1",
        }),
      );
      await waitFor(() => isVoiceModeActive("sess-1", keyA));

      // Send a text turn whose onInbound stays pending
      wsA.send(
        JSON.stringify({
          type: "user_message",
          content: "Slow text turn",
          interaction_mode: "text",
        }),
      );
      await waitFor(() => inboundStarted);

      // Before the slow text turn finishes, user re-enables voice mode
      wsA.send(
        JSON.stringify({
          type: "session_voice_mode",
          enabled: true,
          sessionId: "sess-1",
        }),
      );
      await new Promise((r) => setTimeout(r, 30));

      // Now let the older text turn resolve; it must NOT erase the newer voice-on state
      releaseInbound.fn?.();
      await new Promise((r) => setTimeout(r, 40));
      expect(isVoiceModeActive("sess-1", keyA)).toBe(true);
    });
  });
});
