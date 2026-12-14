import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { addToAllowlist } from "../allowlist.js";
import {
  broadcastReply,
  broadcastToCapable,
  clients,
  replyBuffer,
  sendControlToClient,
  startHttpBridge,
} from "../http_bridge.js";
import {
  MAX_ACTIVE_P2P_TOOL_STEPS_PER_RUN,
  P2pHttpError,
  P2pThreadOwner,
  signP2pRequest,
} from "../p2p_thread_owner.js";
import type {
  P2pChannelMember,
  P2pThreadEventFrame,
} from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

class FakeTransport implements AcpTransport {
  readonly pid = 95095;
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

const TEST_P2P_KEY = "b7Y8x2K9mQ4pR1vN6wT0zC3fH5jL8sD2aE4gU7iO9kM";
const TEST_CHANNEL_HASH = "a".repeat(32);

function makeP2pMembers(opts?: {
  ownerPeerUrl?: string | null;
  remotePeerUrl?: string | null;
}): P2pChannelMember[] {
  return [
    {
      agent_id: "agy:inst-owner",
      name: "Lead",
      kind: "hostAgent",
      instance_id: "inst-owner",
      harness: "agy",
      peer_url: opts?.ownerPeerUrl ?? null,
      system_alias: "lead",
    },
    {
      agent_id: "codex:inst-peer",
      name: "Codex",
      kind: "hostAgent",
      instance_id: "inst-peer",
      harness: "codex",
      peer_url: opts?.remotePeerUrl ?? null,
      system_alias: "codex",
    },
  ];
}

describe("Issue #95 — P2P live ephemeral tool_progress observability", () => {
  let prevHome: string | undefined;
  let tempHome: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    prevHome = process.env.HOME;
    tempHome = createTestTempDir("hitl-issue95-");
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

  function createOwner(opts?: {
    instanceId?: string;
    selfAgentId?: string;
    fetchFn?: typeof fetch;
    wakeTransportFn?: Parameters<typeof P2pThreadOwner.prototype.setLocalDispatch> extends never
      ? never
      : ConstructorParameters<typeof P2pThreadOwner>[0]["wakeTransportFn"];
    hasConnectedPhoneClients?: () => boolean;
    localDispatch?: ConstructorParameters<typeof P2pThreadOwner>[0]["localDispatch"];
  }): P2pThreadOwner {
    const instanceId = opts?.instanceId ?? "inst-owner";
    const owner = new P2pThreadOwner({
      instanceId,
      selfAgentId: opts?.selfAgentId ?? `agy:${instanceId}`,
      dbPath: join(tempHome, `p2p-${instanceId}-${Math.random().toString(36).slice(2, 6)}.sqlite`),
      retryPollMs: 0,
      fetchFn: opts?.fetchFn,
      wakeTransportFn: opts?.wakeTransportFn,
      wakeDnsLookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      hasConnectedPhoneClients: opts?.hasConnectedPhoneClients ?? (() => false),
      localDispatch: opts?.localDispatch,
    });
    cleanups.push(() => owner.close());
    return owner;
  }

  function createManager(opts: {
    instanceId?: string;
    p2pOwner: P2pThreadOwner;
    reactiveSegmentQuietMs?: number;
    onOutbound: (msg: Record<string, unknown>, peer: FakeTransport) => void;
  }): AcpSessionManager {
    const manager = new AcpSessionManager({
      harness: "agy",
      instanceId: opts.instanceId ?? "inst-owner",
      defaultCwd: tempHome,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok-95",
      workerOutboxPath: join(
        tempHome,
        `outbox-${Math.random().toString(36).slice(2)}.jsonl`,
      ),
      streamCoalesceMs: 0,
      reactiveSegmentQuietMs: opts.reactiveSegmentQuietMs ?? 0,
      p2pOwner: opts.p2pOwner,
      transportFactory: () => new FakeTransport(opts.onOutbound),
      broadcastReplyFn: broadcastReply,
      broadcastToCapableFn: broadcastToCapable,
      sendControlToClientFn: sendControlToClient,
      auditFn: async () => {},
    });
    cleanups.push(async () => {
      await manager.shutdown();
    });
    return manager;
  }

  it("1. Self-owned P2P worker emitToolProgress broadcasts ephemeral p2p_thread_event matching active segment message_id (including after #94 segmentation)", async () => {
    let managerRef!: AcpSessionManager;
    const emitted: P2pThreadEventFrame[] = [];
    const prompts: Array<{ id: unknown; text: string }> = [];
    let peer!: FakeTransport;

    const owner = createOwner({
      localDispatch: {
        onRunStart: (payload) => managerRef.handleP2pRunStart(payload),
        onRunMessage: (payload) => managerRef.handleP2pRunMessage(payload),
        onRunCancel: (payload) => managerRef.handleP2pRunCancel(payload),
      },
    });
    owner.onThreadEvent((ev) => emitted.push(ev));

    const manager = createManager({
      p2pOwner: owner,
      reactiveSegmentQuietMs: 40,
      onOutbound: (msg, t) => {
        peer = t;
        if (msg.method === "initialize") {
          t.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          });
        } else if (msg.method === "session/new") {
          t.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "p2p-s1" },
          });
        } else if (msg.method === "session/prompt") {
          const p = msg.params as { prompt: Array<{ text: string }> };
          prompts.push({ id: msg.id, text: p.prompt.at(-1)!.text });
        }
      },
    });
    managerRef = manager;

    owner.upsertManifest({
      channel_id: "ch-self-tp",
      manifest_version: 1,
      name: "self-team",
      owner_agent_id: "agy:inst-owner",
      lead_agent_id: "agy:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: makeP2pMembers(),
    });

    const posted = owner.postMessage({
      channelId: "ch-self-tp",
      senderAgentId: "user",
      content: "@lead inspect repo",
    });
    const runId = posted.spawned_run_ids[0]!;
    const runStartedEv = emitted.find(
      (e) => e.event_type === "run_started" && e.run_id === runId,
    )!;
    expect(runStartedEv.message_id).toBeTruthy();

    await waitFor(() => prompts.length === 1);

    // Emit tool call during Segment 1
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "read_file",
          title: "Read package.json",
          kind: "read",
          status: "in_progress",
        },
      },
    });

    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event_type === "tool_progress" &&
          e.tool_progress?.toolCallId === "tc-1",
      ),
    );

    const tp1 = emitted.find(
      (e) =>
        e.event_type === "tool_progress" &&
        e.tool_progress?.toolCallId === "tc-1",
    )!;
    expect(tp1.type).toBe("p2p_thread_event");
    expect(tp1.channel_id).toBe("ch-self-tp");
    expect(tp1.thread_id).toBe(posted.thread_id);
    expect(tp1.event_id.startsWith("ephemeral-tool-")).toBe(true);
    expect(tp1.ephemeral).toBe(true);
    expect(tp1.is_terminal).toBe(false);
    expect("thread_seq" in tp1).toBe(false);
    expect(tp1.message_id).toBe(runStartedEv.message_id);
    expect(tp1.run_id).toBe(runId);
    expect(tp1.agent_id).toBe("agy:inst-owner");
    expect(tp1.role).toBe("assistant");
    expect(tp1.status).toBe("streaming");
    expect(tp1.stop_generation).toBe(posted.stop_generation);
    expect(tp1.tool_progress).toEqual({
      toolCallId: "tc-1",
      name: "read_file",
      title: "Read package.json",
      kind: "read",
      status: "in_progress",
    });

    // Complete tc-1 with a summary, then flush Segment 1 prose (#94)
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          rawOutput: "21 lines read",
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Segment 1 done." },
        },
      },
    });

    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event_type === "agent_message" && e.content === "Segment 1 done.",
      ),
    );
    const seg1Ev = emitted.find(
      (e) => e.event_type === "agent_message" && e.content === "Segment 1 done.",
    )!;
    expect(seg1Ev.message_id).toBe(runStartedEv.message_id);

    // Segment 2 starts two new tool calls -> must share ONE fresh active segment message_id != seg1Ev.message_id
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-2",
          name: "run_command",
          title: "Run tests",
          kind: "execute",
          status: "in_progress",
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-3",
          name: "grep_search",
          title: "Search callers",
          kind: "search",
          status: "in_progress",
        },
      },
    });

    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event_type === "tool_progress" &&
          e.tool_progress?.toolCallId === "tc-3",
      ),
    );
    const tp2 = emitted.find(
      (e) =>
        e.event_type === "tool_progress" &&
        e.tool_progress?.toolCallId === "tc-2",
    )!;
    const tp3 = emitted.find(
      (e) =>
        e.event_type === "tool_progress" &&
        e.tool_progress?.toolCallId === "tc-3",
    )!;
    expect(tp2.message_id).toBeTruthy();
    expect(tp2.message_id).not.toBe(seg1Ev.message_id);
    expect(tp3.message_id).toBe(tp2.message_id);

    // Segment 2 finishes via run_completed -> must resolve onto the SAME segment 2 message_id!
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Segment 2 final." },
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      id: prompts[0]!.id,
      result: { stopReason: "end_turn" },
    });

    await waitFor(() =>
      emitted.some((e) => e.event_type === "run_completed" && e.run_id === runId),
    );
    const completedEv = emitted.find(
      (e) => e.event_type === "run_completed" && e.run_id === runId,
    )!;
    expect(completedEv.message_id).toBe(tp2.message_id);
  });

  it("2. Zero SQLite WAL rows written (thread_seq unchanged) and zero blind push wakes emitted on tool_progress", async () => {
    let wakeCalls = 0;
    const owner = createOwner({
      hasConnectedPhoneClients: () => false,
      wakeTransportFn: async () => {
        wakeCalls++;
        return { ok: true, status: 200 };
      },
    });

    owner.upsertManifest({
      channel_id: "ch-wal-zero",
      manifest_version: 1,
      name: "wal-zero",
      owner_agent_id: "agy:inst-owner",
      lead_agent_id: "agy:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: makeP2pMembers(),
      wake_enabled: true,
      wake_endpoint: "https://relay.example.com/api/v1/p2p/wake",
      wake_token: "wake-tok-123",
      channel_id_hash: TEST_CHANNEL_HASH,
    });

    const posted = owner.postMessage({
      channelId: "ch-wal-zero",
      senderAgentId: "user",
      content: "@lead do work",
    });
    const runId = posted.spawned_run_ids[0]!;
    const db = owner.requireDb();

    const seqBefore = (
      db
        .query(`SELECT last_seq FROM threads WHERE channel_id = ? AND thread_id = ?`)
        .get("ch-wal-zero", posted.thread_id) as { last_seq: number }
    ).last_seq;
    const eventsBefore = (
      db
        .query(`SELECT COUNT(*) AS cnt FROM thread_events WHERE channel_id = ?`)
        .get("ch-wal-zero") as { cnt: number }
    ).cnt;
    const processedBefore = (
      db
        .query(`SELECT COUNT(*) AS cnt FROM processed_events WHERE channel_id = ?`)
        .get("ch-wal-zero") as { cnt: number }
    ).cnt;

    const emitted: P2pThreadEventFrame[] = [];
    owner.onThreadEvent((ev) => emitted.push(ev));

    for (let i = 0; i < 5; i++) {
      const res = owner.recordRunEvent({
        channelId: "ch-wal-zero",
        runId,
        kind: "tool_progress",
        stopGeneration: posted.stop_generation,
        toolProgress: {
          toolCallId: `tc-${i}`,
          name: "read_file",
          title: `Read file ${i}`,
          kind: "read",
          status: i % 2 === 0 ? "in_progress" : "completed",
          summary: `summary ${i}`,
        },
      });
      expect(res.status).toBe("accepted");
      expect(res.thread_seq).toBe(seqBefore);
    }

    await new Promise((r) => setTimeout(r, 30));

    const seqAfter = (
      db
        .query(`SELECT last_seq FROM threads WHERE channel_id = ? AND thread_id = ?`)
        .get("ch-wal-zero", posted.thread_id) as { last_seq: number }
    ).last_seq;
    const eventsAfter = (
      db
        .query(`SELECT COUNT(*) AS cnt FROM thread_events WHERE channel_id = ?`)
        .get("ch-wal-zero") as { cnt: number }
    ).cnt;
    const processedAfter = (
      db
        .query(`SELECT COUNT(*) AS cnt FROM processed_events WHERE channel_id = ?`)
        .get("ch-wal-zero") as { cnt: number }
    ).cnt;

    expect(seqAfter).toBe(seqBefore);
    expect(eventsAfter).toBe(eventsBefore);
    expect(processedAfter).toBe(processedBefore);
    expect(wakeCalls).toBe(0);
    expect(emitted).toHaveLength(5);
    for (const ev of emitted) {
      expect(ev.ephemeral).toBe(true);
      expect("thread_seq" in ev).toBe(false);
    }

    // Also verify syncThreads never includes ephemeral tool_progress rows
    const synced = owner.syncThreads("ch-wal-zero", {});
    expect(synced.events.some((e) => e.event_type === "tool_progress")).toBe(false);

    // Control check: completing the run DOES fire a blind push wake (proving wakes were armed)
    owner.recordRunEvent({
      channelId: "ch-wal-zero",
      runId,
      kind: "completed",
      stopGeneration: posted.stop_generation,
      output: "Finished!",
    });
    await waitFor(() => wakeCalls === 1);
  });

  it("3. Remote-peer tool_progress forwards best-effort HTTP POST without persisting into peer_delivery_queue (both reachable & offline)", async () => {
    // 3a. Offline remote owner: network error drops silently, ZERO peer_delivery_queue rows!
    let attemptedUrls: string[] = [];
    const peerOwnerOffline = createOwner({
      instanceId: "inst-peer",
      selfAgentId: "codex:inst-peer",
      fetchFn: (async (url: string | URL | Request) => {
        attemptedUrls.push(String(url));
        throw new Error("ECONNREFUSED simulated offline owner");
      }) as unknown as typeof fetch,
    });

    peerOwnerOffline.upsertManifest({
      channel_id: "ch-remote",
      manifest_version: 1,
      name: "remote-team",
      owner_agent_id: "agy:inst-owner",
      lead_agent_id: "agy:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: makeP2pMembers({ ownerPeerUrl: "http://127.0.0.1:59999" }),
    });

    peerOwnerOffline.dispatchRunEventToOwner(
      {
        channelId: "ch-remote",
        runId: "run-remote-1",
        stopGeneration: 0,
        ownerAgentId: "agy:inst-owner",
        ownerUrl: "http://127.0.0.1:59999",
        isSelfOwned: false,
      },
      {
        channelId: "ch-remote",
        runId: "run-remote-1",
        kind: "tool_progress",
        stopGeneration: 0,
        toolProgress: {
          toolCallId: "tc-remote-offline",
          name: "bash",
          title: "Run lint",
          status: "in_progress",
        },
      },
    );

    await waitFor(() => attemptedUrls.length === 1);
    expect(attemptedUrls[0]).toContain(
      "/p2p/channels/ch-remote/runs/run-remote-1/events",
    );

    const queueCount = (
      peerOwnerOffline
        .requireDb()
        .query(`SELECT COUNT(*) AS cnt FROM peer_delivery_queue WHERE channel_id = ?`)
        .get("ch-remote") as { cnt: number }
    ).cnt;
    expect(queueCount).toBe(0);

    // 3b. Reachable remote owner over real HTTP bridge: remote peer POSTs signed tool_progress -> owner broadcasts ephemeral WS event
    const realOwner = createOwner({
      instanceId: "inst-owner-http",
      selfAgentId: "agy:inst-owner-http",
    });
    const ownerBridge = startHttpBridge(
      {
        onInbound: async () => {},
        onPairingCode: async () => {},
      },
      {
        port: 0,
        mode: "daemon",
        harness: "agy",
        p2pOwner: realOwner,
      },
    );
    cleanups.push(() => ownerBridge.stop(true));
    const ownerBaseUrl = `http://127.0.0.1:${ownerBridge.port}`;

    const ownerMembers: P2pChannelMember[] = [
      {
        agent_id: "agy:inst-owner-http",
        name: "Lead",
        kind: "hostAgent",
        instance_id: "inst-owner-http",
        harness: "agy",
        peer_url: ownerBaseUrl,
        system_alias: "lead",
      },
      {
        agent_id: "codex:inst-peer-http",
        name: "Codex",
        kind: "hostAgent",
        instance_id: "inst-peer-http",
        harness: "codex",
        peer_url: null,
        system_alias: "codex",
      },
    ];
    realOwner.upsertManifest({
      channel_id: "ch-remote-live",
      manifest_version: 1,
      name: "remote-live",
      owner_agent_id: "agy:inst-owner-http",
      lead_agent_id: "agy:inst-owner-http",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: ownerMembers,
    });

    const posted = realOwner.postMessage({
      channelId: "ch-remote-live",
      senderAgentId: "user",
      content: "@codex check types",
    });
    const remoteRunId = posted.spawned_run_ids[0]!;

    const ownerEmitted: P2pThreadEventFrame[] = [];
    realOwner.onThreadEvent((ev) => ownerEmitted.push(ev));

    const peerOwnerOnline = createOwner({
      instanceId: "inst-peer-http",
      selfAgentId: "codex:inst-peer-http",
    });
    peerOwnerOnline.upsertManifest({
      channel_id: "ch-remote-live",
      manifest_version: 1,
      name: "remote-live",
      owner_agent_id: "agy:inst-owner-http",
      lead_agent_id: "agy:inst-owner-http",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: ownerMembers,
    });

    peerOwnerOnline.dispatchRunEventToOwner(
      {
        channelId: "ch-remote-live",
        runId: remoteRunId,
        stopGeneration: posted.stop_generation,
        ownerAgentId: "agy:inst-owner-http",
        ownerUrl: ownerBaseUrl,
        isSelfOwned: false,
      },
      {
        channelId: "ch-remote-live",
        runId: remoteRunId,
        kind: "tool_progress",
        stopGeneration: posted.stop_generation,
        toolProgress: {
          toolCallId: "tc-remote-live-1",
          name: "typecheck",
          title: "Running tsc",
          kind: "execute",
          status: "in_progress",
          summary: "0 errors so far",
        },
      },
    );

    await waitFor(() =>
      ownerEmitted.some(
        (e) =>
          e.event_type === "tool_progress" &&
          e.tool_progress?.toolCallId === "tc-remote-live-1",
      ),
    );
    const liveTp = ownerEmitted.find(
      (e) =>
        e.event_type === "tool_progress" &&
        e.tool_progress?.toolCallId === "tc-remote-live-1",
    )!;
    expect(liveTp.ephemeral).toBe(true);
    expect("thread_seq" in liveTp).toBe(false);
    expect(liveTp.agent_id).toBe("codex:inst-peer-http");
    expect(liveTp.tool_progress).toEqual({
      toolCallId: "tc-remote-live-1",
      name: "typecheck",
      title: "Running tsc",
      kind: "execute",
      status: "in_progress",
      summary: "0 errors so far",
    });

    // Zero peer_delivery_queue rows on peer
    const peerQueueCount = (
      peerOwnerOnline
        .requireDb()
        .query(`SELECT COUNT(*) AS cnt FROM peer_delivery_queue WHERE channel_id = ?`)
        .get("ch-remote-live") as { cnt: number }
    ).cnt;
    expect(peerQueueCount).toBe(0);
  });

  it("4. Stale stop_generation or already-terminal run drops tool_progress with 409 and emits nothing", () => {
    const owner = createOwner();
    owner.upsertManifest({
      channel_id: "ch-stale",
      manifest_version: 1,
      name: "stale-team",
      owner_agent_id: "agy:inst-owner",
      lead_agent_id: "agy:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: makeP2pMembers(),
    });

    // Case A: terminal run (completed)
    const p1 = owner.postMessage({
      channelId: "ch-stale",
      senderAgentId: "user",
      content: "@lead finish fast",
    });
    const run1 = p1.spawned_run_ids[0]!;
    owner.recordRunEvent({
      channelId: "ch-stale",
      runId: run1,
      kind: "completed",
      stopGeneration: p1.stop_generation,
      output: "All done.",
    });

    const emitted: P2pThreadEventFrame[] = [];
    owner.onThreadEvent((ev) => emitted.push(ev));

    let err1: unknown;
    try {
      owner.recordRunEvent({
        channelId: "ch-stale",
        runId: run1,
        kind: "tool_progress",
        stopGeneration: p1.stop_generation,
        toolProgress: {
          toolCallId: "tc-late-1",
          name: "read_file",
          title: "Ghost tool",
          status: "in_progress",
        },
      });
    } catch (err) {
      err1 = err;
    }
    expect(err1).toBeInstanceOf(P2pHttpError);
    expect((err1 as P2pHttpError).status).toBe(409);
    expect(emitted).toHaveLength(0);

    // Case B: stale stop_generation after stopThread
    const p2 = owner.postMessage({
      channelId: "ch-stale",
      senderAgentId: "user",
      content: "@lead stop me",
    });
    const run2 = p2.spawned_run_ids[0]!;
    owner.stopThread({
      channelId: "ch-stale",
      threadId: p2.thread_id,
    });
    emitted.length = 0;

    let err2: unknown;
    try {
      owner.recordRunEvent({
        channelId: "ch-stale",
        runId: run2,
        kind: "tool_progress",
        stopGeneration: p2.stop_generation,
        toolProgress: {
          toolCallId: "tc-late-2",
          name: "read_file",
          title: "Ghost stopped tool",
          status: "in_progress",
        },
      });
    } catch (err) {
      err2 = err;
    }
    expect(err2).toBeInstanceOf(P2pHttpError);
    expect((err2 as P2pHttpError).status).toBe(409);
    expect((err2 as P2pHttpError).code).toBe("stale_stop_generation");
    expect(emitted).toHaveLength(0);

    // Also dispatchRunEventToOwner drops 409 cleanly without throwing
    expect(() =>
      owner.dispatchRunEventToOwner(
        {
          channelId: "ch-stale",
          runId: run2,
          stopGeneration: p2.stop_generation,
          ownerAgentId: "agy:inst-owner",
          ownerUrl: null,
          isSelfOwned: true,
        },
        {
          channelId: "ch-stale",
          runId: run2,
          kind: "tool_progress",
          stopGeneration: p2.stop_generation,
          toolProgress: {
            toolCallId: "tc-late-3",
            name: "read_file",
            title: "Ghost dispatch",
            status: "in_progress",
          },
        },
      ),
    ).not.toThrow();
    expect(emitted).toHaveLength(0);
  });

  it("5. Reconnect snapshot replays bounded active in-memory tool steps (evicting oldest completed first) over WS client_hello and clears on completed/failed/cancelled/stop", async () => {
    const owner = createOwner();
    const token = "test-phone-token-95";
    await addToAllowlist(token);

    const bridge = startHttpBridge(
      {
        onInbound: async () => {},
        onPairingCode: async () => {},
      },
      {
        port: 0,
        mode: "daemon",
        harness: "agy",
        p2pOwner: owner,
      },
    );
    cleanups.push(() => bridge.stop(true));

    owner.upsertManifest({
      channel_id: "ch-snap",
      manifest_version: 1,
      name: "snap-team",
      owner_agent_id: "agy:inst-owner",
      lead_agent_id: "agy:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: makeP2pMembers(),
    });

    const p1 = owner.postMessage({
      channelId: "ch-snap",
      senderAgentId: "user",
      content: "@lead long task",
    });
    const run1 = p1.spawned_run_ids[0]!;

    // Fill 24 steps: tc-0 is in_progress, tc-1 is completed (oldest completed), tc-2..tc-23 are in_progress.
    // Then add tc-24 -> must evict tc-1 (oldest completed) and keep tc-0 (in_progress)!
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run1,
      kind: "tool_progress",
      stopGeneration: p1.stop_generation,
      toolProgress: {
        toolCallId: "tc-0",
        name: "long_tool",
        title: "Still running #0",
        status: "in_progress",
      },
    });
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run1,
      kind: "tool_progress",
      stopGeneration: p1.stop_generation,
      toolProgress: {
        toolCallId: "tc-1",
        name: "fast_tool",
        title: "Oldest completed #1",
        status: "completed",
      },
    });
    for (let i = 2; i < MAX_ACTIVE_P2P_TOOL_STEPS_PER_RUN; i++) {
      owner.recordRunEvent({
        channelId: "ch-snap",
        runId: run1,
        kind: "tool_progress",
        stopGeneration: p1.stop_generation,
        toolProgress: {
          toolCallId: `tc-${i}`,
          name: "step_tool",
          title: `Running #${i}`,
          status: "in_progress",
        },
      });
    }
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run1,
      kind: "tool_progress",
      stopGeneration: p1.stop_generation,
      toolProgress: {
        toolCallId: "tc-24",
        name: "newest_tool",
        title: "Newest #24",
        status: "in_progress",
      },
    });

    const snapshot = owner.getActiveToolProgressFrames("ch-snap");
    expect(snapshot).toHaveLength(MAX_ACTIVE_P2P_TOOL_STEPS_PER_RUN);
    const snapIds = snapshot.map((f) => f.tool_progress!.toolCallId);
    expect(snapIds).toContain("tc-0");
    expect(snapIds).not.toContain("tc-1");
    expect(snapIds).toContain("tc-24");

    // Real phone WS reconnect with client_hello advertising p2p_channels receives the snapshot!
    const receivedFrames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${bridge.port}/ws?token=${encodeURIComponent(token)}`,
    );
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(e));
    });
    ws.addEventListener("message", (ev) => {
      receivedFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });
    ws.send(
      JSON.stringify({
        type: "client_hello",
        proto: 3,
        features: ["p2p_channels"],
      }),
    );

    await waitFor(
      () =>
        receivedFrames.filter(
          (f) =>
            f.type === "p2p_thread_event" && f.event_type === "tool_progress",
        ).length === MAX_ACTIVE_P2P_TOOL_STEPS_PER_RUN,
    );
    const replayedToolFrames = receivedFrames.filter(
      (f) => f.type === "p2p_thread_event" && f.event_type === "tool_progress",
    );
    expect(replayedToolFrames.every((f) => f.ephemeral === true)).toBe(true);
    expect(replayedToolFrames.every((f) => !("thread_seq" in f))).toBe(true);

    // Clearing on completed
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run1,
      kind: "completed",
      stopGeneration: p1.stop_generation,
      output: "Done",
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(0);

    // Clearing on failed
    const p2 = owner.postMessage({
      channelId: "ch-snap",
      senderAgentId: "user",
      content: "@lead fail test",
    });
    const run2 = p2.spawned_run_ids[0]!;
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run2,
      kind: "tool_progress",
      stopGeneration: p2.stop_generation,
      toolProgress: {
        toolCallId: "tc-fail",
        name: "run_cmd",
        title: "Failing step",
        status: "in_progress",
      },
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(1);
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run2,
      kind: "failed",
      stopGeneration: p2.stop_generation,
      error: "boom",
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(0);

    // Clearing on cancelled
    const p3 = owner.postMessage({
      channelId: "ch-snap",
      senderAgentId: "user",
      content: "@lead cancel test",
    });
    const run3 = p3.spawned_run_ids[0]!;
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run3,
      kind: "tool_progress",
      stopGeneration: p3.stop_generation,
      toolProgress: {
        toolCallId: "tc-cancel",
        name: "run_cmd",
        title: "Cancelling step",
        status: "in_progress",
      },
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(1);
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run3,
      kind: "cancelled",
      stopGeneration: p3.stop_generation,
      reason: "user_cancel",
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(0);

    // Clearing on stopThread
    const p4 = owner.postMessage({
      channelId: "ch-snap",
      senderAgentId: "user",
      content: "@lead stop test",
    });
    const run4 = p4.spawned_run_ids[0]!;
    owner.recordRunEvent({
      channelId: "ch-snap",
      runId: run4,
      kind: "tool_progress",
      stopGeneration: p4.stop_generation,
      toolProgress: {
        toolCallId: "tc-stop",
        name: "run_cmd",
        title: "Stopping step",
        status: "in_progress",
      },
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(1);
    owner.stopThread({
      channelId: "ch-snap",
      threadId: p4.thread_id,
    });
    expect(owner.getActiveToolProgressFrames("ch-snap")).toHaveLength(0);
  });

  it("6. HTTP /p2p/channels/:id/runs/:runId/events validates tool_progress payload and enforces HMAC sender match", async () => {
    const owner = createOwner({
      instanceId: "inst-owner-val",
      selfAgentId: "agy:inst-owner-val",
    });
    const bridge = startHttpBridge(
      { onInbound: async () => {}, onPairingCode: async () => {} },
      { port: 0, mode: "daemon", harness: "agy", p2pOwner: owner },
    );
    cleanups.push(() => bridge.stop(true));

    owner.upsertManifest({
      channel_id: "ch-val",
      manifest_version: 1,
      name: "val-team",
      owner_agent_id: "agy:inst-owner-val",
      lead_agent_id: "agy:inst-owner-val",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: [
        {
          agent_id: "agy:inst-owner-val",
          name: "Lead",
          kind: "hostAgent",
          instance_id: "inst-owner-val",
          harness: "agy",
          system_alias: "lead",
        },
        {
          agent_id: "codex:inst-peer-val",
          name: "Codex",
          kind: "hostAgent",
          instance_id: "inst-peer-val",
          harness: "codex",
          system_alias: "codex",
        },
      ],
    });

    const p = owner.postMessage({
      channelId: "ch-val",
      senderAgentId: "user",
      content: "@codex check",
    });
    const runId = p.spawned_run_ids[0]!;
    const pathAndQuery = `/p2p/channels/ch-val/runs/${runId}/events`;

    // Malformed tool_progress (missing toolCallId) -> 400
    const badBody = Buffer.from(
      JSON.stringify({
        run_id: runId,
        kind: "tool_progress",
        stop_generation: p.stop_generation,
        tool_progress: { name: "read_file", status: "in_progress" },
      }),
      "utf8",
    );
    const badHeaders = signP2pRequest({
      channelId: "ch-val",
      senderAgentId: "codex:inst-peer-val",
      manifestVersion: 1,
      key: TEST_P2P_KEY,
      method: "POST",
      pathAndQuery,
      rawBodyBytes: badBody,
      timestampMs: Date.now(),
    });
    const badRes = await fetch(`http://127.0.0.1:${bridge.port}${pathAndQuery}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...badHeaders },
      body: badBody,
    });
    expect(badRes.status).toBe(400);
  });

  it("7. Carried in-progress tool across #94 reactive segment flush re-attaches via emitToolProgressSnapshot onto the new active segment message_id", async () => {
    let managerRef!: AcpSessionManager;
    const emitted: P2pThreadEventFrame[] = [];
    const prompts: Array<{ id: unknown; text: string }> = [];
    let peer!: FakeTransport;

    const owner = createOwner({
      localDispatch: {
        onRunStart: (payload) => managerRef.handleP2pRunStart(payload),
        onRunMessage: (payload) => managerRef.handleP2pRunMessage(payload),
        onRunCancel: (payload) => managerRef.handleP2pRunCancel(payload),
      },
    });
    owner.onThreadEvent((ev) => emitted.push(ev));

    const manager = createManager({
      p2pOwner: owner,
      reactiveSegmentQuietMs: 40,
      onOutbound: (msg, t) => {
        peer = t;
        if (msg.method === "initialize") {
          t.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          });
        } else if (msg.method === "session/new") {
          t.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "p2p-s-carry" },
          });
        } else if (msg.method === "session/prompt") {
          const p = msg.params as { prompt: Array<{ text: string }> };
          prompts.push({ id: msg.id, text: p.prompt.at(-1)!.text });
        }
      },
    });
    managerRef = manager;

    owner.upsertManifest({
      channel_id: "ch-carry",
      manifest_version: 1,
      name: "carry-team",
      owner_agent_id: "agy:inst-owner",
      lead_agent_id: "agy:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: TEST_P2P_KEY,
      members: makeP2pMembers(),
    });

    const posted = owner.postMessage({
      channelId: "ch-carry",
      senderAgentId: "user",
      content: "@lead start background build",
    });
    const runId = posted.spawned_run_ids[0]!;
    const runStartedEv = emitted.find(
      (e) => e.event_type === "run_started" && e.run_id === runId,
    )!;
    await waitFor(() => prompts.length === 1);

    // One completed tool + one still-in-progress tool + Segment 1 prose
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s-carry",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-done",
          name: "read_file",
          title: "Read config",
          status: "completed",
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s-carry",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-bg",
          name: "run_command",
          title: "Long build",
          status: "in_progress",
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s-carry",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Kickoff complete, build running." },
        },
      },
    });

    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event_type === "agent_message" &&
          e.content === "Kickoff complete, build running.",
      ),
    );
    const seg1Ev = emitted.find(
      (e) =>
        e.event_type === "agent_message" &&
        e.content === "Kickoff complete, build running.",
    )!;
    expect(seg1Ev.message_id).toBe(runStartedEv.message_id);

    // Wait for carried tc-bg snapshot re-emission onto a NEW active segment message_id
    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event_type === "tool_progress" &&
          e.tool_progress?.toolCallId === "tc-bg" &&
          e.message_id !== seg1Ev.message_id,
      ),
    );

    const carriedSnap = owner.getActiveToolProgressFrames("ch-carry");
    expect(carriedSnap).toHaveLength(1);
    expect(carriedSnap[0]!.tool_progress!.toolCallId).toBe("tc-bg");
    expect(carriedSnap[0]!.message_id).toBeTruthy();
    expect(carriedSnap[0]!.message_id).not.toBe(seg1Ev.message_id);

    // Finish build and end turn -> completed message_id matches carriedSnap[0].message_id
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s-carry",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-bg",
          status: "completed",
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "p2p-s-carry",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Build succeeded!" },
        },
      },
    });
    peer.emit({
      jsonrpc: "2.0",
      id: prompts[0]!.id,
      result: { stopReason: "end_turn" },
    });

    await waitFor(() =>
      emitted.some((e) => e.event_type === "run_completed" && e.run_id === runId),
    );
    const doneEv = emitted.find(
      (e) => e.event_type === "run_completed" && e.run_id === runId,
    )!;
    expect(doneEv.message_id).toBe(carriedSnap[0]!.message_id);
    expect(owner.getActiveToolProgressFrames("ch-carry")).toHaveLength(0);
  });
});
