import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { startDaemon } from "../daemon.js";
import {
  clients,
  replyBuffer,
  startHttpBridge,
} from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";
import { sendChannelNotification } from "../notification.js";
import { P2pThreadOwner } from "../p2p_thread_owner.js";
import type {
  P2pChannelMember,
  QuestionAnswer,
  QuestionSpec,
} from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

const API_KEY = "p2p-dual-harness-key";
const P2P_KEY = "d9A0z4M1oS6rT3xP8yV2bE5hJ7lN0uF4cG6iW9kQ1mO";

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

class MockAcpTransport implements AcpTransport {
  readonly pid = Math.floor(Math.random() * 50000) + 10000;
  readonly sent: Record<string, unknown>[] = [];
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
    const raw = JSON.stringify(obj);
    for (const cb of this.lineCbs) cb(raw);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const cb of this.closeCbs) cb(0, null);
  }
}

describe("SPEC-HITL-APP-10848 Slice 1B — Dual-Harness P2P (ACP Daemon + Channel Mode)", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  let savedApiKey: string | undefined;

  beforeEach(() => {
    clients.clear();
    replyBuffer.resetInMemory();
    savedApiKey = process.env.HITL_CHANNEL_API_KEY;
    process.env.HITL_CHANNEL_API_KEY = API_KEY;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    clients.clear();
    replyBuffer.resetInMemory();
    if (savedApiKey !== undefined) {
      process.env.HITL_CHANNEL_API_KEY = savedApiKey;
    } else {
      delete process.env.HITL_CHANNEL_API_KEY;
    }
  });

  it("http_bridge polish: returns 400 invalid_path_param on %ZZ and derives capabilities.p2pChannels from Boolean(p2pOwner)", async () => {
    // 1. Bridge WITHOUT p2pOwner -> capabilities.p2pChannels === false
    const bareBridge = startHttpBridge(
      { notification: async () => {} } as unknown as Server,
      { port: 0 },
    );
    cleanups.push(() => bareBridge.stop(true));
    const bareInst = (await (
      await fetch(`http://127.0.0.1:${bareBridge.port}/instance`)
    ).json()) as { capabilities: Record<string, unknown> };
    expect(bareInst.capabilities.p2pChannels).toBe(false);

    // 2. Bridge WITH p2pOwner -> capabilities.p2pChannels === true and %ZZ returns 400 (never 500)
    const dir = createTestTempDir("p2p-polish-");
    const owner = new P2pThreadOwner({
      instanceId: "inst-polish",
      dbPath: join(dir, "p2p.db"),
      retryPollMs: 0,
    });
    cleanups.push(() => owner.close());
    const bridge = startHttpBridge(
      { notification: async () => {} } as unknown as Server,
      { port: 0, p2pOwner: owner },
    );
    cleanups.push(() => bridge.stop(true));

    const inst = (await (
      await fetch(`http://127.0.0.1:${bridge.port}/instance`)
    ).json()) as { capabilities: Record<string, unknown> };
    expect(inst.capabilities.p2pChannels).toBe(true);

    const badPaths = [
      "/p2p/channels/%ZZ/state",
      "/p2p/channels/ch-1/threads/%ZZ/stop",
      "/p2p/channels/ch-1/approvals/%ZZ/resolve",
      "/p2p/channels/ch-1/runs/%ZZ/events",
      "/p2p/channels/ch-1/runs/%ZZ/claim",
    ];
    for (const path of badPaths) {
      const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
        method: path.endsWith("/state") ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
        },
        ...(path.endsWith("/state") ? {} : { body: "{}" }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()) as Record<string, unknown>).toMatchObject({
        error: "invalid_path_param",
      });
    }
  });

  it("ACP daemon P2P: forces dispatchDepth=0 on depth>=4, bypasses workerOutbox & peer_orchestration WS, suppresses settleWorkerTurn while parked, and round-trips lossless questions[] -> answers[]", async () => {
    const dir = createTestTempDir("p2p-acp-");
    const owner = new P2pThreadOwner({
      instanceId: "inst-acp",
      dbPath: join(dir, "p2p.db"),
      selfAgentId: "claude-code:inst-acp",
      retryPollMs: 0,
    });
    cleanups.push(() => owner.close());

    owner.upsertManifest({
      channel_id: "ch-acp-1",
      manifest_version: 1,
      name: "acp-lab",
      charter: "Test ACP P2P.",
      lead_agent_id: "claude-code:inst-acp",
      owner_agent_id: "claude-code:inst-acp",
      turn_depth_limit: 6,
      channel_p2p_key: P2P_KEY,
      members: [
        {
          agent_id: "claude-code:inst-acp",
          name: "ACP Lead",
          system_alias: "acplead",
          kind: "hostAgent",
          harness: "agy",
          mode: "daemon",
          instance_id: "inst-acp",
          peer_url: "http://100.64.50.1:8790",
          base_agent_soul: "ACP lead.",
          role_or_description: "Lead",
        },
      ],
    });

    const broadcastedFrames: Array<{ feature: string; frame: Record<string, unknown> }> = [];
    const seenPrompts: string[] = [];
    let sessSeq = 0;
    let promptCount = 0;
    let manager!: AcpSessionManager;

    manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:41999/mcp",
      mcpToken: "tok",
      instanceId: "inst-acp",
      workerOutboxPath: join(dir, "worker-outbox.jsonl"),
      p2pOwner: owner,
      broadcastToCapableFn: (feature, frame) => {
        broadcastedFrames.push({ feature, frame });
        return 1;
      },
      transportFactory: () =>
        new MockAcpTransport((msg, peer) => {
          const id = msg.id as number | undefined;
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
            return;
          }
          if (msg.method === "session/new") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { sessionId: `acp-p2p-${++sessSeq}` },
            });
            return;
          }
          if (msg.method === "session/prompt") {
            const params = msg.params as {
              sessionId: string;
              prompt: Array<{ text?: string }>;
            };
            const text = params.prompt.map((b) => b.text ?? "").join("\n");
            seenPrompts.push(text);
            promptCount++;

            if (promptCount === 1) {
              // First turn: invoke multi-question survey via handleWorkerQuestionsTool, then end_turn!
              manager.handleWorkerQuestionsTool(params.sessionId, {
                questions: [
                  {
                    header: "Env",
                    question: "Which environment?",
                    choices: ["Staging", "Prod"],
                    multi_select: false,
                  },
                  {
                    header: "Checks",
                    question: "Which checks to run?",
                    choices: ["Unit", "E2E", "Lint"],
                    multi_select: true,
                    allow_other: true,
                  },
                ],
              });
              peer.emit({
                jsonrpc: "2.0",
                id,
                result: { stopReason: "end_turn" },
              });
              return;
            }

            // Second turn (after survey resolution): emit final completion text.
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Survey received; rollout complete." },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "end_turn" },
            });
          }
        }),
    });
    cleanups.push(() => manager.shutdown());

    // Wire Owner local dispatch -> AcpSessionManager
    owner.setLocalDispatch({
      onRunStart: async (p) => {
        await manager.handleP2pRunStart(p);
      },
      onRunMessage: async (p) => {
        await manager.handleP2pRunMessage(p);
      },
      onRunCancel: async (p) => {
        await manager.handleP2pRunCancel(p);
      },
    });

    // Post message and also test explicit handleP2pRunStart with depth=5 (>3!)
    const posted = owner.postMessage({
      channelId: "ch-acp-1",
      senderAgentId: "user",
      content: "@acplead run deep check",
    });
    const runId = posted.spawned_run_ids[0]!;

    // Wait for first turn to park approval on Owner
    await waitFor(() => owner.syncThreads("ch-acp-1").pending_approvals.length === 1);
    await new Promise((r) => setTimeout(r, 40));

    // Verify ZERO frames leaked into workerOutbox or peer_orchestration WS broadcast!
    expect(manager.getWorkerOutbox().peek().length).toBe(0);
    expect(
      broadcastedFrames.filter((b) => b.feature === "peer_orchestration").length,
    ).toBe(0);

    // Verify settleWorkerTurn SUPPRESSED `completed` while parked awaiting survey!
    const syncParked = owner.syncThreads("ch-acp-1");
    expect(
      syncParked.events.some(
        (e) => e.run_id === runId && e.event_type === "run_completed",
      ),
    ).toBe(false);
    const pendingApproval = syncParked.pending_approvals[0] as {
      approval_id: string;
      questions: QuestionSpec[];
    };
    expect(pendingApproval.questions.length).toBe(2);
    expect(pendingApproval.questions[1]!.multi_select).toBe(true);
    expect(pendingApproval.questions[1]!.allow_other).toBe(true);

    // Resolve with full lossless multi-question answers[]!
    const answers: QuestionAnswer[] = [
      { header: "Env", selected: ["Staging"] },
      { header: "Checks", selected: ["Unit", "E2E"], other_text: "Smoke" },
    ];
    owner.resolveApproval({
      channelId: "ch-acp-1",
      approvalId: pendingApproval.approval_id,
      answers,
      cancelled: false,
    });

    // Wait for resumed turn to complete!
    await waitFor(() =>
      owner
        .syncThreads("ch-acp-1")
        .events.some((e) => e.run_id === runId && e.event_type === "run_completed"),
    );

    // Verify full lossless answers[] arrived inside the resumed worker prompt!
    expect(seenPrompts.length).toBe(2);
    expect(seenPrompts[1]).toContain("questions_batch_response");
    expect(seenPrompts[1]).toContain('"header":"Checks"');
    expect(seenPrompts[1]).toContain('"other_text":"Smoke"');

    // Verify depth=5 (>3!) NEVER trips max_dispatch_depth_exceeded!
    const deepRes = await manager.handleP2pRunStart({
      channel_id: "ch-acp-1",
      thread_id: posted.thread_id,
      run_id: "deep-run-depth-5",
      agent_id: "claude-code:inst-acp",
      depth: 5,
      stop_generation: 0,
      manifest_version: 1,
      prompt: "hop at depth 5",
      owner_agent_id: "claude-code:inst-acp",
    });
    expect(deepRes.accepted).toBe(true);
    expect(manager.getWorkerOutbox().peek().length).toBe(0);

    // Verify lossless cancelled=true survey resolution on ACP worker!
    const cancelledPost = owner.postMessage({
      channelId: "ch-acp-1",
      senderAgentId: "user",
      content: "@acplead run cancelled survey",
    });
    const cancelledRunId = cancelledPost.spawned_run_ids[0]!;
    promptCount = 0; // trigger survey park on next prompt
    await waitFor(
      () => owner.syncThreads("ch-acp-1").pending_approvals.length === 1,
    );
    const cancelledAp = owner.syncThreads("ch-acp-1").pending_approvals[0] as {
      approval_id: string;
    };
    owner.resolveApproval({
      channelId: "ch-acp-1",
      approvalId: cancelledAp.approval_id,
      answers: [],
      cancelled: true,
    });
    await waitFor(() =>
      owner
        .syncThreads("ch-acp-1")
        .events.some(
          (e) => e.run_id === cancelledRunId && e.event_type === "run_completed",
        ),
    );
    expect(seenPrompts[seenPrompts.length - 1]).toContain('cancelled="true"');
    expect(seenPrompts[seenPrompts.length - 1]).toContain('"cancelled":true');
  });

  it("ACP P2P review fixes (P1 & P2): explicit unknown or ACP-permission choices_id never hijacks an unrelated pending MCP choice, and handleP2pRunMessage returns accepted:false when undelivered", async () => {
    const dir = createTestTempDir("p2p-acp-p1p2-");
    const owner = new P2pThreadOwner({
      instanceId: "inst-p1p2",
      dbPath: join(dir, "p2p.db"),
      selfAgentId: "claude-code:inst-p1p2",
      retryPollMs: 0,
    });
    cleanups.push(() => owner.close());

    owner.upsertManifest({
      channel_id: "ch-p1p2",
      manifest_version: 1,
      name: "p1p2-lab",
      lead_agent_id: "claude-code:inst-p1p2",
      owner_agent_id: "claude-code:inst-p1p2",
      turn_depth_limit: 4,
      channel_p2p_key: P2P_KEY,
      members: [
        {
          agent_id: "claude-code:inst-p1p2",
          name: "ACP Lead",
          system_alias: "acplead",
          kind: "hostAgent",
          harness: "agy",
          mode: "daemon",
          instance_id: "inst-p1p2",
          peer_url: "http://100.64.50.9:8790",
          base_agent_soul: "Lead.",
          role_or_description: "Lead",
        },
      ],
    });

    const permissionRpcReplies: Array<{ id: unknown; result: unknown }> = [];
    const seenPrompts: string[] = [];
    let promptPeer!: MockAcpTransport;
    let firstPromptRpcId: number | undefined;
    let firstSessionId = "";
    let manager!: AcpSessionManager;

    manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:41998/mcp",
      mcpToken: "tok",
      instanceId: "inst-p1p2",
      workerOutboxPath: join(dir, "worker-outbox.jsonl"),
      p2pOwner: owner,
      transportFactory: () =>
        new MockAcpTransport((msg, peer) => {
          const id = msg.id as number | undefined;
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
            return;
          }
          if (msg.method === "session/new") {
            firstSessionId = "acp-p1p2-1";
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { sessionId: firstSessionId },
            });
            return;
          }
          if (msg.method === "session/prompt") {
            const params = msg.params as {
              sessionId: string;
              prompt: Array<{ text?: string }>;
            };
            const text = params.prompt.map((b) => b.text ?? "").join("\n");
            seenPrompts.push(text);
            if (seenPrompts.length === 1) {
              promptPeer = peer;
              firstPromptRpcId = id;
              // Hold prompt 1 open while both an MCP choice AND an ACP permission are pending
              return;
            }
            // Follow-up turn completes immediately
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Final after MCP choice." },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "end_turn" },
            });
            return;
          }
          // Capture RPC response sent back to ACP permission request (id=777)
          if (msg.id === 777 && "result" in msg) {
            permissionRpcReplies.push({ id: msg.id, result: msg.result });
          }
        }),
    });
    cleanups.push(() => manager.shutdown());

    owner.setLocalDispatch({
      onRunStart: async (p) => {
        await manager.handleP2pRunStart(p);
      },
      onRunMessage: async (p) => {
        await manager.handleP2pRunMessage(p);
      },
    });

    // P2 check 1: unknown run_id / unknown session returns accepted:false!
    const unknownRes = await manager.handleP2pRunMessage({
      run_id: "nonexistent-run",
      event_id: "evt-unknown-run",
      kind: "agent_message",
      text: "hello ghost",
    });
    expect(unknownRes.accepted).toBe(false);

    const unknownSessRes = await manager.handleP2pRunMessage({
      run_id: "nonexistent-run-2",
      acp_session_id: "nonexistent-session",
      event_id: "evt-unknown-sess",
      kind: "agent_message",
      text: "hello ghost session",
    });
    expect(unknownSessRes.accepted).toBe(false);

    // Start a real P2P run on the ACP worker
    const posted = owner.postMessage({
      channelId: "ch-p1p2",
      senderAgentId: "user",
      content: "@acplead trigger choice and permission",
    });
    const runId = posted.spawned_run_ids[0]!;
    await waitFor(() => firstPromptRpcId !== undefined && firstSessionId !== "");

    // Park BOTH an MCP choice AND an ACP session/request_permission on the SAME runId!
    const mcpChoice = manager.handleWorkerChoicesTool(
      firstSessionId,
      "Pick strategy",
      ["Fast", "Safe"],
      false,
    );
    expect(mcpChoice.handled).toBe(true);
    const mcpChoicesId = mcpChoice.frameId!;

    promptPeer.emit({
      jsonrpc: "2.0",
      id: 777,
      method: "session/request_permission",
      params: {
        sessionId: firstSessionId,
        toolCall: { toolCallId: "tc-1", title: "Run shell" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });

    await waitFor(
      () => owner.syncThreads("ch-p1p2").pending_approvals.length === 2,
    );
    const approvals = owner.syncThreads("ch-p1p2").pending_approvals as Array<{
      choices_id: string | null;
      tool_name: string | null;
    }>;
    const acpPermApproval = approvals.find(
      (a) => a.choices_id && a.choices_id !== mcpChoicesId,
    )!;
    expect(acpPermApproval).toBeDefined();
    const acpPermChoicesId = acpPermApproval.choices_id!;

    // P1 + P2 check 2: explicit UNKNOWN choices_id must return accepted:false
    // and MUST NOT hijack/resolve the unrelated pending MCP choice or ACP permission!
    const staleChoiceRes = await manager.handleP2pRunMessage({
      run_id: runId,
      acp_session_id: firstSessionId,
      event_id: "evt-stale-choice",
      kind: "permission_response",
      choices_id: "stale-nonexistent-choice-id",
      option_id: "Fast",
    });
    expect(staleChoiceRes.accepted).toBe(false);
    expect(permissionRpcReplies.length).toBe(0);
    expect(seenPrompts.length).toBe(1);

    // P2 check 3: empty agent_message returns accepted:false!
    const emptyMsgRes = await manager.handleP2pRunMessage({
      run_id: runId,
      acp_session_id: firstSessionId,
      event_id: "evt-empty-msg",
      kind: "agent_message",
      text: "   ",
    });
    expect(emptyMsgRes.accepted).toBe(false);

    // P1 check 4: resolving the ACP permission by its explicit choices_id MUST
    // route to pendingPermissionsBySession (RPC reply 777) and NOT hijack mcpChoicesId!
    const acpPermRes = await manager.handleP2pRunMessage({
      run_id: runId,
      acp_session_id: firstSessionId,
      event_id: "evt-acp-perm",
      kind: "permission_response",
      choices_id: acpPermChoicesId,
      option_id: "allow_once",
    });
    expect(acpPermRes.accepted).toBe(true);
    expect(permissionRpcReplies.length).toBe(1);
    expect(permissionRpcReplies[0]!.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });

    // Finish turn 1 -> MCP choice is STILL pending so completed MUST still be suppressed!
    promptPeer.emit({
      jsonrpc: "2.0",
      id: firstPromptRpcId,
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(
      owner
        .syncThreads("ch-p1p2")
        .events.some((e) => e.run_id === runId && e.event_type === "run_completed"),
    ).toBe(false);

    // Now resolve the MCP choice by its explicit mcpChoicesId -> resumes & completes!
    const mcpChoiceRes = await manager.handleP2pRunMessage({
      run_id: runId,
      acp_session_id: firstSessionId,
      event_id: "evt-mcp-choice",
      kind: "permission_response",
      choices_id: mcpChoicesId,
      option_id: "Safe",
    });
    expect(mcpChoiceRes.accepted).toBe(true);

    await waitFor(() =>
      owner
        .syncThreads("ch-p1p2")
        .events.some((e) => e.run_id === runId && e.event_type === "run_completed"),
    );
    expect(seenPrompts.length).toBe(2);
    expect(seenPrompts[1]).toContain('type="choice_response"');
    expect(seenPrompts[1]).toContain("Safe");
  });

  it("ACP P2P round-2 review fixes (P1): rejected event_id is never poisoned on retry, and cross-run/session choices_id returns choice_run_mismatch without touching target run", async () => {
    const dir = createTestTempDir("p2p-acp-r2-");
    const owner = new P2pThreadOwner({
      instanceId: "inst-r2",
      dbPath: join(dir, "p2p.db"),
      selfAgentId: "claude-code:inst-r2",
      retryPollMs: 0,
    });
    cleanups.push(() => owner.close());

    owner.upsertManifest({
      channel_id: "ch-r2",
      manifest_version: 1,
      name: "r2-lab",
      lead_agent_id: "claude-code:inst-r2",
      owner_agent_id: "claude-code:inst-r2",
      turn_depth_limit: 4,
      channel_p2p_key: P2P_KEY,
      members: [
        {
          agent_id: "claude-code:inst-r2",
          name: "ACP Lead",
          system_alias: "acplead",
          kind: "hostAgent",
          harness: "agy",
          mode: "daemon",
          instance_id: "inst-r2",
          peer_url: "http://100.64.50.10:8790",
          base_agent_soul: "Lead.",
          role_or_description: "Lead",
        },
      ],
    });

    let sessSeq = 0;
    const heldPrompts = new Map<string, { id: number; peer: MockAcpTransport }>();
    const promptsBySession = new Map<string, string[]>();
    let manager!: AcpSessionManager;

    manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:41997/mcp",
      mcpToken: "tok",
      instanceId: "inst-r2",
      workerOutboxPath: join(dir, "worker-outbox.jsonl"),
      p2pOwner: owner,
      transportFactory: () =>
        new MockAcpTransport((msg, peer) => {
          const id = msg.id as number | undefined;
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
            return;
          }
          if (msg.method === "session/new") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { sessionId: `acp-r2-${++sessSeq}` },
            });
            return;
          }
          if (msg.method === "session/prompt") {
            const params = msg.params as {
              sessionId: string;
              prompt: Array<{ text?: string }>;
            };
            const text = params.prompt.map((b) => b.text ?? "").join("\n");
            const list = promptsBySession.get(params.sessionId) ?? [];
            list.push(text);
            promptsBySession.set(params.sessionId, list);
            if (list.length === 1) {
              heldPrompts.set(params.sessionId, { id: id!, peer });
              return;
            }
            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `done:${params.sessionId}` },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "end_turn" },
            });
          }
        }),
    });
    cleanups.push(() => manager.shutdown());

    owner.setLocalDispatch({
      onRunStart: async (p) => {
        await manager.handleP2pRunStart(p);
      },
      onRunMessage: async (p) => {
        await manager.handleP2pRunMessage(p);
      },
    });

    // 1. P1 dedup poisoning check: send event_id BEFORE run exists -> rejected (accepted:false)
    const earlyRes = await manager.handleP2pRunMessage({
      run_id: "future-run-a",
      event_id: "evt-retryable-1",
      kind: "agent_message",
      text: "hello after startup",
    });
    expect(earlyRes).toMatchObject({
      accepted: false,
      reason: "unknown_run_or_session",
    });

    // Start two distinct runs on two distinct threads (Run A -> acp-r2-1, Run B -> acp-r2-2)
    const tA = owner.postMessage({
      channelId: "ch-r2",
      senderAgentId: "user",
      content: "@acplead thread A",
    });
    const tB = owner.postMessage({
      channelId: "ch-r2",
      senderAgentId: "user",
      content: "@acplead thread B",
    });
    const runA = tA.spawned_run_ids[0]!;
    const runB = tB.spawned_run_ids[0]!;
    await waitFor(() => heldPrompts.has("acp-r2-1") && heldPrompts.has("acp-r2-2"));

    // Retry the EXACT SAME previously-rejected event_id now that Run A exists -> MUST succeed!
    const retryAfterStartup = await manager.handleP2pRunMessage({
      run_id: runA,
      acp_session_id: "acp-r2-1",
      event_id: "evt-retryable-1",
      kind: "agent_message",
      text: "hello after startup",
    });
    expect(retryAfterStartup.accepted).toBe(true);
    expect(retryAfterStartup.duplicate).toBeUndefined();

    // Now sending the same event_id a SECOND time after acceptance IS a duplicate!
    const dupAfterAccept = await manager.handleP2pRunMessage({
      run_id: runA,
      acp_session_id: "acp-r2-1",
      event_id: "evt-retryable-1",
      kind: "agent_message",
      text: "hello after startup",
    });
    expect(dupAfterAccept).toMatchObject({ accepted: true, duplicate: true });

    // 2. P1 cross-run & cross-session choices_id ownership check!
    const choiceB = manager.handleWorkerChoicesTool(
      "acp-r2-2",
      "Confirm Run B action",
      ["Proceed", "Abort"],
      false,
    );
    expect(choiceB.handled).toBe(true);
    const choicesBId = choiceB.frameId!;

    // Supplying Run B's choices_id with Run A's run_id MUST be rejected and leave Run B's choice intact!
    const crossRunRes = await manager.handleP2pRunMessage({
      run_id: runA,
      acp_session_id: "acp-r2-1",
      event_id: "evt-cross-run",
      kind: "permission_response",
      choices_id: choicesBId,
      option_id: "Proceed",
    });
    expect(crossRunRes).toMatchObject({
      accepted: false,
      reason: "choice_run_mismatch",
    });

    // Supplying Run B's run_id + Run B's choices_id with Run A's acp_session_id MUST ALSO be rejected!
    const crossSessRes = await manager.handleP2pRunMessage({
      run_id: runB,
      acp_session_id: "acp-r2-1",
      event_id: "evt-cross-sess",
      kind: "permission_response",
      choices_id: choicesBId,
      option_id: "Proceed",
    });
    expect(crossSessRes).toMatchObject({
      accepted: false,
      reason: "choice_run_mismatch",
    });

    // Finish turn 1 on Run B -> choiceB MUST still be pending (completed suppressed!)
    const heldB = heldPrompts.get("acp-r2-2")!;
    heldB.peer.emit({
      jsonrpc: "2.0",
      id: heldB.id,
      result: { stopReason: "end_turn" },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(
      owner
        .syncThreads("ch-r2")
        .events.some((e) => e.run_id === runB && e.event_type === "run_completed"),
    ).toBe(false);

    // Retrying with the SAME previously-rejected event_id ("evt-cross-run") using the
    // correct Run B + session B MUST now succeed and complete Run B!
    const validResB = await manager.handleP2pRunMessage({
      run_id: runB,
      acp_session_id: "acp-r2-2",
      event_id: "evt-cross-run",
      kind: "permission_response",
      choices_id: choicesBId,
      option_id: "Proceed",
    });
    expect(validResB.accepted).toBe(true);
    expect(validResB.duplicate).toBeUndefined();

    await waitFor(() =>
      owner
        .syncThreads("ch-r2")
        .events.some((e) => e.run_id === runB && e.event_type === "run_completed"),
    );
    expect(promptsBySession.get("acp-r2-2")?.[1]).toContain("Proceed");
  });

  it("channel-mode FIFO, approval park anti-wedge, approval_resume without PK collision, cancel drop, stall watchdog, and notification P2P metadata", async () => {
    const dir = createTestTempDir("p2p-chan-fifo-");
    const deliveredMeta: Array<{ content: string; meta: Record<string, string> }> = [];
    const mockMcp = {
      notification: async (payload: {
        method: string;
        params: { content: string; meta: Record<string, string> };
      }) => {
        expect(payload.method).toBe("notifications/claude/channel");
        deliveredMeta.push({
          content: payload.params.content,
          meta: payload.params.meta,
        });
      },
    } as unknown as Server;

    const owner = new P2pThreadOwner({
      instanceId: "inst-chan",
      dbPath: join(dir, "p2p.db"),
      selfAgentId: "claude-code:inst-chan",
      retryPollMs: 0,
      channelMode: {
        sendNotification: (content, meta) =>
          sendChannelNotification(mockMcp, content, meta),
        turnTimeoutMs: 80, // fast stall watchdog for unit test
      },
    });
    cleanups.push(() => owner.close());

    owner.upsertManifest({
      channel_id: "ch-fifo",
      manifest_version: 1,
      name: "fifo-test",
      lead_agent_id: "claude-code:inst-chan",
      owner_agent_id: "claude-code:inst-chan",
      turn_depth_limit: 4,
      channel_p2p_key: P2P_KEY,
      members: [
        {
          agent_id: "claude-code:inst-chan",
          name: "Beta PM",
          system_alias: "betapm",
          kind: "hostAgent",
          harness: "claude-code",
          mode: "channel",
          instance_id: "inst-chan",
          peer_url: "http://100.64.20.9:8789",
          base_agent_soul: "PM",
          role_or_description: "PM",
        },
      ],
    });
    owner.setLocalDispatch({
      onRunStart: (p) => {
        owner.handleChannelModePeerRunStart(p);
      },
      onRunMessage: (p) => {
        owner.handleChannelModePeerRunMessage(p);
      },
      onRunCancel: (p) => {
        owner.handleChannelModePeerRunCancel(p);
      },
    });

    // 1. Two concurrent threads -> serialize strictly FIFO (only Thread 1 pops immediately!)
    const t1 = owner.postMessage({
      channelId: "ch-fifo",
      senderAgentId: "user",
      content: "@betapm task 1",
    });
    const t2 = owner.postMessage({
      channelId: "ch-fifo",
      senderAgentId: "user",
      content: "@betapm task 2",
    });
    const r1 = t1.spawned_run_ids[0]!;
    const r2 = t2.spawned_run_ids[0]!;
    await waitFor(() => deliveredMeta.length === 1);
    expect(deliveredMeta[0]!.meta.message_id).toBe(r1);
    expect(deliveredMeta[0]!.meta.p2p_channel_id).toBe("ch-fifo");
    expect(deliveredMeta[0]!.meta.p2p_thread_id).toBe(t1.thread_id);
    expect(deliveredMeta[0]!.meta.p2p_run_id).toBe(r1);
    expect(deliveredMeta[0]!.meta.p2p_stop_generation).toBe("0");

    // 2. Thread 1 parks a survey -> IMMEDIATELY releases slot so Thread 2 pops without waiting!
    const parked = await owner.handleChannelModeParkApproval({
      messageId: r1,
      choicesId: "q-batch-1",
      toolName: "present_questions_to_hitl",
      prompt: "Pick rollout",
      questions: [
        { header: "Rollout", question: "Ship now?", choices: ["Yes", "No"] },
      ],
    });
    expect(parked.handled).toBe(true);
    expect(parked.approvalId).toBeDefined();

    await waitFor(() => deliveredMeta.length === 2);
    expect(deliveredMeta[1]!.meta.message_id).toBe(r2);
    expect(deliveredMeta[1]!.meta.p2p_thread_id).toBe(t2.thread_id);

    // 3. Complete Thread 2 via handleChannelModeReply
    const r2Done = await owner.handleChannelModeReply({
      messageId: r2,
      text: "Task 2 finished while Task 1 was parked!",
    });
    expect(r2Done.handled).toBe(true);

    // 4. Phone resolves Thread 1's survey -> re-enqueues approval_resume for SAME run_id r1
    // without PK collision, re-binds p2pContextByMessageId[r1], and delivers formatted answers!
    owner.resolveApproval({
      channelId: "ch-fifo",
      approvalId: parked.approvalId!,
      answers: [{ header: "Rollout", selected: ["Yes"] }],
      cancelled: false,
    });
    await waitFor(() => deliveredMeta.length === 3);
    expect(deliveredMeta[2]!.meta.message_id).toBe(r1);
    expect(deliveredMeta[2]!.meta.type).toBe("p2p_approval_resume");
    expect(deliveredMeta[2]!.content).toContain("questions_batch_response");
    expect(deliveredMeta[2]!.content).toContain('"selected":["Yes"]');

    const r1Done = await owner.handleChannelModeReply({
      messageId: r1,
      text: "Task 1 resumed and completed!",
    });
    expect(r1Done.handled).toBe(true);

    // 5. Stall watchdog test: Thread 3 hangs silently, Thread 4 is queued behind it.
    // Watchdog fires channel_turn_timeout after 80ms and drains Thread 4 automatically!
    const t3 = owner.postMessage({
      channelId: "ch-fifo",
      senderAgentId: "user",
      content: "@betapm silent stall",
    });
    const t4 = owner.postMessage({
      channelId: "ch-fifo",
      senderAgentId: "user",
      content: "@betapm queued behind stall",
    });
    const r3 = t3.spawned_run_ids[0]!;
    const r4 = t4.spawned_run_ids[0]!;

    await waitFor(() =>
      deliveredMeta.some((d) => d.meta.message_id === r4),
    );
    const syncAfterWatchdog = owner.syncThreads("ch-fifo");
    const r3Fail = syncAfterWatchdog.events.find(
      (e) => e.run_id === r3 && e.event_type === "run_failed",
    );
    expect(r3Fail).toBeDefined();
    expect(r3Fail!.error_message).toContain("watchdog timeout");

    // 6. Stop Thread 4 -> drops active channel-mode slot cleanly
    owner.stopThread({
      channelId: "ch-fifo",
      threadId: t4.thread_id,
      reason: "cancel_active_slot",
    });
    expect(owner.getActiveLocalChannelModeTurn()).toBeNull();
  });

  it("AV5 + AV6 + AV7 2-instance real HTTP/WS integration: ACP Daemon Owner <-> Channel-Mode Peer with ZERO phone WebSockets, 3-hop depth cap + [SYSTEM LIMIT EVENT], parked survey + sibling thread, stop_generation 409, and paginated sync", async () => {
    const ownerDir = createTestTempDir("p2p-e2e-owner-");
    const peerDir = createTestTempDir("p2p-e2e-peer-");

    // ─── Instance A: Real ACP Daemon (Thread Owner) ────────────────────────
    const ownerSeenPrompts: string[] = [];
    let ownerSessSeq = 0;

    const ownerDaemon = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: ownerDir,
      identityFile: join(ownerDir, "identity.json"),
      p2pDbPath: join(ownerDir, "p2p-owner.db"),
      p2pRetryPollMs: 0,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: () =>
        new MockAcpTransport((msg, peer) => {
          const id = msg.id as number | undefined;
          if (msg.method === "initialize") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
            return;
          }
          if (msg.method === "session/new") {
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { sessionId: `owner-acp-${++ownerSessSeq}` },
            });
            return;
          }
          if (msg.method === "session/prompt") {
            const params = msg.params as {
              sessionId: string;
              prompt: Array<{ text?: string }>;
            };
            const fullPrompt = params.prompt.map((b) => b.text ?? "").join("\n");
            ownerSeenPrompts.push(fullPrompt);

            let replyText: string;
            if (fullPrompt.includes("[SYSTEM LIMIT EVENT]")) {
              replyText = "Final synthesis at depth limit (no further mentions).";
            } else if (fullPrompt.includes("start 3-hop chain")) {
              replyText = "Hop 0 complete. @betapm please run hop 1.";
            } else if (fullPrompt.includes("hop 1 done")) {
              replyText = "Hop 2 complete. @betapm please run hop 3.";
            } else {
              replyText = "Owner processed turn.";
            }

            peer.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: replyText },
                },
              },
            });
            peer.emit({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "end_turn" },
            });
          }
        }),
    });
    cleanups.push(() => ownerDaemon.shutdown());
    const ownerUrl = `http://127.0.0.1:${ownerDaemon.port}`;
    ownerDaemon.p2pOwner.setPeerUrl(ownerUrl);

    // ─── Instance B: Real Channel-Mode Bridge + MCP Tools (Peer) ───────────
    const peerNotifications: Array<{ content: string; meta: Record<string, string> }> = [];
    const peerMcp = new Server(
      { name: "hitl-channel-peer", version: "0.1.0" },
      { capabilities: { experimental: { "claude/channel": {} }, tools: {} } },
    );
    const peerOwner = new P2pThreadOwner({
      instanceId: "inst-peer-chan",
      dbPath: join(peerDir, "p2p-peer.db"),
      selfAgentId: "claude-code:inst-peer-chan",
      retryPollMs: 0,
    });
    cleanups.push(() => peerOwner.close());

    registerHitlTools(peerMcp, {
      mode: "channel",
      getP2pOwner: () => peerOwner,
    });
    const callPeerTool = async (name: string, args: Record<string, unknown> = {}) => {
      const handler = (peerMcp as unknown as {
        _requestHandlers: Map<string, (req: unknown) => Promise<any>>;
      })._requestHandlers.get("tools/call")!;
      return handler({
        method: "tools/call",
        params: { name, arguments: args },
      });
    };

    // Mock Claude Code session reacting to inbound <channel> notifications offline!
    const peerPromptsSeen: string[] = [];
    const parkedSurveyRuns: string[] = [];
    const stoppedRunsToRace: Array<{ runId: string; threadId: string }> = [];

    const peerNotifSink = {
      notification: async (payload: {
        params: { content: string; meta: Record<string, string> };
      }) => {
        const content = payload.params.content;
        const meta = payload.params.meta;
        peerNotifications.push({ content, meta });
        peerPromptsSeen.push(content);
        const runId = meta.message_id!;
        const threadId = meta.p2p_thread_id!;

        // Simulate async Claude turn calling MCP tools back to Owner over HMAC HTTP!
        queueMicrotask(async () => {
          if (content.includes("[SYSTEM LIMIT EVENT]")) {
            await callPeerTool("publish_report", {
              title: "Final Hop 3 Summary",
              summary: "Depth limit reached; final synthesis delivered.",
              markdown: "# Final Synthesis\n\nAll 3 hops succeeded offline.",
              message_id: runId,
            });
            return;
          }
          if (content.includes("please run hop 1")) {
            await callPeerTool("reply_to_hitl", {
              message_id: runId,
              text: "Peer hop 1 done. @owner please continue hop 2.",
            });
            return;
          }
          if (content.includes("trigger parked survey")) {
            parkedSurveyRuns.push(runId);
            await callPeerTool("present_questions_to_hitl", {
              questions: [
                {
                  header: "Target",
                  question: "Deploy to which cluster?",
                  choices: ["US", "EU"],
                },
                {
                  header: "Notify",
                  question: "Notify channels?",
                  choices: ["Ops", "Eng"],
                  multi_select: true,
                },
              ],
            });
            return;
          }
          if (meta.type === "p2p_approval_resume") {
            await callPeerTool("reply_to_hitl", {
              message_id: runId,
              text: `Survey resumed with payload: ${content}`,
            });
            return;
          }
          if (content.includes("sibling fast thread")) {
            await callPeerTool("call_phone_tool", {
              name: "post_channel_message",
              arguments: {
                channel_id: "ch-e2e",
                thread_id: threadId,
                content: "Sibling thread completed while survey was parked!",
              },
            });
            return;
          }
          if (content.includes("slow turn to stop")) {
            // Do not reply yet — let the phone stop this thread first!
            stoppedRunsToRace.push({ runId, threadId });
            return;
          }
        });
      },
    } as unknown as Server;

    peerOwner.configureChannelMode({
      sendNotification: (content, meta) =>
        sendChannelNotification(peerNotifSink, content, meta),
    });

    const peerBridge = startHttpBridge(peerMcp, {
      port: 0,
      mode: "channel",
      harness: "claude-code",
      p2pOwner: peerOwner,
      onP2pPeerRunStart: (p) => peerOwner.handleChannelModePeerRunStart(p),
      onP2pPeerRunMessage: (p) => peerOwner.handleChannelModePeerRunMessage(p),
      onP2pPeerRunCancel: (p) => peerOwner.handleChannelModePeerRunCancel(p),
    });
    cleanups.push(() => peerBridge.stop(true));
    const peerUrl = `http://127.0.0.1:${peerBridge.port}`;
    peerOwner.setPeerUrl(peerUrl);

    // Push manifest to BOTH Owner (Instance A) and Peer (Instance B)
    const ownerAgentId = `claude-code:${ownerDaemon.instanceId}`;
    const members: P2pChannelMember[] = [
      {
        agent_id: ownerAgentId,
        name: "Owner ACP",
        system_alias: "owner",
        kind: "hostAgent",
        harness: "agy",
        mode: "daemon",
        instance_id: ownerDaemon.instanceId,
        peer_url: ownerUrl,
        base_agent_soul: "You are Owner ACP.",
        role_or_description: "ACP Lead",
      },
      {
        agent_id: "claude-code:inst-peer-chan",
        name: "Beta PM",
        system_alias: "betapm",
        kind: "hostAgent",
        harness: "claude-code",
        mode: "channel",
        instance_id: "inst-peer-chan",
        peer_url: peerUrl,
        base_agent_soul: "You are Beta PM.",
        role_or_description: "Channel Peer",
      },
    ];
    const manifest = {
      channel_id: "ch-e2e",
      manifest_version: 1,
      name: "empire-leads",
      charter: "Zero cloud relay.",
      lead_agent_id: ownerAgentId,
      owner_agent_id: ownerAgentId,
      turn_depth_limit: 3,
      channel_p2p_key: P2P_KEY,
      members,
    };
    ownerDaemon.p2pOwner.upsertManifest(manifest);
    peerOwner.upsertManifest(manifest);

    // Verify ZERO phone WebSockets are connected!
    expect(clients.size).toBe(0);

    // ─── Test 1 (AV5): 3-hop @mention chain (Owner -> Peer -> Owner -> Peer at depth limit 3) ─
    const chainPostRes = await fetch(`${ownerUrl}/p2p/channels/ch-e2e/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: "chain-start-1",
        content: "@owner start 3-hop chain",
      }),
    });
    expect(chainPostRes.status).toBe(200);
    const chainPosted = (await chainPostRes.json()) as { thread_id: string };

    // Wait for hop 3 (Peer at depth 3 with [SYSTEM LIMIT EVENT]!) to publish its final report!
    await waitFor(() => {
      const s = ownerDaemon.p2pOwner.syncThreads("ch-e2e");
      return s.events.some(
        (e) =>
          e.thread_id === chainPosted.thread_id &&
          e.event_type === "run_completed" &&
          e.attachments?.some((a) => a.kind === "report"),
      );
    });

    // Verify Peer received [SYSTEM LIMIT EVENT] on hop 3 and zero hop 4 spawned!
    expect(
      peerPromptsSeen.some((p) => p.includes("[SYSTEM LIMIT EVENT]")),
    ).toBe(true);
    expect(ownerSeenPrompts.length).toBe(2); // hop 0 + hop 2

    // ─── Test 2 (AV6): Parked multi-question survey on Peer + sibling thread completes ─
    const surveyPostRes = await fetch(`${ownerUrl}/p2p/channels/ch-e2e/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: "survey-start-1",
        content: "@betapm trigger parked survey",
      }),
    });
    expect(surveyPostRes.status).toBe(200);
    const surveyPosted = (await surveyPostRes.json()) as { thread_id: string };

    await waitFor(
      () => ownerDaemon.p2pOwner.syncThreads("ch-e2e").pending_approvals.length === 1,
    );
    const parkedApproval = ownerDaemon.p2pOwner.syncThreads("ch-e2e")
      .pending_approvals[0] as { approval_id: string; questions: QuestionSpec[] };
    expect(parkedApproval.questions.length).toBe(2);

    // Sibling thread starts and finishes COMPLETELY on Peer while survey is still parked!
    const siblingRes = await fetch(`${ownerUrl}/p2p/channels/ch-e2e/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: "sibling-start-1",
        content: "@betapm sibling fast thread",
      }),
    });
    expect(siblingRes.status).toBe(200);
    const siblingPosted = (await siblingRes.json()) as { thread_id: string };

    await waitFor(() =>
      ownerDaemon.p2pOwner
        .syncThreads("ch-e2e")
        .events.some(
          (e) =>
            e.thread_id === siblingPosted.thread_id &&
            e.content === "Sibling thread completed while survey was parked!",
        ),
    );

    // Phone resolves Peer's parked survey with full lossless answers[] -> Peer resumes & completes!
    const resolveAnswers: QuestionAnswer[] = [
      { header: "Target", selected: ["EU"] },
      { header: "Notify", selected: ["Ops", "Eng"] },
    ];
    const resolveRes = await fetch(
      `${ownerUrl}/p2p/channels/ch-e2e/approvals/${parkedApproval.approval_id}/resolve`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          event_id: "resolve-survey-1",
          answers: resolveAnswers,
          cancelled: false,
        }),
      },
    );
    expect(resolveRes.status).toBe(200);

    await waitFor(() =>
      ownerDaemon.p2pOwner
        .syncThreads("ch-e2e")
        .events.some(
          (e) =>
            e.thread_id === surveyPosted.thread_id &&
            e.event_type === "run_completed" &&
            (e.content ?? "").includes('"selected":["Ops","Eng"]'),
        ),
    );

    // ─── Test 3 (AV7): stop_generation cancellation + stale 409 rejection ───
    const stopTargetRes = await fetch(`${ownerUrl}/p2p/channels/ch-e2e/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: "stop-race-1",
        content: "@betapm slow turn to stop",
      }),
    });
    const stopTarget = (await stopTargetRes.json()) as { thread_id: string };
    await waitFor(() => stoppedRunsToRace.length === 1);
    const racedRunId = stoppedRunsToRace[0]!.runId;

    // Phone stops thread -> bumps stop_generation to 1 & sends run_cancel to Peer!
    const stopRes = await fetch(
      `${ownerUrl}/p2p/channels/ch-e2e/threads/${stopTarget.thread_id}/stop`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ event_id: "stop-evt-1", reason: "user_stop" }),
      },
    );
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as { stop_generation: number }).stop_generation).toBe(1);

    // Wait for Peer active slot to be cancelled cleanly
    await waitFor(() => peerOwner.getActiveLocalChannelModeTurn() === null);

    // Late stale completion from Peer with stop_generation=0 -> rejected with 409 stale_stop_generation!
    await expect(
      peerOwner.signedRequestToOwner({
        channelId: "ch-e2e",
        method: "POST",
        pathAndQuery: `/p2p/channels/ch-e2e/runs/${encodeURIComponent(racedRunId)}/events`,
        body: {
          event_id: "late-stale-evt",
          kind: "completed",
          stop_generation: 0,
          output: "Ghost reply after stop",
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "stale_stop_generation" });

    // ─── Test 4: Paginated GET /p2p/channels/:id/threads/sync ──────────────
    let cursors: Record<string, number> = {};
    const allSyncedEventIds: string[] = [];
    let pageCount = 0;
    let hasMore = true;
    while (hasMore) {
      const q = encodeURIComponent(JSON.stringify(cursors));
      const pageRes = await fetch(
        `${ownerUrl}/p2p/channels/ch-e2e/threads/sync?cursors=${q}&limit=3`,
        { headers: { authorization: `Bearer ${API_KEY}` } },
      );
      expect(pageRes.status).toBe(200);
      const page = (await pageRes.json()) as {
        events: Array<{ event_id: string; attachments?: Array<{ kind?: string }> }>;
        next_cursors: Record<string, number>;
        has_more: boolean;
      };
      expect(page.events.length).toBeLessThanOrEqual(3);
      for (const ev of page.events) {
        allSyncedEventIds.push(ev.event_id);
      }
      cursors = page.next_cursors;
      hasMore = page.has_more;
      pageCount++;
      expect(pageCount).toBeLessThan(50);
    }

    expect(pageCount).toBeGreaterThan(2);
    // Zero duplicates across paginated sync!
    expect(new Set(allSyncedEventIds).size).toBe(allSyncedEventIds.length);
    const fullSync = ownerDaemon.p2pOwner.syncThreads("ch-e2e");
    expect(allSyncedEventIds.length).toBe(fullSync.events.length);
    // Still zero phone WS clients ever connected!
    expect(clients.size).toBe(0);
  });
});
