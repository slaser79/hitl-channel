import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { clients, correlator } from "../http_bridge.js";
import { registerHitlTools, type HitlToolsOptions } from "../mcp_tools.js";

/**
 * A long render started with call_phone_tool. The app answers in one of two ways:
 * - its limit is over 60 s: at 60 s it hands back a run id and carries on in the background
 * - its limit is 60 s or less: it reports a timeout at that limit, and the run id is lost
 * The limit is `timeout_seconds` from the call, or 90 when the call names none, and at most 120.
 *
 * One second runs as 10 ms here, for the channel's own timers too.
 */
const SCALE = 1 / 100;
const realSetTimeout = globalThis.setTimeout;
const SHOWN_SESSION = "session-shown-on-the-phone";
type Frame = Record<string, any>;

let phoneCalls: Frame[] = [];
let wokenSession: string | null = null;

/** Which session the app wakes when the render ends: the caller if named, else the one on screen. */
function sessionTheAppWillWake(f: Frame): string | null {
  const named = f.origin?.acp_session_id ?? f.acp_session_id;
  if (named) return named;
  return f.origin?.mode === "channel" ? null : SHOWN_SESSION;
}

function renderingPhone(knownRuns: string[] = []) {
  return {
    readyState: 1,
    data: { tokenHash: "phone" },
    send(raw: string) {
      const f = JSON.parse(raw) as Frame;
      phoneCalls.push(f);
      const reply = (afterSeconds: number, result: Frame) =>
        setTimeout(
          () =>
            correlator.resolve(
              f.request_id,
              { type: "tool_call_result", request_id: f.request_id, ...result },
              "phone",
            ),
          afterSeconds * 1000,
        );
      // The app refuses a call that names a run it does not have.
      const run = f.origin?.run_id;
      if (run && !knownRuns.includes(run)) {
        reply(0, { success: false, error: "unauthorized_origin_run", approval: "auto" });
        return 1;
      }
      const limit = Math.min(f.timeout_seconds ?? 90, 120);
      if (limit <= 60) {
        reply(limit, { success: false, error: "timeout_in_approval_queue", approval: "timeout" });
      } else {
        wokenSession = sessionTheAppWillWake(f);
        reply(60, {
          success: true,
          approval: "auto",
          output: "image_animate is rendering in the background.",
          data: { status: "running", run_id: "render-1" },
        });
      }
      return 1;
    },
  };
}

function callRender(options: Partial<HitlToolsOptions>, extra: Frame = {}) {
  const mcp = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  registerHitlTools(mcp, options as HitlToolsOptions);
  return (mcp as any)._requestHandlers.get("tools/call")({
    method: "tools/call",
    params: {
      name: "call_phone_tool",
      arguments: { name: "image_animate", arguments: { recipe: {} }, ...extra },
    },
  }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
}

beforeEach(() => {
  clients.clear();
  correlator.rejectAll(new Error("test cleanup"));
  phoneCalls = [];
  wokenSession = null;
  globalThis.setTimeout = ((fn: any, ms = 0, ...rest: any[]) =>
    realSetTimeout(fn, ms * SCALE, ...rest)) as typeof setTimeout;
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  clients.clear();
});

describe("following a long render started with call_phone_tool", () => {
  for (const [who, options] of [
    ["a Claude Code session", { mode: "channel" }],
    ["a daemon session", { mode: "daemon", requestAcpSessionId: "caller" }],
  ] as const) {
    it(`${who} that names no time limit gets the run id`, async () => {
      clients.add(renderingPhone() as any);
      const result = await callRender(options);
      expect(result.content[0]!.text).toContain("render-1");
      expect(result.isError).toBeUndefined();
    });
  }

  it("the end of the render wakes the session that asked for it", async () => {
    clients.add(renderingPhone() as any);
    await callRender({ mode: "daemon", requestAcpSessionId: "caller" }, { timeout_seconds: 90 });
    expect(wokenSession).toBe("caller");
  });

  it("a worker can still render on a phone that does not have its run", async () => {
    clients.add(renderingPhone(["some-other-run"]) as any);
    const result = await callRender(
      {
        mode: "daemon",
        requestAcpSessionId: "worker",
        getWorkerContext: () =>
          ({ runId: "run-on-another-phone", dispatchDepth: 1, messageHop: 0 }) as any,
      },
      { timeout_seconds: 90 },
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("render-1");
  });

  it("a daemon call with no session still works", async () => {
    clients.add(renderingPhone() as any);
    const result = await callRender(
      { mode: "daemon", requestAcpSessionId: null },
      { timeout_seconds: 90 },
    );
    expect(result.isError).toBeUndefined();
  });

  it("a time limit the caller names is passed on unchanged", async () => {
    clients.add(renderingPhone() as any);
    const result = await callRender({ mode: "channel" }, { timeout_seconds: 5 });
    expect(phoneCalls[0]!.timeout_seconds).toBe(5);
    expect(result.isError).toBe(true);
  });
});
