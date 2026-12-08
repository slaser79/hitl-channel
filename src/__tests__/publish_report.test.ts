import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AcpTransport } from "../acp_client.js";
import {
  AcpSessionManager,
  resolveEmptyTurnFallbackText,
} from "../acp_session_manager.js";
import { clients, replyBuffer } from "../http_bridge.js";
import {
  buildPublishReportPayload,
  escapeDslString,
  getHitlToolDefinitions,
  kMaxReportMarkdownBytes,
  registerHitlTools,
  resolveReportFilename,
} from "../mcp_tools.js";
import type {
  HitlAttachment,
  HitlWebSocket,
  HostRunEventFrame,
  ReplyPayload,
} from "../types.js";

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

function createFakeAcpTransport(
  onClientMsg: (
    msg: Record<string, unknown>,
    emit: (frame: Record<string, unknown>) => void,
  ) => void | Promise<void>,
): AcpTransport {
  const listeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  let closed = false;
  const emit = (frame: Record<string, unknown>) => {
    const line = JSON.stringify(frame);
    queueMicrotask(() => {
      for (const fn of listeners) fn(line);
    });
  };
  return {
    send(line: string) {
      if (closed) return;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      void onClientMsg(parsed, emit);
    },
    onLine(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const fn of closeListeners) fn(0, null);
    },
  };
}

