import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  DEFAULT_P2P_MAX_DELIVERY_ATTEMPTS,
  DEFAULT_P2P_PEER_DELIVERY_TIMEOUT_MS,
  P2P_HMAC_WINDOW_MS,
  P2pHttpError,
  P2pThreadOwner,
} from "../p2p_thread_owner.js";
import type { P2pChannelMember } from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

const TEST_KEY = "b7Y8x2K9mQ4pR1vN6wT0zC3fH5jL8sD2aE4gU7iO9kM";
const CHANNEL_ID = "channel-a1b2c3d4";

function makeMembers(): P2pChannelMember[] {
  return [
    {
      agent_id: "claude-code:inst-mac",
      name: "Foreground_hitl@mac",
      system_alias: "foreground",
      kind: "hostAgent",
      harness: "agy",
      mode: "daemon",
      instance_id: "inst-mac",
      peer_url: "http://100.64.10.2:8790",
      base_agent_soul: "Lead.",
      role_or_description: "Engineering Lead",
    },
    {
      agent_id: "claude-code:inst-xo",
      name: "XO operator",
      system_alias: "xo",
      kind: "hostAgent",
      harness: "claude-code",
      mode: "channel",
      instance_id: "inst-xo",
      peer_url: "http://100.64.10.4:8789",
      base_agent_soul: "XO.",
      role_or_description: "Server Operations",
    },
    {
      agent_id: "claude-code:inst-beta",
      name: "Beta PM",
      system_alias: "betapm",
      kind: "hostAgent",
      harness: "claude-code",
      mode: "channel",
      instance_id: "inst-beta",
      peer_url: "http://100.64.10.3:8789",
      base_agent_soul: "Beta PM.",
      role_or_description: "Product Manager",
    },
  ];
}

function makeManifest() {
  return {
    channel_id: CHANNEL_ID,
    manifest_version: 1,
    name: "empire-leads",
    description: "Test channel",
    charter: "Test charter",
    lead_agent_id: "claude-code:inst-mac",
    owner_agent_id: "claude-code:inst-mac",
    turn_depth_limit: 4,
    channel_p2p_key: TEST_KEY,
    members: makeMembers(),
  };
}

