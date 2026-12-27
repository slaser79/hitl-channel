import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { appendAudit, getAuditDir, sha256Hex } from "../audit.js";
import { clients, replyBuffer, startHttpBridge } from "../http_bridge.js";
import {
  computeP2pChannelIdHash,
  isBlockedWakeIp,
  P2pThreadOwner,
  sendPinnedWakeHttpRequest,
  validateWakeEndpointUrl,
} from "../p2p_thread_owner.js";
import type { P2pChannelMember, P2pWakeEventType } from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

const GOLDEN_VECTORS_PATH = join(
  import.meta.dir,
  "fixtures",
  "p2p_golden_vectors.json",
);

const TEST_KEY_V1 = "b7Y8x2K9mQ4pR1vN6wT0zC3fH5jL8sD2aE4gU7iO9kM";
const TEST_KEY_V2 = "z9X8c7V6b5N4m3L2k1J0h9G8f7D6s5A4p3O2i1U0y9T";
const VALID_WAKE_ENDPOINT = "https://relay.hitlrelay.app/api/v1/p2p/wake";
const TEST_WAKE_TOKEN = "p2p_wk_test_secret_token_9f8e7d6c5b4a3210abcdef";

interface CapturedWakeCall {
  url: string;
  init: RequestInit;
  body: {
    channel_id_hash: string;
    event_type: P2pWakeEventType;
    seq: number;
    sent_at_ms: number;
  };
}

function makeMembers(): P2pChannelMember[] {
  return [
    {
      agent_id: "claude-code:inst-owner",
      name: "Foreground_hitl@mac",
      system_alias: "foreground",
      kind: "hostAgent",
      harness: "agy",
      mode: "daemon",
      instance_id: "inst-owner",
      peer_url: "http://100.64.10.2:8790",
      base_agent_soul: "You are Foreground_hitl@mac.",
      role_or_description: "Engineering Lead",
    },
    {
      agent_id: "claude-code:inst-peer",
      name: "Beta PM",
      system_alias: "betapm",
      kind: "hostAgent",
      harness: "claude-code",
      mode: "channel",
      instance_id: "inst-peer",
      peer_url: "http://100.64.10.3:8789",
      base_agent_soul: "You are Beta PM.",
      role_or_description: "Product Manager",
    },
    {
      agent_id: "local-researcher-1",
      name: "Deep Researcher",
      system_alias: "researcher",
      kind: "local",
      harness: null,
      mode: null,
      instance_id: null,
      peer_url: null,
      base_agent_soul: "You are Deep Researcher.",
      role_or_description: "Phone-local Research Specialist",
    },
  ];
}

function makeWakeManifest(
  overrides?: Partial<Parameters<P2pThreadOwner["upsertManifest"]>[0]>,
) {
  const channelId = overrides?.channel_id ?? "channel-a1b2c3d4";
  const key = overrides?.channel_p2p_key ?? TEST_KEY_V1;
  return {
    channel_id: channelId,
    manifest_version: 1,
    name: "empire-leads",
    description: "Private engineering channel",
    charter: "Keep secrets inside LAN.",
    lead_agent_id: "claude-code:inst-owner",
    owner_agent_id: "claude-code:inst-owner",
    turn_depth_limit: 2,
    channel_p2p_key: key,
    members: makeMembers(),
    wake_enabled: true,
    wake_endpoint: VALID_WAKE_ENDPOINT,
    wake_token: TEST_WAKE_TOKEN,
    channel_id_hash: computeP2pChannelIdHash(key, channelId),
    ...overrides,
  };
}

