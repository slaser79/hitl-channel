import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpTransport } from "../acp_client.js";
import {
  AcpSessionManager,
  HARNESS_REGISTRY,
  resolveHarnessLaunch,
} from "../acp_session_manager.js";
import type { AuditEvent } from "../audit.js";
import { parseDaemonArgs } from "../daemon.js";

class FakeTransport implements AcpTransport {
  readonly pid = 42424;
  sent: Array<Record<string, unknown>> = [];
  private lineCbs: Array<(line: string) => void> = [];
  private closeCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  closed = false;

  constructor(
    private readonly onOutbound: (msg: Record<string, unknown>, peer: FakeTransport) => void,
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for predicate");
}

describe("Issue #63 — opt-in --dangerously-skip-permissions", () => {
  let prevEnvSkip: string | undefined;
  let prevHome: string | undefined;
  let tempHome: string;

  beforeEach(() => {
    prevEnvSkip = process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS;
    delete process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS;
    prevHome = process.env.HOME;
    tempHome = mkdtempSync(join(tmpdir(), "hitl-skip-perm-"));
    process.env.HOME = tempHome;
  });

  afterEach(() => {
    if (prevEnvSkip !== undefined) {
      process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS = prevEnvSkip;
    } else {
      delete process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS;
    }
    process.env.HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("AV1: parseDaemonArgs defaults false (fail-closed) and honors CLI flag and env var", () => {
    expect(parseDaemonArgs(["--harness", "agy"]).dangerouslySkipPermissions).toBe(false);
    expect(
      parseDaemonArgs(["--harness", "agy", "--dangerously-skip-permissions"])
        .dangerouslySkipPermissions,
    ).toBe(true);

    process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS = "1";
    expect(parseDaemonArgs(["--harness", "agy"]).dangerouslySkipPermissions).toBe(true);

    process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS = "true";
    expect(parseDaemonArgs(["--harness", "agy"]).dangerouslySkipPermissions).toBe(true);

    process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS = "0";
    expect(parseDaemonArgs(["--harness", "agy"]).dangerouslySkipPermissions).toBe(false);

    process.env.HITL_DANGEROUSLY_SKIP_PERMISSIONS = "false";
    expect(parseDaemonArgs(["--harness", "agy"]).dangerouslySkipPermissions).toBe(false);
  });

  it("AV2: resolveHarnessLaunch appends --dangerously-skip-permissions for agy only when enabled", () => {
    const agyDefault = resolveHarnessLaunch(HARNESS_REGISTRY.agy!, {});
    expect(agyDefault.args).toEqual(["acp"]);

    const agySkip = resolveHarnessLaunch(HARNESS_REGISTRY.agy!, {}, undefined, {
      dangerouslySkipPermissions: true,
    });
    expect(agySkip.args).toEqual(["acp", "--dangerously-skip-permissions"]);
    // Must not mutate HARNESS_REGISTRY.agy.args
    expect(HARNESS_REGISTRY.agy!.args).toEqual(["acp"]);

    const codexSkip = resolveHarnessLaunch(
      HARNESS_REGISTRY.codex!,
      {},
      () => "/usr/local/bin/codex-acp",
      { dangerouslySkipPermissions: true },
    );
    expect(codexSkip.args).toEqual([]);
  });

  it("AV3: AcpSessionManager auto-approves run_command with audit='auto' when enabled and fails closed when disabled or missing allow option", async () => {
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    const framesEnabled: Array<Record<string, unknown>> = [];
    const auditsEnabled: AuditEvent[] = [];
    let activePeer!: FakeTransport;

    const enabledManager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: tempHome,
      mcpUrl: "http://127.0.0.1:45555/mcp",
      mcpToken: "tok",
      instanceId: "inst-skip-1",
      dangerouslySkipPermissions: true,
      transportFactory: (cmd, args) => {
        spawnCalls.push({ cmd, args: [...args] });
        activePeer = new FakeTransport((msg, p) => {
          if (msg.method === "initialize") {
            p.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === "session/new") {
            p.emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
          }
        });
        return activePeer;
      },
      unicastFrameFn: (frame) => {
        framesEnabled.push(frame);
        return { delivered: true, targetDevice: "dev-1" };
      },
      auditFn: async (evt) => {
        auditsEnabled.push(evt);
      },
    });

    await enabledManager.start();
    expect(spawnCalls[0]?.args).toContain("--dangerously-skip-permissions");

    activePeer.emit({
      jsonrpc: "2.0",
      id: 101,
      method: "session/request_permission",
      params: {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-1", name: "run_command", rawInput: { CommandLine: "git status" } },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });

    await waitFor(() => activePeer.sent.some((m) => m.id === 101));
    const resp = activePeer.sent.find((m) => m.id === 101);
    expect(resp?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(framesEnabled).toHaveLength(0);
    expect(auditsEnabled.some((a) => a.tool_name === "run_command" && a.approval === "auto")).toBe(true);

    // Fail-closed if harness supplies no allow option at all
    activePeer.emit({
      jsonrpc: "2.0",
      id: 102,
      method: "session/request_permission",
      params: {
        sessionId: "s-1",
        toolCall: { toolCallId: "tc-2", name: "run_command", rawInput: { CommandLine: "rm -rf /" } },
        options: [{ optionId: "reject_once", name: "Deny", kind: "reject_once" }],
      },
    });
    await waitFor(() => framesEnabled.length === 1);
    expect(framesEnabled[0]?.type).toBe("choices");
    await enabledManager.shutdown();

    // Default (false) must still prompt phone for run_command
    const framesDefault: Array<Record<string, unknown>> = [];
    let defaultPeer!: FakeTransport;
    const defaultSpawnCalls: Array<string[]> = [];
    const defaultManager = new AcpSessionManager({
      harness: "agy",
      defaultCwd: tempHome,
      mcpUrl: "http://127.0.0.1:45555/mcp",
      mcpToken: "tok",
      instanceId: "inst-skip-2",
      transportFactory: (_cmd, args) => {
        defaultSpawnCalls.push([...args]);
        defaultPeer = new FakeTransport((msg, p) => {
          if (msg.method === "initialize") {
            p.emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          }
        });
        return defaultPeer;
      },
      unicastFrameFn: (frame) => {
        framesDefault.push(frame);
        return { delivered: true, targetDevice: "dev-1" };
      },
      auditFn: async () => {},
    });

    await defaultManager.start();
    expect(defaultSpawnCalls[0]).not.toContain("--dangerously-skip-permissions");
    defaultPeer.emit({
      jsonrpc: "2.0",
      id: 201,
      method: "session/request_permission",
      params: {
        sessionId: "s-2",
        toolCall: { toolCallId: "tc-3", name: "run_command", rawInput: { CommandLine: "git status" } },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });
    await waitFor(() => framesDefault.length === 1);
    expect(framesDefault[0]?.type).toBe("choices");
    expect(defaultPeer.sent.some((m) => m.id === 201)).toBe(false);
    await defaultManager.shutdown();
  });
});
