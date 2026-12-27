import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  clients,
  type P2pPeerHandler,
  replyBuffer,
  startHttpBridge,
} from "../http_bridge.js";
import {
  MAX_P2P_PAYLOAD_BYTES,
  P2pThreadOwner,
  signP2pRequest,
} from "../p2p_thread_owner.js";
import type { P2pChannelMember, QuestionAnswer, QuestionSpec } from "../types.js";
import { createTestTempDir } from "./test_temp_dir.js";

const API_KEY = "p2p-bridge-test-key";
const P2P_KEY = "b7Y8x2K9mQ4pR1vN6wT0zC3fH5jL8sD2aE4gU7iO9kM";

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

function makeMembers(ownerUrl: string, peerUrl: string): P2pChannelMember[] {
  return [
    {
      agent_id: "claude-code:inst-owner",
      name: "Foreground_hitl@mac",
      system_alias: "foreground",
      kind: "hostAgent",
      harness: "agy",
      mode: "daemon",
      instance_id: "inst-owner",
      peer_url: ownerUrl,
      base_agent_soul: "Owner lead.",
      role_or_description: "Lead",
    },
    {
      agent_id: "claude-code:inst-peer",
      name: "Beta PM",
      system_alias: "betapm",
      kind: "hostAgent",
      harness: "claude-code",
      mode: "channel",
      instance_id: "inst-peer",
      peer_url: peerUrl,
      base_agent_soul: "Peer PM.",
      role_or_description: "PM",
    },
    {
      agent_id: "local-researcher-1",
      name: "Researcher",
      system_alias: "researcher",
      kind: "local",
      harness: null,
      mode: null,
      instance_id: null,
      peer_url: null,
      base_agent_soul: "Local researcher.",
      role_or_description: "Research",
    },
  ];
}

