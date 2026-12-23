import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { spawnAcpTransport } from "../acp_client.js";
import { addToAllowlist } from "../allowlist.js";
import { startDaemon } from "../daemon.js";
import {
  broadcastReply,
  clients,
  correlator,
  replyBuffer,
  startHttpBridge,
} from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";
import type { HostRunEventFrame } from "../types.js";

/**
 * A phone on a slow link must behave like a phone on a fast one, only later.
 * Everything here goes over a real socket. `slowLink` sits between the phone
 * and the server and holds back what the server sends until `release()`.
 */
const MB = 1024 * 1024;
type Frame = Record<string, unknown>;

const cleanups: Array<() => Promise<unknown> | unknown> = [];

beforeEach(() => {
  clients.clear();
  replyBuffer.drain();
  correlator.rejectAll(new Error("test cleanup"));
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  replyBuffer.drain();
  clients.clear();
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(10);
  }
  return predicate();
}

async function slowLink(serverPort: number) {
  let held = true;
  const upstreams = new Set<net.Socket>();
  const server = net.createServer((phone) => {
    const upstream = net.connect(serverPort, "127.0.0.1");
    upstreams.add(upstream);
    let handshake = "";
    let handshakeDone = false;
    phone.on("data", (d) => upstream.write(d));
    upstream.on("data", (d) => {
      phone.write(d);
      // Let the whole WebSocket handshake through, up to its blank line, then stop reading.
      if (!handshakeDone) {
        handshake += d.toString("latin1");
        handshakeDone = handshake.includes("\r\n\r\n");
        if (handshakeDone && held) upstream.pause();
      }
    });
    phone.on("close", () => upstream.destroy());
    upstream.on("close", () => phone.destroy());
    phone.on("error", () => upstream.destroy());
    upstream.on("error", () => phone.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => {
    for (const u of upstreams) u.destroy();
    server.close();
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    release() {
      held = false;
      for (const u of upstreams) u.resume();
    },
  };
}

async function connectPhone(port: number, query: string, onFrame?: (f: Frame, ws: WebSocket) => void) {
  const frames: Frame[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  let closed = false;
  ws.onclose = () => (closed = true);
  ws.onmessage = (ev) => {
    const frame = JSON.parse(String(ev.data)) as Frame;
    frames.push(frame);
    onFrame?.(frame, ws);
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("phone could not connect"));
  });
  cleanups.push(() => ws.close());
  return { ws, frames, isClosed: () => closed };
}

async function startChannel() {
  await addToAllowlist("phone-token");
  const mcp = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  registerHitlTools(mcp, { mode: "channel" });
  const bridge = startHttpBridge(mcp, { port: 0 });
  cleanups.push(() => bridge.stop(true));
  const call = (args: Frame) =>
    (mcp as any)._requestHandlers.get("tools/call")({
      method: "tools/call",
      params: { name: "call_phone_tool", arguments: args },
    }) as Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
  return { port: bridge.port as number, call };
}

const answer = (output: unknown) => (f: Frame, ws: WebSocket) => {
  if (f.type !== "tool_call_request") return;
  ws.send(
    JSON.stringify({
      type: "tool_call_result",
      request_id: f.request_id,
      success: true,
      approval: "auto",
      output,
    }),
  );
};

describe("the slow link itself", () => {
  it("lets the whole handshake through, even when it comes in pieces, and holds back the rest", async () => {
    // Bun's server sometimes sends its handshake like this.
    const pieces = ["HTTP/1.1 101 Switching Protocols\r\nUpgrade: web", "socket\r\n\r", "\n", "frames"];
    const server = net.createServer(async (socket) => {
      socket.on("error", () => {});
      socket.setNoDelay(true);
      for (const piece of pieces) {
        socket.write(piece);
        await Bun.sleep(30);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => server.close());
    const link = await slowLink((server.address() as net.AddressInfo).port);
    let got = "";
    const phone = net.connect(link.port, "127.0.0.1");
    phone.on("data", (d) => (got += d.toString("latin1")));
    phone.on("error", () => {});
    cleanups.push(() => phone.destroy());

    const handshake = pieces.slice(0, 3).join("");
    await waitFor(() => got.length >= handshake.length, 1000);
    await Bun.sleep(100);
    expect(got).toBe(handshake);
    link.release();
    await waitFor(() => got.length > handshake.length, 1000);
    expect(got).toBe(pieces.join(""));
  }, 10_000);
});

describe("large messages to a phone on a slow link", () => {
  it("a large call that is still on its way is not reported as failed, and runs once", async () => {
    const { port, call } = await startChannel();
    const link = await slowLink(port);
    const phone = await connectPhone(link.port, "token=phone-token", answer("written"));

    const pending = call({
      name: "write_file",
      arguments: { filename: "notes.md", content: "A".repeat(8 * MB) },
      timeout_seconds: 20,
    });
    const early = await Promise.race([pending, Bun.sleep(500).then(() => "still waiting")]);
    link.release();
    await waitFor(() => phone.frames.length > 0, 10_000);

    // The phone did get the call, so the agent must get the phone's answer.
    expect(phone.frames.filter((f) => f.type === "tool_call_request").length).toBe(1);
    expect(early).toBe("still waiting");
    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text!).output).toBe("written");
  }, 30_000);

  it("replies saved while the phone was away all arrive on one reconnect, in order", async () => {
    const { port } = await startChannel();
    for (const n of ["one", "two", "three"]) broadcastReply(`${n} ${"A".repeat(2 * MB)}`, n);

    const link = await slowLink(port);
    const phone = await connectPhone(link.port, "token=phone-token");
    link.release();
    await waitFor(() => phone.frames.length >= 3, 10_000);

    expect(phone.frames.map((f) => f.message_id)).toEqual(["one", "two", "three"]);
  }, 30_000);

  it("saved results of background runs all arrive on one reconnect, in order", async () => {
    process.env.HITL_CHANNEL_API_KEY = "slow-link-key";
    cleanups.push(() => delete process.env.HITL_CHANNEL_API_KEY);
    const dir = mkdtempSync(join(process.env.HOME!, "slow-link-"));
    const daemon = await startDaemon({
      harness: "agy",
      port: 0,
      cwd: dir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: (_c, _a, opts) =>
        spawnAcpTransport(
          process.execPath,
          ["run", join(import.meta.dir, "fixtures", "fake_acp_agent.ts")],
          { cwd: opts?.cwd },
        ),
    });
    cleanups.push(() => daemon.shutdown());
    const ids = Array.from({ length: 30 }, (_, i) => `ev-${i}`);
    for (const id of ids) {
      daemon.manager.getWorkerOutbox().push({
        type: "host_run_event",
        event_id: id,
        run_id: `run-${id}`,
        acp_session_id: "wsess-1",
        ts: new Date().toISOString(),
        kind: "completed",
        output: "A".repeat(250 * 1024),
      } as HostRunEventFrame);
    }

    const link = await slowLink(daemon.port);
    const phone = await connectPhone(link.port, "api_key=slow-link-key");
    phone.ws.send(
      JSON.stringify({ type: "client_hello", proto: 4, features: ["peer_orchestration"] }),
    );
    await Bun.sleep(500);
    link.release();
    const received = () =>
      phone.frames.filter((f) => f.type === "host_run_event").map((f) => f.event_id as string);
    await waitFor(() => received().length >= ids.length, 10_000);

    expect(received()).toEqual(ids);
  }, 30_000);
});

describe("large answers from the phone", () => {
  // The app allows 20 MB of attachments in one message, about 26.7 MB as base64.
  const attachments = Array.from({ length: 4 }, (_, i) => ({
    type: "image",
    media_type: "image/png",
    fileName: `${i}.png`,
    data: Buffer.alloc(5 * MB, i).toString("base64"),
  }));

  it("the largest answer the app will send arrives, and the phone stays connected", async () => {
    const { port, call } = await startChannel();
    let calls = 0;
    const phone = await connectPhone(port, "token=phone-token", (f, ws) => {
      if (f.type !== "tool_call_request") return;
      calls++;
      ws.send(
        JSON.stringify({
          type: "tool_call_result",
          request_id: f.request_id,
          success: true,
          approval: "auto",
          output: "ok",
          ...(calls === 1 ? { attachments } : {}),
        }),
      );
    });

    const result = await call({ name: "read_file", timeout_seconds: 5 });
    expect(phone.isClosed()).toBe(false);
    expect(result.isError).toBeUndefined();
    expect(result.content.filter((c) => c.type === "image").length).toBe(4);

    const next = await call({ name: "get_battery_status", timeout_seconds: 5 });
    expect(next.isError).toBeUndefined();
  }, 30_000);
});

describe("messages that really did not go out", () => {
  for (const [what, send] of [
    ["a closed or full socket", () => 0],
    ["a socket that throws", () => { throw new Error("gone"); }],
  ] as const) {
    it(`${what} is still reported as failed`, async () => {
      const { call } = await startChannel();
      clients.add({ readyState: 1, data: { tokenHash: "dead" }, send } as any);
      const result = await call({ name: "get_battery_status", timeout_seconds: 2 });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("failed to send frame");
    });
  }
});