describe("Issue #97 — P2P peer delivery queue HOL blocking, timeout, clock freshness & zombie cleanup", () => {
  const owners: P2pThreadOwner[] = [];

  afterEach(() => {
    while (owners.length > 0) {
      owners.pop()!.close();
    }
  });

  function createOwner(
    opts?: Partial<ConstructorParameters<typeof P2pThreadOwner>[0]>,
  ) {
    const dir = createTestTempDir("p2p-q97-");
    const dbPath = join(dir, "p2p-channels-inst-mac.db");
    const owner = new P2pThreadOwner({
      instanceId: "inst-mac",
      dbPath,
      selfAgentId: "claude-code:inst-mac",
      peerUrl: "http://100.64.10.2:8790",
      retryPollMs: 0,
      ...opts,
    });
    owners.push(owner);
    return { owner, dbPath };
  }

  function createReceiver(
    instanceId: string,
    agentId: string,
    nowMs: () => number,
  ) {
    const dir = createTestTempDir(`p2p-recv-${instanceId}-`);
    const recv = new P2pThreadOwner({
      instanceId,
      dbPath: join(dir, `p2p-${instanceId}.db`),
      selfAgentId: agentId,
      retryPollMs: 0,
      nowMs,
    });
    recv.upsertManifest(makeManifest());
    owners.push(recv);
    return recv;
  }

  function toRawBytes(body: BodyInit | null | undefined): Uint8Array {
    if (body instanceof Uint8Array) return body;
    if (typeof body === "string") return Buffer.from(body, "utf8");
    throw new Error(`Unexpected body type: ${typeof body}`);
  }

  it("exports sensible default timeout and max-attempt constants", () => {
    expect(DEFAULT_P2P_PEER_DELIVERY_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_P2P_MAX_DELIVERY_ATTEMPTS).toBe(240);
  });

  describe("AV1: Fresh clock per attempt (signing & retry backoff)", () => {
    it("signs subsequent peer requests with fresh nowMs and schedules retry from doneNowMs after a 90s stall", async () => {
      const t0 = 1_770_000_000_000;
      let clock = t0;
      const betaReceiver = createReceiver(
        "inst-beta",
        "claude-code:inst-beta",
        () => clock,
      );

      let betaVerified = false;
      const fetchFn = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(String(input));
        if (url.hostname === "100.64.10.4") {
          // Simulate XO hanging for 90s (> 60s HMAC window) before returning 401
          clock += P2P_HMAC_WINDOW_MS + 30_000;
          return new Response(JSON.stringify({ error: "timestamp_skew" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        // Beta PM verifies HMAC signature against the live clock (now t0 + 90s)
        const headers = (init?.headers ?? {}) as Record<string, string>;
        betaReceiver.verifyP2pRequest({
          method: init?.method ?? "POST",
          pathAndQuery: `${url.pathname}${url.search}`,
          headers,
          rawBodyBytes: toRawBytes(init?.body),
          expectedChannelId: CHANNEL_ID,
        });
        betaVerified = true;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      const { owner } = createOwner({ nowMs: () => clock, fetchFn });
      owner.upsertManifest(makeManifest());

      owner.enqueuePeerDelivery({
        channelId: CHANNEL_ID,
        targetAgentId: "claude-code:inst-xo",
        peerUrl: "http://100.64.10.4:8789",
        kind: "run_start",
        payload: { channel_id: CHANNEL_ID, run_id: "run-xo-1", tag: "xo" },
      });
      owner.enqueuePeerDelivery({
        channelId: CHANNEL_ID,
        targetAgentId: "claude-code:inst-beta",
        peerUrl: "http://100.64.10.3:8789",
        kind: "run_start",
        payload: { channel_id: CHANNEL_ID, run_id: "run-beta-1", tag: "beta" },
      });

      const res = await owner.flushPeerDeliveryQueue();
      expect(betaVerified).toBe(true);
      expect(res).toEqual({ delivered: 1, retried: 1, dropped: 0 });

      // XO retry must be scheduled relative to doneNowMs (t0 + 90s), NOT frozen pass start (t0)
      const pending = owner.getPendingPeerDeliveries(CHANNEL_ID);
      expect(pending.length).toBe(1);
      expect(pending[0]!.target_agent_id).toBe("claude-code:inst-xo");
      expect(pending[0]!.attempts).toBe(1);
      expect(pending[0]!.next_attempt_at).toBe(t0 + 90_000 + 2_000);
      expect(pending[0]!.next_attempt_at).toBeGreaterThan(clock);
    });

    it("signs second queued request to the same peer with fresh nowMs after first request takes 90s", async () => {
      const t0 = 1_770_000_000_000;
      let clock = t0;
      const betaReceiver = createReceiver(
        "inst-beta",
        "claude-code:inst-beta",
        () => clock,
      );

      let count = 0;
      const fetchFn = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        count++;
        const url = new URL(String(input));
        if (count === 1) {
          await Promise.resolve();
          clock += P2P_HMAC_WINDOW_MS + 30_000;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        betaReceiver.verifyP2pRequest({
          method: init?.method ?? "POST",
          pathAndQuery: `${url.pathname}${url.search}`,
          headers: (init?.headers ?? {}) as Record<string, string>,
          rawBodyBytes: toRawBytes(init?.body),
          expectedChannelId: CHANNEL_ID,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { owner } = createOwner({ nowMs: () => clock, fetchFn });
      owner.upsertManifest(makeManifest());

      owner.enqueuePeerDelivery({
        channelId: CHANNEL_ID,
        targetAgentId: "claude-code:inst-beta",
        peerUrl: "http://100.64.10.3:8789",
        kind: "run_start",
        payload: { channel_id: CHANNEL_ID, run_id: "r1" },
      });
      owner.enqueuePeerDelivery({
        channelId: CHANNEL_ID,
        targetAgentId: "claude-code:inst-beta",
        peerUrl: "http://100.64.10.3:8789",
        kind: "run_start",
        payload: { channel_id: CHANNEL_ID, run_id: "r2" },
      });

      const res = await owner.flushPeerDeliveryQueue();
      expect(res).toEqual({ delivered: 2, retried: 0, dropped: 0 });
      expect(count).toBe(2);
    });
  });

  describe("AV2: Bounded per-request timeout via AbortSignal", () => {
    it("aborts a hanging peer delivery after peerDeliveryTimeoutMs and schedules retry", async () => {
      const t0 = 1_770_000_000_000;
      let sawSignal = false;
      let signalAborted = false;

      const fetchFn = (async (
        _input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const signal = init?.signal;
        if (!signal) {
          throw new Error("Expected AbortSignal on fetch init");
        }
        sawSignal = true;
        return await new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) {
            signalAborted = true;
            reject(signal.reason ?? new Error("aborted"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              signalAborted = true;
              reject(signal.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
      }) as typeof fetch;

      const { owner } = createOwner({
        nowMs: () => t0,
        fetchFn,
        peerDeliveryTimeoutMs: 50,
      });
      owner.upsertManifest(makeManifest());

      owner.enqueuePeerDelivery({
        channelId: CHANNEL_ID,
        targetAgentId: "claude-code:inst-xo",
        peerUrl: "http://100.64.10.4:8789",
        kind: "run_start",
        payload: { channel_id: CHANNEL_ID, run_id: "run-hang" },
      });

      const started = Date.now();
      const res = await owner.flushPeerDeliveryQueue();
      const elapsed = Date.now() - started;

      expect(sawSignal).toBe(true);
      expect(signalAborted).toBe(true);
      expect(elapsed).toBeLessThan(2_000);
      expect(res).toEqual({ delivered: 0, retried: 1, dropped: 0 });

      const pending = owner.getPendingPeerDeliveries(CHANNEL_ID);
      expect(pending.length).toBe(1);
      expect(pending[0]!.attempts).toBe(1);
      expect(pending[0]!.next_attempt_at).toBe(t0 + 2_000);
    });

    it("passes an AbortSignal timeout to signedRequestToOwner", async () => {
      const t0 = 1_770_000_000_000;
      let sawSignal = false;
      const fetchFn = (async (
        _input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const signal = init?.signal;
        if (!signal) {
          throw new Error("Expected AbortSignal on signedRequestToOwner init");
        }
        sawSignal = true;
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(signal.reason ?? new Error("aborted")),
            { once: true },
          );
        });
      }) as typeof fetch;

      const { owner } = createOwner({
        nowMs: () => t0,
        fetchFn,
        peerDeliveryTimeoutMs: 40,
      });
      owner.upsertManifest(makeManifest());

      let caught: unknown;
      try {
        await owner.signedRequestToOwner({
          channelId: CHANNEL_ID,
          method: "GET",
          pathAndQuery: `/p2p/channels/${CHANNEL_ID}/sync`,
        });
      } catch (err) {
        caught = err;
      }

      expect(sawSignal).toBe(true);
      expect(caught).toBeInstanceOf(P2pHttpError);
      expect((caught as P2pHttpError).status).toBe(503);
    });
  });

  describe("AV3: Per-peer concurrency, intra-peer FIFO & LIMIT fairness", () => {
    it("delivers healthy peer rows in FIFO order before dead peer times out, and defers remaining dead-peer rows without inflating attempts", async () => {
      const t0 = 1_770_000_000_000;
      const timeline: string[] = [];
      const xoAttemptedTags: string[] = [];
      const betaDeliveredTags: string[] = [];

      const fetchFn = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(String(input));
        const body = JSON.parse(
          Buffer.from(toRawBytes(init?.body)).toString("utf8"),
        ) as { tag: string };

        if (url.hostname === "100.64.10.4") {
          xoAttemptedTags.push(body.tag);
          timeline.push(`xo-start:${body.tag}`);
          const signal = init?.signal;
          if (!signal) {
            throw new Error("Expected AbortSignal on fetch init");
          }
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                timeline.push(`xo-abort:${body.tag}`);
                reject(signal.reason ?? new Error("timeout"));
              },
              { once: true },
            );
          });
        }

        await Promise.resolve();
        betaDeliveredTags.push(body.tag);
        timeline.push(`beta-ok:${body.tag}`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { owner } = createOwner({
        nowMs: () => t0,
        fetchFn,
        peerDeliveryTimeoutMs: 60,
      });
      owner.upsertManifest(makeManifest());

      for (const tag of ["a1", "a2", "a3"]) {
        owner.enqueuePeerDelivery({
          channelId: CHANNEL_ID,
          targetAgentId: "claude-code:inst-xo",
          peerUrl: "http://100.64.10.4:8789",
          kind: "run_start",
          payload: { channel_id: CHANNEL_ID, run_id: `run-${tag}`, tag },
        });
      }
      for (const tag of ["b1", "b2", "b3"]) {
        owner.enqueuePeerDelivery({
          channelId: CHANNEL_ID,
          targetAgentId: "claude-code:inst-beta",
          peerUrl: "http://100.64.10.3:8789",
          kind: "run_start",
          payload: { channel_id: CHANNEL_ID, run_id: `run-${tag}`, tag },
        });
      }

      const res = await owner.flushPeerDeliveryQueue();
      expect(res).toEqual({ delivered: 3, retried: 1, dropped: 0 });
      expect(betaDeliveredTags).toEqual(["b1", "b2", "b3"]);
      expect(xoAttemptedTags).toEqual(["a1"]);

      // Beta finished all 3 deliveries BEFORE XO's timeout aborted
      const xoAbortIdx = timeline.indexOf("xo-abort:a1");
      expect(xoAbortIdx).toBeGreaterThan(-1);
      expect(timeline.indexOf("beta-ok:b3")).toBeLessThan(xoAbortIdx);

      // XO a1 incremented attempts; a2 & a3 deferred cleanly without inflating attempts
      const pending = owner.getPendingPeerDeliveries(CHANNEL_ID);
      expect(pending.length).toBe(3);
      expect(pending[0]!.payload.tag).toBe("a1");
      expect(pending[0]!.attempts).toBe(1);
      expect(pending[0]!.next_attempt_at).toBe(t0 + 2_000);
      expect(pending[1]!.payload.tag).toBe("a2");
      expect(pending[1]!.attempts).toBe(0);
      expect(pending[1]!.next_attempt_at).toBeGreaterThanOrEqual(t0 + 2_000);
      expect(pending[2]!.payload.tag).toBe("a3");
      expect(pending[2]!.attempts).toBe(0);
      expect(pending[2]!.next_attempt_at).toBeGreaterThanOrEqual(t0 + 2_000);
    });

    it("short-circuits and defers remaining dead-peer rows on HTTP 5xx", async () => {
      const t0 = 1_770_000_000_000;
      let xoCalls = 0;

      const fetchFn = (async () => {
        xoCalls++;
        return new Response("upstream unavailable", { status: 503 });
      }) as unknown as typeof fetch;

      const { owner } = createOwner({ nowMs: () => t0, fetchFn });
      owner.upsertManifest(makeManifest());

      for (const tag of ["a1", "a2"]) {
        owner.enqueuePeerDelivery({
          channelId: CHANNEL_ID,
          targetAgentId: "claude-code:inst-xo",
          peerUrl: "http://100.64.10.4:8789",
          kind: "run_start",
          payload: { channel_id: CHANNEL_ID, run_id: `run-${tag}`, tag },
        });
      }

      const res = await owner.flushPeerDeliveryQueue();
      expect(res).toEqual({ delivered: 0, retried: 1, dropped: 0 });
      expect(xoCalls).toBe(1);

      const pending = owner.getPendingPeerDeliveries(CHANNEL_ID);
      expect(pending.length).toBe(2);
      expect(pending[0]!.attempts).toBe(1);
      expect(pending[1]!.attempts).toBe(0);
      expect(pending[1]!.next_attempt_at).toBeGreaterThanOrEqual(t0 + 2_000);
    });

    it("does not starve a healthy peer behind >50 queued rows for a dead peer", async () => {
      const t0 = 1_770_000_000_000;
      let xoCalls = 0;
      const betaDelivered: string[] = [];

      const fetchFn = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(String(input));
        const body = JSON.parse(
          Buffer.from(toRawBytes(init?.body)).toString("utf8"),
        ) as { tag: string };
        if (url.hostname === "100.64.10.4") {
          xoCalls++;
          throw new Error("ECONNREFUSED");
        }
        betaDelivered.push(body.tag);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { owner } = createOwner({ nowMs: () => t0, fetchFn });
      owner.upsertManifest(makeManifest());

      // Enqueue 60 rows for XO first (IDs 1..60), then 2 rows for Beta PM (IDs 61..62)
      for (let i = 1; i <= 60; i++) {
        owner.enqueuePeerDelivery({
          channelId: CHANNEL_ID,
          targetAgentId: "claude-code:inst-xo",
          peerUrl: "http://100.64.10.4:8789",
          kind: "run_start",
          payload: { channel_id: CHANNEL_ID, run_id: `xo-${i}`, tag: `xo-${i}` },
        });
      }
      for (const tag of ["beta-1", "beta-2"]) {
        owner.enqueuePeerDelivery({
          channelId: CHANNEL_ID,
          targetAgentId: "claude-code:inst-beta",
          peerUrl: "http://100.64.10.3:8789",
          kind: "run_start",
          payload: { channel_id: CHANNEL_ID, run_id: tag, tag },
        });
      }

      const res = await owner.flushPeerDeliveryQueue();
      expect(betaDelivered).toEqual(["beta-1", "beta-2"]);
      expect(xoCalls).toBe(1);
      expect(res).toEqual({ delivered: 2, retried: 1, dropped: 0 });

      const pending = owner.getPendingPeerDeliveries(CHANNEL_ID);
      expect(pending.length).toBe(60);
      expect(pending[0]!.attempts).toBe(1);
      expect(pending[0]!.next_attempt_at).toBe(t0 + 2_000);
      for (let i = 1; i < 60; i++) {
        expect(pending[i]!.attempts).toBe(0);
        expect(pending[i]!.next_attempt_at).toBeGreaterThanOrEqual(t0 + 2_000);
      }
    });
  });

  describe("AV4: Zombie-row protection", () => {
    it("drops a row once it reaches maxDeliveryAttempts, and drops pre-existing zombie rows without sending", async () => {
      let clock = 1_770_000_000_000;
      let calls = 0;

      const fetchFn = (async () => {
        calls++;
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch;

      const { owner, dbPath } = createOwner({
        nowMs: () => clock,
        fetchFn,
        maxDeliveryAttempts: 3,
      });
      owner.upsertManifest(makeManifest());

      owner.enqueuePeerDelivery({
        channelId: CHANNEL_ID,
        targetAgentId: "claude-code:inst-xo",
        peerUrl: "http://100.64.10.4:8789",
        kind: "run_start",
        payload: { channel_id: CHANNEL_ID, run_id: "run-retry" },
      });

      expect(await owner.flushPeerDeliveryQueue()).toEqual({
        delivered: 0,
        retried: 1,
        dropped: 0,
      });
      expect(owner.getPendingPeerDeliveries(CHANNEL_ID)[0]!.attempts).toBe(1);

      clock += 2_000;
      expect(await owner.flushPeerDeliveryQueue()).toEqual({
        delivered: 0,
        retried: 1,
        dropped: 0,
      });
      expect(owner.getPendingPeerDeliveries(CHANNEL_ID)[0]!.attempts).toBe(2);

      clock += 4_000;
      expect(await owner.flushPeerDeliveryQueue()).toEqual({
        delivered: 0,
        retried: 0,
        dropped: 1,
      });
      expect(owner.getPendingPeerDeliveries(CHANNEL_ID).length).toBe(0);
      expect(calls).toBe(3);

      // Simulate a pre-existing zombie row from an older daemon (13,775 attempts)
      const rawDb = new Database(dbPath);
      try {
        rawDb
          .query(
            `INSERT INTO peer_delivery_queue (
               channel_id, target_agent_id, peer_url, kind, payload_json,
               attempts, next_attempt_at, stop_generation
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(
            CHANNEL_ID,
            "claude-code:inst-xo",
            "http://100.64.10.4:8789",
            "run_start",
            JSON.stringify({ channel_id: CHANNEL_ID, run_id: "run-zombie" }),
            13_775,
            clock,
          );
      } finally {
        rawDb.close();
      }

      expect(await owner.flushPeerDeliveryQueue()).toEqual({
        delivered: 0,
        retried: 0,
        dropped: 1,
      });
      expect(calls).toBe(3); // Never fetched!
      expect(owner.getPendingPeerDeliveries(CHANNEL_ID).length).toBe(0);
    });

    it("drops run_start/run_message for terminal thread_runs without sending, while still delivering run_cancel for cancelled runs", async () => {
      const t0 = 1_770_000_000_000;
      const sent: Array<{ path: string; runId: string }> = [];

      const fetchFn = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(String(input));
        const body = JSON.parse(
          Buffer.from(toRawBytes(init?.body)).toString("utf8"),
        ) as { run_id: string };
        sent.push({ path: url.pathname, runId: body.run_id });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { owner, dbPath } = createOwner({ nowMs: () => t0, fetchFn });
      owner.upsertManifest(makeManifest());

      // Seed 4 thread_runs rows directly with distinct statuses
      const rawDb = new Database(dbPath);
      try {
        const nowIso = new Date(t0).toISOString();
        rawDb
          .query(
            `INSERT INTO threads (
               channel_id, thread_id, thread_title, last_seq, stop_generation,
               created_at, updated_at
             ) VALUES (?, 'th-1', 'T', 0, 0, ?, ?)`,
          )
          .run(CHANNEL_ID, nowIso, nowIso);
        const insertRun = rawDb.query(
          `INSERT INTO thread_runs (
             run_id, channel_id, thread_id, agent_id, agent_kind, status,
             stop_generation, created_at, updated_at
           ) VALUES (?, ?, 'th-1', 'claude-code:inst-xo', 'hostAgent', ?, 0, ?, ?)`,
        );
        insertRun.run("run-completed", CHANNEL_ID, "completed", nowIso, nowIso);
        insertRun.run("run-failed", CHANNEL_ID, "failed", nowIso, nowIso);
        insertRun.run("run-cancelled", CHANNEL_ID, "cancelled", nowIso, nowIso);
        insertRun.run("run-active", CHANNEL_ID, "active", nowIso, nowIso);
      } finally {
        rawDb.close();
      }

      const enqueue = (
        kind: "run_start" | "run_message" | "run_cancel",
        runId: string,
      ) => {
        owner.enqueuePeerDelivery({
          channelId: CHANNEL_ID,
          targetAgentId: "claude-code:inst-xo",
          peerUrl: "http://100.64.10.4:8789",
          kind,
          payload: { channel_id: CHANNEL_ID, thread_id: "th-1", run_id: runId },
        });
      };

      // Should be dropped (5)
      enqueue("run_start", "run-completed");
      enqueue("run_message", "run-completed");
      enqueue("run_start", "run-failed");
      enqueue("run_start", "run-cancelled");
      enqueue("run_message", "run-cancelled");

      // Should be delivered (2)
      enqueue("run_cancel", "run-cancelled");
      enqueue("run_start", "run-active");

      const res = await owner.flushPeerDeliveryQueue();
      expect(res).toEqual({ delivered: 2, retried: 0, dropped: 5 });
      expect(sent).toEqual([
        { path: "/p2p/peers/run_cancel", runId: "run-cancelled" },
        { path: "/p2p/peers/run_start", runId: "run-active" },
      ]);
      expect(owner.getPendingPeerDeliveries(CHANNEL_ID).length).toBe(0);
    });
  });
});