describe("SPEC-HITL-APP-10841 Phase 2 — publish_report MCP tool & worker transport (AV6)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    replyBuffer.drain();
  });

  function makeMcpServer(
    mode: "channel" | "daemon",
    opts?: Partial<Parameters<typeof registerHitlTools>[1]>,
  ) {
    const srv = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(srv, { mode, ...opts });
    const callHandler = (srv as any)._requestHandlers.get("tools/call") as (
      req: { method: string; params: { name: string; arguments?: Record<string, unknown> } },
    ) => Promise<{
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    }>;
    return { srv, callHandler };
  }

  it("AV6a & AV6c: delivers a report card and attachment with channel reply correlation", async () => {
    const cases: Array<{ mode: "channel" | "daemon"; messageId?: string }> = [
      { mode: "channel" },
      { mode: "channel", messageId: "3198df41-67d4-46c0-880b-e4af93771dae" },
      { mode: "channel", messageId: "m1796558400000-1" },
      { mode: "daemon", messageId: "ignored-in-daemon" },
    ];
    const reportSchema = getHitlToolDefinitions("channel")
      .find((tool) => tool.name === "publish_report")!.inputSchema;
    expect(reportSchema.properties).toHaveProperty("message_id.type", "string");
    expect(reportSchema.required).not.toContain("message_id");

    for (const { mode, messageId } of cases) {
      replyBuffer.drain();
      const receivedFrames: Array<Record<string, unknown>> = [];
      const mockWs: HitlWebSocket = {
        readyState: 1,
        data: { tokenHash: `dev-${mode}`, deviceKey: `dev-${mode}` },
        send: (data: string) => {
          receivedFrames.push(JSON.parse(data) as Record<string, unknown>);
          return data.length;
        },
      };
      clients.add(mockWs);
      cleanups.push(() => {
        clients.delete(mockWs);
      });

      const replySentCalls: Array<string | null | undefined> = [];
      const { callHandler } = makeMcpServer(mode, {
        requestAcpSessionId: mode === "daemon" ? "acp-sess-1" : undefined,
        getFallbackTurnId: mode === "daemon" ? () => "turn-42" : undefined,
        onReplySent: (sid) => replySentCalls.push(sid),
      });

      const markdown = "# Q4 Architecture Audit\n\nAll 42 checks passed with zero regressions.\n";
      const res = await callHandler({
        method: "tools/call",
        params: {
          name: "publish_report",
          arguments: {
            title: "Q4 Architecture Audit",
            summary: "Audit complete with zero regressions across all modules.",
            markdown,
            ...(messageId ? { message_id: messageId } : {}),
            stats: [
              { label: "Checks", value: "42/42" },
              { label: "Latency", value: "12ms" },
            ],
            actions: [
              { label: "Approve" },
              { label: "Request changes", reply_text: "Please revise section 2" },
            ],
          },
        },
      });

      expect(res.isError).toBeUndefined();
      const body = JSON.parse(res.content[0]!.text) as {
        report_id: string;
        status: string;
        note: string;
      };
      expect(body.status).toBe("delivered");
      expect(body.report_id).toMatch(/^rpt_[0-9]+_[a-zA-Z0-9]+$/);
      expect(body.report_id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(body.note).toContain("end your turn");

      // onReplySent invoked
      expect(replySentCalls.length).toBe(1);
      expect(replySentCalls[0]).toBe(mode === "daemon" ? "acp-sess-1" : undefined);

      // Buffered in ReplyBuffer AND delivered to live WS client
      const buffered = replyBuffer.peek();
      expect(buffered.length).toBe(1);
      const reply = buffered[0]!.payload as ReplyPayload;
      expect(reply.type).toBe("reply");
      expect(reply.text).toBe(reply.content);
      expect(reply.text.startsWith("Audit complete with zero regressions across all modules.\n\n```ui\n")).toBe(true);
      expect(reply.text).toContain('@title "Q4 Architecture Audit"');
      expect(reply.text).toContain('Embed(widget="widget-stat", data={label: "Checks", value: "42/42"})');
      expect(reply.text).toContain('Embed(widget="widget-stat", data={label: "Latency", value: "12ms"})');
      expect(reply.text).toContain(
        `Button(label="Open report", variant="primary", onTap=openUrl("hitl-report://${body.report_id}"))`,
      );
      expect(reply.text).toContain("actions = Column(children=[open_report, picks])");
      expect(reply.text).not.toContain("Row(");
      expect(reply.text).toContain(
        'picks = Embed(widget="widget-choices", data={choices: [{id: "action_0", label: "Approve"}, {id: "action_1", label: "Please revise section 2"}]})',
      );

      if (mode === "daemon") {
        expect(reply.acpSessionId).toBe("acp-sess-1");
        expect(reply.turnId).toBe("turn-42");
      } else {
        expect(reply.acpSessionId).toBeUndefined();
      }

      // Report attachment preserved with id + kind='report' + base64 markdown
      expect(reply.attachments).toBeDefined();
      expect(reply.attachments!.length).toBe(1);
      const att = reply.attachments![0]!;
      expect(att.type).toBe("file");
      expect(att.kind).toBe("report");
      expect(att.id).toBe(body.report_id);
      expect(att.fileName).toBe("q4-architecture-audit.md");
      expect(att.media_type).toBe("text/markdown");
      expect(Buffer.from(att.data, "base64").toString("utf8")).toBe(markdown);

      expect(receivedFrames.length).toBe(1);
      const expectedMessageId = mode === "channel" ? messageId : undefined;
      expect(reply.message_id).toBe(expectedMessageId);
      expect(receivedFrames[0]!.message_id).toBe(expectedMessageId);
      expect((receivedFrames[0] as unknown as ReplyPayload).attachments?.[0]?.id).toBe(
        body.report_id,
      );

      clients.delete(mockWs);
    }
  });

  it("AV6b: fails closed on empty/missing inputs and >1 MB UTF-8 payloads BEFORE base64 encoding or queueing", async () => {
    const replySentCalls: Array<unknown> = [];
    const { callHandler } = makeMcpServer("daemon", {
      requestAcpSessionId: "acp-fail-closed",
      onReplySent: (sid) => replySentCalls.push(sid),
    });

    // Empty / missing required fields
    const invalidCases = [
      { summary: "s", markdown: "# m" },
      { title: "   ", summary: "s", markdown: "# m" },
      { title: "T", summary: "", markdown: "# m" },
      { title: "T", summary: "s", markdown: "   \n  " },
      { title: "T", summary: "s", markdown: "# m", stats: "bad" },
      { title: "T", summary: "s", markdown: "# m", stats: [{ label: "x", value: "" }] },
      { title: "T", summary: "s", markdown: "# m", actions: "bad" },
      { title: "T", summary: "s", markdown: "# m", actions: [{ label: "" }] },
      { title: "T", summary: "s", markdown: "# m", actions: [{ label: "Go", reply_text: "  " }] },
      { title: "T", summary: "s", markdown: "# m", filename: 123 },
      { title: "T", summary: "s", markdown: "# m", message_id: 123 },
    ];
    for (const args of invalidCases) {
      const res = await callHandler({
        method: "tools/call",
        params: { name: "publish_report", arguments: args as Record<string, unknown> },
      });
      expect(res.isError).toBe(true);
      const parsed = JSON.parse(res.content[0]!.text) as { error: string };
      expect(parsed.error).toBe("invalid_report_input");
    }

    // > 1 MB ASCII payload rejected BEFORE Buffer.from base64 encoding
    const bufferFromSpy = spyOn(Buffer, "from");
    cleanups.push(() => bufferFromSpy.mockRestore());

    const oversizedAscii = "x".repeat(kMaxReportMarkdownBytes + 1);
    const asciiRes = await callHandler({
      method: "tools/call",
      params: {
        name: "publish_report",
        arguments: {
          title: "Too Big ASCII",
          summary: "Should fail closed.",
          markdown: oversizedAscii,
        },
      },
    });
    expect(asciiRes.isError).toBe(true);
    const asciiBody = JSON.parse(asciiRes.content[0]!.text) as {
      error: string;
      bytes: number;
      max_bytes: number;
    };
    expect(asciiBody.error).toBe("report_too_large");
    expect(asciiBody.bytes).toBe(kMaxReportMarkdownBytes + 1);
    expect(asciiBody.max_bytes).toBe(kMaxReportMarkdownBytes);
    expect(bufferFromSpy).not.toHaveBeenCalled();

    // Multi-byte UTF-8: < 1M chars, but > 1,048,576 UTF-8 bytes (each '€' is 3 bytes)
    const oversizedUtf8 = "€".repeat(350_000); // 1,050,000 UTF-8 bytes
    expect(oversizedUtf8.length).toBeLessThan(kMaxReportMarkdownBytes);
    const utf8Res = await callHandler({
      method: "tools/call",
      params: {
        name: "publish_report",
        arguments: {
          title: "Too Big UTF-8",
          summary: "Should fail closed on UTF-8 byte count.",
          markdown: oversizedUtf8,
        },
      },
    });
    expect(utf8Res.isError).toBe(true);
    const utf8Body = JSON.parse(utf8Res.content[0]!.text) as { error: string; bytes: number };
    expect(utf8Body.error).toBe("report_too_large");
    expect(utf8Body.bytes).toBe(1_050_000);
    expect(bufferFromSpy).not.toHaveBeenCalled();

    // Nothing queued in ReplyBuffer, onReplySent never called
    expect(replyBuffer.peek().length).toBe(0);
    expect(replySentCalls.length).toBe(0);

    // Exact 1 MB boundary succeeds
    bufferFromSpy.mockRestore();
    const exact1Mb = "a".repeat(kMaxReportMarkdownBytes);
    const okRes = await callHandler({
      method: "tools/call",
      params: {
        name: "publish_report",
        arguments: {
          title: "Exact 1 MB",
          summary: "Boundary check.",
          markdown: exact1Mb,
        },
      },
    });
    expect(okRes.isError).toBeUndefined();
    expect(replyBuffer.peek().length).toBe(1);
    expect(replySentCalls.length).toBe(1);
  });

  it("AV6d: report card stacks actions vertically with Open report first and never uses a Row", () => {
    const withActions = buildPublishReportPayload({
      reportId: "rpt_1_abcd1234",
      title: "T",
      summary: "s",
      actions: [{ label: "Approve" }, { label: "Revise", reply_text: "Please revise" }, { label: "Defer" }],
    });
    expect(withActions).toContain("actions = Column(children=[open_report, picks])");
    expect(withActions).toContain(
      'picks = Embed(widget="widget-choices", data={choices: [{id: "action_0", label: "Approve"}, {id: "action_1", label: "Please revise"}, {id: "action_2", label: "Defer"}]})',
    );
    expect(withActions).not.toContain("Row(");
    expect(withActions).not.toContain('variant="secondary"');

    const noActions = buildPublishReportPayload({ reportId: "rpt_1_abcd1234", title: "T", summary: "s" });
    expect(noActions).toContain("actions = Column(children=[open_report])");
    expect(noActions).not.toContain("Row(");
    expect(noActions).not.toContain("widget-choices");
  });

  it("AV6c: safely escapes quotes, backslashes, newlines, tabs, and triple backticks in DSL literals and sanitizes filenames", () => {
    expect(escapeDslString('A "quoted" \\ path\nLine 2\t```end')).toBe(
      'A \\"quoted\\" \\\\ path\\nLine 2\\t``\\`end',
    );

    const payload = buildPublishReportPayload({
      reportId: "rpt_1_abcd1234",
      title: 'Release "v2.0" \\ Audit\nFinal',
      summary: 'Line 1 "ok" ```fence\nLine 2',
      stats: [{ label: 'Path "C:\\tmp"', value: "100%\nOK" }],
      actions: [{ label: 'Ship "now"', reply_text: 'Confirm\n"ship" \\ yes' }],
    });

    const uiStart = payload.indexOf("```ui\n");
    expect(uiStart).toBeGreaterThan(0);
    // Leading summary neutralizes triple-backtick fences so ```ui always opens cleanly
    const leadIn = payload.slice(0, uiStart);
    expect(leadIn).not.toContain("```");
    expect(leadIn).toContain("\\`\\`\\`fence");
    const uiBody = payload.slice(uiStart + 6, payload.lastIndexOf("\n```"));

    // @title must remain a single line with escaped quotes/newlines/backslashes
    const titleLine = uiBody.split("\n")[0]!;
    expect(titleLine).toBe('@title "Release \\"v2.0\\" \\\\ Audit\\nFinal"');
    // No unescaped triple backticks inside the ui block
    expect(uiBody).not.toContain("```");
    expect(uiBody).toContain('data={label: "Path \\"C:\\\\tmp\\"", value: "100%\\nOK"}');
    expect(uiBody).toContain(
      'picks = Embed(widget="widget-choices", data={choices: [{id: "action_0", label: "Confirm\\n\\"ship\\" \\\\ yes"}]})',
    );
    expect(uiBody).toContain(
      'Button(label="Open report", variant="primary", onTap=openUrl("hitl-report://rpt_1_abcd1234"))',
    );

    // Filename sanitization
    expect(resolveReportFilename("Q4 Audit & Plan")).toBe("q4-audit-plan.md");
    expect(resolveReportFilename("!!!")).toBe("report.md");
    expect(resolveReportFilename("Any", "custom-brief")).toBe("custom-brief.md");
    expect(resolveReportFilename("Any", "custom-brief.MD")).toBe("custom-brief.MD");
    expect(resolveReportFilename("Any", "../../etc/passwd")).toBe("passwd.md");
  });

  it("AV6c: resolveEmptyTurnFallbackText returns null when replyToolCalled=true and !isDelegation across all stop reasons", () => {
    for (const stopReason of ["end_turn", "max_tokens", "cancelled", "tool_use", "refusal"]) {
      expect(
        resolveEmptyTurnFallbackText({
          isDelegation: false,
          permissionDenied: false,
          stopReason,
          replyToolCalled: true,
        }),
      ).toBeNull();
    }

    // Workflow delegations still emit deterministic fallback even if replyToolCalled=true
    expect(
      resolveEmptyTurnFallbackText({
        isDelegation: true,
        permissionDenied: false,
        stopReason: "end_turn",
        replyToolCalled: true,
      }),
    ).toBe("Completed without text output.");
    expect(
      resolveEmptyTurnFallbackText({
        isDelegation: true,
        permissionDenied: false,
        stopReason: "cancelled",
        replyToolCalled: true,
      }),
    ).toBe("Cancelled.");

    // Without replyToolCalled, non-end_turn stop reasons retain existing fallbacks
    expect(
      resolveEmptyTurnFallbackText({
        isDelegation: false,
        permissionDenied: false,
        stopReason: "max_tokens",
        replyToolCalled: false,
      }),
    ).toBe("Stopped.");
    expect(
      resolveEmptyTurnFallbackText({
        isDelegation: false,
        permissionDenied: false,
        stopReason: "cancelled",
        replyToolCalled: false,
      }),
    ).toBe("⏹ cancelled");
  });

  it("AV6d: ACP worker publish_report accumulates card text + attachments onto terminal HostRunEventFrame(kind='completed') with empty turn.chunks and zero 1:1 chat leakage", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-rpt-worker-"));
    const prevChannelHome = process.env.HITL_CHANNEL_HOME;
    process.env.HITL_CHANNEL_HOME = join(dir, "channels");
    cleanups.push(() => {
      if (prevChannelHome !== undefined) {
        process.env.HITL_CHANNEL_HOME = prevChannelHome;
      } else {
        delete process.env.HITL_CHANNEL_HOME;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const interactiveReplies: Array<{ text: string; attachments?: HitlAttachment[] }> = [];
    const capableFrames: Array<{ feature: string; frame: Record<string, unknown> }> = [];

    let capturedWorkerSessionId = "";
    let callWorkerMcp:
      | ((name: string, args: Record<string, unknown>) => Promise<unknown>)
      | null = null;
    const reportMarkdown = "# Squad Diagnostics\n\n- Worker isolated\n- Zero 1:1 leakage\n";

    let turnCount = 0;
    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok",
      instanceId: "inst-worker-report",
      transportFactory: () =>
        createFakeAcpTransport(async (msg, emit) => {
          if (msg.method === "initialize") {
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            capturedWorkerSessionId = "wsess-report-1";
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: capturedWorkerSessionId },
            });
          } else if (msg.method === "session/prompt") {
            turnCount++;
            if (turnCount === 1) {
              // Worker invokes publish_report via MCP and produces ZERO text chunks
              await callWorkerMcp!("publish_report", {
                title: "Squad Diagnostics",
                summary: "Diagnostics finished cleanly.",
                markdown: reportMarkdown,
                stats: [{ label: "Status", value: "Green" }],
                actions: [{ label: "Ship PR" }],
                filename: "squad-diagnostics.md",
              });
              emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            } else {
              // Follow-up turn after terminal completed: publish another report
              await callWorkerMcp!("publish_report", {
                title: "Follow-up Addendum",
                summary: "Addendum ready.",
                markdown: "# Addendum\nDetails.\n",
              });
              emit({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              });
            }
          }
        }),
      broadcastReplyFn: (text, _msgId, _agentId, attachments) => {
        interactiveReplies.push({ text, attachments });
        return "r-unexpected";
      },
      broadcastToCapableFn: (feature, frame) => {
        capableFrames.push({ feature, frame });
        return 1;
      },
    });
    cleanups.push(() => manager.shutdown());

    callWorkerMcp = async (name, args) => {
      const { callHandler } = makeMcpServer("daemon", {
        requestAcpSessionId: capturedWorkerSessionId,
        onWorkerReply: (sid, text, atts) => manager.handleWorkerReplyTool(sid, text, atts),
        onReplySent: (sid) => manager.onReplySent(sid),
      });
      return callHandler({
        method: "tools/call",
        params: { name, arguments: args },
      });
    };

    const mockPeerWs: HitlWebSocket = {
      readyState: 1,
      data: {
        tokenHash: "phone-1",
        deviceKey: "phone-1",
        features: new Set(["peer_orchestration"]),
      },
      send: () => 1,
    };

    const bridgeHandlers = manager.getInboundHandlers();

    // Start worker run (simulating #empire-leads dispatch)
    await bridgeHandlers.onControlFrame!(mockPeerWs, {
      type: "host_run_start",
      event_id: "start-ev-1",
      run_id: "wrun-report-1",
      prompt: "Generate squad diagnostics report",
      cwd: dir,
      dispatch_depth: 1,
      message_hop: 0,
    });

    await waitFor(() =>
      capableFrames.some(
        (c) =>
          c.feature === "peer_orchestration" &&
          c.frame.type === "host_run_event" &&
          c.frame.run_id === "wrun-report-1" &&
          c.frame.kind === "completed",
      ),
    );

    // Zero 1:1 chat leakage (both manager's broadcastReplyFn and global replyBuffer)
    expect(interactiveReplies).toEqual([]);
    expect(replyBuffer.peek()).toEqual([]);

    // No premature interim agent_message for the report before completed
    const workerEvents = capableFrames
      .filter(
        (c) =>
          c.feature === "peer_orchestration" &&
          c.frame.type === "host_run_event" &&
          c.frame.run_id === "wrun-report-1",
      )
      .map((c) => c.frame as unknown as HostRunEventFrame);
    expect(workerEvents.some((e) => e.kind === "agent_message")).toBe(false);

    const completed = workerEvents.find((e) => e.kind === "completed")!;
    expect(completed).toBeDefined();
    expect(completed.pinned).toBe(true);
    expect(completed.output).toBeDefined();
    expect(completed.output!.startsWith("Diagnostics finished cleanly.\n\n```ui\n")).toBe(true);
    expect(completed.output).toContain('@title "Squad Diagnostics"');
    expect(completed.output).toContain(
      'picks = Embed(widget="widget-choices", data={choices: [{id: "action_0", label: "Ship PR"}]})',
    );
    expect(completed.attachments).toBeDefined();
    expect(completed.attachments!.length).toBe(1);
    const att = completed.attachments![0]!;
    expect(att.kind).toBe("report");
    expect(att.fileName).toBe("squad-diagnostics.md");
    expect(att.media_type).toBe("text/markdown");
    expect(completed.output).toContain(`openUrl("hitl-report://${att.id}")`);
    expect(Buffer.from(att.data, "base64").toString("utf8")).toBe(reportMarkdown);

    // Also verify WorkerOutbox retained attachments intact
    const outboxCompleted = manager
      .getWorkerOutbox()
      .peek()
      .find((e) => e.payload.kind === "completed")?.payload;
    expect(outboxCompleted?.attachments).toEqual([att]);

    // Follow-up turn on the same worker session after terminal completed -> emits agent_message with attachments
    await bridgeHandlers.onControlFrame!(mockPeerWs, {
      type: "host_run_message",
      run_id: "wrun-report-1",
      acp_session_id: capturedWorkerSessionId,
      event_id: "msg-ev-2",
      kind: "agent_message",
      text: "Send addendum",
    });

    await waitFor(() =>
      capableFrames.some(
        (c) =>
          c.feature === "peer_orchestration" &&
          c.frame.type === "host_run_event" &&
          c.frame.run_id === "wrun-report-1" &&
          c.frame.kind === "agent_message" &&
          Array.isArray(c.frame.attachments),
      ),
    );
    expect(interactiveReplies).toEqual([]);
    expect(replyBuffer.peek()).toEqual([]);
    const followUp = capableFrames
      .map((c) => c.frame as unknown as HostRunEventFrame)
      .find(
        (f) =>
          f.type === "host_run_event" &&
          f.run_id === "wrun-report-1" &&
          f.kind === "agent_message",
      )!;
    expect(followUp.text).toContain('@title "Follow-up Addendum"');
    expect(followUp.attachments?.length).toBe(1);
    expect(followUp.attachments![0]!.kind).toBe("report");
  });

  it("AV6c (E2E daemon 1:1): publish_report sets replyToolCalled so empty turn with non-end_turn stopReason emits zero fallback reply", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-rpt-1to1-"));
    const prevChannelHome = process.env.HITL_CHANNEL_HOME;
    process.env.HITL_CHANNEL_HOME = join(dir, "channels");
    cleanups.push(() => {
      if (prevChannelHome !== undefined) {
        process.env.HITL_CHANNEL_HOME = prevChannelHome;
      } else {
        delete process.env.HITL_CHANNEL_HOME;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const managerReplies: Array<{ text: string }> = [];
    let sessionId = "";
    let callDaemonMcp:
      | ((name: string, args: Record<string, unknown>) => Promise<unknown>)
      | null = null;

    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok",
      instanceId: "inst-1to1-report",
      transportFactory: () =>
        createFakeAcpTransport(async (msg, emit) => {
          if (msg.method === "initialize") {
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            sessionId = "sess-1to1-rpt";
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId },
            });
          } else if (msg.method === "session/prompt") {
            await callDaemonMcp!("publish_report", {
              title: "1:1 Summary",
              summary: "Done with 1:1 report.",
              markdown: "# Details\nBody text.",
            });
            // End turn with empty chunks AND non-end_turn stopReason ("max_tokens")
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "max_tokens" },
            });
          }
        }),
      broadcastReplyFn: (text) => {
        managerReplies.push({ text });
        return "r-fallback";
      },
    });
    cleanups.push(() => manager.shutdown());

    callDaemonMcp = async (name, args) => {
      const { callHandler } = makeMcpServer("daemon", {
        requestAcpSessionId: sessionId,
        onWorkerReply: (sid, text, atts) => manager.handleWorkerReplyTool(sid, text, atts),
        onReplySent: (sid) => manager.onReplySent(sid),
      });
      return callHandler({
        method: "tools/call",
        params: { name, arguments: args },
      });
    };

    const handlers = manager.getInboundHandlers();
    await handlers.onInbound({ text: "write a report", meta: {} });
    await waitFor(() => !manager.getStateSnapshot().turnBusy);

    // Exactly ONE reply (the report card in ReplyBuffer), ZERO "Stopped." fallback from manager
    expect(replyBuffer.peek().length).toBe(1);
    const nonBannerReplies = managerReplies.filter(
      (r) => !r.text.startsWith("▶ Auto-created"),
    );
    expect(nonBannerReplies).toEqual([]);
  });

  it("AV6d (worker card + follow-up text): preserves both report card and follow-up text chunks plus attachments on completed", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-rpt-worker-mix-"));
    const prevChannelHome = process.env.HITL_CHANNEL_HOME;
    process.env.HITL_CHANNEL_HOME = join(dir, "channels");
    cleanups.push(() => {
      if (prevChannelHome !== undefined) {
        process.env.HITL_CHANNEL_HOME = prevChannelHome;
      } else {
        delete process.env.HITL_CHANNEL_HOME;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const capableFrames: Array<{ feature: string; frame: Record<string, unknown> }> = [];
    let workerSid = "";
    let callWorkerMcp:
      | ((name: string, args: Record<string, unknown>) => Promise<unknown>)
      | null = null;

    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok",
      instanceId: "inst-worker-mix",
      transportFactory: () =>
        createFakeAcpTransport(async (msg, emit) => {
          if (msg.method === "initialize") {
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            workerSid = "wsess-mix-1";
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: workerSid },
            });
          } else if (msg.method === "session/prompt") {
            await callWorkerMcp!("publish_report", {
              title: "Mixed Report",
              summary: "Report summary.",
              markdown: "# Full Body",
            });
            emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: workerSid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Brief follow-up note." },
                },
              },
            });
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        }),
      broadcastToCapableFn: (feature, frame) => {
        capableFrames.push({ feature, frame });
        return 1;
      },
    });
    cleanups.push(() => manager.shutdown());

    callWorkerMcp = async (name, args) => {
      const { callHandler } = makeMcpServer("daemon", {
        requestAcpSessionId: workerSid,
        onWorkerReply: (sid, text, atts) => manager.handleWorkerReplyTool(sid, text, atts),
        onReplySent: (sid) => manager.onReplySent(sid),
      });
      return callHandler({
        method: "tools/call",
        params: { name, arguments: args },
      });
    };

    const mockPeerWs: HitlWebSocket = {
      readyState: 1,
      data: {
        tokenHash: "phone-1",
        deviceKey: "phone-1",
        features: new Set(["peer_orchestration"]),
      },
      send: () => 1,
    };

    await manager.getInboundHandlers().onControlFrame!(mockPeerWs, {
      type: "host_run_start",
      event_id: "start-mix",
      run_id: "wrun-mix",
      prompt: "Run mixed report",
      cwd: dir,
      dispatch_depth: 1,
      message_hop: 0,
    });

    await waitFor(() =>
      capableFrames.some(
        (c) =>
          c.feature === "peer_orchestration" &&
          c.frame.type === "host_run_event" &&
          c.frame.run_id === "wrun-mix" &&
          c.frame.kind === "completed",
      ),
    );

    const completed = capableFrames
      .map((c) => c.frame as unknown as HostRunEventFrame)
      .find((f) => f.run_id === "wrun-mix" && f.kind === "completed")!;
    expect(completed.output).toContain('@title "Mixed Report"');
    expect(completed.output).toContain("Brief follow-up note.");
    expect(completed.attachments?.length).toBe(1);
    expect(completed.attachments![0]!.kind).toBe("report");
    expect(replyBuffer.peek()).toEqual([]);
  });

  it("AV6d (cancel safety): flushes accumulated report card + attachment before emitting cancelled terminal frame", async () => {
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-rpt-worker-cancel-"));
    const prevChannelHome = process.env.HITL_CHANNEL_HOME;
    process.env.HITL_CHANNEL_HOME = join(dir, "channels");
    cleanups.push(() => {
      if (prevChannelHome !== undefined) {
        process.env.HITL_CHANNEL_HOME = prevChannelHome;
      } else {
        delete process.env.HITL_CHANNEL_HOME;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const capableFrames: Array<{ feature: string; frame: Record<string, unknown> }> = [];
    let workerSid = "";
    let callWorkerMcp:
      | ((name: string, args: Record<string, unknown>) => Promise<unknown>)
      | null = null;

    const manager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:0/mcp",
      mcpToken: "tok",
      instanceId: "inst-worker-cancel",
      transportFactory: () =>
        createFakeAcpTransport(async (msg, emit) => {
          if (msg.method === "initialize") {
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            });
          } else if (msg.method === "session/new") {
            workerSid = "wsess-cancel-1";
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: workerSid },
            });
          } else if (msg.method === "session/prompt") {
            await callWorkerMcp!("publish_report", {
              title: "Partial Audit",
              summary: "Published before cancellation.",
              markdown: "# Partial Audit\nCaptured safely.",
            });
            emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "cancelled" },
            });
          }
        }),
      broadcastToCapableFn: (feature, frame) => {
        capableFrames.push({ feature, frame });
        return 1;
      },
    });
    cleanups.push(() => manager.shutdown());

    callWorkerMcp = async (name, args) => {
      const { callHandler } = makeMcpServer("daemon", {
        requestAcpSessionId: workerSid,
        onWorkerReply: (sid, text, atts) => manager.handleWorkerReplyTool(sid, text, atts),
        onReplySent: (sid) => manager.onReplySent(sid),
      });
      return callHandler({
        method: "tools/call",
        params: { name, arguments: args },
      });
    };

    const mockPeerWs: HitlWebSocket = {
      readyState: 1,
      data: {
        tokenHash: "phone-1",
        deviceKey: "phone-1",
        features: new Set(["peer_orchestration"]),
      },
      send: () => 1,
    };

    await manager.getInboundHandlers().onControlFrame!(mockPeerWs, {
      type: "host_run_start",
      event_id: "start-cancel",
      run_id: "wrun-cancel",
      prompt: "Run cancellable report",
      cwd: dir,
      dispatch_depth: 1,
      message_hop: 0,
    });

    await waitFor(() =>
      capableFrames.some(
        (c) =>
          c.feature === "peer_orchestration" &&
          c.frame.type === "host_run_event" &&
          c.frame.run_id === "wrun-cancel" &&
          c.frame.kind === "cancelled",
      ),
    );

    const events = capableFrames
      .map((c) => c.frame as unknown as HostRunEventFrame)
      .filter((f) => f.type === "host_run_event" && f.run_id === "wrun-cancel");
    const msgIdx = events.findIndex((e) => e.kind === "agent_message");
    const cancelIdx = events.findIndex((e) => e.kind === "cancelled");
    expect(msgIdx).toBeGreaterThanOrEqual(0);
    expect(cancelIdx).toBeGreaterThan(msgIdx);
    expect(events[msgIdx]!.text).toContain('@title "Partial Audit"');
    expect(events[msgIdx]!.attachments?.length).toBe(1);
    expect(events[msgIdx]!.attachments![0]!.kind).toBe("report");
    expect(replyBuffer.peek()).toEqual([]);
  });
});
