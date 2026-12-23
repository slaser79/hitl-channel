import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { mcp } from "../server.js";
import { getHitlToolDefinitions, registerHitlTools } from "../mcp_tools.js";
import {
  DAEMON_INSTRUCTIONS,
  MCP_INSTRUCTIONS,
  PHONE_PRESENTATION_AND_VOICE_ORDERS,
  STANDING_ORDERS,
} from "../mcp_instructions.js";

const snapshotPath = join(
  import.meta.dir,
  "fixtures",
  "channel_mode_snapshot.json",
);
const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
  tools: Array<{ name: string; description: string; inputSchema: unknown }>;
  instructions: string;
  standingOrders: string;
};

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function verifyChannelBoot(entryRelPath: string): Promise<void> {
  const dir = mkdtempSync(join(process.env.HOME!, "hitl-parity-"));
  const port = await getFreePort();
  const identityFile = join(dir, "identity.json");
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.BUN_ENV;
  env.NODE_ENV = "production";
  env.HITL_CHANNEL_PORT = String(port);
  env.HITL_CHANNEL_IDENTITY_FILE = identityFile;

  const child = spawn(process.execPath, ["run", entryRelPath], {
    cwd: join(import.meta.dir, "..", ".."),
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    const deadline = Date.now() + 8000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.status === 200) {
          const json = (await res.json()) as { status?: string };
          if (json.status === "ok") {
            healthy = true;
            break;
          }
        }
      } catch {
        // waiting for bind
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(healthy).toBe(true);

    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(-1);
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    expect(exitCode).toBe(0);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const PEER_TOOL_NAMES = [
  "list_phone_agents",
  "run_phone_agent",
  "dispatch_phone_agent",
  "message_phone_agent",
  "get_phone_run",
];

describe("AV1 & AV7 — Channel mode snapshot parity and daemon tool/instruction contract", () => {
  it("AV1: channel mode tools/list output is byte-identical to snapshot (including publish_report) plus 5 O(1) peer tools", async () => {
    const handler = (mcp as any)._requestHandlers.get("tools/list");
    expect(handler).toBeDefined();
    const res = await handler({ method: "tools/list", params: {} });
    expect(res.tools.length).toBe(snapshot.tools.length + PEER_TOOL_NAMES.length);
    expect(JSON.stringify(res.tools.slice(0, snapshot.tools.length))).toBe(
      JSON.stringify(snapshot.tools),
    );
    expect(
      (res.tools as Array<{ name: string }>)
        .slice(snapshot.tools.length)
        .map((t) => t.name),
    ).toEqual(PEER_TOOL_NAMES);
  });

  it("AV1: channel mode MCP_INSTRUCTIONS and STANDING_ORDERS are byte-identical to snapshot", () => {
    expect(MCP_INSTRUCTIONS).toBe(snapshot.instructions);
    expect(STANDING_ORDERS).toBe(snapshot.standingOrders);
  });

  it("AV7: daemon mode registers snapshot tools (including publish_report) + 5 typed peer tools with matching descriptions except reply_to_hitl daemon suffix", async () => {
    const daemonMcp = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(daemonMcp, { mode: "daemon" });
    const handler = (daemonMcp as any)._requestHandlers.get("tools/list");
    const res = await handler({ method: "tools/list", params: {} });
    const daemonTools = res.tools as typeof snapshot.tools;

    expect(daemonTools.map((t) => t.name)).toEqual([
      "reply_to_hitl",
      "list_devices",
      "present_choices_to_hitl",
      "list_phone_tools",
      "call_phone_tool",
      "push_file",
      "pull_file",
      "present_questions_to_hitl",
      "publish_report",
      ...PEER_TOOL_NAMES,
    ]);
    expect(daemonTools.length).toBe(snapshot.tools.length + PEER_TOOL_NAMES.length);

    for (let i = 0; i < snapshot.tools.length; i++) {
      const ch = snapshot.tools[i]!;
      const dm = daemonTools[i]!;
      expect(dm.name).toBe(ch.name);
      expect(dm.inputSchema).toEqual(ch.inputSchema);
      if (dm.name === "reply_to_hitl") {
        expect(dm.description.startsWith(ch.description)).toBe(true);
        expect(dm.description).not.toBe(ch.description);
        expect(dm.description).toContain("message_id is ignored");
      } else {
        expect(dm.description).toBe(ch.description);
      }
    }

    expect(
      (getHitlToolDefinitions("channel") as unknown[]).slice(0, snapshot.tools.length),
    ).toEqual(snapshot.tools);
  });

  it("AV7: DAEMON_INSTRUCTIONS omits inbound message_id reply instruction and Claude Code version requirement", () => {
    expect(DAEMON_INSTRUCTIONS).not.toContain("with the inbound `message_id`");
    expect(DAEMON_INSTRUCTIONS).not.toContain("Claude Code");
    expect(DAEMON_INSTRUCTIONS).not.toContain("v2.1.80");
    expect(DAEMON_INSTRUCTIONS).not.toContain("--dangerously-load-development-channels");
    expect(DAEMON_INSTRUCTIONS).toContain("call_phone_tool");
    expect(DAEMON_INSTRUCTIONS).toContain("automatically");
    expect(DAEMON_INSTRUCTIONS).toContain("<workflow_delegation");
  });

  it("AV1: bun src/server.ts and cli.ts with no subcommand both start channel mode", async () => {
    await verifyChannelBoot("src/server.ts");
    await verifyChannelBoot("src/cli.ts");
  });
});

const E1_PRESENTATION_SENTENCE =
  "The user reads your reply on their phone: when an answer has shape " +
  "(options to pick, a place, a plan, steps, numbers or a result), show it " +
  "as one native card with a ```ui block — " +
  "call_phone_tool(\"load_skill\", {\"name\": \"composable-ui\"}) gives the syntax — " +
  "and keep conversation and short answers in plain words.";

describe("Issue #61 — GenUI E1 presentation sentence in reply_to_hitl description", () => {
  it("AV1: channel mode tools/list reply_to_hitl description includes the E1 presentation sentence", async () => {
    const handler = (mcp as any)._requestHandlers.get("tools/list");
    expect(handler).toBeDefined();
    const res = await handler({ method: "tools/list", params: {} });
    const tools = res.tools as Array<{ name: string; description: string }>;
    const replyTool = tools.find((t) => t.name === "reply_to_hitl");
    expect(replyTool).toBeDefined();
    expect(replyTool!.description).toContain(E1_PRESENTATION_SENTENCE);
    expect(replyTool!.description).toContain(
      `mime types = filename chip). ${E1_PRESENTATION_SENTENCE}`,
    );
  });

  it("AV2: daemon mode registerHitlTools reply_to_hitl description includes the E1 presentation sentence", async () => {
    const daemonMcp = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(daemonMcp, { mode: "daemon" });
    const handler = (daemonMcp as any)._requestHandlers.get("tools/list");
    expect(handler).toBeDefined();
    const res = await handler({ method: "tools/list", params: {} });
    const tools = res.tools as Array<{ name: string; description: string }>;
    const replyTool = tools.find((t) => t.name === "reply_to_hitl");
    expect(replyTool).toBeDefined();
    expect(replyTool!.description).toContain(E1_PRESENTATION_SENTENCE);
    expect(replyTool!.description).toContain("message_id is ignored");
  });

  it("SPEC-HITL-APP-10841 AV11: both DAEMON_INSTRUCTIONS and MCP_INSTRUCTIONS share PHONE_PRESENTATION_AND_VOICE_ORDERS within budget", () => {
    expect(DAEMON_INSTRUCTIONS).toContain(PHONE_PRESENTATION_AND_VOICE_ORDERS);
    expect(MCP_INSTRUCTIONS).toContain(PHONE_PRESENTATION_AND_VOICE_ORDERS);
    expect(Math.ceil(PHONE_PRESENTATION_AND_VOICE_ORDERS.length / 4)).toBeLessThanOrEqual(280);
  });

  it("SPEC-HITL-APP-10841 AV14: publish_report exposes self-documenting schema in both daemon and channel catalogs", async () => {
    const channelHandler = (mcp as any)._requestHandlers.get("tools/list");
    const channelRes = await channelHandler({ method: "tools/list", params: {} });
    const channelTool = (channelRes.tools as Array<any>).find(
      (t) => t.name === "publish_report",
    );

    const daemonMcp = new Server(
      { name: "hitl-channel", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerHitlTools(daemonMcp, { mode: "daemon" });
    const daemonHandler = (daemonMcp as any)._requestHandlers.get("tools/list");
    const daemonRes = await daemonHandler({ method: "tools/list", params: {} });
    const daemonTool = (daemonRes.tools as Array<any>).find(
      (t) => t.name === "publish_report",
    );

    expect(channelTool).toBeDefined();
    expect(daemonTool).toBeDefined();
    expect(daemonTool).toEqual(channelTool);

    expect(channelTool.description).toContain("1 MB");
    const props = channelTool.inputSchema.properties;
    expect(channelTool.inputSchema.required).toEqual([
      "title",
      "summary",
      "markdown",
    ]);
    expect(props.title.description.length).toBeGreaterThan(10);
    expect(props.summary.description.length).toBeGreaterThan(10);
    expect(props.markdown.description).toContain("1 MB");
    expect(props.markdown.description).toContain("1,048,576");
    expect(props.stats.description.length).toBeGreaterThan(10);
    expect(props.stats.items.properties.label.description.length).toBeGreaterThan(5);
    expect(props.stats.items.properties.value.description.length).toBeGreaterThan(5);
    expect(props.actions.description.length).toBeGreaterThan(10);
    expect(props.actions.items.properties.label.description.length).toBeGreaterThan(5);
    expect(props.actions.items.properties.reply_text.description.length).toBeGreaterThan(5);
    expect(props.filename.description.length).toBeGreaterThan(10);
  });
});
