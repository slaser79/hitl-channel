import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { clients, replyBuffer } from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";
import { P2pThreadOwner } from "../p2p_thread_owner.js";
import type { P2pChannelMember } from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

const P2P_KEY = "c8Z9y3L0nR5qS2wO7xU1aD4gI6kM9tE3bF5hV8jP0lN";

function makeSelfMembers(instanceId = "inst-peer"): P2pChannelMember[] {
  return [
    {
      agent_id: `claude-code:${instanceId}`,
      name: "Beta PM",
      system_alias: "betapm",
      kind: "hostAgent",
      harness: "claude-code",
      mode: "channel",
      instance_id: instanceId,
      peer_url: "http://100.64.10.2:8789",
      base_agent_soul: "PM lead.",
      role_or_description: "PM",
    },
    {
      agent_id: "claude-code:inst-other",
      name: "XO operator",
      system_alias: "xo",
      kind: "hostAgent",
      harness: "claude-code",
      mode: "channel",
      instance_id: "inst-other",
      peer_url: "http://100.64.10.3:8789",
      base_agent_soul: "XO ops.",
      role_or_description: "Ops",
    },
  ];
}

describe("SPEC-HITL-APP-10848 Slice 1B — Offline mcp_tools.ts Routing & Fail-Closed Device Tools", () => {
  const cleanups: Array<() => void> = [];
  let savedRoots: string | undefined;

  beforeEach(() => {
    clients.clear();
    replyBuffer.resetInMemory();
    savedRoots = process.env.HITL_CHANNEL_ATTACHMENT_ROOTS;
    process.env.HITL_CHANNEL_ATTACHMENT_ROOTS = process.env.HOME!;
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    clients.clear();
    replyBuffer.resetInMemory();
    if (savedRoots !== undefined) {
      process.env.HITL_CHANNEL_ATTACHMENT_ROOTS = savedRoots;
    } else {
      delete process.env.HITL_CHANNEL_ATTACHMENT_ROOTS;
    }
  });

  function createChannelMcp(opts?: {
    withManifest?: boolean;
    mode?: "channel" | "daemon";
    requestAcpSessionId?: string;
    onNotification?: (content: string, meta: Record<string, unknown>) => Promise<void>;
  }) {
    const dir = createTestTempDir("p2p-mcp-");
    const owner = new P2pThreadOwner({
      instanceId: "inst-peer",
      dbPath: join(dir, "p2p.db"),
      selfAgentId: "claude-code:inst-peer",
      peerUrl: "http://100.64.10.2:8789",
      retryPollMs: 0,
      channelMode: {
        sendNotification: opts?.onNotification ?? (async () => {}),
      },
    });
    cleanups.push(() => owner.close());

    if (opts?.withManifest !== false) {
      owner.upsertManifest({
        channel_id: "ch-offline-1",
        manifest_version: 1,
        name: "empire-leads",
        charter: "Stay offline-safe.",
        lead_agent_id: "claude-code:inst-peer",
        owner_agent_id: "claude-code:inst-peer",
        turn_depth_limit: 4,
        channel_p2p_key: P2P_KEY,
        members: makeSelfMembers("inst-peer"),
      });
    }

    const mcp = new Server(
      { name: "hitl-channel-test", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(mcp, {
      mode: opts?.mode ?? "channel",
      requestAcpSessionId: opts?.requestAcpSessionId ?? null,
      getP2pOwner: () => owner,
    });
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const handler = (mcp as unknown as {
        _requestHandlers: Map<string, (req: unknown) => Promise<any>>;
      })._requestHandlers.get("tools/call")!;
      return handler({
        method: "tools/call",
        params: { name, arguments: args },
      });
    };
    return { owner, mcp, callTool, dir };
  }

  it("routes reply_to_hitl & publish_report in active P2P channel turn to Thread Owner while leaving 1:1 ReplyBuffer untouched", async () => {
    const notifications: Array<{ content: string; meta: Record<string, unknown> }> = [];
    const { owner, callTool } = createChannelMcp({
      onNotification: async (content, meta) => {
        notifications.push({ content, meta });
      },
    });
    expect(clients.size).toBe(0);

    // 1. Non-channel 1:1 reply_to_hitl with zero P2P active turn still buffers in ReplyBuffer.
    const oneToOneRes = await callTool("reply_to_hitl", {
      text: "Hello 1:1 user",
      message_id: "msg-1to1-abc",
    });
    expect(oneToOneRes.isError).toBeUndefined();
    expect(replyBuffer.size()).toBe(1);
    replyBuffer.drain();

    // 2. Start a P2P channel turn on Owner (self-owned) -> populates local_channel_mode_queue.
    owner.setLocalDispatch({
      onRunStart: (payload) => {
        owner.handleChannelModePeerRunStart(payload);
      },
    });
    const posted = owner.postMessage({
      channelId: "ch-offline-1",
      senderAgentId: "user",
      content: "@betapm audit offline path",
    });
    const runId = posted.spawned_run_ids[0]!;
    await new Promise((r) => setTimeout(r, 20));
    expect(notifications.length).toBe(1);
    expect(notifications[0]!.meta.message_id).toBe(runId);

    // 3. A 1:1 reply with an explicit non-matching message_id MUST NOT hijack the P2P turn!
    await callTool("reply_to_hitl", {
      text: "Unrelated 1:1 message",
      message_id: "msg-1to1-xyz",
    });
    expect(replyBuffer.size()).toBe(1);
    replyBuffer.drain();

    // 4. reply_to_hitl with matching P2P message_id delivers directly to Owner (zero ReplyBuffer entries!)
    const p2pReply = await callTool("reply_to_hitl", {
      text: "Offline audit complete.",
      message_id: runId,
    });
    expect(p2pReply.isError).toBeUndefined();
    expect(replyBuffer.size()).toBe(0);

    const synced1 = owner.syncThreads("ch-offline-1");
    const completedEv = synced1.events.find(
      (e) => e.run_id === runId && e.event_type === "run_completed",
    );
    expect(completedEv).toBeDefined();
    expect(completedEv!.content).toBe("Offline audit complete.");

    // 5. publish_report on a second P2P channel turn (omitted message_id -> active single-turn fallback)
    const posted2 = owner.postMessage({
      channelId: "ch-offline-1",
      threadId: posted.thread_id,
      senderAgentId: "user",
      content: "@betapm publish full report",
    });
    const runId2 = posted2.spawned_run_ids[0]!;
    await new Promise((r) => setTimeout(r, 20));
    expect(notifications.length).toBe(2);

    const rptRes = await callTool("publish_report", {
      title: "Offline P2P Report",
      summary: "All offline checks passed.",
      markdown: "# Report\n\nDetails here.",
    });
    expect(rptRes.isError).toBeUndefined();
    expect(replyBuffer.size()).toBe(0);

    const synced2 = owner.syncThreads("ch-offline-1");
    const rptEv = synced2.events.find(
      (e) => e.run_id === runId2 && e.event_type === "run_completed",
    );
    expect(rptEv).toBeDefined();
    expect(rptEv!.attachments?.length).toBe(1);
    expect(rptEv!.attachments![0]!.kind).toBe("report");
    expect(rptEv!.attachments![0]!.fileName).toBe("offline-p2p-report.md");
  });

  it("routes post_channel_message (with atomic settling_run_id), get_team_channel, stop_channel_thread, and list_team_channels with clients.size === 0", async () => {
    const notifications: Array<{ content: string; meta: Record<string, unknown> }> = [];
    const { owner, callTool } = createChannelMcp({
      onNotification: async (content, meta) => {
        notifications.push({ content, meta });
      },
    });
    owner.setLocalDispatch({
      onRunStart: (payload) => {
        owner.handleChannelModePeerRunStart(payload);
      },
    });
    expect(clients.size).toBe(0);

    // 1. list_team_channels offline
    const listRes = await callTool("call_phone_tool", {
      name: "list_team_channels",
      arguments: {},
    });
    expect(listRes.isError).toBeUndefined();
    const listJson = JSON.parse(listRes.content[0].text);
    expect(listJson.success).toBe(true);
    expect(listJson.data.offline_mode).toBe(true);
    expect(listJson.data.channels.length).toBe(1);
    expect(listJson.data.channels[0].channel_id).toBe("ch-offline-1");
    expect(listRes.content[0].text).not.toContain(P2P_KEY);

    // 2. Start active channel-mode turn in thread T1, then settle via post_channel_message!
    const posted = owner.postMessage({
      channelId: "ch-offline-1",
      senderAgentId: "user",
      content: "@betapm post update to thread",
    });
    const runId = posted.spawned_run_ids[0]!;
    await new Promise((r) => setTimeout(r, 20));
    expect(owner.getActiveLocalChannelModeTurn()?.run_id).toBe(runId);

    const postToolRes = await callTool("call_phone_tool", {
      name: "post_channel_message",
      arguments: {
        channel_id: "ch-offline-1",
        thread_id: posted.thread_id,
        content: "Settled atomically via post_channel_message.",
      },
    });
    expect(postToolRes.isError).toBeUndefined();
    const postToolJson = JSON.parse(postToolRes.content[0].text);
    expect(postToolJson.success).toBe(true);
    expect(postToolJson.data.settled_run_id).toBe(runId);
    // Active channel-mode slot must be released cleanly!
    expect(owner.getActiveLocalChannelModeTurn()).toBeNull();

    // Zero duplicate messages: only ONE terminal run_completed event for runId
    const syncAfterPost = owner.syncThreads("ch-offline-1");
    const runCompletedEvents = syncAfterPost.events.filter(
      (e) => e.run_id === runId && e.is_terminal === true,
    );
    expect(runCompletedEvents.length).toBe(1);
    expect(runCompletedEvents[0]!.content).toBe(
      "Settled atomically via post_channel_message.",
    );

    // 3. get_team_channel offline (zero key leakage)
    const getRes = await callTool("call_phone_tool", {
      name: "get_team_channel",
      arguments: { channel_id: "ch-offline-1" },
    });
    expect(getRes.isError).toBeUndefined();
    const getJson = JSON.parse(getRes.content[0].text);
    expect(getJson.success).toBe(true);
    expect(getJson.data.channel_id).toBe("ch-offline-1");
    expect(getJson.data.p2p_mode).toBe(true);
    expect(getJson.data.thread_cursors[posted.thread_id]).toBeGreaterThanOrEqual(3);
    expect(getRes.content[0].text).not.toContain(P2P_KEY);
    expect(getRes.content[0].text).not.toContain("channel_p2p_key");

    // 4. stop_channel_thread offline
    const stopRes = await callTool("call_phone_tool", {
      name: "stop_channel_thread",
      arguments: {
        channel_id: "ch-offline-1",
        thread_id: posted.thread_id,
        reason: "offline_stop_test",
      },
    });
    expect(stopRes.isError).toBeUndefined();
    const stopJson = JSON.parse(stopRes.content[0].text);
    expect(stopJson.success).toBe(true);
    expect(stopJson.data.stop_generation).toBe(1);
  });

  it("list_phone_tools returns offline_mode catalog when >= 1 P2P manifest exists and fails closed when zero exist", async () => {
    expect(clients.size).toBe(0);

    // With manifest cached -> returns 4 offline channel tools
    const withM = createChannelMcp({ withManifest: true });
    const offlineList = await withM.callTool("list_phone_tools", {});
    expect(offlineList.isError).toBeUndefined();
    const parsed = JSON.parse(offlineList.content[0].text);
    expect(parsed.offline_mode).toBe(true);
    expect(parsed.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "get_team_channel",
      "list_team_channels",
      "post_channel_message",
      "stop_channel_thread",
    ]);

    // Filter works offline too
    const filtered = await withM.callTool("list_phone_tools", { filter: "stop" });
    expect(filtered.isError).toBeUndefined();
    const parsedFiltered = JSON.parse(filtered.content[0].text);
    expect(parsedFiltered.tools.map((t: { name: string }) => t.name)).toEqual([
      "stop_channel_thread",
    ]);

    // With zero P2P manifests -> fails closed with phone_offline_for_device_tool
    const withoutM = createChannelMcp({ withManifest: false });
    const failRes = await withoutM.callTool("list_phone_tools", {});
    expect(failRes.isError).toBe(true);
    const failJson = JSON.parse(failRes.content[0].text);
    expect(failJson).toMatchObject({
      success: false,
      error: "phone_offline_for_device_tool",
      retryable: true,
      tool: "list_phone_tools",
    });
  });

  it("fails closed with structured JSON for device tools, channel admin tools, push_file, and typed phone-agent tools when offline", async () => {
    expect(clients.size).toBe(0);
    const { callTool } = createChannelMcp({ withManifest: true });

    // 1. Channel admin tools -> phone_offline_for_channel_admin
    for (const adminTool of [
      "create_team_channel",
      "update_team_channel",
      "delete_team_channel",
    ]) {
      const res = await callTool("call_phone_tool", {
        name: adminTool,
        arguments: { name: "test" },
      });
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text)).toMatchObject({
        success: false,
        error: "phone_offline_for_channel_admin",
        retryable: true,
        tool: adminTool,
      });
    }

    // 2. Non-channel device tools -> phone_offline_for_device_tool
    const eventsRes = await callTool("call_phone_tool", {
      name: "list_events",
      arguments: {},
    });
    expect(eventsRes.isError).toBe(true);
    expect(JSON.parse(eventsRes.content[0].text)).toMatchObject({
      success: false,
      error: "phone_offline_for_device_tool",
      retryable: true,
      tool: "list_events",
    });

    // 3. push_file -> phone_offline_for_device_tool
    const tmpFile = join(process.env.HOME!, "offline-push-test.txt");
    writeFileSync(tmpFile, "hello", "utf8");
    cleanups.push(() => {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    });
    const pushRes = await callTool("push_file", {
      local_path: tmpFile,
      dest: "documents/offline.txt",
    });
    expect(pushRes.isError).toBe(true);
    expect(JSON.parse(pushRes.content[0].text)).toMatchObject({
      success: false,
      error: "phone_offline_for_device_tool",
      retryable: true,
      tool: "push_file",
    });

    // 4. Typed phone-agent tools (channel mode + daemon mode for message_phone_agent)
    const peerCalls: Array<[string, Record<string, unknown>]> = [
      ["list_phone_agents", {}],
      ["run_phone_agent", { agent_id: "researcher", input: "hi" }],
      ["dispatch_phone_agent", { agent_id: "researcher", input: "hi" }],
      ["get_phone_run", { run_id: "r-1" }],
    ];
    for (const [toolName, toolArgs] of peerCalls) {
      const res = await callTool(toolName, toolArgs);
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text)).toMatchObject({
        success: false,
        error: "phone_offline_for_device_tool",
        retryable: true,
        tool: toolName,
      });
    }

    const daemonMcp = createChannelMcp({
      mode: "daemon",
      requestAcpSessionId: "acp-sess-1",
    });
    const msgAgentRes = await daemonMcp.callTool("message_phone_agent", {
      to: "parent",
      text: "ping",
    });
    expect(msgAgentRes.isError).toBe(true);
    expect(JSON.parse(msgAgentRes.content[0].text)).toMatchObject({
      success: false,
      error: "phone_offline_for_device_tool",
      retryable: true,
      tool: "message_phone_agent",
    });
  });

  it("parks present_choices_to_hitl durably in channel mode without 60s timeout crash and immediately releases local_channel_mode_queue slot", async () => {
    const notifications: Array<{ content: string; meta: Record<string, unknown> }> = [];
    const { owner, callTool } = createChannelMcp({
      onNotification: async (content, meta) => {
        notifications.push({ content, meta });
      },
    });
    owner.setLocalDispatch({
      onRunStart: (p) => {
        owner.handleChannelModePeerRunStart(p);
      },
      onRunMessage: (p) => {
        owner.handleChannelModePeerRunMessage(p);
      },
    });
    expect(clients.size).toBe(0);

    const t1 = owner.postMessage({
      channelId: "ch-offline-1",
      senderAgentId: "user",
      content: "@betapm confirm choice",
    });
    const t2 = owner.postMessage({
      channelId: "ch-offline-1",
      senderAgentId: "user",
      content: "@betapm sibling turn",
    });
    const r1 = t1.spawned_run_ids[0]!;
    const r2 = t2.spawned_run_ids[0]!;
    await new Promise((r) => setTimeout(r, 20));
    expect(owner.getActiveLocalChannelModeTurn()?.run_id).toBe(r1);

    const choiceRes = await callTool("present_choices_to_hitl", {
      prompt: "Approve deploy?",
      choices: ["Approve", "Deny"],
    });
    expect(choiceRes.isError).toBeUndefined();
    expect(choiceRes.content[0].text).toContain("Choices parked awaiting user selection");
    expect(replyBuffer.size()).toBe(0);

    // Sibling thread r2 must immediately take the active slot!
    await new Promise((r) => setTimeout(r, 20));
    expect(owner.getActiveLocalChannelModeTurn()?.run_id).toBe(r2);

    // Pending approval persisted in Owner WAL
    const synced = owner.syncThreads("ch-offline-1");
    expect(synced.pending_approvals.length).toBe(1);
    const ap = synced.pending_approvals[0] as { approval_id: string; prompt: string };
    expect(ap.prompt).toBe("Approve deploy?");
  });
});