async function flushMicrotasks(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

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

describe("SPEC-HITL-APP-10849 Slice 2 — Thread Owner Blind Zero-Content Wake Emitter (AV3 & AV4)", () => {
  const owners: P2pThreadOwner[] = [];
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (owners.length > 0) {
      owners.pop()!.close();
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    clients.clear();
    replyBuffer.drain();
    delete process.env.HITL_ALLOW_INSECURE_WAKE_ENDPOINT;
  });

  function createWakeHarness(opts?: {
    instanceId?: string;
    selfAgentId?: string | null;
    connected?: () => boolean;
    nowMs?: () => number;
    wakeDebounceMs?: number;
    wakeTimeoutMs?: number;
    dbPath?: string;
    wakeDnsLookupFn?: (
      hostname: string,
      options: { all: true },
    ) => Promise<Array<{ address: string; family?: number }>>;
    fetchHandler?: (
      url: string,
      init: RequestInit,
    ) => Response | Promise<Response>;
  }) {
    const dir = createTestTempDir("p2p-wake-");
    const dbPath =
      opts?.dbPath ?? join(dir, `p2p-channels-${opts?.instanceId ?? "inst-owner"}.db`);
    const wakeCalls: CapturedWakeCall[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const reqInit = init ?? {};
      if (url.includes("/api/v1/p2p/wake")) {
        const bodyText = typeof reqInit.body === "string" ? reqInit.body : "";
        wakeCalls.push({
          url,
          init: reqInit,
          body: JSON.parse(bodyText),
        });
      }
      if (opts?.fetchHandler) {
        return opts.fetchHandler(url, reqInit);
      }
      return new Response(JSON.stringify({ status: "accepted", delivered: 1 }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const owner = new P2pThreadOwner({
      instanceId: opts?.instanceId ?? "inst-owner",
      dbPath,
      ...(opts?.selfAgentId !== undefined ? { selfAgentId: opts.selfAgentId } : {}),
      peerUrl: "http://100.64.10.2:8790",
      retryPollMs: 0,
      hasConnectedPhoneClients: opts?.connected ?? (() => false),
      nowMs: opts?.nowMs,
      wakeDebounceMs: opts?.wakeDebounceMs,
      wakeTimeoutMs: opts?.wakeTimeoutMs,
      wakeDnsLookupFn:
        opts?.wakeDnsLookupFn ??
        (async () => [{ address: "34.117.59.81", family: 4 }]),
      fetchFn,
    });
    owners.push(owner);
    return { owner, dir, dbPath, wakeCalls };
  }

  // ─── AV3: Cross-Repo Deterministic channel_id_hash Golden Vectors ────────

  describe("AV3: computeP2pChannelIdHash cross-repo golden vectors", () => {
    const fixture = JSON.parse(readFileSync(GOLDEN_VECTORS_PATH, "utf8")) as {
      channel_id_hash: Array<{
        name: string;
        channelP2pKey: string;
        channelId: string;
        expectedChannelIdHash: string;
      }>;
    };

    it("matches every channel_id_hash golden vector and rotates immediately on key change", () => {
      expect(fixture.channel_id_hash.length).toBeGreaterThanOrEqual(3);
      for (const tc of fixture.channel_id_hash) {
        const digest = computeP2pChannelIdHash(tc.channelP2pKey, tc.channelId);
        expect(digest).toBe(tc.expectedChannelIdHash);
        expect(digest).toMatch(/^[0-9a-f]{32}$/);
      }

      const v1 = computeP2pChannelIdHash(TEST_KEY_V1, "channel-a1b2c3d4");
      const v2 = computeP2pChannelIdHash(TEST_KEY_V2, "channel-a1b2c3d4");
      expect(v1).not.toBe(v2);
    });
  });

  // ─── AV4: Additive SQLite WAL Migration (v1 -> v2 idempotent) ────────────

  describe("AV4: Idempotent additive SQLite WAL migration", () => {
    it("upgrades a pre-existing v1 channel_manifests DB idempotently without data loss", () => {
      const dir = createTestTempDir("p2p-wake-mig-");
      const dbPath = join(dir, "p2p-channels-v1.db");

      // Create an authentic v1 database WITHOUT the 5 wake columns.
      const v1Db = new Database(dbPath, { create: true });
      v1Db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE channel_manifests (
          channel_id TEXT PRIMARY KEY,
          manifest_version INTEGER NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          charter TEXT,
          lead_agent_id TEXT,
          owner_agent_id TEXT NOT NULL,
          turn_depth_limit INTEGER NOT NULL DEFAULT 4,
          channel_p2p_key TEXT NOT NULL,
          prev_p2p_key TEXT,
          prev_key_expires_at INTEGER,
          members_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      v1Db
        .query(
          `INSERT INTO channel_manifests (
             channel_id, manifest_version, name, description, charter,
             lead_agent_id, owner_agent_id, turn_depth_limit,
             channel_p2p_key, prev_p2p_key, prev_key_expires_at,
             members_json, updated_at
           ) VALUES (?, 3, 'legacy-channel', 'desc', 'charter', 'claude-code:inst-owner', 'claude-code:inst-owner', 4, ?, NULL, NULL, ?, '2026-12-10T00:00:00.000Z')`,
        )
        .run("channel-legacy", TEST_KEY_V1, JSON.stringify(makeMembers()));
      v1Db.close();

      // First open migrates v1 -> v2.
      const owner1 = new P2pThreadOwner({
        instanceId: "inst-owner",
        dbPath,
        retryPollMs: 0,
      });
      expect(owner1.isHealthy()).toBe(true);
      const cols = owner1
        .requireDb()
        .query("PRAGMA table_info(channel_manifests)")
        .all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      expect(colNames.has("wake_enabled")).toBe(true);
      expect(colNames.has("wake_endpoint")).toBe(true);
      expect(colNames.has("wake_token")).toBe(true);
      expect(colNames.has("channel_id_hash")).toBe(true);
      expect(colNames.has("wake_seq")).toBe(true);
      expect(colNames.has("human_members_json")).toBe(true);

      const migrated = owner1.getManifestInternal("channel-legacy");
      expect(migrated).not.toBeNull();
      expect(migrated!.name).toBe("legacy-channel");
      expect(migrated!.manifest_version).toBe(3);
      expect(migrated!.wake_enabled).toBe(false);
      expect(migrated!.wake_endpoint).toBeNull();
      expect(migrated!.wake_token).toBeNull();
      expect(migrated!.channel_id_hash).toBeNull();
      expect(migrated!.wake_seq).toBe(0);
      owner1.close();

      // Second open must be completely idempotent.
      const owner2 = new P2pThreadOwner({
        instanceId: "inst-owner",
        dbPath,
        retryPollMs: 0,
      });
      owners.push(owner2);
      expect(owner2.isHealthy()).toBe(true);
      expect(owner2.getManifestInternal("channel-legacy")?.manifest_version).toBe(3);
    });
  });

  // ─── AV4: Owner-Only Storage, Live instanceId Matching & Strict Redaction ─

  describe("AV4: Owner-only storage, instanceId matching, credential scrubbing & redaction", () => {
    it("matches ownership when selfAgentId is undefined (live daemon.ts / server.ts mode)", async () => {
      let now = 1_796_890_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        instanceId: "inst-owner",
        // Deliberately omit selfAgentId (undefined), matching daemon.ts & server.ts!
        nowMs: () => now,
      });

      owner.upsertManifest(makeWakeManifest());
      expect(owner.isChannelSelfOwned("channel-a1b2c3d4")).toBe(true);

      const stored = owner.getManifestInternal("channel-a1b2c3d4");
      expect(stored?.wake_enabled).toBe(true);
      expect(stored?.wake_token).toBe(TEST_WAKE_TOKEN);
      expect(stored?.wake_endpoint).toBe(VALID_WAKE_ENDPOINT);
      expect(stored?.channel_id_hash).toBe(
        computeP2pChannelIdHash(TEST_KEY_V1, "channel-a1b2c3d4"),
      );

      // Post user message -> agent run starts -> completes idle -> blind wake fires!
      const posted = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground check status",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: posted.spawned_run_ids[0]!,
        kind: "completed",
        output: "All green.",
      });
      await flushMicrotasks();

      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body.event_type).toBe("thread_complete");
      expect(wakeCalls[0]!.body.seq).toBe(1);
    });

    it("strips wake credentials on non-owner peers and scrubs immediately on disable, demotion, and revoke", async () => {
      // 1. Non-owner peer instance must NEVER store wake_token or emit wakes.
      const peerHarness = createWakeHarness({
        instanceId: "inst-peer",
      });
      peerHarness.owner.upsertManifest(makeWakeManifest());
      expect(peerHarness.owner.isChannelSelfOwned("channel-a1b2c3d4")).toBe(false);
      const peerStored = peerHarness.owner.getManifestInternal("channel-a1b2c3d4");
      expect(peerStored?.wake_enabled).toBe(false);
      expect(peerStored?.wake_token).toBeNull();
      expect(peerStored?.wake_endpoint).toBeNull();
      expect(peerStored?.channel_id_hash).toBeNull();

      // 2. Owner stores token, preserves wake_seq across manifest updates, scrubs on disable & demotion.
      let now = 1_796_890_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        instanceId: "inst-owner",
        nowMs: () => now,
      });
      owner.upsertManifest(makeWakeManifest({ manifest_version: 1 }));

      const posted = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground run check",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: posted.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body.seq).toBe(1);

      // Manifest v2 update preserves wake_seq = 1.
      owner.upsertManifest(
        makeWakeManifest({ manifest_version: 2, name: "empire-leads-renamed" }),
      );
      expect(owner.getManifestInternal("channel-a1b2c3d4")?.wake_seq).toBe(1);

      // Disable wake -> scrubs credentials immediately in SQLite.
      owner.upsertManifest(
        makeWakeManifest({
          manifest_version: 3,
          wake_enabled: false,
          wake_token: TEST_WAKE_TOKEN, // even if caller left stale field
        }),
      );
      const disabledRow = owner.getManifestInternal("channel-a1b2c3d4");
      expect(disabledRow?.wake_enabled).toBe(false);
      expect(disabledRow?.wake_token).toBeNull();
      expect(disabledRow?.wake_endpoint).toBeNull();
      expect(disabledRow?.channel_id_hash).toBeNull();
      expect(disabledRow?.wake_seq).toBe(1);

      // Re-enable wake -> still preserves wake_seq = 1.
      owner.upsertManifest(makeWakeManifest({ manifest_version: 4 }));
      expect(owner.getManifestInternal("channel-a1b2c3d4")?.wake_enabled).toBe(true);
      expect(owner.getManifestInternal("channel-a1b2c3d4")?.wake_seq).toBe(1);

      // Demote owner (owner_agent_id moves to inst-peer) -> scrubs credentials immediately!
      owner.upsertManifest(
        makeWakeManifest({
          manifest_version: 5,
          owner_agent_id: "claude-code:inst-peer",
          wake_enabled: true,
          wake_token: TEST_WAKE_TOKEN,
        }),
      );
      const demotedRow = owner.getManifestInternal("channel-a1b2c3d4");
      expect(demotedRow?.wake_enabled).toBe(false);
      expect(demotedRow?.wake_token).toBeNull();
      expect(demotedRow?.wake_endpoint).toBeNull();
      expect(demotedRow?.channel_id_hash).toBeNull();

      // Re-promote and revoke -> deletes row & resets wake_seq to 0 when recreated.
      owner.upsertManifest(makeWakeManifest({ manifest_version: 6 }));
      owner.revokeManifest("channel-a1b2c3d4", 6);
      expect(owner.getManifestInternal("channel-a1b2c3d4")).toBeNull();

      owner.upsertManifest(makeWakeManifest({ manifest_version: 1 }));
      expect(owner.getManifestInternal("channel-a1b2c3d4")?.wake_seq).toBe(0);
    });

    it("never leaks wake_token or wake_endpoint in listManifests, getChannelState, audit.ts, or stderr logs", async () => {
      const stderrChunks: string[] = [];
      const stderrSpy = spyOn(process.stderr, "write").mockImplementation(
        ((chunk: string | Uint8Array) => {
          stderrChunks.push(
            typeof chunk === "string"
              ? chunk
              : new TextDecoder().decode(chunk),
          );
          return true;
        }) as typeof process.stderr.write,
      );
      cleanups.push(() => stderrSpy.mockRestore());

      const { owner } = createWakeHarness({
        instanceId: "inst-owner",
        fetchHandler: async () => new Response("unauthorized", { status: 401 }),
      });

      // Valid wake manifest
      owner.upsertManifest(makeWakeManifest());
      const manifests = owner.listManifests();
      const state = owner.getChannelState("channel-a1b2c3d4");

      expect(manifests[0]!.wake_enabled).toBe(true);
      expect(state.wake_enabled).toBe(true);

      const serializedSurface = JSON.stringify({ manifests, state });
      expect(serializedSurface).not.toContain(TEST_WAKE_TOKEN);
      expect(serializedSurface).not.toContain(VALID_WAKE_ENDPOINT);
      expect(serializedSurface).not.toContain("wake_token");
      expect(serializedSurface).not.toContain("wake_endpoint");
      expect(serializedSurface).not.toContain("channel_id_hash");

      // Invalid wake endpoint should fail closed without rejecting manifest or logging secrets
      owner.upsertManifest(
        makeWakeManifest({
          channel_id: "channel-bad-wake",
          wake_endpoint: "https://169.254.169.254/api/v1/p2p/wake",
          wake_token: "p2p_wk_super_secret_should_never_log",
        }),
      );
      expect(owner.getManifestInternal("channel-bad-wake")?.wake_enabled).toBe(false);
      expect(owner.getManifestInternal("channel-bad-wake")?.wake_token).toBeNull();

      // Trigger a failed wake (401) to exercise error logging path
      const posted = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground trigger 401 wake log",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: posted.spawned_run_ids[0]!,
        kind: "failed",
        error: "boom",
      });
      await flushMicrotasks();

      const stderrAll = stderrChunks.join("");
      expect(stderrAll).not.toContain(TEST_WAKE_TOKEN);
      expect(stderrAll).not.toContain("p2p_wk_super_secret_should_never_log");
      expect(stderrAll).not.toContain(VALID_WAKE_ENDPOINT);
      expect(stderrAll).not.toContain("169.254.169.254");

      // audit.ts redacts wake_token if ever passed in an audit event
      await appendAudit({
        ts: new Date().toISOString(),
        instance_id: "inst-owner",
        direction: "phone_to_cc",
        kind: "message",
        tool_name: `leak_check ${TEST_WAKE_TOKEN}`,
        approval: null,
        prompt_hash: sha256Hex("hello"),
        duration_ms: null,
        attachment_count: 0,
        attachment_bytes: 0,
        wake_token: TEST_WAKE_TOKEN,
        wake_endpoint: VALID_WAKE_ENDPOINT,
      } as unknown as Parameters<typeof appendAudit>[0]);

      const today = new Date().toISOString().slice(0, 10);
      const auditContent = readFileSync(
        join(getAuditDir(), `${today}.jsonl`),
        "utf8",
      );
      expect(auditContent).not.toContain(TEST_WAKE_TOKEN);
      expect(auditContent).not.toContain(VALID_WAKE_ENDPOINT);
      expect(auditContent).not.toContain('"wake_token"');
    });
  });

  // ─── AV4: Surface A Transitions, Multi-Thread wake_seq & Clients Gate ───

  describe("AV4: Surface A transition classification, channel-monotonic wake_seq & phone-presence guard", () => {
    it("suppresses all wakes when phone WebSocket is connected and emits strictly when clients.size === 0", async () => {
      let phoneConnected = true;
      let now = 1_796_890_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        connected: () => phoneConnected,
        nowMs: () => now,
      });
      owner.upsertManifest(makeWakeManifest());

      // While phone connected -> 0 wakes on approval park or completion
      const p1 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground start",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p1.spawned_run_ids[0]!,
        kind: "permission_request",
        prompt: "Allow edit?",
        toolName: "edit_file",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(0);

      // Disconnect phone -> next qualifying transition emits!
      phoneConnected = false;
      now += 60_000;
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p1.spawned_run_ids[0]!,
        kind: "failed",
        error: "tool failed",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body.event_type).toBe("action_needed");
    });

    it("wires hasConnectedPhoneClients and capabilities.p2pWakePush on real startHttpBridge", async () => {
      const savedApiKey = process.env.HITL_CHANNEL_API_KEY;
      process.env.HITL_CHANNEL_API_KEY = "wake-bridge-key";
      cleanups.push(() => {
        if (savedApiKey !== undefined) {
          process.env.HITL_CHANNEL_API_KEY = savedApiKey;
        } else {
          delete process.env.HITL_CHANNEL_API_KEY;
        }
      });

      let now = 1_796_890_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        nowMs: () => now,
      });
      owner.upsertManifest(makeWakeManifest());

      const server = startHttpBridge(
        { notification: async () => {} } as unknown as Server,
        {
          port: 0,
          p2pOwner: owner,
        },
      );
      cleanups.push(() => server.stop(true));

      const inst = (await (
        await fetch(`http://127.0.0.1:${server.port}/instance`)
      ).json()) as { capabilities: Record<string, unknown> };
      expect(inst.capabilities.p2pWakePush).toBe(true);

      // Connect a phone WS client -> clients.size === 1 -> wake suppressed
      const ws = new WebSocket(
        `ws://127.0.0.1:${server.port}/ws?api_key=wake-bridge-key`,
      );
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      await waitFor(() => clients.size === 1);

      const p1 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground online turn",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p1.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done online.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(0);

      // Disconnect phone WS -> clients.size === 0 -> wake fires!
      ws.close();
      await waitFor(() => clients.size === 0);

      now += 60_000;
      const p2 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground offline turn",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p2.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done offline.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body.event_type).toBe("thread_complete");
    });

    it("classifies every Surface A transition accurately and increments channel-monotonic wake_seq across threads", async () => {
      let now = 1_796_890_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        nowMs: () => now,
        wakeDebounceMs: 30_000,
      });
      owner.upsertManifest(makeWakeManifest({ turn_depth_limit: 2 }));

      // 1. User message to host agent -> suppressed (run_started only)
      const t1 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-1",
        senderAgentId: "user",
        content: "@foreground analyze",
      });
      const r1 = t1.spawned_run_ids[0]!;
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(0);

      // 2. Non-terminal streaming/progress events -> ALL suppressed
      for (const kind of [
        "started",
        "delta",
        "stream_delta",
        "tool_progress",
        "agent_message",
      ] as const) {
        owner.recordRunEvent({
          channelId: "channel-a1b2c3d4",
          runId: r1,
          kind,
          content: `progress ${kind}`,
        });
      }
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(0);

      // 3. permission_request -> approval_needed (seq = 1)
      const parked = owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: r1,
        kind: "permission_request",
        prompt: "Run rm?",
        toolName: "bash",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body).toEqual({
        channel_id_hash: computeP2pChannelIdHash(TEST_KEY_V1, "channel-a1b2c3d4"),
        event_type: "approval_needed",
        seq: 1,
        sent_at_ms: now,
      });
      expect(Object.keys(wakeCalls[0]!.body).sort()).toEqual([
        "channel_id_hash",
        "event_type",
        "sent_at_ms",
        "seq",
      ]);
      expect(wakeCalls[0]!.init.redirect).toBe("error");
      expect(wakeCalls[0]!.init.method).toBe("POST");
      expect(
        (wakeCalls[0]!.init.headers as Record<string, string>).Authorization,
      ).toBe(`Bearer ${TEST_WAKE_TOKEN}`);
      expect(wakeCalls[0]!.init.signal).toBeInstanceOf(AbortSignal);

      // 4. resolveApproval -> suppressed
      now += 35_000;
      owner.resolveApproval({
        channelId: "channel-a1b2c3d4",
        approvalId: parked.approval_id!,
        optionId: "allow",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);

      // 5. Intermediate handoff run_completed (@betapm spawned, remaining runs > 0) -> suppressed!
      const hop1 = owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: r1,
        kind: "completed",
        output: "@betapm please verify this draft.",
      });
      expect(hop1.spawned_run_ids!.length).toBe(1);
      const r2 = hop1.spawned_run_ids![0]!;
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);

      // 6. Idle terminal completion below turn_depth_limit (depth=1 < 2) -> thread_complete (seq = 2)
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: r2,
        kind: "completed",
        output: "Verified and ready.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(2);
      expect(wakeCalls[1]!.body.event_type).toBe("thread_complete");
      expect(wakeCalls[1]!.body.seq).toBe(2);

      // 7. Thread 2 starts at thread_seq = 1, finishes idle -> wake_seq = 3 (strictly monotonic across threads!)
      now += 35_000;
      const t2 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-2",
        senderAgentId: "user",
        content: "@foreground quick check",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: t2.spawned_run_ids[0]!,
        kind: "completed",
        output: "Quick check complete.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(3);
      expect(wakeCalls[2]!.body.event_type).toBe("thread_complete");
      expect(wakeCalls[2]!.body.seq).toBe(3);

      // 8. Thread 3 reaches turn_depth_limit (depth 0 -> 1 -> 2 == limit) -> action_needed (seq = 4)
      now += 35_000;
      const t3 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-3",
        senderAgentId: "user",
        content: "@foreground start chain",
      });
      const d0 = t3.spawned_run_ids[0]!;
      const d1 = owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: d0,
        kind: "completed",
        output: "@betapm hop 1",
      }).spawned_run_ids![0]!;
      const d2 = owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: d1,
        kind: "completed",
        output: "@foreground hop 2 (at depth limit)",
      }).spawned_run_ids![0]!;
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(3); // intermediate hops still suppressed!

      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: d2,
        kind: "completed",
        output: "Synthesized at depth cap.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(4);
      expect(wakeCalls[3]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[3]!.body.seq).toBe(4);

      // 9. run_failed -> action_needed (seq = 5)
      now += 35_000;
      const t4 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-4",
        senderAgentId: "user",
        content: "@foreground will fail",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: t4.spawned_run_ids[0]!,
        kind: "failed",
        error: "harness crashed",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(5);
      expect(wakeCalls[4]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[4]!.body.seq).toBe(5);

      // 10. run_queued_awaiting_phone (host mentions phone-local @researcher) -> action_needed (seq = 6)
      now += 35_000;
      const t5 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-5",
        senderAgentId: "user",
        content: "@foreground delegate to phone",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: t5.spawned_run_ids[0]!,
        kind: "completed",
        output: "@researcher look this up on device.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(6);
      expect(wakeCalls[5]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[5]!.body.seq).toBe(6);

      // 11. run_cancelled and stopThread -> suppressed
      now += 35_000;
      const t6 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-6",
        senderAgentId: "user",
        content: "@foreground cancel me",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: t6.spawned_run_ids[0]!,
        kind: "cancelled",
        reason: "user_cancelled",
      });
      owner.stopThread({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-6",
        reason: "stopped",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(6);

      // 12. postMessage with settlingRunId completing idle -> thread_complete (seq = 7)
      now += 35_000;
      const t7 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-7",
        senderAgentId: "user",
        content: "@foreground settle via postMessage",
      });
      owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "thread-7",
        senderAgentId: "claude-code:inst-owner",
        content: "Settled directly.",
        settlingRunId: t7.spawned_run_ids[0]!,
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(7);
      expect(wakeCalls[6]!.body.event_type).toBe("thread_complete");
      expect(wakeCalls[6]!.body.seq).toBe(7);
    });
  });

  // ─── AV4: 30s Per-Channel Debounce & Escalation Bypass ───────────────────

  describe("AV4: 30s per-channel debounce with priority escalation (thread_complete < action_needed < approval_needed)", () => {
    it("coalesces same/lower-priority bursts, escalates thread_complete -> action_needed -> approval_needed, and coalesces consecutive same-tier pings", async () => {
      let now = 1_796_890_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        nowMs: () => now,
        wakeDebounceMs: 30_000,
      });
      owner.upsertManifest(makeWakeManifest());

      // t = 0: thread_complete emits (seq 1)
      const p1 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-1",
        senderAgentId: "user",
        content: "@foreground task 1",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p1.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done 1.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body.event_type).toBe("thread_complete");

      // t = +2s: consecutive thread_complete inside 30s window -> suppressed
      now += 2_000;
      const p1b = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-1b",
        senderAgentId: "user",
        content: "@foreground task 1b",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p1b.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done 1b.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);

      // t = +5s: action_needed inside 30s window after thread_complete -> ESCALATES IMMEDIATELY! (seq 2)
      now += 3_000;
      const p2 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-2",
        senderAgentId: "user",
        content: "@foreground task 2",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p2.spawned_run_ids[0]!,
        kind: "failed",
        error: "err",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(2);
      expect(wakeCalls[1]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[1]!.body.seq).toBe(2);

      // t = +5.5s: consecutive action_needed inside 30s window -> COALESCED / suppressed!
      now += 500;
      owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-2",
        senderAgentId: "claude-code:inst-owner",
        content: "@user follow-up question while already action_needed",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(2);

      // t = +6s: approval_needed inside 30s window after action_needed -> ESCALATES IMMEDIATELY! (seq 3)
      now += 500;
      const p3 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-3",
        senderAgentId: "user",
        content: "@foreground task 3",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p3.spawned_run_ids[0]!,
        kind: "permission_request",
        prompt: "Approve deploy?",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(3);
      expect(wakeCalls[2]!.body.event_type).toBe("approval_needed");
      expect(wakeCalls[2]!.body.seq).toBe(3);

      // t = +10s (4s after approval): consecutive approval_needed -> COALESCED / suppressed!
      now += 4_000;
      const p4 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-4",
        senderAgentId: "user",
        content: "@foreground task 4",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p4.spawned_run_ids[0]!,
        kind: "permission_request",
        prompt: "Approve second deploy?",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(3);

      // t = +12s (6s after approval): action_needed cannot preempt approval_needed -> suppressed!
      now += 2_000;
      owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-4",
        senderAgentId: "claude-code:inst-owner",
        content: "@user can you also check this?",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(3);

      // t = +36s (30s after the escalation at +6s): debounce expires -> next wake emits! (seq 4)
      now += 24_000;
      const p5 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-5",
        senderAgentId: "user",
        content: "@foreground task 5",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p5.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done 5.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(4);
      expect(wakeCalls[3]!.body.event_type).toBe("thread_complete");
      expect(wakeCalls[3]!.body.seq).toBe(4);
    });

    it("emits action_needed when an agent tags the Human (Owner) via @handle or @user on completion, postMessage, or finalized segment, while passive completion stays thread_complete", async () => {
      let now = 1_796_891_000_000;
      const { owner, wakeCalls } = createWakeHarness({
        nowMs: () => now,
        wakeDebounceMs: 30_000,
      });
      owner.upsertManifest(
        makeWakeManifest({
          human_members: [
            {
              id: "human:uid-shingi",
              display_name: "Shingi",
              handle: "shingi",
              role: "owner",
            },
          ],
        }),
      );

      // 1. Agent completes with @shingi -> promotes thread_complete to action_needed (seq 1)
      const p1 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-owner-1",
        senderAgentId: "user",
        content: "@foreground check release readiness",
      });
      const r1 = owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p1.spawned_run_ids[0]!,
        kind: "completed",
        output: "@shingi ready to cut v2.1 — should we proceed?",
      });
      expect(r1.spawned_run_ids).toEqual([]);
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[0]!.body.seq).toBe(1);

      // 2. Proactive agent postMessage with @user -> emits action_needed (seq 2)
      now += 35_000;
      const proactive = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-owner-1",
        senderAgentId: "claude-code:inst-owner",
        content: "Hey @user, please confirm the staging URL.",
      });
      expect(proactive.spawned_run_ids).toEqual([]);
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(2);
      expect(wakeCalls[1]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[1]!.body.seq).toBe(2);

      // 3. Finalized mid-run agent_message segment with @shingi -> emits action_needed (seq 3)
      now += 35_000;
      const p3 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-owner-2",
        senderAgentId: "user",
        content: "@foreground run audit",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p3.spawned_run_ids[0]!,
        kind: "agent_message",
        segmentFinal: true,
        text: "**@shingi:** found a blocker, need your call.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(3);
      expect(wakeCalls[2]!.body.event_type).toBe("action_needed");
      expect(wakeCalls[2]!.body.seq).toBe(3);

      // 4. Passive completion without @user/@shingi (or only code-quoted `@user`) -> thread_complete (seq 4)
      now += 35_000;
      const p4 = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        threadId: "th-owner-3",
        senderAgentId: "user",
        content: "@foreground summarize logs",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p4.spawned_run_ids[0]!,
        kind: "completed",
        output: "All green. Note: never wrap `@user` or `@shingi` in backticks.",
      });
      await flushMicrotasks();
      expect(wakeCalls.length).toBe(4);
      expect(wakeCalls[3]!.body.event_type).toBe("thread_complete");
      expect(wakeCalls[3]!.body.seq).toBe(4);
    });
  });

  // ─── AV4: validateWakeEndpointUrl SSRF & Scheme Enforcement ──────────────

  describe("AV4: validateWakeEndpointUrl SSRF & scheme/path blocking", () => {
    it("accepts valid public HTTPS wake endpoints", () => {
      expect(
        validateWakeEndpointUrl("https://relay.hitlrelay.app/api/v1/p2p/wake"),
      ).toBe("https://relay.hitlrelay.app/api/v1/p2p/wake");
      expect(
        validateWakeEndpointUrl(
          "https://api.hitlrelay.app:8443/v2/api/v1/p2p/wake",
        ),
      ).toBe("https://api.hitlrelay.app:8443/v2/api/v1/p2p/wake");
      expect(
        validateWakeEndpointUrl("https://8.8.8.8/api/v1/p2p/wake"),
      ).toBe("https://8.8.8.8/api/v1/p2p/wake");
      expect(
        validateWakeEndpointUrl(
          "https://[2606:4700:4700::1111]/api/v1/p2p/wake",
        ),
      ).toBe("https://[2606:4700:4700::1111]/api/v1/p2p/wake");
    });

    it("rejects SSRF hosts, private/loopback/link-local/ULA/CGNAT/mapped-v6/unspecified IPs, bad paths, queries, fragments, credentials, and non-HTTPS", () => {
      const blocked = [
        // Metadata & link-local
        "https://169.254.169.254/api/v1/p2p/wake",
        "https://[fe80::1]/api/v1/p2p/wake",
        "https://[febf::1]/api/v1/p2p/wake",
        // Loopback
        "https://127.0.0.1/api/v1/p2p/wake",
        "https://127.0.0.2/api/v1/p2p/wake",
        "https://localhost/api/v1/p2p/wake",
        "https://sub.localhost/api/v1/p2p/wake",
        "https://[::1]/api/v1/p2p/wake",
        "https://0x7f000001/api/v1/p2p/wake",
        // RFC1918
        "https://10.0.0.1/api/v1/p2p/wake",
        "https://172.16.0.1/api/v1/p2p/wake",
        "https://172.31.255.255/api/v1/p2p/wake",
        "https://192.168.1.1/api/v1/p2p/wake",
        // CGNAT / Tailscale
        "https://100.64.1.2/api/v1/p2p/wake",
        "https://100.127.0.1/api/v1/p2p/wake",
        // ULA
        "https://[fc00::1]/api/v1/p2p/wake",
        "https://[fd12:3456::1]/api/v1/p2p/wake",
        // IPv4-mapped IPv6
        "https://[::ffff:127.0.0.1]/api/v1/p2p/wake",
        "https://[::ffff:169.254.169.254]/api/v1/p2p/wake",
        "https://[::ffff:8.8.8.8]/api/v1/p2p/wake",
        // Unspecified
        "https://0.0.0.0/api/v1/p2p/wake",
        "https://[::]/api/v1/p2p/wake",
        // IPv4 multicast & reserved/broadcast (224.0.0.0/4 & 240.0.0.0/4)
        "https://224.0.0.1/api/v1/p2p/wake",
        "https://239.255.255.255/api/v1/p2p/wake",
        "https://240.0.0.1/api/v1/p2p/wake",
        "https://255.255.255.255/api/v1/p2p/wake",
        // Non-HTTPS without opt-in
        "http://relay.hitlrelay.app/api/v1/p2p/wake",
        "http://127.0.0.1:8000/api/v1/p2p/wake",
        "http://localhost:8000/api/v1/p2p/wake",
        "ftp://relay.hitlrelay.app/api/v1/p2p/wake",
        // Credentials, query, fragment, bad path
        "https://user:pass@relay.hitlrelay.app/api/v1/p2p/wake",
        "https://relay.hitlrelay.app/api/v1/p2p/wake?foo=1",
        "https://relay.hitlrelay.app/api/v1/p2p/wake#frag",
        "https://relay.hitlrelay.app/api/v1/other",
        "https://relay.hitlrelay.app/api/v1/p2p/wake/extra",
        "not-a-url",
        "",
      ];

      for (const u of blocked) {
        expect(validateWakeEndpointUrl(u)).toBeNull();
      }
      expect(isBlockedWakeIp("224.0.0.1")).toBe(true);
      expect(isBlockedWakeIp("255.255.255.255")).toBe(true);
      expect(isBlockedWakeIp("34.117.59.81")).toBe(false);
    });

    it("allows strictly loopback HTTP only when HITL_ALLOW_INSECURE_WAKE_ENDPOINT=1 or allowInsecureLoopback=true", () => {
      process.env.HITL_ALLOW_INSECURE_WAKE_ENDPOINT = "1";
      expect(
        validateWakeEndpointUrl("http://127.0.0.1:8000/api/v1/p2p/wake"),
      ).toBe("http://127.0.0.1:8000/api/v1/p2p/wake");
      expect(
        validateWakeEndpointUrl("http://localhost:8000/api/v1/p2p/wake"),
      ).toBe("http://localhost:8000/api/v1/p2p/wake");
      expect(
        validateWakeEndpointUrl("http://[::1]:8000/api/v1/p2p/wake"),
      ).toBe("http://[::1]:8000/api/v1/p2p/wake");

      // Non-loopback or non-strict loopback still blocked even with opt-in!
      expect(
        validateWakeEndpointUrl("http://169.254.169.254/api/v1/p2p/wake"),
      ).toBeNull();
      expect(
        validateWakeEndpointUrl("http://127.0.0.2:8000/api/v1/p2p/wake"),
      ).toBeNull();
      expect(
        validateWakeEndpointUrl("http://relay.hitlrelay.app/api/v1/p2p/wake"),
      ).toBeNull();
      expect(
        validateWakeEndpointUrl("http://127.0.0.1:8000/wrong/path"),
      ).toBeNull();

      delete process.env.HITL_ALLOW_INSECURE_WAKE_ENDPOINT;
      expect(
        validateWakeEndpointUrl("http://127.0.0.1:8000/api/v1/p2p/wake", {
          allowInsecureLoopback: true,
        }),
      ).toBe("http://127.0.0.1:8000/api/v1/p2p/wake");
      expect(
        validateWakeEndpointUrl("http://127.0.0.1:8000/api/v1/p2p/wake", {
          allowInsecureLoopback: false,
        }),
      ).toBeNull();
    });

    it("blocks hostnames whose DNS resolves to blocked IPs (169.254.169.254, 10.0.0.5, ::1, empty, or DNS error) without calling fetchFn", async () => {
      const blockedCases: Array<{
        name: string;
        endpoint: string;
        lookup: () => Promise<Array<{ address: string; family?: number }>>;
      }> = [
        {
          name: "metadata_ip_nip_io",
          endpoint: "https://169.254.169.254.nip.io/api/v1/p2p/wake",
          lookup: async () => [{ address: "169.254.169.254", family: 4 }],
        },
        {
          name: "rfc1918_10_x",
          endpoint: "https://internal.attacker.test/api/v1/p2p/wake",
          lookup: async () => [{ address: "10.0.0.5", family: 4 }],
        },
        {
          name: "ipv6_loopback",
          endpoint: "https://loopback6.attacker.test/api/v1/p2p/wake",
          lookup: async () => [{ address: "::1", family: 6 }],
        },
        {
          name: "mixed_public_and_private_multi_record",
          endpoint: "https://dual.attacker.test/api/v1/p2p/wake",
          lookup: async () => [
            { address: "34.117.59.81", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ],
        },
        {
          name: "cgnat_tailscale_record",
          endpoint: "https://tailnet.attacker.test/api/v1/p2p/wake",
          lookup: async () => [{ address: "100.64.10.2", family: 4 }],
        },
        {
          name: "empty_dns_response",
          endpoint: "https://nxdomain.attacker.test/api/v1/p2p/wake",
          lookup: async () => [],
        },
        {
          name: "dns_lookup_throws",
          endpoint: "https://broken.attacker.test/api/v1/p2p/wake",
          lookup: async () => {
            throw new Error("ENOTFOUND");
          },
        },
      ];

      for (const tc of blockedCases) {
        let lookupCalls = 0;
        const { owner, wakeCalls } = createWakeHarness({
          wakeDnsLookupFn: async () => {
            lookupCalls++;
            return tc.lookup();
          },
        });
        owner.upsertManifest(
          makeWakeManifest({
            channel_id: `ch-${tc.name}`,
            wake_endpoint: tc.endpoint,
            channel_id_hash: computeP2pChannelIdHash(TEST_KEY_V1, `ch-${tc.name}`),
          }),
        );
        const p = owner.postMessage({
          channelId: `ch-${tc.name}`,
          senderAgentId: "user",
          content: "@foreground check dns ssrf",
        });
        owner.recordRunEvent({
          channelId: `ch-${tc.name}`,
          runId: p.spawned_run_ids[0]!,
          kind: "completed",
          output: "Done.",
        });
        await flushMicrotasks();

        expect(lookupCalls).toBe(1);
        expect(wakeCalls.length).toBe(0);
      }
    });

    it("allows hostname resolving exclusively to public IP (e.g. 34.117.59.81) and calls fetchFn", async () => {
      const resolvedHosts: string[] = [];
      const { owner, wakeCalls } = createWakeHarness({
        wakeDnsLookupFn: async (hostname) => {
          resolvedHosts.push(hostname);
          return [{ address: "34.117.59.81", family: 4 }];
        },
      });
      owner.upsertManifest(makeWakeManifest());

      const p = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground public dns check",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p.spawned_run_ids[0]!,
        kind: "completed",
        output: "Public DNS OK.",
      });
      await flushMicrotasks();

      expect(resolvedHosts).toEqual(["relay.hitlrelay.app"]);
      expect(wakeCalls.length).toBe(1);
      expect(wakeCalls[0]!.url).toBe(VALID_WAKE_ENDPOINT);
      expect(wakeCalls[0]!.body.event_type).toBe("thread_complete");
    });

    it("P1: aborts and suppresses wake if manifest disables wake, rotates token, demotes owner, revokes channel, or closes during async DNS lookup", async () => {
      const scenarios = [
        "disable_wake",
        "rotate_token",
        "demote_owner",
        "revoke_channel",
        "close_owner",
      ] as const;

      for (const scenario of scenarios) {
        let resolveDns!: (addrs: Array<{ address: string; family?: number }>) => void;
        let dnsStarted = false;
        const { owner, wakeCalls } = createWakeHarness({
          wakeDnsLookupFn: () => {
            dnsStarted = true;
            return new Promise((resolve) => {
              resolveDns = resolve;
            });
          },
        });
        const channelId = `ch-abort-${scenario}`;
        owner.upsertManifest(
          makeWakeManifest({
            channel_id: channelId,
            manifest_version: 1,
            channel_id_hash: computeP2pChannelIdHash(TEST_KEY_V1, channelId),
          }),
        );

        const p = owner.postMessage({
          channelId,
          senderAgentId: "user",
          content: "@foreground start before revocation",
        });
        owner.recordRunEvent({
          channelId,
          runId: p.spawned_run_ids[0]!,
          kind: "completed",
          output: "Finished while DNS pending.",
        });
        await waitFor(() => dnsStarted);

        // Mutate manifest / close owner while DNS lookup is still in flight!
        if (scenario === "disable_wake") {
          owner.upsertManifest(
            makeWakeManifest({
              channel_id: channelId,
              manifest_version: 2,
              wake_enabled: false,
              channel_id_hash: computeP2pChannelIdHash(TEST_KEY_V1, channelId),
            }),
          );
        } else if (scenario === "rotate_token") {
          owner.upsertManifest(
            makeWakeManifest({
              channel_id: channelId,
              manifest_version: 2,
              wake_token: "p2p_wk_rotated_new_token_1234567890abcdef",
              channel_id_hash: computeP2pChannelIdHash(TEST_KEY_V1, channelId),
            }),
          );
        } else if (scenario === "demote_owner") {
          owner.upsertManifest(
            makeWakeManifest({
              channel_id: channelId,
              manifest_version: 2,
              owner_agent_id: "claude-code:inst-peer",
              channel_id_hash: computeP2pChannelIdHash(TEST_KEY_V1, channelId),
            }),
          );
        } else if (scenario === "revoke_channel") {
          owner.revokeManifest(channelId, 1);
        } else if (scenario === "close_owner") {
          owner.close();
        }

        // Now resolve DNS with a valid public IP — wake MUST NOT be sent!
        resolveDns([{ address: "34.117.59.81", family: 4 }]);
        await flushMicrotasks(40);

        expect(wakeCalls.length).toBe(0);
      }
    });

    it("P1: aborts an in-flight HTTP wake immediately when manifest revokes/disables wake", async () => {
      let capturedSignal: AbortSignal | undefined;
      let fetchStarted = false;
      const { owner } = createWakeHarness({
        fetchHandler: async (url, init) => {
          if (!url.includes("/api/v1/p2p/wake")) {
            return new Response("ok", { status: 200 });
          }
          fetchStarted = true;
          capturedSignal = init.signal ?? undefined;
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(new Error("Aborted"));
            });
          });
        },
      });
      owner.upsertManifest(makeWakeManifest({ manifest_version: 1 }));

      const p = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground start inflight abort test",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done.",
      });
      await waitFor(() => fetchStarted);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      // Disabling wake aborts the active HTTP request immediately!
      owner.upsertManifest(
        makeWakeManifest({ manifest_version: 2, wake_enabled: false }),
      );
      expect(capturedSignal!.aborted).toBe(true);
    });

    it("P1: production pinned-IP transport pins the pre-validated IP & TLS servername without re-resolving DNS and blocks 3xx redirects", async () => {
      // 1. Verify P2pThreadOwner default production path passes pre-validated IP + servername via wakeTransportFn
      const dir = createTestTempDir("p2p-wake-pin-");
      let dnsLookupCount = 0;
      const capturedOptions: Array<Record<string, unknown>> = [];
      let capturedBody = "";

      const mockReqImpl = ((
        options: Record<string, unknown>,
        cb: (res: { statusCode?: number; resume: () => void }) => void,
      ) => {
        capturedOptions.push(options);
        const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
        return {
          on(ev: string, fn: (...args: unknown[]) => void) {
            (listeners[ev] ??= []).push(fn);
            return this;
          },
          end(chunk?: string) {
            capturedBody = chunk ?? "";
            cb({ statusCode: 202, resume: () => {} });
          },
          destroy() {},
        };
      }) as unknown as typeof http.request;

      const owner = new P2pThreadOwner({
        instanceId: "inst-owner",
        dbPath: join(dir, "p2p-channels-pin.db"),
        retryPollMs: 0,
        hasConnectedPhoneClients: () => false,
        wakeDnsLookupFn: async (hostname) => {
          dnsLookupCount++;
          expect(hostname).toBe("relay.hitlrelay.app");
          return [{ address: "34.117.59.81", family: 4 }];
        },
        wakeTransportFn: (params) =>
          sendPinnedWakeHttpRequest(params, { httpsRequest: mockReqImpl as never }),
      });
      owners.push(owner);
      owner.upsertManifest(makeWakeManifest());

      const p = owner.postMessage({
        channelId: "channel-a1b2c3d4",
        senderAgentId: "user",
        content: "@foreground pinned tls transport",
      });
      owner.recordRunEvent({
        channelId: "channel-a1b2c3d4",
        runId: p.spawned_run_ids[0]!,
        kind: "completed",
        output: "Done.",
      });
      await waitFor(() => capturedOptions.length === 1);

      expect(dnsLookupCount).toBe(1);
      const reqOpts = capturedOptions[0]!;
      expect(reqOpts.servername).toBe("relay.hitlrelay.app");
      expect((reqOpts.headers as Record<string, string>).Host).toBe(
        "relay.hitlrelay.app",
      );
      expect((reqOpts.headers as Record<string, string>).Authorization).toBe(
        `Bearer ${TEST_WAKE_TOKEN}`,
      );
      expect(JSON.parse(capturedBody).event_type).toBe("thread_complete");

      // Invoking the pinned lookup callback returns the exact pre-validated IP directly with 0 extra DNS lookups!
      const lookupFn = reqOpts.lookup as (
        host: string,
        opts: unknown,
        cb: (err: unknown, addr: unknown, fam?: number) => void,
      ) => void;
      expect(typeof lookupFn).toBe("function");
      let pinnedAddr: unknown;
      let pinnedFam: number | undefined;
      lookupFn("relay.hitlrelay.app", {}, (_err, addr, fam) => {
        pinnedAddr = addr;
        pinnedFam = fam;
      });
      expect(pinnedAddr).toBe("34.117.59.81");
      expect(pinnedFam).toBe(4);
      expect(dnsLookupCount).toBe(1);

      // Also supports { all: true } lookup mode (Node 20+/Bun)
      let pinnedAll: unknown;
      lookupFn("relay.hitlrelay.app", { all: true }, (_err, addrs) => {
        pinnedAll = addrs;
      });
      expect(pinnedAll).toEqual([{ address: "34.117.59.81", family: 4 }]);

      // 2. Verify 3xx redirect is blocked fail-closed (never followed)
      const redirectReqImpl = ((
        _options: Record<string, unknown>,
        cb: (res: { statusCode?: number; resume: () => void }) => void,
      ) => ({
        on() {
          return this;
        },
        end() {
          cb({ statusCode: 302, resume: () => {} });
        },
        destroy() {},
      })) as unknown as typeof http.request;

      await expect(
        sendPinnedWakeHttpRequest(
          {
            endpoint: VALID_WAKE_ENDPOINT,
            wakeToken: TEST_WAKE_TOKEN,
            body: "{}",
            signal: new AbortController().signal,
            pinnedAddress: { address: "34.117.59.81", family: 4 },
          },
          { httpsRequest: redirectReqImpl as never },
        ),
      ).rejects.toThrow("Redirect blocked");

      // 3. Real TCP round-trip using pinned IP against an unresolvable hostname ("rebind.invalid")
      let receivedHostHeader = "";
      let receivedPath = "";
      const srv = http.createServer((req, res) => {
        receivedHostHeader = req.headers.host ?? "";
        receivedPath = req.url ?? "";
        req.resume();
        res.writeHead(202, { "content-type": "application/json" });
        res.end('{"status":"accepted"}');
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
      const port = (srv.address() as { port: number }).port;

      const tcpRes = await sendPinnedWakeHttpRequest({
        endpoint: `http://rebind.invalid:${port}/api/v1/p2p/wake`,
        wakeToken: TEST_WAKE_TOKEN,
        body: JSON.stringify({ ok: true }),
        signal: new AbortController().signal,
        pinnedAddress: { address: "127.0.0.1", family: 4 },
      });
      expect(tcpRes.status).toBe(202);
      expect(receivedHostHeader).toBe(`rebind.invalid:${port}`);
      expect(receivedPath).toBe("/api/v1/p2p/wake");
    });
  });

  // ─── AV4: Fail-Open Resilience (401 / 429 / 500 / Timeout / DNS) ─────────

  describe("AV4: Fail-open resilience on relay outages", () => {
    it("completes multi-hop local P2P cleanly with zero errors and zero retries on 401, 429, 500, DNS error, and timeout", async () => {
      const modes = ["401", "429", "500", "dns", "timeout"] as const;
      let fetchCallIdx = 0;
      let now = 1_796_890_000_000;
      let abortedCount = 0;

      const { owner, wakeCalls } = createWakeHarness({
        nowMs: () => now,
        wakeDebounceMs: 1_000,
        wakeTimeoutMs: 60,
        fetchHandler: async (url, init) => {
          if (!url.includes("/api/v1/p2p/wake")) {
            return new Response(JSON.stringify({ accepted: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          const mode = modes[fetchCallIdx++]!;
          if (mode === "401") return new Response("unauth", { status: 401 });
          if (mode === "429") return new Response("rate limited", { status: 429 });
          if (mode === "500") return new Response("boom", { status: 500 });
          if (mode === "dns") {
            throw new TypeError("ENOTFOUND relay.hitlrelay.app");
          }
          // timeout mode: hang until AbortSignal fires
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              abortedCount++;
              reject(init.signal?.reason ?? new Error("TimeoutError"));
            });
          });
        },
      });
      owner.upsertManifest(makeWakeManifest());

      for (let i = 0; i < modes.length; i++) {
        now += 5_000;

        // Multi-hop local P2P turn: user -> owner -> peer -> completes
        const p = owner.postMessage({
          channelId: "channel-a1b2c3d4",
          threadId: `resilience-${modes[i]}`,
          senderAgentId: "user",
          content: `@foreground test ${modes[i]}`,
        });
        const hop = owner.recordRunEvent({
          channelId: "channel-a1b2c3d4",
          runId: p.spawned_run_ids[0]!,
          kind: "completed",
          output: "@betapm confirm",
        });
        const done = owner.recordRunEvent({
          channelId: "channel-a1b2c3d4",
          runId: hop.spawned_run_ids![0]!,
          kind: "completed",
          output: `Completed cleanly despite ${modes[i]}.`,
        });
        expect(done.status).toBe("accepted");
      }

      // Wait long enough for the 60ms timeout wake to abort cleanly.
      await flushMicrotasks(150);

      // Exactly 1 fetch per mode — zero retries!
      expect(wakeCalls.length).toBe(modes.length);
      expect(abortedCount).toBe(1);

      // All threads persisted cleanly in SQLite despite relay failures.
      const state = owner.getChannelState("channel-a1b2c3d4") as {
        threads: Array<{ thread_id: string }>;
        active_thread_runs: unknown[];
      };
      expect(state.threads.length).toBe(modes.length);
      expect(state.active_thread_runs.length).toBe(0);
    });
  });
});