describe("SPEC-HITL-APP-10848 Slice 1A — HTTP & WS Bridge P2P Routes", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  let savedApiKey: string | undefined;

  beforeEach(() => {
    savedApiKey = process.env.HITL_CHANNEL_API_KEY;
    process.env.HITL_CHANNEL_API_KEY = API_KEY;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    clients.clear();
    replyBuffer.drain();
    if (savedApiKey !== undefined) {
      process.env.HITL_CHANNEL_API_KEY = savedApiKey;
    } else {
      delete process.env.HITL_CHANNEL_API_KEY;
    }
  });

  function mockServer(): Server {
    return { notification: async () => {} } as unknown as Server;
  }

  function createBridgeWithOwner(opts?: {
    instanceId?: string;
    selfAgentId?: string;
    peerUrl?: string | null;
    networkInterfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
    corruptDb?: boolean;
    omitOwner?: boolean;
    onP2pPeerRunStart?: P2pPeerHandler;
    onP2pPeerRunMessage?: P2pPeerHandler;
    onP2pPeerRunCancel?: P2pPeerHandler;
  }) {
    const dir = createTestTempDir("p2p-bridge-");
    let owner: P2pThreadOwner | null = null;
    if (!opts?.omitOwner) {
      const dbPath = join(dir, `p2p-${opts?.instanceId ?? "owner"}.db`);
      if (opts?.corruptDb) {
        writeFileSync(dbPath, "CORRUPTED_BYTES_NOT_SQLITE", { mode: 0o600 });
      }
      owner = new P2pThreadOwner({
        instanceId: opts?.instanceId ?? "inst-owner",
        dbPath,
        selfAgentId: opts?.selfAgentId ?? "claude-code:inst-owner",
        peerUrl: opts?.peerUrl ?? null,
        retryPollMs: 0,
      });
      cleanups.push(() => owner!.close());
    }

    const server = startHttpBridge(mockServer(), {
      port: 0,
      peerUrl: opts?.peerUrl,
      networkInterfaces: opts?.networkInterfaces,
      p2pOwner: owner,
      onP2pPeerRunStart: opts?.onP2pPeerRunStart,
      onP2pPeerRunMessage: opts?.onP2pPeerRunMessage,
      onP2pPeerRunCancel: opts?.onP2pPeerRunCancel,
    });
    cleanups.push(() => server.stop(true));
    return { server, owner, baseUrl: `http://127.0.0.1:${server.port}` };
  }

  it("exposes peerUrl and capabilities.p2pChannels on GET /instance and emits WS hello frame ONLY for p2p_channels clients", async () => {
    const { baseUrl, server } = createBridgeWithOwner({
      peerUrl: "http://100.64.20.5:8790",
    });

    const instRes = await fetch(`${baseUrl}/instance`);
    expect(instRes.status).toBe(200);
    const inst = (await instRes.json()) as Record<string, unknown>;
    expect(inst.peerUrl).toBe("http://100.64.20.5:8790");
    expect((inst.capabilities as Record<string, unknown>).p2pChannels).toBe(true);

    // Connect two WS clients: one legacy (no p2p_channels) and one upgraded
    const legacyFrames: Array<Record<string, unknown>> = [];
    const p2pFrames: Array<Record<string, unknown>> = [];

    const openWs = async (sink: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?api_key=${API_KEY}`);
      cleanups.push(() => ws.close());
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        sink.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };
      return ws;
    };

    const wsLegacy = await openWs(legacyFrames);
    const wsP2p = await openWs(p2pFrames);

    wsLegacy.send(
      JSON.stringify({
        type: "client_hello",
        proto: 3,
        features: ["choices_settled"],
      }),
    );
    wsP2p.send(
      JSON.stringify({
        type: "client_hello",
        proto: 4,
        features: ["p2p_channels"],
      }),
    );

    await waitFor(() => p2pFrames.some((f) => f.type === "hello"));
    await new Promise((r) => setTimeout(r, 40));

    expect(legacyFrames.length).toBe(0);
    const hello = p2pFrames.find((f) => f.type === "hello")!;
    expect(hello.mode).toBe("channel");
    expect(hello.harness).toBe("claude-code");
    expect(hello.peer_url).toBe("http://100.64.20.5:8790");
    expect((hello.capabilities as Record<string, unknown>).p2pChannels).toBe(true);
  });

  it("handles WS p2p_channel_manifest, p2p_post_message, live p2p_thread_event broadcast, p2p_stop_thread, and revoke", async () => {
    const { server } = createBridgeWithOwner({
      peerUrl: "http://100.64.20.5:8790",
    });

    const p2pFrames: Array<Record<string, unknown>> = [];
    const legacyFrames: Array<Record<string, unknown>> = [];

    const openWs = async (sink: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?api_key=${API_KEY}`);
      cleanups.push(() => ws.close());
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        sink.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      };
      return ws;
    };

    await openWs(legacyFrames);
    const ws = await openWs(p2pFrames);
    ws.send(
      JSON.stringify({
        type: "client_hello",
        proto: 4,
        features: ["p2p_channels"],
      }),
    );
    await waitFor(() => p2pFrames.some((f) => f.type === "hello"));

    // Push manifest over WS
    ws.send(
      JSON.stringify({
        type: "p2p_channel_manifest",
        request_id: "req-m1",
        channel_id: "ch-ws-1",
        manifest_version: 1,
        name: "empire-leads",
        charter: "Cite files.",
        lead_agent_id: "claude-code:inst-owner",
        owner_agent_id: "claude-code:inst-owner",
        turn_depth_limit: 4,
        channel_p2p_key: P2P_KEY,
        members: makeMembers("http://100.64.20.5:8790", "http://100.64.20.6:8789"),
      }),
    );
    await waitFor(() =>
      p2pFrames.some((f) => f.type === "p2p_channel_manifest_ack"),
    );
    const ack = p2pFrames.find((f) => f.type === "p2p_channel_manifest_ack")!;
    expect(ack.channel_id).toBe("ch-ws-1");
    expect(ack.manifest_version).toBe(1);
    expect(ack.peer_url).toBe("http://100.64.20.5:8790");

    // Post message via WS -> receives ack AND live p2p_thread_event (legacy socket gets ZERO)
    ws.send(
      JSON.stringify({
        type: "p2p_post_message",
        request_id: "req-p1",
        channel_id: "ch-ws-1",
        content: "@betapm review PR #88",
      }),
    );
    await waitFor(
      () =>
        p2pFrames.some((f) => f.type === "p2p_post_message_ack") &&
        p2pFrames.some((f) => f.type === "p2p_thread_event"),
    );
    const postAck = p2pFrames.find((f) => f.type === "p2p_post_message_ack")!;
    expect(postAck.status).toBe("accepted");
    expect(legacyFrames.length).toBe(0);

    // Stop thread via WS
    ws.send(
      JSON.stringify({
        type: "p2p_stop_thread",
        request_id: "req-s1",
        channel_id: "ch-ws-1",
        thread_id: postAck.thread_id,
        reason: "done",
      }),
    );
    await waitFor(() => p2pFrames.some((f) => f.type === "p2p_stop_thread_ack"));
    const stopAck = p2pFrames.find((f) => f.type === "p2p_stop_thread_ack")!;
    expect(stopAck.stop_generation).toBe(1);

    // Revoke manifest via WS
    ws.send(
      JSON.stringify({
        type: "p2p_channel_manifest_revoke",
        request_id: "req-r1",
        channel_id: "ch-ws-1",
        manifest_version: 2,
      }),
    );
    await waitFor(() =>
      p2pFrames.some((f) => f.type === "p2p_channel_manifest_revoke_ack"),
    );
    const revokeAck = p2pFrames.find(
      (f) => f.type === "p2p_channel_manifest_revoke_ack",
    )!;
    expect(revokeAck.revoked).toBe(true);
  });

  it("returns 503 p2p_store_unavailable when store is corrupt or omitted and 413 on > 2 MiB payload", async () => {
    const corrupt = createBridgeWithOwner({ corruptDb: true });
    const resCorrupt = await fetch(`${corrupt.baseUrl}/p2p/channels/ch-1/state`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(resCorrupt.status).toBe(503);
    expect((await resCorrupt.json()) as Record<string, unknown>).toMatchObject({
      error: "p2p_store_unavailable",
    });

    const omitted = createBridgeWithOwner({ omitOwner: true });
    const resOmitted = await fetch(`${omitted.baseUrl}/p2p/peers/run_start`, {
      method: "POST",
      body: JSON.stringify({ run_id: "r1" }),
    });
    expect(resOmitted.status).toBe(503);
    expect((await resOmitted.json()) as Record<string, unknown>).toMatchObject({
      error: "p2p_store_unavailable",
    });

    // Oversized > 2 MiB body returns 413 payload_too_large BEFORE HMAC/JSON parse
    const healthy = createBridgeWithOwner();
    const oversized = "x".repeat(MAX_P2P_PAYLOAD_BYTES + 1024);
    const res413 = await fetch(`${healthy.baseUrl}/p2p/channels/ch-1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_KEY}` },
      body: oversized,
    });
    expect(res413.status).toBe(413);
    expect((await res413.json()) as Record<string, unknown>).toMatchObject({
      error: "payload_too_large",
    });
  });

  it("exercises full two-bridge P2P round-trip (Owner <-> Peer with ZERO phones connected) + approval, local hop claim, and phone-only guards", async () => {
    const peerStarts: Array<Record<string, unknown>> = [];
    const peerMessages: Array<Record<string, unknown>> = [];
    const peerCancels: Array<Record<string, unknown>> = [];

    const peer = createBridgeWithOwner({
      instanceId: "inst-peer",
      selfAgentId: "claude-code:inst-peer",
      onP2pPeerRunStart(payload) {
        peerStarts.push(payload);
        return { accepted: true, run_id: payload.run_id };
      },
      onP2pPeerRunMessage(payload) {
        peerMessages.push(payload);
        return { accepted: true };
      },
      onP2pPeerRunCancel(payload) {
        peerCancels.push(payload);
        return { accepted: true };
      },
    });

    const ownerBridge = createBridgeWithOwner({
      instanceId: "inst-owner",
      selfAgentId: "claude-code:inst-owner",
    });

    const ownerUrl = ownerBridge.baseUrl;
    const peerUrl = peer.baseUrl;
    ownerBridge.owner!.setPeerUrl(ownerUrl);
    peer.owner!.setPeerUrl(peerUrl);

    const manifest = {
      channel_id: "ch-live-1",
      manifest_version: 1,
      name: "empire-leads",
      charter: "Stay local.",
      lead_agent_id: "claude-code:inst-owner",
      owner_agent_id: "claude-code:inst-owner",
      turn_depth_limit: 4,
      channel_p2p_key: P2P_KEY,
      members: makeMembers(ownerUrl, peerUrl),
    };
    ownerBridge.owner!.upsertManifest(manifest);
    peer.owner!.upsertManifest(manifest);

    // 1. Phone posts message mentioning @betapm (remote peer) and @researcher (local hop)
    expect(clients.size).toBe(0);
    const postRes = await fetch(`${ownerUrl}/p2p/channels/ch-live-1/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_id: "u-evt-1",
        content: "@betapm and @researcher run P2P audit",
      }),
    });
    expect(postRes.status).toBe(200);
    const posted = (await postRes.json()) as {
      thread_id: string;
      spawned_run_ids: string[];
    };
    expect(posted.spawned_run_ids.length).toBe(2);

    // Owner delivers HMAC-signed POST /p2p/peers/run_start to Peer with ZERO phones connected!
    await waitFor(() => peerStarts.length === 1);
    const peerRunId = String(peerStarts[0]!.run_id);
    expect(peerStarts[0]!.channel_id).toBe("ch-live-1");

    // 2. Peer parks a multi-question survey via HMAC-signed POST /p2p/channels/:id/runs/:runId/events
    const questions: QuestionSpec[] = [
      {
        header: "Deploy",
        question: "Proceed with rollout?",
        choices: ["Yes", "No"],
      },
    ];
    const parkPath = `/p2p/channels/ch-live-1/runs/${peerRunId}/events`;
    const parkBody = JSON.stringify({
      event_id: "peer-park-1",
      kind: "permission_request",
      choices_id: "c-1",
      prompt: "Confirm rollout",
      questions,
      stop_generation: 0,
    });
    const parkRes = await fetch(`${ownerUrl}${parkPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signP2pRequest({
          channelId: "ch-live-1",
          senderAgentId: "claude-code:inst-peer",
          manifestVersion: 1,
          key: P2P_KEY,
          method: "POST",
          pathAndQuery: parkPath,
          rawBodyBytes: parkBody,
        }),
      },
      body: parkBody,
    });
    expect(parkRes.status).toBe(200);
    const parked = (await parkRes.json()) as {
      status: string;
      approval_id: string;
    };
    expect(parked.status).toBe("parked");

    // 3. Peer MUST NOT be allowed to resolve its own human approval (403 phone_auth_required)
    const resolvePath = `/p2p/channels/ch-live-1/approvals/${parked.approval_id}/resolve`;
    const peerResolveBody = JSON.stringify({ option_id: "Yes" });
    const forbiddenResolve = await fetch(`${ownerUrl}${resolvePath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signP2pRequest({
          channelId: "ch-live-1",
          senderAgentId: "claude-code:inst-peer",
          manifestVersion: 1,
          key: P2P_KEY,
          method: "POST",
          pathAndQuery: resolvePath,
          rawBodyBytes: peerResolveBody,
        }),
      },
      body: peerResolveBody,
    });
    expect(forbiddenResolve.status).toBe(403);
    expect(
      ((await forbiddenResolve.json()) as Record<string, unknown>).error,
    ).toBe("phone_auth_required");

    // 4. Phone resolves approval with lossless answers[] -> Owner delivers /p2p/peers/run_message to Peer!
    const answers: QuestionAnswer[] = [{ header: "Deploy", selected: ["Yes"] }];
    const phoneResolve = await fetch(`${ownerUrl}${resolvePath}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ event_id: "phone-res-1", answers, cancelled: false }),
    });
    expect(phoneResolve.status).toBe(200);
    await waitFor(() => peerMessages.length === 1);
    expect(peerMessages[0]!.answers).toEqual(answers);

    // 5. Phone syncs, sees queued_phone_hops, and claims local hop
    const syncRes = await fetch(
      `${ownerUrl}/p2p/channels/ch-live-1/threads/sync?limit=50`,
      { headers: { authorization: `Bearer ${API_KEY}` } },
    );
    expect(syncRes.status).toBe(200);
    const syncData = (await syncRes.json()) as {
      queued_phone_hops: Array<{ run_id: string }>;
      events: Array<{ thread_seq: number }>;
    };
    expect(syncData.queued_phone_hops.length).toBe(1);
    const localRunId = syncData.queued_phone_hops[0]!.run_id;

    const claimRes = await fetch(
      `${ownerUrl}/p2p/channels/ch-live-1/runs/${localRunId}/claim`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${API_KEY}` },
      },
    );
    expect(claimRes.status).toBe(200);
    expect(((await claimRes.json()) as Record<string, unknown>).status).toBe(
      "claimed",
    );

    // 6. Peer fetches GET /p2p/channels/ch-live-1/state via HMAC (zero key leakage)
    const statePath = "/p2p/channels/ch-live-1/state";
    const stateRes = await fetch(`${ownerUrl}${statePath}`, {
      method: "GET",
      headers: signP2pRequest({
        channelId: "ch-live-1",
        senderAgentId: "claude-code:inst-peer",
        manifestVersion: 1,
        key: P2P_KEY,
        method: "GET",
        pathAndQuery: statePath,
        rawBodyBytes: "",
      }),
    });
    expect(stateRes.status).toBe(200);
    const stateText = await stateRes.text();
    expect(stateText).not.toContain(P2P_KEY);
    expect(stateText).not.toContain("channel_p2p_key");

    // 7. Phone stops thread -> Owner delivers HMAC-signed POST /p2p/peers/run_cancel to Peer!
    const stopRes = await fetch(
      `${ownerUrl}/p2p/channels/ch-live-1/threads/${posted.thread_id}/stop`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ event_id: "stop-1", reason: "test_stop" }),
      },
    );
    expect(stopRes.status).toBe(200);
    await waitFor(() => peerCancels.length === 1);
    expect(peerCancels[0]!.stop_generation).toBe(1);
    expect(peerCancels[0]!.close_session).toBe(true);
  });

  it("advertises WSL2 tailscale0 over mirrored eth0 and honors caller-verified Tailscale Host header on /instance, WS hello, and manifest ack", async () => {
    function iface(
      address: string,
      internal = false,
      family: "IPv4" | "IPv6" = "IPv4",
    ): NetworkInterfaceInfo {
      return {
        address,
        netmask: family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::",
        family,
        mac: "00:00:00:00:00:00",
        internal,
        cidr: `${address}/24`,
      } as NetworkInterfaceInfo;
    }

    const savedPeerEnv = process.env.HITL_CHANNEL_PEER_URL;
    delete process.env.HITL_CHANNEL_PEER_URL;
    cleanups.push(() => {
      if (savedPeerEnv !== undefined) {
        process.env.HITL_CHANNEL_PEER_URL = savedPeerEnv;
      } else {
        delete process.env.HITL_CHANNEL_PEER_URL;
      }
    });

    const wslAndDualTailscaleIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      lo: [iface("127.0.0.1", true)],
      en0: [iface("192.168.1.50", false)],
      eth0: [iface("100.75.35.94", false)],
      tailscale0: [iface("100.117.217.90", false)],
      utun4: [iface("100.120.50.104", false)],
    };

    const { baseUrl, server, owner } = createBridgeWithOwner({
      networkInterfaces: wslAndDualTailscaleIfaces,
    });
    const port = server.port!;
    // Simulate server.ts / daemon.ts boot-time auto-resolved peerUrl
    owner!.setPeerUrl(`http://100.117.217.90:${port}`, { autoResolved: true });

    // 1. Default GET /instance (Host: 127.0.0.1:<port>) picks tailscale0 over eth0
    const defaultRes = await fetch(`${baseUrl}/instance`);
    expect(defaultRes.status).toBe(200);
    expect(((await defaultRes.json()) as Record<string, unknown>).peerUrl).toBe(
      `http://100.117.217.90:${port}`,
    );

    // 2. Caller-verified local Tailscale Host header wins over boot-time auto-resolved IP
    const verifiedTsRes = await fetch(`${baseUrl}/instance`, {
      headers: { host: `100.120.50.104:${port}` },
    });
    expect(verifiedTsRes.status).toBe(200);
    expect(
      ((await verifiedTsRes.json()) as Record<string, unknown>).peerUrl,
    ).toBe(`http://100.120.50.104:${port}`);

    // 3. Local LAN Host header does NOT downgrade Tailscale peerUrl
    const lanRes = await fetch(`${baseUrl}/instance`, {
      headers: { host: `192.168.1.50:${port}` },
    });
    expect(lanRes.status).toBe(200);
    expect(((await lanRes.json()) as Record<string, unknown>).peerUrl).toBe(
      `http://100.117.217.90:${port}`,
    );

    // 4. Spoofed / external / unbound CGNAT Host headers are ignored (fail-closed)
    for (const badHost of [
      `100.99.99.99:${port}`,
      `8.8.8.8:${port}`,
      `evil.com:${port}`,
    ]) {
      const spoofRes = await fetch(`${baseUrl}/instance`, {
        headers: { host: badHost },
      });
      expect(spoofRes.status).toBe(200);
      expect(((await spoofRes.json()) as Record<string, unknown>).peerUrl).toBe(
        `http://100.117.217.90:${port}`,
      );
    }

    // 5. WS upgrade with caller-verified Tailscale Host propagates into WS hello & manifest ack
    const wsFrames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?api_key=${API_KEY}`, {
      headers: { Host: `100.120.50.104:${port}` },
    } as unknown as string[]);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });
    ws.onmessage = (ev) => {
      wsFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };

    ws.send(
      JSON.stringify({
        type: "client_hello",
        proto: 4,
        features: ["p2p_channels"],
      }),
    );
    await waitFor(() => wsFrames.some((f) => f.type === "hello"));
    const hello = wsFrames.find((f) => f.type === "hello")!;
    expect(hello.peer_url).toBe(`http://100.120.50.104:${port}`);

    ws.send(
      JSON.stringify({
        type: "p2p_channel_manifest",
        request_id: "req-host-ack",
        channel_id: "ch-host-ack",
        manifest_version: 1,
        name: "empire-leads",
        lead_agent_id: "claude-code:inst-owner",
        owner_agent_id: "claude-code:inst-owner",
        turn_depth_limit: 4,
        channel_p2p_key: P2P_KEY,
        members: makeMembers(
          `http://100.120.50.104:${port}`,
          `http://100.117.217.90:${port}`,
        ),
      }),
    );
    await waitFor(() =>
      wsFrames.some((f) => f.type === "p2p_channel_manifest_ack"),
    );
    const ack = wsFrames.find((f) => f.type === "p2p_channel_manifest_ack")!;
    expect(ack.peer_url).toBe(`http://100.120.50.104:${port}`);

    // 6. Explicit HITL_CHANNEL_PEER_URL env override beats Host header on /instance
    process.env.HITL_CHANNEL_PEER_URL = "https://wsl-box.tail99.ts.net:8789/";
    const envOverrideRes = await fetch(`${baseUrl}/instance`, {
      headers: { host: `100.120.50.104:${port}` },
    });
    expect(envOverrideRes.status).toBe(200);
    expect(
      ((await envOverrideRes.json()) as Record<string, unknown>).peerUrl,
    ).toBe("https://wsl-box.tail99.ts.net:8789");
    delete process.env.HITL_CHANNEL_PEER_URL;

    // 7. Explicit non-auto-resolved owner.setPeerUrl(...) (used by tests) is preserved intact
    owner!.setPeerUrl(`http://127.0.0.1:${port}`);
    const explicitOwnerRes = await fetch(`${baseUrl}/instance`, {
      headers: { host: `100.120.50.104:${port}` },
    });
    expect(explicitOwnerRes.status).toBe(200);
    expect(
      ((await explicitOwnerRes.json()) as Record<string, unknown>).peerUrl,
    ).toBe(`http://127.0.0.1:${port}`);
  });
});
