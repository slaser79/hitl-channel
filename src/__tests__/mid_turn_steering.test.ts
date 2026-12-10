import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager, HARNESS_REGISTRY } from "../acp_session_manager.js";
import { startDaemon } from "../daemon.js";
import {
  broadcastReply,
  broadcastToCapable,
  clients,
  replyBuffer,
  sendControlToClient,
} from "../http_bridge.js";
import type {
  HitlAttachment,
  HitlWebSocket,
  ReplyPayload,
  StreamDeltaFrame,
  ToolProgressFrame,
  ToolStepSummary,
  TurnStateFrame,
} from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

class FakeSteerTransport implements AcpTransport {
  readonly pid = 94242;
  sent: Array<Record<string, unknown>> = [];
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<
    (code: number | null, signal: NodeJS.Signals | null) => void
  > = [];
  closed = false;

  constructor(
    private readonly onOutbound: (
      msg: Record<string, unknown>,
      peer: FakeSteerTransport,
    ) => void,
  ) {}

  send(line: string): void {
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
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for predicate");
}

function makeMockSocket(opts?: {
  tokenHash?: string;
  features?: string[];
}): HitlWebSocket & { frames: Array<Record<string, unknown>> } {
  const frames: Array<Record<string, unknown>> = [];
  return {
    readyState: 1,
    data: {
      tokenHash: opts?.tokenHash ?? `ws-${Math.random().toString(36).slice(2, 6)}`,
      lastInteractionAt: new Date().toISOString(),
      ...(opts?.features
        ? { proto: 3, features: new Set(opts.features) }
        : {}),
    },
    send(raw: string) {
      frames.push(JSON.parse(raw) as Record<string, unknown>);
      return 1;
    },
    frames,
  };
}

describe("Issue #72 — Mid-turn message steering (Option 2A)", () => {
  let prevHome: string | undefined;
  let prevApiKey: string | undefined;
  let prevIdentityFile: string | undefined;
  let tempHome: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    prevHome = process.env.HOME;
    prevApiKey = process.env.HITL_CHANNEL_API_KEY;
    prevIdentityFile = process.env.HITL_CHANNEL_IDENTITY_FILE;
    tempHome = createTestTempDir("hitl-steer-");
    process.env.HOME = tempHome;
    delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    clients.clear();
    replyBuffer.drain();
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    clients.clear();
    replyBuffer.drain();
    process.env.HOME = prevHome;
    if (prevApiKey !== undefined) {
      process.env.HITL_CHANNEL_API_KEY = prevApiKey;
    } else {
      delete process.env.HITL_CHANNEL_API_KEY;
    }
    if (prevIdentityFile !== undefined) {
      process.env.HITL_CHANNEL_IDENTITY_FILE = prevIdentityFile;
    } else {
      delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    }
    rmSync(tempHome, { recursive: true, force: true });
  });

  function createHarness(opts: {
    harness?: "agy" | "codex" | "hermes";
    streamCoalesceMs?: number;
    concurrentSessions?: boolean;
    processAttachmentsFn?: (
      text: string,
      atts?: HitlAttachment[],
    ) => Promise<string>;
    onOutbound: (
      msg: Record<string, unknown>,
      peer: FakeSteerTransport,
    ) => void;
  }) {
    const peers: FakeSteerTransport[] = [];
    const replies: Array<{
      id: string;
      text: string;
      messageId?: string;
      acpSessionId?: string | null;
      turnId?: string | null;
      isTurnFinal?: boolean;
      toolSteps?: ToolStepSummary[];
      excludeFeature?: string;
    }> = [];
    const unicastFrames: Array<Record<string, unknown>> = [];

    const manager = new AcpSessionManager({
      harness: opts.harness ?? "agy",
      defaultCwd: tempHome,
      mcpUrl: "http://127.0.0.1:45701/mcp",
      mcpToken: "tok-steer",
      instanceId: "inst-steer-unit",
      streamCoalesceMs: opts.streamCoalesceMs ?? 10,
      concurrentSessions: opts.concurrentSessions,
      workerOutboxPath: `${tempHome}/worker-outbox.jsonl`,
      ...(opts.processAttachmentsFn
        ? { processAttachmentsFn: opts.processAttachmentsFn }
        : {}),
      transportFactory: () => {
        const peer = new FakeSteerTransport((msg, p) =>
          opts.onOutbound(msg, p),
        );
        peers.push(peer);
        return peer;
      },
      broadcastReplyFn: (text, messageId, agentId, attachments, replyOpts) => {
        const id = broadcastReply(
          text,
          messageId,
          agentId,
          attachments,
          replyOpts,
        );
        replies.push({
          id,
          text,
          messageId,
          acpSessionId: replyOpts?.acpSessionId ?? null,
          turnId: replyOpts?.turnId ?? null,
          isTurnFinal: replyOpts?.isTurnFinal,
          toolSteps: replyOpts?.toolSteps,
          excludeFeature: replyOpts?.excludeFeature,
        });
        return id;
      },
      broadcastToCapableFn: (feature, frame) =>
        broadcastToCapable(feature, frame),
      sendControlToClientFn: (ws, frame, requiredFeature) =>
        sendControlToClient(ws, frame, requiredFeature),
      unicastFrameFn: (frame) => {
        unicastFrames.push(frame);
        return { delivered: true, targetDevice: "dev-1" };
      },
      auditFn: async () => {},
    });
    cleanups.push(() => manager.shutdown());

    return {
      manager,
      peers,
      replies,
      unicastFrames,
      handlers: manager.getInboundHandlers(),
    };
  }

