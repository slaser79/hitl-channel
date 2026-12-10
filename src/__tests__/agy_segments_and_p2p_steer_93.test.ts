import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import {
  broadcastReply,
  broadcastToCapable,
  clients,
  replyBuffer,
  sendControlToClient,
} from "../http_bridge.js";
import { P2pThreadOwner } from "../p2p_thread_owner.js";
import type {
  HitlWebSocket,
  HostRunEventFrame,
  P2pChannelMember,
  P2pThreadEventFrame,
  ReplyPayload,
  StreamDeltaFrame,
  TurnStateFrame,
} from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

class FakeTransport implements AcpTransport {
  readonly pid = 94393;
  sent: Array<Record<string, unknown>> = [];
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<
    (code: number | null, signal: NodeJS.Signals | null) => void
  > = [];
  closed = false;

  constructor(
    private readonly onOutbound: (
      msg: Record<string, unknown>,
      peer: FakeTransport,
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

const TEST_P2P_KEY = "b7Y8x2K9mQ4pR1vN6wT0zC3fH5jL8sD2aE4gU7iO9kM";

describe("Issue #93 — AGY reactive segment flushing, non-merging steer, and P2P mid-turn steering", () => {
  let prevHome: string | undefined;
  let tempHome: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    prevHome = process.env.HOME;
    tempHome = createTestTempDir("hitl-issue93-");
    process.env.HOME = tempHome;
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
    rmSync(tempHome, { recursive: true, force: true });
  });

  function createManagerHarness(opts: {
    harness?: "agy" | "codex" | "hermes";
    reactiveSegmentQuietMs?: number;
    streamCoalesceMs?: number;
    p2pOwner?: P2pThreadOwner | null;
    nowMs?: () => number;
    onOutbound: (msg: Record<string, unknown>, peer: FakeTransport) => void;
  }) {
    const peers: FakeTransport[] = [];
    const manager = new AcpSessionManager({
      harness: opts.harness ?? "agy",
      defaultCwd: tempHome,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok-93",
      instanceId: "inst-93",
      workerOutboxPath: join(tempHome, `outbox-${Math.random().toString(36).slice(2)}.jsonl`),
      streamCoalesceMs: opts.streamCoalesceMs ?? 0,
      reactiveSegmentQuietMs: opts.reactiveSegmentQuietMs ?? 50,
      nowMs: opts.nowMs,
      p2pOwner: opts.p2pOwner ?? null,
      transportFactory: () => {
        const t = new FakeTransport(opts.onOutbound);
        peers.push(t);
        return t;
      },
      broadcastReplyFn: broadcastReply,
      broadcastToCapableFn: broadcastToCapable,
      sendControlToClientFn: sendControlToClient,
      auditFn: async () => {},
    });
    cleanups.push(() => manager.shutdown());
    return { manager, handlers: manager.getInboundHandlers(), peers };
  }

  function createP2pOwner(opts?: Partial<ConstructorParameters<typeof P2pThreadOwner>[0]>) {
    const dir = createTestTempDir("p2p-93-");
    const owner = new P2pThreadOwner({
      instanceId: "inst-agy-lead",
      dbPath: join(dir, "p2p-93.db"),
      selfAgentId: "agy:inst-agy-lead",
      peerUrl: "http://100.64.10.2:8790",
      retryPollMs: 0,
      ...opts,
    });
    cleanups.push(() => {
      owner.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { owner, dir };
  }

  function makeP2pMembers(): P2pChannelMember[] {
    return [
      {
        agent_id: "agy:inst-agy-lead",
        name: "AGY Lead",
        system_alias: "lead",
        kind: "hostAgent",
        harness: "agy",
        mode: "daemon",
        instance_id: "inst-agy-lead",
        peer_url: "http://100.64.10.2:8790",
        base_agent_soul: "You are AGY Lead.",
      },
      {
        agent_id: "agy:inst-agy-worker",
        name: "AGY Worker",
        system_alias: "worker",
        kind: "hostAgent",
        harness: "agy",
        mode: "daemon",
        instance_id: "inst-agy-worker",
        peer_url: "http://100.64.10.3:8790",
        base_agent_soul: "You are AGY Worker.",
      },
      {
        agent_id: "codex:inst-codex",
        name: "Codex Reviewer",
        system_alias: "codex",
        kind: "hostAgent",
        harness: "codex",
        mode: "daemon",
        instance_id: "inst-codex",
        peer_url: "http://100.64.10.4:8791",
        base_agent_soul: "You are Codex Reviewer.",
      },
      {
        agent_id: "custom:inst-steerable",
        name: "Custom Steerable",
        system_alias: "custom",
        kind: "hostAgent",
        harness: "custom",
        mid_turn_steering: true,
        mode: "daemon",
        instance_id: "inst-steerable",
        peer_url: "http://100.64.10.5:8795",
        base_agent_soul: "You are Custom Steerable.",
      },
    ];
  }

  // ─── AV1: 1:1 Reactive-Pause Segment Flushing ─────────────────────────────

  describe("AV1 — 1:1 reactive-pause segment flushing", () => {
    it("flushes reactive wakeups into separate finalized timestamped replies with distinct turnIds, preserves in-progress tools, and emits zero duplicate reply on empty end_turn", async () => {
      const ws = makeMockSocket({ features: ["streaming", "sessions"] });
      clients.add(ws);
      let finishPrompt!: () => void;
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 45,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1on1" } });
          } else if (msg.method === "session/prompt") {
            finishPrompt = () =>
              t.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        },
      });

      await handlers.onInbound({ text: "/new", meta: {} });
      ws.frames.length = 0;

      await handlers.onInbound({
        text: "Watch the build and update me",
        meta: { message_id: "user-msg-1" },
      });
      await waitFor(() => typeof finishPrompt === "function");

      // Segment 1: completed tool + in-progress background tool + prose
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-1on1",
          update: { sessionUpdate: "tool_call", toolCallId: "tc-done", name: "schedule", title: "Schedule timer", status: "completed" },
        },
      });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-1on1",
          update: { sessionUpdate: "tool_call", toolCallId: "tc-bg", name: "run_command", title: "Background build", status: "in_progress" },
        },
      });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-1on1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build started; checking in 60s." } },
        },
      });

      // Wait for quiet-gap flush of Segment 1
      await waitFor(() =>
        ws.frames.some((f) => f.type === "reply" && f.text === "Build started; checking in 60s."),
      );

      const repliesAfterSeg1 = ws.frames.filter((f) => f.type === "reply") as unknown as ReplyPayload[];
      expect(repliesAfterSeg1).toHaveLength(1);
      const seg1 = repliesAfterSeg1[0]!;
      expect(seg1.isTurnFinal).toBe(true);
      expect(seg1.turnId).toBeTruthy();
      expect(seg1.ts).toBeTruthy();
      expect(seg1.toolSteps).toEqual([
        expect.objectContaining({ toolCallId: "tc-done", status: "completed" }),
      ]);

      // Must NOT eagerly emit turn_state(running) for the rotated turnId before next chunk/tool arrives!
      const runningStatesBeforeWake2 = ws.frames.filter(
        (f) => f.type === "turn_state" && f.state === "running",
      ) as unknown as TurnStateFrame[];
      expect(runningStatesBeforeWake2.every((f) => f.turnId === seg1.turnId)).toBe(true);

      // Small delay so timestamps are clearly ordered, then reactive wakeup 2 arrives
      await new Promise((r) => setTimeout(r, 15));
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-1on1",
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-bg", status: "completed" },
        },
      });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-1on1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished green!" } },
        },
      });

      await waitFor(() =>
        ws.frames.some((f) => f.type === "reply" && f.text === "Build finished green!"),
      );

      const repliesAfterSeg2 = ws.frames.filter((f) => f.type === "reply") as unknown as ReplyPayload[];
      expect(repliesAfterSeg2).toHaveLength(2);
      const seg2 = repliesAfterSeg2[1]!;
      expect(seg2.isTurnFinal).toBe(true);
      expect(seg2.turnId).toBeTruthy();
      expect(seg2.turnId).not.toBe(seg1.turnId);
      expect(Date.parse(seg2.ts)).toBeGreaterThanOrEqual(Date.parse(seg1.ts));
      // Carried in_progress tool step completed on Segment 2!
      expect(seg2.toolSteps).toEqual([
        expect.objectContaining({ toolCallId: "tc-bg", status: "completed" }),
      ]);

      // Verify turn_state(running) WAS emitted for seg2.turnId when wakeup 2 arrived
      const runningForSeg2 = ws.frames.find(
        (f) => f.type === "turn_state" && f.state === "running" && f.turnId === seg2.turnId,
      );
      expect(runningForSeg2).toBeDefined();

      // Now session/prompt finally resolves with empty tail -> NO duplicate/empty reply, clean idle!
      const replyCountBeforeEnd = ws.frames.filter((f) => f.type === "reply").length;
      finishPrompt();
      await waitFor(() => {
        const idles = ws.frames.filter((f) => f.type === "turn_state" && f.state === "idle");
        return idles.length > 0 && ws.frames.at(-1)?.type === "turn_state";
      });
      await new Promise((r) => setTimeout(r, 70));

      const finalReplies = ws.frames.filter((f) => f.type === "reply");
      expect(finalReplies).toHaveLength(replyCountBeforeEnd);
    });

    it("defers reactive segment flush when triple-backtick code fence is unclosed and flushes once closed", async () => {
      const ws = makeMockSocket({ features: ["streaming"] });
      clients.add(ws);
      let finishPrompt!: () => void;
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 40,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-fence" } });
          } else if (msg.method === "session/prompt") {
            finishPrompt = () =>
              t.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        },
      });

      await handlers.onInbound({ text: "/new", meta: {} });
      ws.frames.length = 0;

      await handlers.onInbound({ text: "Write code", meta: {} });
      await waitFor(() => typeof finishPrompt === "function");

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-fence",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Here it is:\n```ts\nconst x = 1;" },
          },
        },
      });

      // Wait longer than quiet gap -> MUST NOT flush while fence is unclosed!
      await new Promise((r) => setTimeout(r, 90));
      expect(ws.frames.filter((f) => f.type === "reply")).toHaveLength(0);

      // Now close the code fence
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-fence",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\n```\nDone." },
          },
        },
      });

      await waitFor(() => ws.frames.filter((f) => f.type === "reply").length === 1);
      const reply = ws.frames.find((f) => f.type === "reply") as unknown as ReplyPayload;
      expect(reply.text).toBe("Here it is:\n```ts\nconst x = 1;\n```\nDone.");

      finishPrompt();
      await waitFor(() => ws.frames.some((f) => f.type === "turn_state" && f.state === "idle"));
    });

    it("cleans up reactive segment timers on close() with zero leaked flushes", async () => {
      const ws = makeMockSocket({ features: ["streaming"] });
      clients.add(ws);
      let promptStarted = false;
      let peer!: FakeTransport;

      const { manager, handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 60,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-close" } });
          } else if (msg.method === "session/prompt") {
            promptStarted = true;
          }
        },
      });

      await handlers.onInbound({ text: "/new", meta: {} });
      ws.frames.length = 0;

      await handlers.onInbound({ text: "Start", meta: {} });
      await waitFor(() => promptStarted);

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-close",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Halfway..." } },
        },
      });

      await manager.shutdown();
      await new Promise((r) => setTimeout(r, 100));
      expect(ws.frames.filter((f) => f.type === "reply")).toHaveLength(0);
    });
  });

  // ─── AV1 & AV2: Channel Worker Segments & Non-Merging Live Steer ─────────

  describe("AV1 & AV2 — Channel worker quiet-gap segments & non-merging live steer", () => {
    it("flushes worker quiet-gap segments as agent_message(segment_final: true) and settles empty completed with segments_flushed: true", async () => {
      const ws = makeMockSocket({ features: ["peer_orchestration", "streaming"] });
      clients.add(ws);
      let finishPrompt!: () => void;
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 45,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ws-seg" } });
          } else if (msg.method === "session/prompt") {
            finishPrompt = () =>
              t.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        },
      });

      await handlers.onControlFrame!(ws, {
        type: "host_run_start",
        run_id: "wrun-1",
        prompt: "Monitor deployment",
        external_session_key: "thread:t1:worker",
        stream_deltas: true,
      });
      await waitFor(() => typeof finishPrompt === "function");

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-seg",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Phase 1 complete." } },
        },
      });

      await waitFor(() =>
        ws.frames.some(
          (f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true,
        ),
      );

      const seg1 = ws.frames.find(
        (f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true,
      ) as unknown as HostRunEventFrame;
      expect(seg1.text).toBe("Phase 1 complete.");
      expect(seg1.segment_id).toMatch(/^seg-/);
      expect(seg1.turn_id).toBeTruthy();

      // Wakeup 2
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-seg",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Phase 2 complete." } },
        },
      });

      await waitFor(
        () =>
          ws.frames.filter(
            (f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true,
          ).length === 2,
      );

      const segs = ws.frames.filter(
        (f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true,
      ) as unknown as HostRunEventFrame[];
      expect(segs[1]!.text).toBe("Phase 2 complete.");
      expect(segs[1]!.turn_id).not.toBe(segs[0]!.turn_id);
      expect(segs[1]!.segment_id).not.toBe(segs[0]!.segment_id);

      // Stream deltas remain monotonically increasing across segment rotations
      const deltas = ws.frames.filter((f) => f.type === "stream_delta") as unknown as StreamDeltaFrame[];
      expect(deltas.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < deltas.length; i++) {
        expect(deltas[i]!.seq).toBeGreaterThan(deltas[i - 1]!.seq);
      }

      // Final empty end_turn -> completed with output: "" and segments_flushed: true
      finishPrompt();
      await waitFor(() =>
        ws.frames.some((f) => f.type === "host_run_event" && f.kind === "completed"),
      );
      const done = ws.frames.find(
        (f) => f.type === "host_run_event" && f.kind === "completed",
      ) as unknown as HostRunEventFrame;
      expect(done.output).toBe("");
      expect(done.segments_flushed).toBe(true);
    });

    it("AV2: sameRunSteer flushes prevTurn prose as segment_final instead of merging chunks, and handles rollback without duplicate prose", async () => {
      const ws = makeMockSocket({ features: ["peer_orchestration", "streaming"] });
      clients.add(ws);
      const prompts: Array<{ id: unknown; text: string }> = [];
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 10_000, // disable quiet timer so only steer flushes
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ws-steer" } });
          } else if (msg.method === "session/prompt") {
            const p = msg.params as { prompt: Array<{ text: string }> };
            prompts.push({ id: msg.id, text: p.prompt.at(-1)!.text });
          }
        },
      });

      await handlers.onControlFrame!(ws, {
        type: "host_run_start",
        run_id: "wrun-steer",
        prompt: "Initial task",
        external_session_key: "thread:t2:worker",
        stream_deltas: true,
      });
      await waitFor(() => prompts.length === 1);

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-steer",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Pre-steer prose." } },
        },
      });

      // Steer same run
      await handlers.onControlFrame!(ws, {
        type: "host_run_message",
        kind: "agent_message",
        run_id: "wrun-steer",
        event_id: "steer-1",
        text: "Change direction",
      });
      await waitFor(() => prompts.length === 2);

      // Pre-steer prose MUST be flushed immediately as segment_final: true
      const segEvents = ws.frames.filter(
        (f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true,
      ) as unknown as HostRunEventFrame[];
      expect(segEvents).toHaveLength(1);
      expect(segEvents[0]!.text).toBe("Pre-steer prose.");

      // Finish prompt 0 (superseded) and stream steered response on prompt 1
      peer.emit({ jsonrpc: "2.0", id: prompts[0]!.id, result: { stopReason: "end_turn" } });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-steer",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steered reply only." } },
        },
      });
      peer.emit({ jsonrpc: "2.0", id: prompts[1]!.id, result: { stopReason: "end_turn" } });

      await waitFor(() =>
        ws.frames.some((f) => f.type === "host_run_event" && f.kind === "completed"),
      );
      const done = ws.frames.find(
        (f) => f.type === "host_run_event" && f.kind === "completed",
      ) as unknown as HostRunEventFrame;
      // MUST NOT contain "Pre-steer prose."!
      expect(done.output).toBe("Steered reply only.");
      expect(done.segments_flushed).toBe(true);
    });

    it("AV2 rollback: steered RPC failure after pre-steer segment_final flush never duplicates pre-steer prose", async () => {
      const ws = makeMockSocket({ features: ["peer_orchestration", "streaming"] });
      clients.add(ws);
      const prompts: Array<{ id: unknown; text: string }> = [];
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 10_000,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ws-rb" } });
          } else if (msg.method === "session/prompt") {
            const p = msg.params as { prompt: Array<{ text: string }> };
            prompts.push({ id: msg.id, text: p.prompt.at(-1)!.text });
          }
        },
      });

      await handlers.onControlFrame!(ws, {
        type: "host_run_start",
        run_id: "wrun-rb",
        prompt: "Initial task",
        external_session_key: "thread:t-rb:worker",
        stream_deltas: true,
      });
      await waitFor(() => prompts.length === 1);

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-rb",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Flushed before steer." } },
        },
      });

      await handlers.onControlFrame!(ws, {
        type: "host_run_message",
        kind: "agent_message",
        run_id: "wrun-rb",
        event_id: "steer-rb-1",
        text: "Steer rejected",
      });
      await waitFor(() => prompts.length === 2);

      // Reject the steered prompt RPC -> rolls back to prompt 0 and re-queues steer
      peer.emit({
        jsonrpc: "2.0",
        id: prompts[1]!.id,
        error: { code: -32603, message: "Concurrent prompt refused" },
      });

      await new Promise((r) => setTimeout(r, 20));
      // Finish prompt 0 with post-rollback prose -> drains queued steer as prompt 2
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-rb",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Post-rollback original." } },
        },
      });
      peer.emit({ jsonrpc: "2.0", id: prompts[0]!.id, result: { stopReason: "end_turn" } });

      await waitFor(() => prompts.length === 3);
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-rb",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Retried steer output." } },
        },
      });
      peer.emit({ jsonrpc: "2.0", id: prompts[2]!.id, result: { stopReason: "end_turn" } });

      await waitFor(() =>
        ws.frames.some((f) => f.type === "host_run_event" && f.kind === "completed"),
      );

      const allAgentMsgs = ws.frames.filter(
        (f) => f.type === "host_run_event" && f.kind === "agent_message",
      ) as unknown as HostRunEventFrame[];
      const preSteerCount = allAgentMsgs.filter((e) => e.text === "Flushed before steer.").length;
      expect(preSteerCount).toBe(1);
      const done = ws.frames.find(
        (f) => f.type === "host_run_event" && f.kind === "completed",
      ) as unknown as HostRunEventFrame;
      expect(done.output).toBe("Retried steer output.");
      expect(done.output).not.toContain("Flushed before steer.");
    });
  });

  // ─── AV3: P2P Thread-Owner Mid-Turn Steering & Fresh Segment messageIds ──

  describe("AV3 — P2P Thread-Owner mid-turn steering & fresh segment messageIds", () => {
    it("steers running agy & mid_turn_steering members on both user follow-ups and peer @mentions without queuing, while preserving queued for codex and paused runs", () => {
      const localRunMessages: Array<Record<string, unknown>> = [];
      const { owner } = createP2pOwner({
        localDispatch: {
          onRunStart: () => {},
          onRunMessage: (payload) => {
            localRunMessages.push(payload);
            return { accepted: true };
          },
          onRunCancel: () => {},
        },
      });

      owner.upsertManifest({
        channel_id: "ch-93",
        manifest_version: 1,
        name: "agy-team",
        owner_agent_id: "agy:inst-agy-lead",
        lead_agent_id: "agy:inst-agy-lead",
        turn_depth_limit: 4,
        channel_p2p_key: TEST_P2P_KEY,
        members: makeP2pMembers(),
      });

      // 1. Start running run for @lead (agy, self-owned)
      const p1 = owner.postMessage({
        channelId: "ch-93",
        senderAgentId: "user",
        content: "@lead start long monitor",
      });
      const leadRunId = p1.spawned_run_ids[0]!;
      const threadId = p1.thread_id;

      // 2. User follow-up while @lead is running -> MUST steer via run_message, NOT queue!
      const p2 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "user",
        content: "@lead also check staging",
      });
      expect(p2.spawned_run_ids).toEqual([leadRunId]);
      expect(localRunMessages).toHaveLength(1);
      expect(localRunMessages[0]).toMatchObject({
        run_id: leadRunId,
        thread_id: threadId,
        kind: "agent_message",
        sender_agent_id: "user",
        text: "@lead also check staging",
      });
      const queuedForLead = owner
        .requireDb()
        .query("SELECT COUNT(*) AS cnt FROM thread_runs WHERE thread_id = ? AND agent_id = ? AND status = 'queued'")
        .get(threadId, "agy:inst-agy-lead") as { cnt: number };
      expect(queuedForLead.cnt).toBe(0);

      // 3. Peer @mention while @lead is running -> MUST steer via run_message, NOT queue!
      const p3 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "agy:inst-agy-worker",
        content: "@lead worker found warning in logs",
      });
      expect(p3.spawned_run_ids).toEqual([leadRunId]);
      expect(localRunMessages).toHaveLength(2);
      expect(localRunMessages[1]).toMatchObject({
        run_id: leadRunId,
        kind: "agent_message",
        sender_agent_id: "agy:inst-agy-worker",
        sender_name: "AGY Worker",
        text: "@lead worker found warning in logs",
      });

      // 4. Remote mid_turn_steering: true member (@custom) -> enqueues run_message in peer_delivery_queue, NOT queued run!
      const c1 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "user",
        content: "@custom start task",
      });
      const customRunId = c1.spawned_run_ids[0]!;
      const c2 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "user",
        content: "@custom steer task",
      });
      expect(c2.spawned_run_ids).toEqual([customRunId]);
      const remoteSteerRow = owner
        .requireDb()
        .query("SELECT kind, payload_json FROM peer_delivery_queue WHERE target_agent_id = ? AND kind = 'run_message'")
        .get("custom:inst-steerable") as { kind: string; payload_json: string } | null;
      expect(remoteSteerRow).not.toBeNull();
      expect(JSON.parse(remoteSteerRow!.payload_json)).toMatchObject({
        run_id: customRunId,
        kind: "agent_message",
        text: "@custom steer task",
      });

      // 5. Non-agy member (@codex) -> MUST still park as status = 'queued'!
      const x1 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "user",
        content: "@codex review PR",
      });
      const x2 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "user",
        content: "@codex also check tests",
      });
      expect(x2.spawned_run_ids[0]).not.toBe(x1.spawned_run_ids[0]);
      const codexQueued = owner
        .requireDb()
        .query("SELECT status FROM thread_runs WHERE run_id = ?")
        .get(x2.spawned_run_ids[0]!) as { status: string };
      expect(codexQueued.status).toBe("queued");

      // 6. Paused on human approval -> MUST queue even for @lead (agy)!
      owner.recordRunEvent({
        channelId: "ch-93",
        runId: leadRunId,
        kind: "permission_request",
        choicesId: "perm-1",
        toolName: "run_command",
        prompt: "Allow deploy?",
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      const p4 = owner.postMessage({
        channelId: "ch-93",
        threadId,
        senderAgentId: "user",
        content: "@lead after approval run smoke tests",
      });
      expect(p4.spawned_run_ids[0]).not.toBe(leadRunId);
      const pausedQueued = owner
        .requireDb()
        .query("SELECT status FROM thread_runs WHERE run_id = ?")
        .get(p4.spawned_run_ids[0]!) as { status: string };
      expect(pausedQueued.status).toBe("queued");
      expect(localRunMessages).toHaveLength(2); // unchanged!
    });

    it("allocates fresh messageId on segment_final after intervening messages, dispatches mid-run @mention handoffs idempotently, and never overwrites finalized bubbles on empty run_completed", () => {
      const emitted: P2pThreadEventFrame[] = [];
      let clock = Date.parse("2026-12-10T12:00:00.000Z");
      const { owner } = createP2pOwner({
        nowMs: () => clock,
      });
      owner.onThreadEvent((ev) => emitted.push(ev));

      owner.upsertManifest({
        channel_id: "ch-seg",
        manifest_version: 1,
        name: "seg-team",
        owner_agent_id: "agy:inst-agy-lead",
        lead_agent_id: "agy:inst-agy-lead",
        turn_depth_limit: 4,
        channel_p2p_key: TEST_P2P_KEY,
        members: makeP2pMembers(),
      });

      const p1 = owner.postMessage({
        channelId: "ch-seg",
        senderAgentId: "user",
        content: "@lead start work",
      });
      const leadRunId = p1.spawned_run_ids[0]!;
      const threadId = p1.thread_id;
      const runRow = owner
        .requireDb()
        .query("SELECT placeholder_message_id FROM thread_runs WHERE run_id = ?")
        .get(leadRunId) as { placeholder_message_id: string };
      const placeholderId = runRow.placeholder_message_id;

      // Segment 1 (no intervening messages): may reuse placeholderId, AND triggers @worker handoff!
      clock += 10_000;
      const seg1Res = owner.recordRunEvent({
        channelId: "ch-seg",
        runId: leadRunId,
        eventId: "ev-seg-1",
        kind: "agent_message",
        segmentFinal: true,
        segmentId: "seg-1",
        text: "Step 1 done. @worker please verify logs.",
      });
      expect(seg1Res.status).toBe("accepted");
      expect(seg1Res.spawned_run_ids).toHaveLength(1);
      const seg1Ev = emitted.find((e) => e.event_id === "ev-seg-1")!;
      expect(seg1Ev.message_id).toBe(placeholderId);
      expect(seg1Ev.status).toBe("completed");
      expect(seg1Ev.mentions).toEqual(["agy:inst-agy-worker"]);

      // Duplicate delivery of ev-seg-1 MUST NOT re-dispatch @worker!
      const dupRes = owner.recordRunEvent({
        channelId: "ch-seg",
        runId: leadRunId,
        eventId: "ev-seg-1",
        kind: "agent_message",
        segmentFinal: true,
        segmentId: "seg-1",
        text: "Step 1 done. @worker please verify logs.",
      });
      expect(dupRes.status).toBe("duplicate");
      const workerRuns = owner
        .requireDb()
        .query("SELECT run_id FROM thread_runs WHERE thread_id = ? AND agent_id = ?")
        .all(threadId, "agy:inst-agy-worker");
      expect(workerRuns).toHaveLength(1);

      // Intervening user message arrives
      clock += 10_000;
      owner.postMessage({
        channelId: "ch-seg",
        threadId,
        senderAgentId: "user",
        content: "@lead also check metrics",
      });

      // Segment 2 arrives -> MUST get a brand-new messageId (NOT placeholderId) with new created_at!
      clock += 10_000;
      const seg2Res = owner.recordRunEvent({
        channelId: "ch-seg",
        runId: leadRunId,
        eventId: "ev-seg-2",
        kind: "agent_message",
        segmentFinal: true,
        segmentId: "seg-2",
        text: "Metrics look healthy too.",
      });
      expect(seg2Res.status).toBe("accepted");
      const seg2Ev = emitted.find((e) => e.event_id === "ev-seg-2")!;
      expect(seg2Ev.message_id).toBeTruthy();
      expect(seg2Ev.message_id).not.toBe(placeholderId);
      expect(seg2Ev.created_at).toBe(new Date(clock).toISOString());

      // Empty run_completed arrives -> marks completed cleanly with message_id: null so seg1/seg2 are NOT overwritten!
      clock += 10_000;
      const doneRes = owner.recordRunEvent({
        channelId: "ch-seg",
        runId: leadRunId,
        eventId: "ev-done-1",
        kind: "completed",
        output: "",
        segmentsFlushed: true,
      });
      expect(doneRes.status).toBe("accepted");
      const doneEv = emitted.find((e) => e.event_id === "ev-done-1")!;
      expect(doneEv.event_type).toBe("run_completed");
      expect(doneEv.message_id).toBeNull();
      expect(doneEv.content).toBe("");
      expect(doneEv.activity_state?.segments_flushed).toBe(true);

      const finalRunRow = owner
        .requireDb()
        .query("SELECT status FROM thread_runs WHERE run_id = ?")
        .get(leadRunId) as { status: string };
      expect(finalRunRow.status).toBe("completed");
    });

    it("falls back to queued when local steer onRunMessage returns { accepted: false }", async () => {
      let steerAttempts = 0;
      const { owner } = createP2pOwner({
        localDispatch: {
          onRunStart: () => {},
          onRunMessage: () => {
            steerAttempts++;
            return { accepted: false, reason: "unknown_run_or_session" };
          },
          onRunCancel: () => {},
        },
      });

      owner.upsertManifest({
        channel_id: "ch-fb",
        manifest_version: 1,
        name: "fb-team",
        owner_agent_id: "agy:inst-agy-lead",
        lead_agent_id: "agy:inst-agy-lead",
        turn_depth_limit: 4,
        channel_p2p_key: TEST_P2P_KEY,
        members: makeP2pMembers(),
      });

      const p1 = owner.postMessage({
        channelId: "ch-fb",
        senderAgentId: "user",
        content: "@lead run 1",
      });
      const threadId = p1.thread_id;

      owner.postMessage({
        channelId: "ch-fb",
        threadId,
        senderAgentId: "user",
        content: "@lead follow up while not ready",
      });

      await waitFor(() => {
        const row = owner
          .requireDb()
          .query("SELECT COUNT(*) AS cnt FROM thread_runs WHERE thread_id = ? AND agent_id = ? AND status = 'queued'")
          .get(threadId, "agy:inst-agy-lead") as { cnt: number };
        return steerAttempts === 1 && row.cnt === 1;
      });
      expect(steerAttempts).toBe(1);
    });

    it("honors turn_depth_limit anti-loop guard during peer mid-turn steering", () => {
      const localRunMessages: Array<Record<string, unknown>> = [];
      const { owner } = createP2pOwner({
        localDispatch: {
          onRunStart: () => {},
          onRunMessage: (payload) => {
            localRunMessages.push(payload);
            return { accepted: true };
          },
          onRunCancel: () => {},
        },
      });

      owner.upsertManifest({
        channel_id: "ch-depth",
        manifest_version: 1,
        name: "depth-team",
        owner_agent_id: "agy:inst-agy-lead",
        lead_agent_id: "agy:inst-agy-lead",
        turn_depth_limit: 2,
        channel_p2p_key: TEST_P2P_KEY,
        members: makeP2pMembers(),
      });

      const p1 = owner.postMessage({
        channelId: "ch-depth",
        senderAgentId: "user",
        content: "@lead start",
      });
      const leadRunId = p1.spawned_run_ids[0]!;
      const threadId = p1.thread_id;

      // Peer message at depth 1 (< limit 2) steers @lead and advances lead's depth -> 1
      const m1 = owner.postMessage({
        channelId: "ch-depth",
        threadId,
        senderAgentId: "agy:inst-agy-worker",
        content: "@lead peer hop 1",
      });
      expect(m1.spawned_run_ids).toEqual([leadRunId]);
      expect(localRunMessages).toHaveLength(1);

      // Next peer message computes depth = max(depth) + 1 = 2 === turn_depth_limit (isDepthExceeded!)
      // MUST NOT mid-turn steer past depth limit; queues with [SYSTEM LIMIT EVENT] instead!
      const m2 = owner.postMessage({
        channelId: "ch-depth",
        threadId,
        senderAgentId: "agy:inst-agy-worker",
        content: "@lead peer hop 2 at limit",
      });
      expect(localRunMessages).toHaveLength(1);
      expect(m2.spawned_run_ids[0]).not.toBe(leadRunId);
      const limitRun = owner
        .requireDb()
        .query("SELECT status, system_prompt_override FROM thread_runs WHERE run_id = ?")
        .get(m2.spawned_run_ids[0]!) as { status: string; system_prompt_override: string };
      expect(limitRun.status).toBe("queued");
      expect(limitRun.system_prompt_override).toContain("[SYSTEM LIMIT EVENT]");
    });

    it("integrated ACP + P2pThreadOwner: AGY worker flushes quiet-gap segment -> gets steered mid-turn -> emits second segment with fresh messageId -> empty completion", async () => {
      const emitted: P2pThreadEventFrame[] = [];
      let managerRef!: AcpSessionManager;
      const prompts: Array<{ id: unknown; text: string }> = [];
      let peer!: FakeTransport;

      const { owner } = createP2pOwner({
        localDispatch: {
          onRunStart: (payload) => managerRef.handleP2pRunStart(payload),
          onRunMessage: (payload) => managerRef.handleP2pRunMessage(payload),
          onRunCancel: (payload) => managerRef.handleP2pRunCancel(payload),
        },
      });
      owner.onThreadEvent((ev) => emitted.push(ev));

      const { manager } = createManagerHarness({
        reactiveSegmentQuietMs: 45,
        p2pOwner: owner,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "p2p-s1" } });
          } else if (msg.method === "session/prompt") {
            const p = msg.params as { prompt: Array<{ text: string }> };
            prompts.push({ id: msg.id, text: p.prompt.at(-1)!.text });
          }
        },
      });
      managerRef = manager;

      owner.upsertManifest({
        channel_id: "ch-e2e",
        manifest_version: 1,
        name: "e2e-team",
        owner_agent_id: "agy:inst-agy-lead",
        lead_agent_id: "agy:inst-agy-lead",
        turn_depth_limit: 4,
        channel_p2p_key: TEST_P2P_KEY,
        members: makeP2pMembers(),
      });

      const p1 = owner.postMessage({
        channelId: "ch-e2e",
        senderAgentId: "user",
        content: "@lead monitor deploy",
      });
      const leadRunId = p1.spawned_run_ids[0]!;
      const threadId = p1.thread_id;

      await waitFor(() => prompts.length === 1);

      // Stream Segment 1 and let quiet gap flush it into P2pThreadOwner
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "p2p-s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Segment 1: monitoring." } },
        },
      });

      await waitFor(() =>
        emitted.some((e) => e.event_type === "agent_message" && e.content === "Segment 1: monitoring."),
      );
      const seg1Ev = emitted.find(
        (e) => e.event_type === "agent_message" && e.content === "Segment 1: monitoring.",
      )!;

      // User steers mid-turn while prompt 0 is still open!
      owner.postMessage({
        channelId: "ch-e2e",
        threadId,
        senderAgentId: "user",
        content: "@lead check error rate too",
      });

      await waitFor(() => prompts.length === 2);
      expect(prompts[1]!.text).toContain("check error rate too");

      // Prompt 0 resolves silently, prompt 1 streams Segment 2 and flushes on quiet gap
      peer.emit({ jsonrpc: "2.0", id: prompts[0]!.id, result: { stopReason: "end_turn" } });
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "p2p-s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Segment 2: error rate 0%." } },
        },
      });

      await waitFor(() =>
        emitted.some((e) => e.event_type === "agent_message" && e.content === "Segment 2: error rate 0%."),
      );
      const seg2Ev = emitted.find(
        (e) => e.event_type === "agent_message" && e.content === "Segment 2: error rate 0%.",
      )!;
      expect(seg2Ev.message_id).toBeTruthy();
      expect(seg2Ev.message_id).not.toBe(seg1Ev.message_id);

      // Prompt 1 finally ends with empty chunks -> run_completed with message_id: null
      peer.emit({ jsonrpc: "2.0", id: prompts[1]!.id, result: { stopReason: "end_turn" } });
      await waitFor(() =>
        emitted.some((e) => e.event_type === "run_completed" && e.run_id === leadRunId),
      );
      const doneEv = emitted.find(
        (e) => e.event_type === "run_completed" && e.run_id === leadRunId,
      )!;
      expect(doneEv.message_id).toBeNull();
      expect(doneEv.content).toBe("");
    });
  });

  // ─── AV4: Reconnect Replay (Zero Duplication) ────────────────────────────

  describe("AV4 — Reconnect replay replays only the active un-flushed segment", () => {
    it("1:1 reconnect after Segment 1 flush replays only active Segment 2 under rotated turnId (zero duplication)", async () => {
      const ws1 = makeMockSocket({ tokenHash: "d1", features: ["streaming"] });
      clients.add(ws1);
      let finishPrompt!: () => void;
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 45,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-reconn-seg" } });
          } else if (msg.method === "session/prompt") {
            finishPrompt = () =>
              t.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        },
      });

      await handlers.onInbound({ text: "/new", meta: {} });
      ws1.frames.length = 0;

      await handlers.onInbound({ text: "Long task", meta: {} });
      await waitFor(() => typeof finishPrompt === "function");

      // Segment 1 streams & flushes
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-reconn-seg",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Segment One Already Final" } },
        },
      });
      await waitFor(() => ws1.frames.some((f) => f.type === "reply" && f.text === "Segment One Already Final"));
      const seg1Reply = ws1.frames.find((f) => f.type === "reply") as unknown as ReplyPayload;

      // Reconnect during quiet pause before Segment 2 starts -> MUST NOT replay Segment 1!
      const wsQuiet = makeMockSocket({ tokenHash: "d-quiet", features: ["streaming"] });
      clients.add(wsQuiet);
      await handlers.onClientHello!(wsQuiet);
      const quietDeltas = wsQuiet.frames.filter((f) => f.type === "stream_delta") as unknown as StreamDeltaFrame[];
      expect(quietDeltas.every((d) => !d.delta.includes("Segment One"))).toBe(true);
      clients.delete(wsQuiet);

      // Now Segment 2 starts streaming
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s-reconn-seg",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Segment Two In Progress" } },
        },
      });

      // Reconnect mid-Segment-2 -> snapshot replays ONLY Segment 2 under the rotated turnId!
      const wsReconn = makeMockSocket({ tokenHash: "d-reconn", features: ["streaming"] });
      clients.add(wsReconn);
      await handlers.onClientHello!(wsReconn);

      const snap = wsReconn.frames.find(
        (f) => f.type === "stream_delta" && f.reset === true,
      ) as unknown as StreamDeltaFrame;
      expect(snap).toBeDefined();
      expect(snap.delta).toBe("Segment Two In Progress");
      expect(snap.delta).not.toContain("Segment One");
      expect(snap.turnId).not.toBe(seg1Reply.turnId);

      finishPrompt();
      await waitFor(() => wsReconn.frames.some((f) => f.type === "reply" && f.text === "Segment Two In Progress"));
    });

    it("Worker reconnect after Segment 1 flush replays only active Segment 2 under rotated turnId", async () => {
      const ws1 = makeMockSocket({ tokenHash: "w1", features: ["peer_orchestration", "streaming"] });
      clients.add(ws1);
      let finishPrompt!: () => void;
      let peer!: FakeTransport;

      const { handlers } = createManagerHarness({
        reactiveSegmentQuietMs: 45,
        onOutbound: (msg, t) => {
          peer = t;
          if (msg.method === "initialize") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            t.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ws-reconn" } });
          } else if (msg.method === "session/prompt") {
            finishPrompt = () =>
              t.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        },
      });

      await handlers.onControlFrame!(ws1, {
        type: "host_run_start",
        run_id: "wrun-reconn",
        prompt: "Long worker task",
        external_session_key: "thread:t-reconn:worker",
        stream_deltas: true,
      });
      await waitFor(() => typeof finishPrompt === "function");

      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-reconn",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Worker Seg 1" } },
        },
      });
      await waitFor(() =>
        ws1.frames.some((f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true),
      );
      const seg1 = ws1.frames.find(
        (f) => f.type === "host_run_event" && f.kind === "agent_message" && f.segment_final === true,
      ) as unknown as HostRunEventFrame;

      // Stream active Segment 2
      peer.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ws-reconn",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Worker Seg 2 Active" } },
        },
      });

      const wsReconn = makeMockSocket({ tokenHash: "w2", features: ["peer_orchestration", "streaming"] });
      clients.add(wsReconn);
      await handlers.onClientHello!(wsReconn);

      const snap = wsReconn.frames.find(
        (f) => f.type === "stream_delta" && f.reset === true && f.runId === "wrun-reconn",
      ) as unknown as StreamDeltaFrame;
      expect(snap).toBeDefined();
      expect(snap.delta).toBe("Worker Seg 2 Active");
      expect(snap.delta).not.toContain("Worker Seg 1");
      expect(snap.turnId).not.toBe(seg1.turn_id);

      finishPrompt();
      await waitFor(() => ws1.frames.some((f) => f.type === "host_run_event" && f.kind === "completed"));
    });
  });
});
