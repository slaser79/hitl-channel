// A stand-in for the HITL app's side of a file transfer: a real paired WebSocket
// to a real bridge, answering `list_files`, `http_request` (upload) and
// `download_file` over real HTTP with the app's result shapes and error codes.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { connect, createServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { posix } from "node:path";
import { addToAllowlist } from "../allowlist.js";
import { clients, startHttpBridge, type HttpBridgeOptions } from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";

export interface PhoneCall {
  name: string;
  arguments: Record<string, any>;
  request_id: string;
  timeout_seconds: number;
}
export type PhoneReply = Record<string, unknown> | null; // null = never answer
export type PhoneHandler = (call: PhoneCall) => PhoneReply | Promise<PhoneReply>;

export function randomBytes(size: number, seed = 1): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed * 2654435761;
  for (let i = 0; i < size; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(a, b) === 0;
}

export async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await Bun.sleep(5);
  }
}

export interface Harness {
  port: number;
  opts: HttpBridgeOptions;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  stop(): void;
}

export function startHarness(): Harness {
  const target = { notification: async () => {} } as unknown as Server;
  const opts: HttpBridgeOptions = { port: 0, mode: "channel" };
  const server = startHttpBridge(target, opts);
  const port = server.port!;
  // The phone connects over loopback in tests, so links use the advertised address.
  opts.peerUrl = `http://127.0.0.1:${port}`;
  const mcp = new Server(
    { name: "file-transfer-test", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  registerHitlTools(mcp, { mode: "channel" });
  const handler = (mcp as any)._requestHandlers.get("tools/call");
  return {
    port,
    opts,
    callTool: async (name, args, signal) => {
      const result = await handler(
        { method: "tools/call", params: { name, arguments: args } },
        signal ? { signal } : undefined,
      );
      // The answer arrives inside the server's socket callback. Bun 1.2.19's test
      // runner crashes if the test ends, and closes that socket, from in there.
      await Bun.sleep(1);
      return result;
    },
    stop: () => server.stop(true),
  };
}

export class FakePhone {
  readonly files = new Map<string, Uint8Array>();
  readonly calls: PhoneCall[] = [];
  readonly overrides = new Map<string, PhoneHandler>();
  private ws!: WebSocket;
  private proxy?: TcpServer;

  /** `host`: the address the phone believes it dialled, e.g. `mac.example.ts.net:8788`. */
  static async connect(port: number, token = "file-phone", host?: string): Promise<FakePhone> {
    await addToAllowlist(token);
    const phone = new FakePhone();
    const before = clients.size;
    let dial = port;
    if (host) {
      // Bun 1.2.19's client cannot set its own Host header, so rewrite it on the way.
      phone.proxy = createServer((from) => {
        const to = connect(port, "127.0.0.1");
        from.once("data", (first) => {
          to.write(first.toString("latin1").replace(/host: [^\r]+/i, `Host: ${host}`), "latin1");
          from.pipe(to);
        });
        to.pipe(from);
        from.on("error", () => to.destroy());
        to.on("error", () => from.destroy());
      });
      await new Promise<void>((resolve) => phone.proxy!.listen(0, "127.0.0.1", () => resolve()));
      dial = (phone.proxy.address() as AddressInfo).port;
    }
    phone.ws = new WebSocket(`ws://127.0.0.1:${dial}/ws?token=${token}`);
    phone.ws.onmessage = (event) => void phone.onFrame(String(event.data));
    await new Promise<void>((resolve, reject) => {
      phone.ws.onopen = () => resolve();
      phone.ws.onerror = () => reject(new Error("phone could not connect"));
    });
    await until(() => clients.size > before);
    return phone;
  }

  /** Cards the user would have seen: `list_files` never shows one. */
  get cards(): PhoneCall[] {
    return this.calls.filter((c) => c.name !== "list_files");
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  /** What the app sends as soon as it is connected. */
  hello(): void {
    this.send({ type: "client_hello", proto: 4, features: ["sessions"] });
  }

  async close(): Promise<void> {
    const before = clients.size;
    this.ws.close();
    await until(() => clients.size < before);
    this.proxy?.close();
  }

  private async onFrame(raw: string): Promise<void> {
    const frame = JSON.parse(raw);
    if (frame.type !== "tool_call_request") return;
    this.calls.push(frame);
    const reply = await (this.overrides.get(frame.name) ?? ((c) => this.run(c)))(frame);
    if (!reply || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: "tool_call_result", request_id: frame.request_id, approval: "user_approved", ...reply,
    }));
  }

  /** What the current app does for each tool. */
  async run(call: PhoneCall): Promise<Record<string, unknown>> {
    const a = call.arguments;
    if (call.name === "list_files") return { approval: "auto", ...this.list(String(a.path ?? "/")) };
    if (call.name === "http_request") {
      const body = this.files.get(a.body_file);
      if (!body) return { success: false, error: "file_not_found" };
      const res = await fetch(a.url, { method: a.method, body: Buffer.from(body) });
      return res.ok
        ? { success: true, output: await res.text() }
        : { success: false, output: await res.text(), error: `HTTP ${res.status}` };
    }
    if (call.name === "download_file") {
      if (this.files.has(a.filename) && a.overwrite !== true) {
        return { success: false, output: `File '${a.filename}' already exists.`, error: "file_exists" };
      }
      const res = await fetch(a.url);
      if (!res.ok) return { success: false, error: "http_error", output: `HTTP ${res.status}` };
      const bytes = new Uint8Array(await res.arrayBuffer());
      this.files.set(a.filename, bytes);
      return {
        success: true,
        output: `Downloaded '${a.filename}' (${bytes.length} bytes) from ${a.url}.`,
        data: { filename: a.filename, size_bytes: bytes.length, url: a.url },
      };
    }
    return { success: false, error: "unknown_tool", output: `Unknown tool "${call.name}".` };
  }

  private list(path: string): Record<string, unknown> {
    const folder = posix.normalize(path).replace(/^\/+|\/+$/g, "") || ".";
    const entries = new Map<string, Record<string, unknown>>();
    for (const [name, bytes] of this.files) {
      const rel = posix.relative(folder, name);
      if (rel.startsWith("..")) continue;
      const [first, ...rest] = rel.split("/");
      entries.set(first!, rest.length > 0
        ? { name: first, type: "directory", size_bytes: 0 }
        : { name: first, type: "file", size_bytes: bytes.length });
    }
    return { success: true, output: "listed", data: { files: [...entries.values()], path: folder === "." ? "/" : folder } };
  }
}

export function parseResult(result: any): Record<string, any> {
  return JSON.parse(result.content[0].text);
}

/** A PUT whose body the test feeds by hand, to pause it or cut it. */
export async function rawUpload(url: string, declared: number): Promise<{ socket: Socket; response: () => string }> {
  const u = new URL(url);
  const socket = connect(Number(u.port), u.hostname);
  let text = "";
  socket.on("data", (d) => (text += d.toString("latin1")));
  socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(`PUT ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Length: ${declared}\r\n\r\n`);
  return { socket, response: () => text };
}

/** A GET whose reading the test controls. `body()` is what arrived after the headers. */
export async function rawDownload(url: string): Promise<{ socket: Socket; head: () => string; body: () => Buffer }> {
  const u = new URL(url);
  const socket = connect(Number(u.port), u.hostname);
  const chunks: Buffer[] = [];
  socket.on("data", (d) => chunks.push(Buffer.from(d)));
  socket.on("error", () => {});
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(`GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
  const split = () => {
    const all = Buffer.concat(chunks);
    const at = all.indexOf("\r\n\r\n");
    return at < 0 ? { head: "", body: Buffer.alloc(0) } : { head: all.subarray(0, at).toString(), body: all.subarray(at + 4) };
  };
  return { socket, head: () => split().head, body: () => split().body };
}
