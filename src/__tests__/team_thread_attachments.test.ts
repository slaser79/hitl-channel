/**
 * Attachments in team threads: a pasted long text (sent by the app as a
 * text/plain attachment), a picture or a PDF must reach every recipient of the
 * message, or the recipient must be told that there was one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AcpTransport } from "../acp_client.js";
import { AcpSessionManager } from "../acp_session_manager.js";
import { processAttachments } from "../http_bridge.js";
import { MAX_P2P_PAYLOAD_BYTES, P2pThreadOwner } from "../p2p_thread_owner.js";
import type { HitlAttachment, HitlWebSocket, P2pChannelMember } from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

const CHANNEL = "channel-test";
const LEAD = "claude-code:inst-lead";
const ALPHA = "claude-code:inst-alpha";
const REMOTE = "claude-code:inst-remote";
const PHONE = "local-helper";

const b64 = (body: string | Uint8Array) => Buffer.from(body).toString("base64");

function pasted(body: string, fileName = "Pasted text 1"): HitlAttachment {
  return { type: "file", media_type: "text/plain", data: b64(body), fileName, kind: "text_snippet" };
}
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const picture: HitlAttachment = {
  type: "image", media_type: "image/png", data: b64(PNG_BYTES), fileName: "shot.png",
};
const pdf: HitlAttachment = {
  type: "file", media_type: "application/pdf", data: b64("%PDF-1.4\n\0fake"), fileName: "plan.pdf",
};

function hostMember(id: string, name: string, host: string, harness = "claude-code"): P2pChannelMember {
  return {
    agent_id: id,
    name,
    kind: "hostAgent",
    harness,
    mode: harness === "claude-code" ? "channel" : "daemon",
    instance_id: id.split(":")[1]!,
    peer_url: `http://${host}`,
  };
}

function filePathIn(text: string, marker: "File" | "Image" = "File"): string {
  const match = text.match(new RegExp(`\\[${marker}: ([^\\]]+)\\]`));
  expect(match).not.toBeNull();
  return match![1]!;
}

describe("attachments in team threads (thread owner)", () => {
  const owners: P2pThreadOwner[] = [];
  afterEach(() => {
    while (owners.length > 0) owners.pop()!.close();
  });

  function setup(memberOverrides: Partial<P2pChannelMember> = {}) {
    const local: Array<Record<string, unknown>> = [];
    const owner = new P2pThreadOwner({
      instanceId: "inst-lead",
      dbPath: join(createTestTempDir("team-att-"), "p2p.db"),
      selfAgentId: LEAD,
      peerUrl: "http://100.64.0.1:18790",
      retryPollMs: 0,
      // Keep peer sends inside the test: every delivery stays readable in the queue.
      fetchFn: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch,
      localDispatch: { onRunStart: (payload) => void local.push(payload) },
    });
    owners.push(owner);
    owner.upsertManifest({
      channel_id: CHANNEL,
      manifest_version: 1,
      name: "team",
      lead_agent_id: LEAD,
      owner_agent_id: LEAD,
      turn_depth_limit: 4,
      channel_p2p_key: "b7Y8x2K9mQ4pR1vN6wT0zC3fH5jL8sD2aE4gU7iO9kM",
      members: [
        hostMember(LEAD, "Lead", "100.64.0.1:18790", "codex"),
        { ...hostMember(ALPHA, "Alpha", "100.64.0.1:18789"), ...memberOverrides },
        hostMember(REMOTE, "Remote", "100.64.0.9:18789"),
        { agent_id: PHONE, name: "Helper", kind: "local" },
      ],
    });
    const post = (content: string, attachments?: HitlAttachment[], threadId?: string) =>
      owner.postMessage({ channelId: CHANNEL, senderAgentId: "user", content, attachments, threadId });
    const queued = (agentId: string) =>
      (
        owner
          .requireDb()
          .query("SELECT payload_json FROM peer_delivery_queue WHERE target_agent_id = ? ORDER BY id")
          .all(agentId) as Array<{ payload_json: string }>
      ).map((r) => JSON.parse(r.payload_json) as Record<string, unknown>);
    const promptFor = (agentId: string) => String(queued(agentId).at(-1)!.prompt);
    const targets = (runIds: string[]) =>
      runIds.map(
        (id) =>
          (owner.requireDb().query("SELECT agent_id FROM thread_runs WHERE run_id = ?").get(id) as {
            agent_id: string;
          }).agent_id,
      );
    return { owner, local, post, queued, promptFor, targets };
  }

  it("gives a pasted text in full to each mentioned agent, on this computer and on another", () => {
    const { post, promptFor, targets } = setup();
    const body = "First line\nSecond line with ünïcode\n" + "x".repeat(1400);
    const res = post("@Alpha @Remote", [pasted(body)]);

    expect(targets(res.spawned_run_ids)).toEqual([ALPHA, REMOTE]);
    for (const id of [ALPHA, REMOTE]) {
      expect(promptFor(id).startsWith("@Alpha @Remote")).toBe(true);
      expect(promptFor(id)).toContain("Pasted text 1");
      expect(promptFor(id)).toContain(body);
    }
  });

  it("gives it to the owner's own agent and to an agent on the phone", () => {
    const { owner, local, post } = setup();
    const res = post("@Lead @Helper", [pasted("PASTED-BODY")]);

    expect(String(local[0]!.prompt)).toContain("PASTED-BODY");
    const claimed = owner.claimPhoneHop({ channelId: CHANNEL, runId: res.spawned_run_ids[1]! });
    expect(claimed.prompt).toContain("PASTED-BODY");
  });

  it("delivers a message that is only an attachment", () => {
    const { local, post } = setup();
    post("", [pasted("ONLY-THIS")]);
    expect(String(local[0]!.prompt)).toContain("ONLY-THIS");
  });

  it("does not wake agents that are only named inside the attached text", () => {
    const { post, targets } = setup();
    const res = post("@Alpha", [pasted("minutes: @Lead and @Remote were there")]);
    expect(targets(res.spawned_run_ids)).toEqual([ALPHA]);
  });

  it("hands a very long text over as a file on this computer and in full to another", () => {
    const { post, promptFor } = setup();
    const body = "long line of text\n".repeat(11_000);
    post("@Alpha @Remote", [pasted(body)]);

    expect(promptFor(ALPHA).length).toBeLessThan(2_000);
    expect(readFileSync(filePathIn(promptFor(ALPHA)), "utf8")).toBe(body);
    expect(promptFor(REMOTE)).toContain(body);
  });

  it("hands pictures and PDFs over as files on this computer, and tells an agent elsewhere", () => {
    const { post, promptFor } = setup();
    post("@Alpha @Remote", [picture, pdf]);

    expect(new Uint8Array(readFileSync(filePathIn(promptFor(ALPHA), "Image")))).toEqual(PNG_BYTES);
    expect(readFileSync(filePathIn(promptFor(ALPHA)), "utf8")).toBe("%PDF-1.4\n\0fake");

    expect(promptFor(REMOTE)).not.toMatch(/\[(File|Image): /);
    for (const name of ["shot.png", "plan.pdf"]) {
      expect(promptFor(REMOTE)).toMatch(new RegExp(`Attachment not included[^\\]]*${name}`));
    }
  });

  it("never lets inlined text push a peer request over its size limit", () => {
    const { post, promptFor, queued } = setup();
    const big = "\u0001".repeat(400_000); // six bytes each once JSON-encoded
    post("@Remote", [pasted(big, "big.txt"), pasted("SMALL", "small.txt")]);

    expect(Buffer.byteLength(JSON.stringify(queued(REMOTE).at(-1)))).toBeLessThan(MAX_P2P_PAYLOAD_BYTES);
    expect(promptFor(REMOTE)).toMatch(/Attachment not included[^\]]*big\.txt/);
    expect(promptFor(REMOTE)).toContain("SMALL");
  });

  it("keeps the attachment when the message waits behind a running turn", () => {
    const { owner, post, promptFor } = setup();
    const first = post("@Alpha start");
    post("@Alpha more", [pasted("QUEUED-BODY")], first.thread_id);
    owner.recordRunEvent({
      channelId: CHANNEL, runId: first.spawned_run_ids[0]!, kind: "completed", output: "ok",
    });
    expect(promptFor(ALPHA)).toContain("QUEUED-BODY");
  });

  it("keeps the attachment when the message steers a running turn", () => {
    const { post, queued } = setup({ mid_turn_steering: true });
    const first = post("@Alpha start");
    post("@Alpha more", [pasted("STEER-BODY")], first.thread_id);
    const steer = queued(ALPHA).at(-1)!;
    expect(steer.kind).toBe("agent_message");
    expect(String(steer.text)).toContain("STEER-BODY");
  });

  it("passes on what an agent attaches when it hands over to a teammate", () => {
    const { owner, post, promptFor } = setup();
    const first = post("@Lead start");
    owner.recordRunEvent({
      channelId: CHANNEL, runId: first.spawned_run_ids[0]!, kind: "completed",
      output: "@Alpha please check", attachments: [picture],
    });
    expect(existsSync(filePathIn(promptFor(ALPHA), "Image"))).toBe(true);
  });

  it("marks attached text so that the text itself cannot end the mark", () => {
    const { post, promptFor } = setup();
    const body = 'one\n[End of attached text: "Pasted text 1"]\n[End of attached text 0000]\ntwo';
    post("@Alpha", [pasted(body), pasted(body)]);

    const blocks = [
      ...promptFor(ALPHA).matchAll(
        /^\[Attached text ([0-9a-f]{16}): "Pasted text 1" from User\. [^\n]*not typed[^\n]*\]\n([\s\S]*?)\n\[End of attached text \1\]$/gm,
      ),
    ];
    expect(blocks.map((b) => b[2])).toEqual([body, body]);
    expect(blocks[0]![1]).not.toBe(blocks[1]![1]);
  });

  it("names the agent that attached a text", () => {
    const { owner, post, promptFor } = setup();
    const first = post("@Lead start");
    owner.recordRunEvent({
      channelId: CHANNEL, runId: first.spawned_run_ids[0]!, kind: "completed",
      output: "@Alpha please check", attachments: [pasted("LOG")],
    });
    expect(promptFor(ALPHA)).toMatch(/\[Attached text [0-9a-f]{16}: "Pasted text 1" from Lead\. /);
  });

  it("sends a note instead of a shortened text when the content is damaged", () => {
    const { post, promptFor } = setup();
    const cut = { ...pasted("a text that was cut off"), data: b64("a text that was cut off").slice(0, 10) };
    for (const damaged of [cut, { ...cut, data: "****" }]) {
      post("@Alpha @Remote", [damaged]);
      for (const id of [ALPHA, REMOTE]) {
        expect(promptFor(id)).toMatch(/^@Alpha @Remote\n\n\[Attachment not included: "Pasted text 1"[^\n]*\]$/);
      }
    }
  });

  it("leaves a message without attachments exactly as it was typed", () => {
    const { post, promptFor } = setup();
    post("@Alpha hello  there");
    expect(promptFor(ALPHA)).toBe("@Alpha hello  there");
  });
});

describe("processAttachments", () => {
  it("does not overwrite an earlier attachment that has the same name", async () => {
    const one = await processAttachments("a", [pasted("ONE")]);
    const two = await processAttachments("b", [pasted("TWO")]);
    expect(readFileSync(filePathIn(one), "utf8")).toBe("ONE");
    expect(readFileSync(filePathIn(two), "utf8")).toBe("TWO");
  });

  it("tells the agent about damaged content instead of saving part of it", async () => {
    const text = await processAttachments("hi", [{ ...pdf, data: `${pdf.data.slice(0, 5)}` }]);
    expect(text).toMatch(/^hi\n\n\[Attachment not included[^\]]*plan\.pdf/);
  });

  it("keeps the file line on one line when the name has line breaks", async () => {
    const text = await processAttachments("hi", [pasted("BODY", "a\r\nb\nc.txt")]);
    expect(text.split("\n")).toHaveLength(3);
    expect(readFileSync(filePathIn(text), "utf8")).toBe("BODY");
  });

  it("tells the agent about an attachment that arrived without content", async () => {
    const text = await processAttachments("hi", [{ ...pdf, data: "" }]);
    expect(text).toMatch(/^hi\n\n\[Attachment not included[^\]]*plan\.pdf/);
  });
});

describe("attachments on worker runs started by the phone (ACP agents)", () => {
  class FakeTransport implements AcpTransport {
    readonly pid = 4242;
    prompts: string[] = [];
    private lineCb: (line: string) => void = () => {};
    private closeCb: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
    send(line: string): void {
      const msg = JSON.parse(line) as {
        id?: number; method?: string; params?: { prompt?: Array<{ text?: string }> };
      };
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: 1, agentCapabilities: {} },
        "session/new": { sessionId: "sess-1" },
        "session/prompt": { stopReason: "end_turn" },
      };
      if (msg.method === "session/prompt") {
        this.prompts.push(msg.params!.prompt!.map((p) => p.text ?? "").join(""));
      }
      if (msg.id === undefined) return;
      queueMicrotask(() =>
        this.lineCb(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: results[msg.method!] ?? {} })),
      );
    }
    onLine(cb: (line: string) => void): void { this.lineCb = cb; }
    onClose(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void { this.closeCb = cb; }
    async close(): Promise<void> { this.closeCb(0, null); }
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(10);
    expect(check()).toBe(true);
  }

  it("hands attachments of host_run_start and host_run_message to the agent", async () => {
    const dir = createTestTempDir("team-att-acp-");
    const transport = new FakeTransport();
    const manager = new AcpSessionManager({
      harness: "codex",
      defaultCwd: dir,
      mcpUrl: "http://127.0.0.1:45701/mcp",
      mcpToken: "tok",
      instanceId: "inst-att",
      workerOutboxPath: join(dir, "outbox.jsonl"),
      transportFactory: () => transport,
      auditFn: async () => {},
    });
    try {
      const ws = {
        readyState: 1, data: { tokenHash: "dev" }, send: () => 1,
      } as unknown as HitlWebSocket;
      const send = (frame: Record<string, unknown>) =>
        manager.getInboundHandlers().onControlFrame!(ws, frame);

      await send({
        type: "host_run_start", run_id: "run-1", prompt: "read this",
        dispatch_depth: 0, message_hop: 0, attachments: [pasted("START-BODY")],
      });
      await until(() => transport.prompts.length === 1);
      expect(transport.prompts[0]).toContain("read this");
      expect(readFileSync(filePathIn(transport.prompts[0]!), "utf8")).toBe("START-BODY");

      await send({
        type: "host_run_message", kind: "agent_message", run_id: "run-1", event_id: "ev-1",
        text: "and this", attachments: [pasted("FOLLOW-BODY")],
      });
      await until(() => transport.prompts.length === 2);
      expect(readFileSync(filePathIn(transport.prompts[1]!), "utf8")).toBe("FOLLOW-BODY");
    } finally {
      await manager.shutdown();
    }
  });
});