  it("gates midTurnSteerStrategy in HARNESS_REGISTRY and advertises midTurnSteering per harness on GET /instance", async () => {
    expect(HARNESS_REGISTRY.agy?.midTurnSteerStrategy).toBe("concurrent_prompt");
    expect(HARNESS_REGISTRY.codex?.midTurnSteerStrategy).toBe("queue_only");
    expect(HARNESS_REGISTRY.hermes?.midTurnSteerStrategy).toBe("queue_only");

    for (const [harness, expected] of [
      ["agy", true],
      ["codex", false],
      ["hermes", false],
    ] as const) {
      const daemon = await startDaemon({
        harness,
        port: 0,
        cwd: tempHome,
        enableMdns: false,
        enableDesktopNotifications: false,
        transportFactory: () =>
          new FakeSteerTransport((msg, peer) => {
            if (msg.method === "initialize") {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              });
            }
          }),
      });
      cleanups.push(() => daemon.shutdown());
      const res = await fetch(`http://127.0.0.1:${daemon.port}/instance`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        harness: string;
        capabilities: Record<string, unknown>;
      };
      expect(body.harness).toBe(harness);
      expect(body.capabilities.midTurnSteering).toBe(expected);
    }
  });

  it("AV1 (unit + real HTTP/WS E2E): concurrent steer resolves prior end_turn without aborting in-flight tool, zero idle flicker, carries tool steps, and emits one steered reply", async () => {
    process.env.HITL_CHANNEL_API_KEY = "steer-e2e-key";
    let promptCalls = 0;
    const promptOrder: Array<{ id: unknown; text: string }> = [];
    let activePeer: FakeSteerTransport | null = null;
    let firstPromptRpcId: unknown = null;
    let secondPromptRpcId: unknown = null;

    const daemon = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: tempHome,
      enableMdns: false,
      enableDesktopNotifications: false,
      streamCoalesceMs: 10,
      transportFactory: () => {
        const peer = new FakeSteerTransport((msg, p) => {
          if (msg.method === "initialize") {
            p.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            p.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "s-agy-av1" },
            });
          } else if (msg.method === "session/prompt") {
            promptCalls++;
            const params = msg.params as {
              sessionId: string;
              prompt: Array<{ text?: string }>;
            };
            const text = params.prompt.map((b) => b.text ?? "").join("");
            promptOrder.push({ id: msg.id, text });

            if (promptCalls === 1) {
              firstPromptRpcId = msg.id;
              // Mid-tool state: pending -> in_progress, NO text chunks yet
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-agy-av1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc-1",
                    name: "run_command",
                    title: "Scan codebase",
                    kind: "execute",
                    status: "pending",
                  },
                },
              });
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-agy-av1",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-1",
                    status: "in_progress",
                  },
                },
              });
            } else if (promptCalls === 2) {
              secondPromptRpcId = msg.id;
              // Exact observed agy acp v1.5.22 wire sequence:
              // 1) Resolve prior prompt end_turn immediately without aborting tc-1
              p.emit({
                jsonrpc: "2.0",
                id: firstPromptRpcId,
                result: { stopReason: "end_turn" },
              });
              // 2) In-flight tool tc-1 completes at boundary
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-agy-av1",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-1",
                    status: "completed",
                    rawOutput: "scanned 42 files",
                  },
                },
              });
              // 3) Steered turn executes tc-2 and emits final steered response
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-agy-av1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc-2",
                    name: "read_file",
                    title: "Read target",
                    status: "in_progress",
                  },
                },
              });
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-agy-av1",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-2",
                    status: "completed",
                    rawOutput: "target ok",
                  },
                },
              });
              p.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-agy-av1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Steered to target!" },
                  },
                },
              });
              p.emit({
                jsonrpc: "2.0",
                id: secondPromptRpcId,
                result: { stopReason: "end_turn" },
              });
            }
          }
        });
        activePeer = peer;
        return peer;
      },
    });
    cleanups.push(() => daemon.shutdown());

    const wsFrames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${daemon.port}/ws?api_key=steer-e2e-key`,
    );
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });
    ws.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      wsFrames.push(frame);
      if (frame.type === "reply" && frame.id) {
        ws.send(JSON.stringify({ type: "ack", id: frame.id }));
      }
    };

    ws.send(
      JSON.stringify({
        type: "client_hello",
        proto: 3,
        features: ["sessions", "choices_settled", "streaming"],
      }),
    );
    await waitFor(() =>
      wsFrames.some((f) => f.type === "turn_state" && f.state === "idle"),
    );

    // Pre-create session so auto-create reply does not interfere with turn reply assertions
    await fetch(`http://127.0.0.1:${daemon.port}/`, {
      method: "POST",
      headers: {
        authorization: "Bearer steer-e2e-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({ message: "/new" }),
    });
    await waitFor(() =>
      wsFrames.some(
        (f) => f.type === "session_switched" && f.sessionId === "s-agy-av1",
      ),
    );
    wsFrames.length = 0;

    // 1. Start multi-tool turn
    const post1 = await fetch(`http://127.0.0.1:${daemon.port}/`, {
      method: "POST",
      headers: {
        authorization: "Bearer steer-e2e-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: "Run full scan",
        id: "client-msg-1",
      }),
    });
    expect(post1.status).toBe(200);

    await waitFor(() =>
      wsFrames.some(
        (f) =>
          f.type === "tool_progress" &&
          f.toolCallId === "tc-1" &&
          f.status === "in_progress",
      ),
    );
    const turn1Id = daemon.manager.getActiveTurnId()!;
    expect(turn1Id).toBeTruthy();

    // 2. Send steering message mid-tool while tc-1 is in_progress
    const post2 = await fetch(`http://127.0.0.1:${daemon.port}/`, {
      method: "POST",
      headers: {
        authorization: "Bearer steer-e2e-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: "Stop scan and read target instead",
        id: "steer-cm-2",
      }),
    });
    expect(post2.status).toBe(200);

    await waitFor(() =>
      wsFrames.some((f) => f.type === "turn_state" && f.state === "idle"),
    );

    // Verify wire sent two concurrent session/prompts (no session/cancel)
    expect(promptOrder.map((p) => p.text)).toEqual([
      "Run full scan",
      "Stop scan and read target instead",
    ]);
    expect(activePeer!.sent.some((m) => m.method === "session/cancel")).toBe(
      false,
    );

    // Zero turn_state(idle) flicker between turn1 and turn2
    const turnStates = wsFrames.filter(
      (f) => f.type === "turn_state",
    ) as unknown as TurnStateFrame[];
    expect(turnStates.map((s) => s.state)).toEqual(["running", "running", "idle"]);
    expect(turnStates.every((s) => s.queueDepth === 0)).toBe(true);
    const turn2Id = turnStates[1]!.turnId!;
    expect(turn2Id).toBeTruthy();
    expect(turn2Id).not.toBe(turn1Id);
    expect(turnStates[2]!.turnId).toBe(turn2Id);

    // Zero empty replies and exactly one final steered reply
    const replies = wsFrames.filter(
      (f) => f.type === "reply",
    ) as unknown as ReplyPayload[];
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toBe("Steered to target!");
    expect(replies[0]!.turnId).toBe(turn2Id);
    expect(replies[0]!.isTurnFinal).toBe(true);
    expect(replies[0]!.message_id).toBe("steer-cm-2");
    expect(replies[0]!.toolSteps).toEqual([
      {
        toolCallId: "tc-1",
        name: "run_command",
        title: "Scan codebase",
        kind: "execute",
        status: "completed",
        summary: "scanned 42 files",
      },
      {
        toolCallId: "tc-2",
        name: "read_file",
        title: "Read target",
        status: "completed",
        summary: "target ok",
      },
    ]);
    expect(turnStates[2]!.finalReplyId).toBe(replies[0]!.id);

    // Carried tool_progress frame for tc-1 must appear under turn2Id BEFORE tc-1 completed
    const progressFrames = wsFrames.filter(
      (f) => f.type === "tool_progress",
    ) as unknown as ToolProgressFrame[];
    const carriedTc1 = progressFrames.find(
      (f) =>
        f.turnId === turn2Id &&
        f.toolCallId === "tc-1" &&
        f.status === "in_progress",
    );
    const completedTc1 = progressFrames.find(
      (f) =>
        f.turnId === turn2Id &&
        f.toolCallId === "tc-1" &&
        f.status === "completed",
    );
    expect(carriedTc1).toBeDefined();
    expect(completedTc1).toBeDefined();
    expect(progressFrames.indexOf(carriedTc1!)).toBeLessThan(
      progressFrames.indexOf(completedTc1!),
    );
    expect(daemon.manager.getStateSnapshot().turnBusy).toBe(false);
    expect(daemon.manager.getStateSnapshot().queueDepth).toBe(0);
  });

  it("AV2: preserves and flushes partial text chunks as a durable reply on steer while carrying only unfinished tool steps to nextTurn", async () => {
    const streamingWs = makeMockSocket({
      tokenHash: "av2-ws",
      features: ["streaming"],
    });
    clients.add(streamingWs);

    let releaseTurn1!: () => void;
    let releaseTurn2!: () => void;
    let promptNum = 0;

    const { manager, replies, handlers } = createHarness({
      // Long coalesce window so second partial chunk is still pending when steer happens!
      streamCoalesceMs: 500,
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-av2" },
          });
        } else if (msg.method === "session/prompt") {
          promptNum++;
          if (promptNum === 1) {
            // Completed tool + in_progress tool + partial text
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av2",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-done",
                  name: "grep",
                  title: "Search",
                  status: "completed",
                  rawOutput: "3 matches",
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av2",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-wip",
                  name: "bash",
                  title: "Long build",
                  status: "in_progress",
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av2",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Part 1 " },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av2",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "buffered" },
                },
              },
            });
            releaseTurn1 = () =>
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
          } else {
            releaseTurn1();
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av2",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc-wip",
                  status: "completed",
                  rawOutput: "build finished",
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av2",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Steered answer" },
                },
              },
            });
            releaseTurn2 = () =>
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
          }
        }
      },
    });

    await handlers.onInbound({ text: "/new", meta: {} });
    replies.length = 0;
    streamingWs.frames.length = 0;

    await handlers.onInbound({
      text: "Initial task",
      meta: { client_message_id: "m-1" },
    });
    await waitFor(() => typeof releaseTurn1 === "function");
    const turn1Id = manager.getActiveTurnId()!;

    // Steer while Turn 1 has buffered delta + partial text + 1 completed + 1 in_progress tool
    await handlers.onInbound({
      text: "Redirect task",
      meta: { client_message_id: "m-2" },
    });
    await waitFor(() => typeof releaseTurn2 === "function");
    const turn2Id = manager.getActiveTurnId()!;
    expect(turn2Id).not.toBe(turn1Id);

    // Partial reply already emitted BEFORE Turn 2 finished, with flushed stream_delta first!
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toBe("Part 1 buffered");
    expect(replies[0]!.turnId).toBe(turn1Id);
    expect(replies[0]!.isTurnFinal).toBe(true);
    expect(replies[0]!.messageId).toBe("m-1");
    expect(replies[0]!.toolSteps).toEqual([
      {
        toolCallId: "tc-done",
        name: "grep",
        title: "Search",
        status: "completed",
        summary: "3 matches",
      },
    ]);

    const deltaBeforeTurn2 = streamingWs.frames.find(
      (f) => f.type === "stream_delta" && f.turnId === turn1Id,
    ) as unknown as StreamDeltaFrame;
    expect(deltaBeforeTurn2?.delta).toBe("Part 1 buffered");
    const reply1Idx = streamingWs.frames.findIndex(
      (f) => f.type === "reply" && f.turnId === turn1Id,
    );
    const delta1Idx = streamingWs.frames.findIndex(
      (f) => f.type === "stream_delta" && f.turnId === turn1Id,
    );
    const turn2RunningIdx = streamingWs.frames.findIndex(
      (f) =>
        f.type === "turn_state" && f.turnId === turn2Id && f.state === "running",
    );
    expect(delta1Idx).toBeLessThan(reply1Idx);
    expect(reply1Idx).toBeLessThan(turn2RunningIdx);

    // Only tc-wip (NOT tc-done) was re-emitted under turn2Id
    const turn2Carried = streamingWs.frames.filter(
      (f) =>
        f.type === "tool_progress" &&
        f.turnId === turn2Id &&
        f.status === "in_progress",
    ) as unknown as ToolProgressFrame[];
    expect(turn2Carried.map((t) => t.toolCallId)).toEqual(["tc-wip"]);

    releaseTurn2();
    await waitFor(() =>
      streamingWs.frames.some((f) => f.type === "turn_state" && f.state === "idle"),
    );

    expect(replies).toHaveLength(2);
    expect(replies[1]!.text).toBe("Steered answer");
    expect(replies[1]!.turnId).toBe(turn2Id);
    expect(replies[1]!.messageId).toBe("m-2");
    expect(replies[1]!.toolSteps).toEqual([
      {
        toolCallId: "tc-wip",
        name: "bash",
        title: "Long build",
        status: "completed",
        summary: "build finished",
      },
    ]);

    const stateSeq = (
      streamingWs.frames.filter(
        (f) => f.type === "turn_state",
      ) as unknown as TurnStateFrame[]
    ).map((s) => s.state);
    expect(stateSeq).toEqual(["running", "running", "idle"]);
  });

  it("AV3: rapid multi-steer (turn1 -> turn2 -> turn3) and mid-steer cancel_turn / /cancel settle cleanly with zero leaked turnBusy", async () => {
    const streamingWs = makeMockSocket({
      tokenHash: "av3-ws",
      features: ["streaming"],
    });
    clients.add(streamingWs);

    const promptResolvers = new Map<string, (stopReason: string) => void>();
    const cancelSessions: string[] = [];

    const { manager, peers, replies, handlers } = createHarness({
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-av3" },
          });
        } else if (msg.method === "session/prompt") {
          const text = String((msg.params as any).prompt[0].text);
          promptResolvers.set(text, (stopReason: string) =>
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason },
            }),
          );
          if (text === "p1") {
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av3",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-chain",
                  name: "bash",
                  title: "Long job",
                  status: "in_progress",
                },
              },
            });
          } else if (text === "c1") {
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-av3",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-cancel-chain",
                  name: "bash",
                  title: "Cancellable job",
                  status: "in_progress",
                },
              },
            });
          }
        } else if (msg.method === "session/cancel") {
          cancelSessions.push(String((msg.params as any).sessionId));
          // Cancel all unsettled prompts on that session
          for (const [key, res] of Array.from(promptResolvers.entries())) {
            promptResolvers.delete(key);
            res(key === "c1" ? "end_turn" : "cancelled");
          }
        }
      },
    });

    await handlers.onInbound({ text: "/new", meta: {} });
    replies.length = 0;
    streamingWs.frames.length = 0;

    // Part A: rapid chained steer turn1 -> turn2 -> turn3 before any settles
    await handlers.onInbound({ text: "p1", meta: { client_message_id: "m1" } });
    await waitFor(() => promptResolvers.has("p1"));
    const t1 = manager.getActiveTurnId()!;

    await handlers.onInbound({ text: "p2", meta: { client_message_id: "m2" } });
    await waitFor(() => promptResolvers.has("p2"));
    const t2 = manager.getActiveTurnId()!;

    await handlers.onInbound({ text: "p3", meta: { client_message_id: "m3" } });
    await waitFor(() => promptResolvers.has("p3"));
    const t3 = manager.getActiveTurnId()!;

    expect(new Set([t1, t2, t3]).size).toBe(3);

    // Resolve t1 and t2 out-of-order (t2 then t1) -> both superseded, both must stay completely silent!
    promptResolvers.get("p2")!("end_turn");
    promptResolvers.delete("p2");
    promptResolvers.get("p1")!("end_turn");
    promptResolvers.delete("p1");
    await new Promise((r) => setTimeout(r, 25));
    expect(replies).toHaveLength(0);
    expect(manager.getStateSnapshot().turnBusy).toBe(true);
    expect(manager.getActiveTurnId()).toBe(t3);

    // Finish carried tool and emit turn3 final answer
    peers[0]!.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-av3",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-chain",
          status: "completed",
          rawOutput: "chain-done",
        },
      },
    });
    peers[0]!.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-av3",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steered 3 answer" },
        },
      },
    });
    promptResolvers.get("p3")!("end_turn");
    promptResolvers.delete("p3");
    await waitFor(() =>
      streamingWs.frames.some((f) => f.type === "turn_state" && f.state === "idle"),
    );

    const idleA = streamingWs.frames.findLast(
      (f) => f.type === "turn_state" && f.state === "idle",
    ) as unknown as TurnStateFrame;
    expect(idleA.turnId).toBe(t3);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toBe("Steered 3 answer");
    expect(replies[0]!.turnId).toBe(t3);
    expect(replies[0]!.toolSteps).toEqual([
      {
        toolCallId: "tc-chain",
        name: "bash",
        title: "Long job",
        status: "completed",
        summary: "chain-done",
      },
    ]);
    expect(idleA.finalReplyId).toBe(replies[0]!.id);
    expect(
      (
        streamingWs.frames.filter(
          (f) => f.type === "turn_state",
        ) as unknown as TurnStateFrame[]
      ).map((s) => s.state),
    ).toEqual(["running", "running", "running", "idle"]);
    expect(manager.getStateSnapshot().turnBusy).toBe(false);

    // Part B: mid-steer cancel_turn settles once with failed/"Cancelled" tool step
    streamingWs.frames.length = 0;
    replies.length = 0;
    await handlers.onInbound({ text: "c1", meta: {} });
    await waitFor(() => promptResolvers.has("c1"));
    await handlers.onInbound({ text: "c2", meta: {} });
    await waitFor(() => promptResolvers.has("c2"));
    const steeredCancelTurnId = manager.getActiveTurnId()!;

    await handlers.onControlFrame!(streamingWs, {
      type: "cancel_turn",
      sessionId: "s-av3",
    });
    await waitFor(() =>
      streamingWs.frames.some((f) => f.type === "turn_state" && f.state === "idle"),
    );

    expect(cancelSessions).toEqual(["s-av3"]);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toBe("⏹ cancelled");
    expect(replies[0]!.turnId).toBe(steeredCancelTurnId);
    expect(replies[0]!.toolSteps).toEqual([
      {
        toolCallId: "tc-cancel-chain",
        name: "bash",
        title: "Cancellable job",
        status: "failed",
        summary: "Cancelled",
      },
    ]);
    expect(manager.getStateSnapshot().turnBusy).toBe(false);

    // Part C: post-cancel inbound before settlement queues FIFO rather than steering cancelled turn
    streamingWs.frames.length = 0;
    replies.length = 0;
    let releaseAfterCancel!: () => void;
    let sawAfterCancel = false;
    // Override with fresh harness for Part C to observe delayed settlement after /cancel
    const partC = createHarness({
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-cancel-guard" },
          });
        } else if (msg.method === "session/prompt") {
          const text = String((msg.params as any).prompt[0].text);
          if (text === "first-cancelled") {
            releaseAfterCancel = () =>
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "cancelled" },
              });
          } else if (text === "queued-after-cancel") {
            sawAfterCancel = true;
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-cancel-guard",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ran after cancel" },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        }
      },
    });
    await partC.handlers.onInbound({ text: "first-cancelled", meta: {} });
    await waitFor(() => typeof releaseAfterCancel === "function");
    await partC.handlers.onInbound({ text: "/cancel", meta: {} });
    await partC.handlers.onInbound({ text: "queued-after-cancel", meta: {} });
    expect(sawAfterCancel).toBe(false);
    expect(partC.manager.getStateSnapshot().queueDepth).toBe(1);
    releaseAfterCancel();
    await waitFor(() => partC.replies.some((r) => r.text === "ran after cancel"));
    expect(partC.manager.getStateSnapshot().turnBusy).toBe(false);
  });

  it("AV4 (guardrails): queues FIFO on pendingPermissions, sessionOpInFlight, workflow_delegation, non-empty queue, choice_response, and codex/hermes harnesses", async () => {
    // 1. Codex & Hermes route to FIFO queue (never concurrent session/prompt)
    for (const harness of ["codex", "hermes"] as const) {
      let activeConcurrent = 0;
      let maxConcurrent = 0;
      let releaseFirst!: () => void;
      const prompts: string[] = [];
      const h = createHarness({
        harness,
        onOutbound: (msg, peer) => {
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
              result: { sessionId: `s-${harness}` },
            });
          } else if (msg.method === "session/prompt") {
            activeConcurrent++;
            maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
            const text = String(
              (msg.params as any).prompt.map((b: any) => b.text).join(""),
            );
            prompts.push(text);
            if (text.includes("hold")) {
              releaseFirst = () => {
                activeConcurrent--;
                peer.emit({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { stopReason: "end_turn" },
                });
              };
              return;
            }
            activeConcurrent--;
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        },
      });

      await h.handlers.onInbound({ text: "hold", meta: {} });
      await waitFor(() => typeof releaseFirst === "function");
      await h.handlers.onInbound({ text: "follow-up", meta: {} });
      expect(h.manager.getStateSnapshot().queueDepth).toBe(1);
      expect(maxConcurrent).toBe(1);
      releaseFirst();
      await waitFor(
        () =>
          prompts.some((p) => p.includes("follow-up")) &&
          !h.manager.getStateSnapshot().turnBusy,
      );
      expect(maxConcurrent).toBe(1);
    }

    // 2. agy guardrails: pendingPermissions, delegation turn, inbound delegation, non-empty queue, choice_response
    let activePrompts = 0;
    let maxPrompts = 0;
    const resolvers = new Map<string, () => void>();
    const agy = createHarness({
      harness: "agy",
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-guard" },
          });
        } else if (msg.method === "session/prompt") {
          activePrompts++;
          maxPrompts = Math.max(maxPrompts, activePrompts);
          const text = String((msg.params as any).prompt[0].text);
          if (text === "perm-turn") {
            peer.emit({
              jsonrpc: "2.0",
              id: 777,
              method: "session/request_permission",
              params: {
                sessionId: "s-guard",
                toolCall: { toolCallId: "tc-p", name: "bash", title: "Run ls" },
                options: [
                  { optionId: "allow", name: "Allow", kind: "allow_once" },
                ],
              },
            });
            resolvers.set(text, () => {
              activePrompts--;
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            });
            return;
          }
          if (
            text.includes("<workflow_delegation") ||
            text === "normal-hold"
          ) {
            resolvers.set(text, () => {
              activePrompts--;
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            });
            return;
          }
          activePrompts--;
          peer.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        } else if ("id" in msg && msg.id === 777) {
          resolvers.get("perm-turn")?.();
        }
      },
    });

    await agy.handlers.onInbound({ text: "/new", meta: {} });

    // (a) Pending permission queues plain message
    await agy.handlers.onInbound({ text: "perm-turn", meta: {} });
    await waitFor(() => agy.unicastFrames.some((f) => f.category === "permission"));
    await agy.handlers.onInbound({ text: "behind-perm", meta: {} });
    expect(agy.replies.at(-1)?.text).toBe(
      "⚠ waiting for your approval above (queued)",
    );
    expect(agy.manager.getStateSnapshot().queueDepth).toBe(1);
    await agy.handlers.onInbound({
      text: "Allow",
      meta: { type: "choice_response" },
    });
    await waitFor(() => !agy.manager.getStateSnapshot().turnBusy);

    // (b) Running delegation turn queues plain message
    await agy.handlers.onInbound({
      text: '<workflow_delegation message_id="D-1">work</workflow_delegation>',
      meta: {},
    });
    await waitFor(() =>
      resolvers.has('<workflow_delegation message_id="D-1">work</workflow_delegation>'),
    );
    await agy.handlers.onInbound({ text: "behind-delegation", meta: {} });
    expect(agy.manager.getStateSnapshot().queueDepth).toBe(1);
    expect(maxPrompts).toBe(1);
    resolvers.get('<workflow_delegation message_id="D-1">work</workflow_delegation>')!();
    await waitFor(() => !agy.manager.getStateSnapshot().turnBusy);

    // (c) Normal turn blocks steering for inbound delegation, choice_response, and non-empty queue
    await agy.handlers.onInbound({ text: "normal-hold", meta: {} });
    await waitFor(() => resolvers.has("normal-hold"));

    await agy.handlers.onInbound({
      text: '<workflow_delegation message_id="D-2">subwork</workflow_delegation>',
      meta: {},
    });
    expect(agy.manager.getStateSnapshot().queueDepth).toBe(1);

    // Non-empty queue prevents subsequent plain message from jumping ahead via steer!
    await agy.handlers.onInbound({ text: "must-stay-behind-queue", meta: {} });
    expect(agy.manager.getStateSnapshot().queueDepth).toBe(2);
    expect(maxPrompts).toBe(1);

    resolvers.get("normal-hold")!();
    await waitFor(() => resolvers.has('<workflow_delegation message_id="D-2">subwork</workflow_delegation>'));
    resolvers.get('<workflow_delegation message_id="D-2">subwork</workflow_delegation>')!();
    await waitFor(() => !agy.manager.getStateSnapshot().turnBusy);
    expect(agy.manager.getStateSnapshot().queueDepth).toBe(0);
  });

  it("AV4 (RPC error rollback): rolls back AcpRpcError on concurrent session/prompt to unsettled prevTurn, preserves toolSteps & avoids duplicate partial reply, and runs queued steer next", async () => {
    const streamingWs = makeMockSocket({
      tokenHash: "av4-rollback",
      features: ["streaming"],
    });
    clients.add(streamingWs);

    let promptCount = 0;
    let releaseTurn1!: () => void;
    let releasePart2Turn1!: () => void;

    const { manager, replies, handlers } = createHarness({
      streamCoalesceMs: 10,
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-rb" },
          });
        } else if (msg.method === "session/prompt") {
          promptCount++;
          const text = String((msg.params as any).prompt[0].text);
          if (text === "t1-no-text") {
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-rb",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-rb-1",
                  name: "bash",
                  title: "Step 1",
                  status: "in_progress",
                },
              },
            });
            releaseTurn1 = () => {
              peer.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-rb",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tc-rb-1",
                    status: "completed",
                    rawOutput: "step1-done",
                  },
                },
              });
              peer.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-rb",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Turn 1 completed" },
                  },
                },
              });
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            };
          } else if (text === "steer-fails-rpc" && promptCount === 2) {
            // Concurrent prompt rejected with AcpRpcError while t1-no-text is still unsettled!
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "concurrent prompt rejected" },
            });
          } else if (text === "t1-with-partial") {
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-rb",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-done",
                  name: "grep",
                  title: "Done step",
                  status: "completed",
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-rb",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-wip",
                  name: "bash",
                  title: "Wip step",
                  status: "in_progress",
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-rb",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Partial before err" },
                },
              },
            });
            releasePart2Turn1 = () => {
              peer.emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "s-rb",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Tail after rollback" },
                  },
                },
              });
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            };
          } else if (text === "steer-fails-partial" && promptCount === 5) {
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "concurrent rejected" },
            });
          } else {
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s-rb",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `ran:${text}` },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        }
      },
    });

    await handlers.onInbound({ text: "/new", meta: {} });
    replies.length = 0;
    streamingWs.frames.length = 0;

    // Case A: rollback when prevTurn had no partial text
    await handlers.onInbound({ text: "t1-no-text", meta: {} });
    await waitFor(() => typeof releaseTurn1 === "function");
    const turn1Id = manager.getActiveTurnId()!;

    await handlers.onInbound({ text: "steer-fails-rpc", meta: {} });
    // Wait for rollback to restore turn1Id and queueDepth=1
    await waitFor(
      () =>
        manager.getActiveTurnId() === turn1Id &&
        manager.getStateSnapshot().queueDepth === 1,
    );

    expect(manager.getStateSnapshot().turnBusy).toBe(true);
    expect(replies.some((r) => r.text.includes("Turn error"))).toBe(false);
    expect(
      streamingWs.frames.some(
        (f) => f.type === "turn_state" && f.state === "idle",
      ),
    ).toBe(false);
    const rolledBackState = streamingWs.frames.findLast(
      (f) => f.type === "turn_state",
    ) as unknown as TurnStateFrame;
    expect(rolledBackState.state).toBe("running");
    expect(rolledBackState.turnId).toBe(turn1Id);
    expect(rolledBackState.queueDepth).toBe(1);

    // Release turn1 -> emits Turn 1 completed with tc-rb-1, then drains queued steer-fails-rpc!
    releaseTurn1();
    await waitFor(() =>
      replies.some((r) => r.text === "ran:steer-fails-rpc"),
    );
    await waitFor(() => !manager.getStateSnapshot().turnBusy);

    const t1Reply = replies.find((r) => r.text === "Turn 1 completed")!;
    expect(t1Reply.toolSteps).toEqual([
      {
        toolCallId: "tc-rb-1",
        name: "bash",
        title: "Step 1",
        status: "completed",
        summary: "step1-done",
      },
    ]);

    // Case B: rollback when prevTurn already emitted partial text -> no duplicate partial text
    replies.length = 0;
    streamingWs.frames.length = 0;
    await handlers.onInbound({ text: "t1-with-partial", meta: {} });
    await waitFor(() => typeof releasePart2Turn1 === "function");
    const partialTurnId = manager.getActiveTurnId()!;

    await handlers.onInbound({ text: "steer-fails-partial", meta: {} });
    await waitFor(
      () =>
        manager.getActiveTurnId() === partialTurnId &&
        manager.getStateSnapshot().queueDepth === 1,
    );

    releasePart2Turn1();
    await waitFor(() =>
      replies.some((r) => r.text === "ran:steer-fails-partial"),
    );
    await waitFor(() => !manager.getStateSnapshot().turnBusy);

    expect(replies.map((r) => r.text)).toEqual([
      "Partial before err",
      "Tail after rollback",
      "ran:steer-fails-partial",
    ]);
    expect(replies[0]!.toolSteps?.map((s) => s.toolCallId)).toEqual(["tc-done"]);
    expect(replies[1]!.toolSteps?.map((s) => s.toolCallId)).toEqual(["tc-wip"]);

    // Case C: when prevTurn ALREADY settled before nextTurn rejects with AcpRpcError,
    // emit Turn error normally and settle idle without rolling back to settled prevTurn.
    replies.length = 0;
    streamingWs.frames.length = 0;
    let settledPrevResolvers: Array<() => void> = [];
    const settledCase = createHarness({
      streamCoalesceMs: 10,
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-settled-err" },
          });
        } else if (msg.method === "session/prompt") {
          const text = String((msg.params as any).prompt[0].text);
          if (text === "prev-settles-first") {
            settledPrevResolvers.push(() =>
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              }),
            );
          } else {
            // Settle prevTurn FIRST, then reject steered turn
            settledPrevResolvers.shift()?.();
            setTimeout(() => {
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "late steer failure" },
              });
            }, 15);
          }
        }
      },
    });
    await settledCase.handlers.onInbound({ text: "/new", meta: {} });
    settledCase.replies.length = 0;
    streamingWs.frames.length = 0;

    await settledCase.handlers.onInbound({ text: "prev-settles-first", meta: {} });
    await waitFor(() => settledPrevResolvers.length === 1);
    await settledCase.handlers.onInbound({ text: "steered-errors-later", meta: {} });
    await waitFor(() =>
      settledCase.replies.some((r) => r.text.includes("⚠ Turn error: ACP RPC error -32000: late steer failure")),
    );
    await waitFor(() => !settledCase.manager.getStateSnapshot().turnBusy);
    expect(settledCase.manager.getStateSnapshot().queueDepth).toBe(0);
    expect(
      streamingWs.frames.some((f) => f.type === "turn_state" && f.state === "idle"),
    ).toBe(true);
  });

  it("async attachment steer re-checks state after I/O (dispatches startTurn if prevTurn finished; falls back to queue if permission appeared; sessionOpInFlight blocks steer)", async () => {
    let releaseAttach!: (val: string) => void;
    let releaseTurn1!: () => void;
    let releaseNewOp!: () => void;
    let attachCalls = 0;
    const prompts: string[] = [];

    const h = createHarness({
      processAttachmentsFn: async () => {
        attachCalls++;
        return new Promise<string>((resolve) => {
          releaseAttach = resolve;
        });
      },
      onOutbound: (msg, peer) => {
        if (msg.method === "initialize") {
          peer.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          });
        } else if (msg.method === "session/new") {
          if (prompts.length > 0) {
            releaseNewOp = () =>
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: "s-att-steer-2" },
              });
            return;
          }
          peer.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "s-att-steer" },
          });
        } else if (msg.method === "session/prompt") {
          const text = String((msg.params as any).prompt[0].text);
          prompts.push(text);
          if (text === "long-1" || text === "long-2" || text === "long-3") {
            releaseTurn1 = () =>
              peer.emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            return;
          }
          peer.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        }
      },
    });

    await h.handlers.onInbound({ text: "/new", meta: {} });
    await h.handlers.onInbound({ text: "long-1", meta: {} });
    await waitFor(() => typeof releaseTurn1 === "function");

    const steerPromise = h.handlers.onInbound({
      text: "see file",
      attachments: [
        { type: "file", media_type: "text/plain", data: "aGk=", fileName: "a.txt" },
      ],
      meta: {},
    });
    await waitFor(() => typeof releaseAttach === "function");

    // While attachment I/O is in flight, prevTurn finishes naturally!
    releaseTurn1();
    await waitFor(() => !h.manager.getStateSnapshot().turnBusy);

    releaseAttach("see file\n\n[File: /tmp/a.txt]");
    await steerPromise;
    await waitFor(() => prompts.includes("see file\n\n[File: /tmp/a.txt]"));
    expect(attachCalls).toBe(1); // Not processed twice!
    await waitFor(() => !h.manager.getStateSnapshot().turnBusy);

    // Case 2: Permission arrives while async attachment steer is awaiting I/O -> falls back to FIFO queue without re-running attachment I/O
    await h.handlers.onInbound({ text: "long-2", meta: {} });
    await waitFor(() => prompts.includes("long-2"));

    const steerPromise2 = h.handlers.onInbound({
      text: "second file",
      attachments: [
        { type: "file", media_type: "text/plain", data: "Yg==", fileName: "b.txt" },
      ],
      meta: {},
    });
    await waitFor(() => attachCalls === 2);

    // Inject permission request during attachment await
    h.peers[0]!.emit({
      jsonrpc: "2.0",
      id: 991,
      method: "session/request_permission",
      params: {
        sessionId: "s-att-steer",
        toolCall: { toolCallId: "tc-mid-io", name: "bash", title: "Run echo" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    await waitFor(() => h.manager.getStateSnapshot().pendingPermissionCount === 1);

    releaseAttach("second file\n\n[File: /tmp/b.txt]");
    await steerPromise2;
    expect(h.manager.getStateSnapshot().queueDepth).toBe(1);
    expect(prompts.includes("second file\n\n[File: /tmp/b.txt]")).toBe(false);

    await h.handlers.onInbound({ text: "Allow", meta: { type: "choice_response" } });
    releaseTurn1();
    await waitFor(() => prompts.includes("second file\n\n[File: /tmp/b.txt]"));
    expect(attachCalls).toBe(2); // Still only 2 calls — never duplicated when drained!
    await waitFor(() => !h.manager.getStateSnapshot().turnBusy);

    // Case 3: sessionOpInFlight (/new) queues instead of steering
    const newOpPromise = h.handlers.onInbound({ text: "/new", meta: {} });
    await waitFor(() => typeof releaseNewOp === "function");
    await h.handlers.onInbound({ text: "queued-during-new", meta: {} });
    expect(h.manager.getStateSnapshot().queueDepth).toBe(1);
    releaseNewOp();
    await newOpPromise;
    await waitFor(() => prompts.includes("queued-during-new"));
    await waitFor(() => !h.manager.getStateSnapshot().turnBusy);

    // Case 4: Another message queued while steerPrepInFlight=true -> attachment steer falls back behind queue (no queue jumping)
    await h.handlers.onInbound({ text: "long-3", meta: {} });
    await waitFor(() => prompts.includes("long-3"));

    const steerPromise3 = h.handlers.onInbound({
      text: "third file",
      attachments: [
        { type: "file", media_type: "text/plain", data: "Yw==", fileName: "c.txt" },
      ],
      meta: {},
    });
    await waitFor(() => attachCalls === 3);

    await h.handlers.onInbound({ text: "queued-during-attach", meta: {} });
    expect(h.manager.getStateSnapshot().queueDepth).toBe(1);
    expect(prompts.includes("queued-during-attach")).toBe(false);

    releaseAttach("third file\n\n[File: /tmp/c.txt]");
    await steerPromise3;
    expect(h.manager.getStateSnapshot().queueDepth).toBe(2);
    expect(prompts.includes("third file\n\n[File: /tmp/c.txt]")).toBe(false);

    releaseTurn1();
    await waitFor(() => !h.manager.getStateSnapshot().turnBusy);
    const idxQueued = prompts.indexOf("queued-during-attach");
    const idxThird = prompts.indexOf("third file\n\n[File: /tmp/c.txt]");
    expect(idxQueued).toBeGreaterThan(-1);
    expect(idxThird).toBeGreaterThan(idxQueued);
    expect(attachCalls).toBe(3);
  });

  it("startTurn preserves and requeues prepared attachment turn onto new active session when activeSessionId changes mid-buildPromptBlocks", async () => {
    let releaseAttach!: (val: string) => void;
    let attachCalls = 0;
    const prompted: Array<{ sessionId: string; text: string }> = [];

    const h = createHarness({
      processAttachmentsFn: async () => {
        attachCalls++;
        return new Promise<string>((resolve) => {
          releaseAttach = resolve;
        });
      },
      onOutbound: (msg, peer) => {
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
            result: { sessionId: "s-orig" },
          });
        } else if (msg.method === "session/prompt") {
          const p = msg.params as { sessionId: string; prompt: Array<{ text: string }> };
          prompted.push({ sessionId: p.sessionId, text: p.prompt[0]!.text });
          peer.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        }
      },
    });

    await h.handlers.onInbound({ text: "/new", meta: {} });
    expect(h.manager.getStateSnapshot().activeSessionId).toBe("s-orig");

    const turnPromise = h.handlers.onInbound({
      text: "see shifted file",
      attachments: [
        { type: "file", media_type: "text/plain", data: "ZGF0YQ==", fileName: "shift.txt" },
      ],
      meta: {},
    });
    await waitFor(() => typeof releaseAttach === "function");

    // Simulate activeSessionId changing while buildPromptBlocks is awaiting attachment I/O
    (h.manager as any).activeSessionId = "s-switched";
    releaseAttach("see shifted file\n\n[File: /tmp/shift.txt]");
    await turnPromise;

    await waitFor(() => prompted.length === 1);
    await waitFor(() => !h.manager.getStateSnapshot().turnBusy);
    expect(prompted).toEqual([
      { sessionId: "s-switched", text: "see shifted file\n\n[File: /tmp/shift.txt]" },
    ]);
    expect(attachCalls).toBe(1);
    expect(h.manager.getStateSnapshot().queueDepth).toBe(0);
  });
  describe("Issue #80 — worker steering", () => {
    function worker(harness: "agy" | "codex" | "hermes" = "agy", secondary = false) {
      const prompts: Array<{ id: unknown; text: string }> = [];
      const sessionId = "worker-session";
      let peer: FakeSteerTransport;
      const h = createHarness({
        harness,
        concurrentSessions: !secondary,
        streamCoalesceMs: 1000,
        onOutbound(msg, transport) {
          const respond = (result: object) =>
            transport.emit({ jsonrpc: "2.0", id: msg.id, result });
          if (msg.method === "initialize") {
            respond({ protocolVersion: 1, agentCapabilities: {} });
          } else if (msg.method === "session/new") {
            peer = transport;
            respond({ sessionId });
          } else if (msg.method === "session/prompt") {
            const params = msg.params as { sessionId: string; prompt: Array<{ text: string }> };
            expect(params.sessionId).toBe(sessionId);
            prompts.push({ id: msg.id, text: params.prompt.at(-1)!.text });
          }
        },
      });
      const ws = makeMockSocket({ features: ["peer_orchestration", "streaming"] });
      clients.add(ws);
      const control = (frame: Record<string, unknown>) => h.handlers.onControlFrame!(ws, frame);
      const start = (runId: string, explicitSession = false) => control({
        type: "host_run_start", run_id: runId, prompt: runId,
        external_session_key: "thread:example:worker", stream_deltas: true,
        ...(explicitSession ? { acp_session_id: sessionId } : {}),
      });
      const message = (runId = "run-1") => control({
        type: "host_run_message", kind: "agent_message", run_id: runId, text: "Follow up",
      });
      const cancel = (runId: string) => control({ type: "host_run_cancel", run_id: runId });
      const update = (update: object) => peer.emit({
        jsonrpc: "2.0", method: "session/update", params: { sessionId, update },
      });
      const chunk = (text: string) => update({
        sessionUpdate: "agent_message_chunk", content: { type: "text", text },
      });
      const finish = (index: number, stopReason = "end_turn") => peer.emit({
        jsonrpc: "2.0", id: prompts[index]!.id, result: { stopReason },
      });
      const reject = (index: number) => peer.emit({
        jsonrpc: "2.0", id: prompts[index]!.id,
        error: { code: -32603, message: "Concurrent prompt refused" },
      });
      const permission = () => peer.emit({
        jsonrpc: "2.0", id: 100, method: "session/request_permission",
        params: {
          sessionId, toolCall: { toolCallId: "permission-tool", title: "Read" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      const terminal = (runId: string) => ws.frames.filter((frame) =>
        frame.type === "host_run_event" && frame.run_id === runId &&
        ["completed", "failed", "cancelled"].includes(String(frame.kind)));
      const state = h.manager as unknown as {
        runningTurns: Map<string, { workerRunId: string }>;
        workerSessions: Map<string, { activeRunId: string | null }>;
        workerProcesses: Array<{ busySessionIds: Set<string> }>;
      };
      const owner = () => [
        state.runningTurns.get(sessionId)?.workerRunId,
        state.workerSessions.get(sessionId)?.activeRunId,
        h.manager.getWorkerContext(sessionId)?.runId,
      ];
      const idle = () => {
        expect(state.runningTurns.size).toBe(0);
        expect(state.workerSessions.get(sessionId)?.activeRunId).toBeNull();
        expect(state.workerProcesses.every((proc) => proc.busySessionIds.size === 0)).toBe(true);
      };
      return {
        ...h, ws, start, message, cancel, update, chunk, finish, reject, permission,
        prompts, terminal, owner, idle, sessionId, control,
      };
    }

    it.each([[false], [true]])("steers across runs and settles both placeholders (secondary=%s)", async (secondary) => {
      const h = worker("agy", secondary);
      await h.start("run-1");
      h.update({ sessionUpdate: "tool_call", toolCallId: "in-flight", title: "Read", status: "in_progress" });
      const report: HitlAttachment = { type: "file", kind: "report", media_type: "text/plain", data: "YQ==" };
      if (!secondary) {
        h.chunk("Partial");
        expect(h.manager.handleWorkerReplyTool(h.sessionId, "Report", [report])).toBe(true);
      }
      await h.start("run-2", secondary);
      expect(h.prompts.map((prompt) => prompt.text)).toEqual(["run-1", "run-2"]);
      expect(h.owner()).toEqual(["run-2", "run-2", "run-2"]);
      expect(h.terminal("run-1")).toHaveLength(0);
      expect(h.ws.frames).toContainEqual(expect.objectContaining({
        type: "tool_progress", runId: "run-2", toolCallId: "in-flight", status: "in_progress",
      }));
      h.finish(0);
      await waitFor(() => h.terminal("run-1").length === 1);
      expect(h.terminal("run-1")).toEqual([expect.objectContaining(secondary
        ? { kind: "completed", output: "Steered by follow-up message." }
        : { kind: "completed", output: "Report\n\nPartial", attachments: [report] })]);
      h.chunk("Finished");
      h.finish(1);
      await waitFor(() => h.terminal("run-2").length === 1);
      expect(h.ws.frames).toContainEqual(expect.objectContaining({
        type: "stream_delta", runId: "run-2", delta: "Finished",
      }));
      expect(h.terminal("run-2")).toEqual([expect.objectContaining({ kind: "completed", output: "Finished" })]);
      h.idle();
    });

    it("flushes pre-steer segments and emits one terminal after repeated same-run steers (Issue #93 AV2)", async () => {
      const h = worker();
      await h.start("run-1");
      h.chunk("Before ");
      await h.message();
      expect(h.prompts).toHaveLength(2);
      h.finish(0);
      h.chunk("during ");
      await h.message();
      expect(h.prompts).toHaveLength(3);
      h.finish(1);
      await Promise.resolve();
      expect(h.terminal("run-1")).toHaveLength(0);
      h.chunk("and after.");
      h.finish(2);
      await waitFor(() => h.terminal("run-1").length === 1);
      const segments = h.ws.frames.filter(
        (frame) =>
          frame.type === "host_run_event" &&
          frame.run_id === "run-1" &&
          frame.kind === "agent_message" &&
          frame.segment_final === true,
      );
      expect(segments.map((s) => s.text)).toEqual(["Before ", "during "]);
      expect(h.terminal("run-1")).toEqual([expect.objectContaining({
        kind: "completed", output: "and after.", segments_flushed: true,
      })]);
      h.idle();
    });

    it.each([[false], [true]])("restores the original run after RPC rejection (same run=%s)", async (sameRun) => {
      const h = worker();
      await h.start("run-1");
      if (sameRun) await h.message();
      else await h.start("run-2");
      expect(h.prompts).toHaveLength(2);
      h.reject(1);
      await waitFor(() => h.owner().every((runId) => runId === "run-1"));
      expect(h.terminal("run-1")).toHaveLength(0);
      expect(h.terminal("run-2")).toHaveLength(0);
      h.chunk("Original");
      h.finish(0);
      await waitFor(() => h.prompts.length === 3);
      expect(h.prompts[2]?.text).toBe(h.prompts[1]?.text);
      expect(h.terminal("run-1")).toHaveLength(sameRun ? 0 : 1);
      h.chunk("Retried");
      h.finish(2);
      await waitFor(() => h.terminal(sameRun ? "run-1" : "run-2").length === 1);
      expect(h.terminal(sameRun ? "run-1" : "run-2")[0]).toMatchObject({ kind: "completed", output: "Retried" });
      h.idle();
    });

    it.each(["codex", "hermes", "permission", "choice", "queue", "cancelled"] as const)(
      "preserves FIFO ownership while blocked by %s",
      async (guard) => {
        const h = worker(guard === "codex" || guard === "hermes" ? guard : "agy");
        await h.start("run-1");
        let pendingChoiceId: string | undefined;
        if (guard === "permission") h.permission();
        if (guard === "choice") {
          pendingChoiceId = h.manager.handleWorkerChoicesTool(
            h.sessionId,
            "Pick one",
            ["Yes"],
            false,
          ).frameId;
        }
        if (guard === "queue") await h.manager.queueTurnForSession(h.sessionId, "Older wake", { runId: "run-1", isFollowUp: true });
        if (guard === "cancelled") await h.cancel("run-1");
        await h.message();
        expect(h.prompts).toHaveLength(1);
        await h.start("run-2");
        expect(h.prompts).toHaveLength(1);
        expect(h.owner()).toEqual(["run-1", "run-1", "run-1"]);
        h.finish(0, guard === "cancelled" ? "cancelled" : "end_turn");
        let index = 1;
        if (guard === "queue") {
          await waitFor(() => h.prompts.length === 2);
          expect(h.prompts[index]?.text).toBe("Older wake");
          h.finish(index++);
        }
        if (guard !== "cancelled") {
          await waitFor(() => h.prompts.length === index + 1);
          expect(h.prompts[index]?.text).toContain("Follow up");
          h.finish(index++);
        }
        await waitFor(() => h.prompts.length === index + 1);
        expect(h.prompts[index]?.text).toBe("run-2");
        expect(h.owner()).toEqual(["run-2", "run-2", "run-2"]);
        h.finish(index++);
        await waitFor(() => h.terminal("run-2").length === 1);
        if (guard === "choice") {
          // SPEC-HITL-APP-10848: settleWorkerTurn suppresses `completed` while
          // an unresolved MCP choice remains parked for run-1.
          expect(h.terminal("run-1")).toHaveLength(0);
          const resumePromise = h.control({
            type: "host_run_message",
            kind: "permission_response",
            run_id: "run-1",
            choices_id: pendingChoiceId,
            option_id: "Yes",
          });
          await waitFor(() => h.prompts.length === index + 1);
          h.finish(index);
          await resumePromise;
          await waitFor(() => h.terminal("run-1").length === 1);
        } else {
          expect(h.terminal("run-1")).toHaveLength(1);
        }
        h.idle();
      },
    );

    it("queues a choice response even after it clears the pending-choice guard", async () => {
      const h = worker();
      await h.start("run-1");
      const choice = h.manager.handleWorkerChoicesTool(h.sessionId, "Pick one", ["Yes"], false);
      expect(choice.handled).toBe(true);
      await h.control({
        type: "host_run_message", kind: "permission_response", run_id: "run-1",
        choices_id: choice.frameId, option_id: "Yes",
      });
      expect(h.prompts).toHaveLength(1);
      h.finish(0);
      await waitFor(() => h.prompts.length === 2);
      expect(h.prompts[1]?.text).toContain('type="choice_response"');
      expect(h.terminal("run-1")).toHaveLength(0);
      h.finish(1);
      await waitFor(() => h.terminal("run-1").length === 1);
      expect(h.terminal("run-1")[0]?.kind).toBe("completed");
      h.idle();
    });

    it("settles chained runs and releases the secondary process after cancellation", async () => {
      const h = worker("agy", true);
      await h.start("run-1");
      await h.start("run-2");
      await h.start("run-3");
      expect(h.prompts).toHaveLength(3);
      await h.cancel("run-1");
      expect(h.owner()).toEqual(["run-3", "run-3", "run-3"]);
      await h.cancel("run-3");
      h.finish(1);
      h.finish(2, "cancelled");
      h.finish(0);
      await waitFor(() => h.terminal("run-3").length === 1);
      expect(h.terminal("run-1").map((event) => event.kind)).toEqual(["cancelled"]);
      expect(h.terminal("run-2").map((event) => event.kind)).toEqual(["completed"]);
      expect(h.terminal("run-3").map((event) => event.kind)).toEqual(["cancelled"]);
      h.idle();
    });

    it("keeps stream_delta seq strictly monotonic across same-run steers and queued follow-ups", async () => {
      const h = worker("agy");
      await h.start("run-1");
      h.chunk("Initial ");
      // Force initial delta flush via same-run steer
      await h.message("run-1");
      h.chunk("steered status ");
      // Force second flush via another steer
      await h.message("run-1");
      h.chunk("follow-up.");
      h.finish(0);
      h.finish(1);
      h.finish(2);
      await waitFor(() => h.terminal("run-1").length === 1);

      const deltas = h.ws.frames.filter(
        (f) => f.type === "stream_delta" && f.runId === "run-1",
      );
      expect(deltas.map((d) => d.delta)).toEqual([
        "Initial ",
        "steered status ",
        "follow-up.",
      ]);
      expect(deltas.map((d) => d.seq)).toEqual([1, 2, 3]);
      h.idle();

      // Queue-only harness (codex): queued follow-up turn on the same runId also stays monotonic
      const qh = worker("codex");
      await qh.start("run-q");
      qh.chunk("First ");
      await qh.message("run-q");
      qh.finish(0);
      await waitFor(() => qh.prompts.length === 2);
      qh.chunk("Second.");
      qh.finish(1);
      await waitFor(() => qh.terminal("run-q").length === 1);

      const qDeltas = qh.ws.frames.filter(
        (f) => f.type === "stream_delta" && f.runId === "run-q",
      );
      expect(qDeltas.map((d) => d.delta)).toEqual(["First ", "Second."]);
      expect(qDeltas.map((d) => d.seq)).toEqual([1, 2]);
      qh.idle();
    });

    it("replays active worker stream_delta{reset:true} and tool_progress on handleClientHello reconnect", async () => {
      const h = worker("agy");
      await h.start("run-1");
      h.update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        name: "read_file",
        title: "Read acp_session_manager.ts",
        status: "completed",
      });
      h.update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-2",
        name: "run_command",
        title: "Run gh pr checks",
        status: "in_progress",
      });
      h.chunk("Initial update. ");
      // Same-run steer flushes pre-steer prose as segment_final and carries in-progress tool steps
      await h.message("run-1");
      h.chunk("Steered reply text.");

      // Simulate a reconnecting phone client sending client_hello
      const reconnectedWs = makeMockSocket({
        features: ["peer_orchestration", "streaming"],
      });
      clients.add(reconnectedWs);
      h.handlers.onClientHello!(reconnectedWs);

      const replayedDeltas = reconnectedWs.frames.filter(
        (f) => f.type === "stream_delta" && f.runId === "run-1",
      );
      expect(replayedDeltas).toHaveLength(1);
      expect(replayedDeltas[0]).toMatchObject({
        type: "stream_delta",
        runId: "run-1",
        sessionId: h.sessionId,
        reset: true,
        delta: "Steered reply text.",
      });
      expect(Number(replayedDeltas[0]!.seq)).toBeGreaterThanOrEqual(2);

      // Already-flushed pre-steer segment is drained from workerOutbox (zero duplication in stream_delta)
      const drainedSegments = reconnectedWs.frames.filter(
        (f) =>
          f.type === "host_run_event" &&
          f.run_id === "run-1" &&
          f.kind === "agent_message" &&
          f.segment_final === true,
      );
      expect(drainedSegments.map((s) => s.text)).toEqual(["Initial update. "]);

      const replayedTools = reconnectedWs.frames.filter(
        (f) => f.type === "tool_progress" && f.runId === "run-1",
      );
      expect(replayedTools.map((f) => [f.toolCallId, f.status])).toEqual([
        ["tc-2", "in_progress"],
      ]);

      // Subsequent delta on the active turn must have seq strictly > replayed snapshot seq
      h.chunk(" More.");
      h.finish(0);
      h.finish(1);
      await waitFor(() => h.terminal("run-1").length === 1);
      const liveAfterReconnect = reconnectedWs.frames.filter(
        (f) => f.type === "stream_delta" && f.runId === "run-1" && f.reset !== true,
      );
      expect(liveAfterReconnect).toHaveLength(1);
      expect(liveAfterReconnect[0]!.delta).toBe(" More.");
      expect(Number(liveAfterReconnect[0]!.seq)).toBeGreaterThan(
        Number(replayedDeltas[0]!.seq),
      );
      h.idle();
    });

    it("replays worker tool_progress without empty stream_delta reset when no prose exists yet, and skips non-streaming workers", async () => {
      const h = worker("agy");
      await h.start("run-tools-only");
      h.update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-only",
        name: "grep_search",
        title: "Search handleClientHello",
        status: "in_progress",
      });

      const reconnectedWs = makeMockSocket({
        features: ["peer_orchestration", "streaming"],
      });
      clients.add(reconnectedWs);
      h.handlers.onClientHello!(reconnectedWs);

      expect(
        reconnectedWs.frames.filter(
          (f) => f.type === "stream_delta" && f.runId === "run-tools-only",
        ),
      ).toHaveLength(0);
      expect(
        reconnectedWs.frames.filter(
          (f) => f.type === "tool_progress" && f.runId === "run-tools-only",
        ),
      ).toEqual([
        expect.objectContaining({
          type: "tool_progress",
          runId: "run-tools-only",
          toolCallId: "tc-only",
          status: "in_progress",
        }),
      ]);

      h.finish(0);
      await waitFor(() => h.terminal("run-tools-only").length === 1);
      h.idle();

      // Non-streaming worker (stream_deltas omitted/false) must NOT replay on client_hello
      const nh = worker("agy");
      await nh.control({
        type: "host_run_start",
        run_id: "run-no-stream",
        prompt: "quiet",
        external_session_key: "thread:quiet:worker",
      });
      nh.update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-quiet",
        name: "read_file",
        title: "Read secret.ts",
        status: "in_progress",
      });
      nh.chunk("Hidden text");
      const quietWs = makeMockSocket({
        features: ["peer_orchestration", "streaming"],
      });
      clients.add(quietWs);
      nh.handlers.onClientHello!(quietWs);
      expect(
        quietWs.frames.filter(
          (f) =>
            (f.type === "stream_delta" || f.type === "tool_progress") &&
            f.runId === "run-no-stream",
        ),
      ).toHaveLength(0);
      nh.finish(0);
      await waitFor(() => nh.terminal("run-no-stream").length === 1);
      nh.idle();
    });

    it("keeps stream_delta seq monotonic when a same-run steer rolls back on RPC error", async () => {
      const h = worker("agy");
      await h.start("run-rb");
      h.chunk("Part 1 ");
      await h.message("run-rb");
      h.chunk("Mid ");
      h.reject(1);
      await waitFor(() => h.owner().every((runId) => runId === "run-rb"));
      h.chunk("Part 2 ");
      h.finish(0);
      await waitFor(() => h.prompts.length === 3);
      h.chunk("Retry.");
      h.finish(2);
      await waitFor(() => h.terminal("run-rb").length === 1);

      const seqs = h.ws.frames
        .filter((f) => f.type === "stream_delta" && f.runId === "run-rb")
        .map((f) => Number(f.seq));
      expect(seqs.length).toBeGreaterThanOrEqual(3);
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
      }
      h.idle();
    });
  });
});
