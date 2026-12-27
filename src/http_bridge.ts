import { mkdir } from "node:fs/promises";
import { homedir, type NetworkInterfaceInfo } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { sendChannelNotification } from "./notification.js";
import { ChoicesPayload, HitlAttachment, HitlMessage, HitlWebSocket, HitlWebSocketData, HostRunEventOption, InstanceCapabilities, P2pChannelManifestFrame, QuestionAnswer, QuestionSpec, ReplyPayload, ToolStepSummary } from "./types.js";
import { createPairingRequest, consumePairingCode, validatePairingCode } from "./pairing.js";
import { addToAllowlist, isTokenAllowed, hashToken } from "./allowlist.js";
import { askForPhoneDetails, takePhoneDetails } from "./phone_status.js";
import { getIdentity, resolveAdvertisedPeerUrl } from "./identity.js";
import { FrameCorrelator } from "./correlator.js";
import { appendAudit, appendBufferDrainAudit, sha256Hex, stableStringify, summariseAttachments, type BufferDrainAuditLine } from "./audit.js";
import { ReplyBuffer } from "./reply_buffer.js";
import { handleFileLink, kFileLinkPrefix, tidyFileInbox } from "./file_links.js";
import {
  MAX_P2P_PAYLOAD_BYTES,
  normalizeP2pToolProgressPayload,
  P2P_HEADER_CHANNEL,
  P2P_HEADER_SIGNATURE,
  P2pHttpError,
  P2pStoreUnavailableError,
  type P2pRunEventKind,
  type P2pThreadOwner,
  type P2pVerifiedRequest,
  readBoundedBody,
} from "./p2p_thread_owner.js";

export const clients = new Set<HitlWebSocket>();

// SPEC-HITL-CC-001 §4.2 — single correlator instance shared with server.ts so
// inbound `tool_call_result` / `list_tools_result` frames can resolve waiters.
export const correlator = new FrameCorrelator();

// SPEC-HITL-CC-001 Phase 4 AC#26 — per-instance ReplyBuffer. Replies that
// arrive while no WS clients are connected get queued here and drained on the
// next WS reconnect (see `drainBufferToClient` + the WS `open` handler).
export const replyBuffer = new ReplyBuffer();

export function wsSendAccepted(ws: HitlWebSocket, data: string): boolean {
  try {
    // Bun queues the frame on backpressure (-1). Only 0 means it was dropped.
    return ws.send(data) !== 0;
  } catch {
    return false;
  }
}

export interface UnicastResult {
  delivered: boolean;
  targetDevice?: string;
  error?: string;
}

export interface DeliverChoicesResult {
  delivered: boolean;
  buffered?: boolean;
  deliveredCount: number;
  targetDevice?: string;
  targetDevices: string[];
  error?: string;
}

export type CorrelatedUnicastResult<T> =
  | {
      delivered: true;
      targetDevice?: string;
      waiter: Promise<T>;
      /** The connection the frame went out on. */
      phone: HitlWebSocket;
    }
  | {
      delivered: false;
      targetDevice?: string;
      error: string;
    };

function parseTimestampMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * When somebody last wrote from or tapped on each phone, by phone id. The app closes its
 * connection whenever it goes to the background, so this has to outlive the connection.
 * Kept for as long as the channel runs.
 */
const lastUseByPhone = new Map<string, string>();

/** Nothing for the old shared API key: several phones can use that one. */
function phoneIdOf(ws: HitlWebSocket): string | undefined {
  return ws.data?.deviceKey === LEGACY_API_KEY_DEVICE ? undefined : ws.data?.tokenHash;
}

function notePhoneUse(ws: HitlWebSocket, nowIso: string): void {
  if (ws.data) ws.data.lastInteractionAt = nowIso;
  const id = phoneIdOf(ws);
  if (id) lastUseByPhone.set(id, nowIso);
}

/** Give a new connection what is known about its phone: its last use, and its place in line. */
function recognisePhone(ws: HitlWebSocket): void {
  const id = phoneIdOf(ws);
  if (!id || !ws.data) return;
  ws.data.lastInteractionAt ??= lastUseByPhone.get(id);
  const earlier = Array.from(clients).find(
    (other) => other !== ws && other.readyState === 1 && phoneIdOf(other) === id,
  );
  ws.data.phoneConnectedAt = earlier?.data?.phoneConnectedAt ?? earlier?.data?.connectedAt;
}

function compareClients(a: HitlWebSocket, b: HitlWebSocket): number {
  const phoneSince = (ws: HitlWebSocket) =>
    parseTimestampMs(ws.data?.phoneConnectedAt ?? ws.data?.connectedAt);
  return (
    parseTimestampMs(b.data?.lastInteractionAt) - parseTimestampMs(a.data?.lastInteractionAt) ||
    phoneSince(a) - phoneSince(b) ||
    // Two connections of one phone: the older may be dead already.
    parseTimestampMs(b.data?.connectedAt) - parseTimestampMs(a.data?.connectedAt)
  );
}

/**
 * The connection that gets calls naming no phone, or the one of a phone given by tokenHash.
 *
 * That is the phone somebody last wrote from or tapped on (`lastInteractionAt`). While it is
 * away, the one used before it. When none was ever used, the one connected longest, so a
 * phone that merely connects never takes over. Heartbeats (`lastSeen`) do not count.
 */
export function getMostRecentlyActiveClient(targetDevice?: string): HitlWebSocket | undefined {
  const openClients = Array.from(clients).filter((ws) => ws.readyState === 1);
  if (openClients.length === 0) return undefined;

  openClients.sort(compareClients);

  if (targetDevice) {
    const exact = openClients.find((ws) => ws.data?.tokenHash === targetDevice);
    if (exact) return exact;

    const prefixMatches = openClients.filter((ws) => {
      const hash = ws.data?.tokenHash;
      return hash && hash.startsWith(targetDevice);
    });

    if (prefixMatches.length > 0) {
      const uniqueHashes = new Set(prefixMatches.map((ws) => ws.data?.tokenHash));
      if (uniqueHashes.size === 1) {
        return prefixMatches[0];
      }
    }
    return undefined;
  }

  return openClients[0];
}

/**
 * Unicast a JSON request-shaped (Class B) frame to a single targeted client.
 * If `targetDevice` is omitted, see `getMostRecentlyActiveClient` for which phone gets it.
 */
export function unicastFrame(frame: Record<string, unknown>, targetDevice?: string): UnicastResult {
  const client = getMostRecentlyActiveClient(targetDevice);
  if (!client) {
    return {
      delivered: false,
      error: targetDevice
        ? `device '${targetDevice}' not found or not connected`
        : "no_phone_connected",
    };
  }
  const raw = JSON.stringify(frame);
  const ok = wsSendAccepted(client, raw);
  const deviceId = client.data?.tokenHash ?? "unknown";
  return {
    delivered: ok,
    targetDevice: deviceId,
    ...(ok ? {} : { error: `failed to send frame to device ${deviceId}` }),
  };
}

/**
 * Select one client, register its full device ID with the correlator, then send
 * on that same socket. Keeping these operations together prevents both a
 * second-selection race and a fast response arriving before registration.
 */
export function unicastCorrelatedFrame<T>(
  frame: Record<string, unknown>,
  requestId: string,
  timeoutMs: number,
  targetDevice?: string,
): CorrelatedUnicastResult<T> {
  const client = getMostRecentlyActiveClient(targetDevice);
  if (!client) {
    return {
      delivered: false,
      error: targetDevice
        ? `device '${targetDevice}' not found or not connected`
        : "no_phone_connected",
    };
  }

  const deviceId = client.data?.tokenHash;
  const waiter = correlator.register<T>(requestId, timeoutMs, deviceId);
  // A failed synchronous send rejects below before the caller can await.
  waiter.catch(() => {});

  const ok = wsSendAccepted(client, JSON.stringify(frame));
  if (!ok) {
    const error = `failed to send frame to device ${deviceId ?? "unknown"}`;
    correlator.reject(requestId, new Error(error));
    return {
      delivered: false,
      targetDevice: deviceId,
      error,
    };
  }

  return {
    delivered: true,
    targetDevice: deviceId,
    waiter,
    phone: client,
  };
}

function toChoicesPayload(frame: Record<string, unknown>): ChoicesPayload | null {
  if (
    frame.type !== "choices" ||
    typeof frame.id !== "string" ||
    frame.id.length === 0 ||
    typeof frame.content !== "string" ||
    !Array.isArray(frame.choices) ||
    !frame.choices.every((c): c is string => typeof c === "string") ||
    typeof frame.multiSelect !== "boolean" ||
    typeof frame.ts !== "string"
  ) {
    return null;
  }
  return frame as unknown as ChoicesPayload;
}

/**
 * Deliver a `choices` frame (interactive user choices or ACP permission prompt).
 * Buffers in `replyBuffer` for reliable ACK commit + reconnect replay (while
 * preserving explicit `targetDevice` unicast isolation and failing clearly
 * when an unknown explicit `targetDevice` is requested).
 * Unicasts to `targetDevice` when explicitly specified, and mirrors to all
 * open sockets when `targetDevice` is omitted.
 */
export function deliverChoicesFrame(
  frame: Record<string, unknown>,
  targetDevice?: string,
): DeliverChoicesResult {
  const explicit =
    typeof targetDevice === "string" && targetDevice.trim().length > 0
      ? targetDevice.trim()
      : undefined;
  const bufferedPayload = toChoicesPayload(frame);

  if (explicit) {
    const client = getMostRecentlyActiveClient(explicit);
    if (!client) {
      const knownKey = replyBuffer.resolveKnownDeviceKey(explicit);
      if (knownKey && bufferedPayload) {
        replyBuffer.push(bufferedPayload, { targetDevices: new Set([knownKey]) });
        return {
          delivered: true,
          buffered: true,
          deliveredCount: 0,
          targetDevice: knownKey,
          targetDevices: [knownKey],
        };
      }
      return {
        delivered: false,
        deliveredCount: 0,
        targetDevices: [],
        error: `device '${explicit}' not found or not connected`,
      };
    }

    const deviceKey = getClientDeviceKey(client);
    const deviceId = client.data?.tokenHash ?? deviceKey ?? "unknown";
    if (bufferedPayload && deviceKey) {
      replyBuffer.push(bufferedPayload, { targetDevices: new Set([deviceKey]) });
    }
    const ok = wsSendAccepted(client, JSON.stringify(frame));
    if (!ok) {
      if (bufferedPayload && deviceKey) {
        return {
          delivered: true,
          buffered: true,
          deliveredCount: 0,
          targetDevice: deviceId,
          targetDevices: [deviceId],
        };
      }
      return {
        delivered: false,
        deliveredCount: 0,
        targetDevice: deviceId,
        targetDevices: [],
        error: `failed to send frame to device ${deviceId}`,
      };
    }
    return {
      delivered: true,
      deliveredCount: 1,
      targetDevice: deviceId,
      targetDevices: [deviceId],
    };
  }

  if (bufferedPayload) {
    replyBuffer.push(bufferedPayload);
  }

  const raw = JSON.stringify(frame);
  const targetDevices: string[] = [];
  let openCount = 0;
  for (const ws of clients) {
    if (ws.readyState === 1) {
      openCount++;
      if (wsSendAccepted(ws, raw)) {
        targetDevices.push(ws.data?.tokenHash ?? "unknown");
      }
    }
  }
  if (targetDevices.length === 0) {
    if (bufferedPayload) {
      return {
        delivered: true,
        buffered: true,
        deliveredCount: 0,
        targetDevices: [],
      };
    }
    return {
      delivered: false,
      deliveredCount: 0,
      targetDevices: [],
      error:
        openCount === 0
          ? "no_phone_connected"
          : "failed to send choices frame to any connected client",
    };
  }
  return {
    delivered: true,
    deliveredCount: targetDevices.length,
    ...(targetDevices.length === 1 ? { targetDevice: targetDevices[0] } : {}),
    targetDevices,
  };
}

/**
 * Class B request frame delivery — unicasts to exactly one client.
 * Wrapper around `unicastFrame` for compatibility with callers.
 */
export function broadcastFrame(frame: Record<string, unknown>, targetDevice?: string): number {
  const result = unicastFrame(frame, targetDevice);
  return result.delivered ? 1 : 0;
}

/**
 * Generate a new device token (UUID).
 */
function generateDeviceToken(): string {
  return globalThis.crypto.randomUUID();
}

const LEGACY_API_KEY_DEVICE = "__api_key__";

export function getClientDeviceKey(ws: HitlWebSocket): string | undefined {
  if (typeof ws.data?.deviceKey === "string" && ws.data.deviceKey.length > 0) {
    return ws.data.deviceKey;
  }
  if (typeof ws.data?.tokenHash === "string" && ws.data.tokenHash.length > 0) {
    return ws.data.tokenHash;
  }
  return undefined;
}

/**
 * Check authentication using either:
 * - Legacy API key (for backward compatibility during transition)
 * - Device token from allowlist (new auth method)
 */
async function isAuthenticated(
  req: Request,
  url = new URL(req.url),
): Promise<{
  valid: boolean;
  reason?: string;
  tokenHash?: string;
  deviceKey?: string;
}> {
  const authHeader = req.headers.get("authorization");
  const urlToken = url.searchParams.get("token");
  const urlApiKey = url.searchParams.get("api_key");
  const apiKey = process.env.HITL_CHANNEL_API_KEY ?? "";

  // Extract Bearer token
  let token: string | undefined;
  if (authHeader?.startsWith("Bearer ")) {
    token = authHeader.slice(7);
  } else if (urlToken) {
    token = urlToken;
  } else if (urlApiKey) {
    // Legacy API key support (for backward compatibility)
    if (apiKey && urlApiKey === apiKey) {
      return { valid: true, deviceKey: LEGACY_API_KEY_DEVICE };
    }
  }

  if (!token) {
    return { valid: false, reason: "missing_token" };
  }

  // Check if token is in allowlist
  if (await isTokenAllowed(token)) {
    const tokenHash = hashToken(token);
    return { valid: true, tokenHash, deviceKey: tokenHash };
  }

  // Fallback to legacy API key
  if (apiKey && token === apiKey) {
    return {
      valid: true,
      tokenHash: hashToken(token),
      deviceKey: LEGACY_API_KEY_DEVICE,
    };
  }

  return { valid: false, reason: "invalid_token" };
}

export interface BroadcastReplyOptions {
  acpSessionId?: string | null;
  turnId?: string | null;
  isTurnFinal?: boolean;
  toolSteps?: ToolStepSummary[];
  excludeFeature?: string;
}

export function broadcastReply(
  text: string,
  messageId?: string,
  agentId?: string,
  attachments?: HitlAttachment[],
  opts?: BroadcastReplyOptions,
): string {
  const id = `r${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload: ReplyPayload = {
    type: "reply",
    text,
    content: text,
    id,
    message_id: messageId,
    agent_id: agentId,
    ts: new Date().toISOString(),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(typeof opts?.acpSessionId === "string" && opts.acpSessionId.length > 0
      ? { acpSessionId: opts.acpSessionId }
      : {}),
    ...(typeof opts?.turnId === "string" && opts.turnId.length > 0
      ? { turnId: opts.turnId }
      : {}),
    ...(typeof opts?.isTurnFinal === "boolean"
      ? { isTurnFinal: opts.isTurnFinal }
      : {}),
    ...(Array.isArray(opts?.toolSteps) && opts.toolSteps.length > 0
      ? { toolSteps: opts.toolSteps }
      : {}),
  };

  const excludeFeature = opts?.excludeFeature;
  let shouldBuffer = true;
  let excludedDeviceKeys: Set<string> | undefined;
  if (excludeFeature) {
    const openClients = Array.from(clients).filter((ws) => ws.readyState === 1);
    const hasExcludedClient = openClients.some(
      (ws) =>
        ws.data?.features instanceof Set && ws.data.features.has(excludeFeature),
    );
    const hasLegacyOpenClient = openClients.some(
      (ws) =>
        !(
          ws.data?.features instanceof Set &&
          ws.data.features.has(excludeFeature)
        ),
    );
    shouldBuffer = !hasExcludedClient || hasLegacyOpenClient;
    if (shouldBuffer && hasExcludedClient) {
      excludedDeviceKeys = new Set<string>();
      const legacyKeys = new Set<string>();
      for (const ws of openClients) {
        const key = getClientDeviceKey(ws);
        if (!key) continue;
        if (
          ws.data?.features instanceof Set &&
          ws.data.features.has(excludeFeature)
        ) {
          excludedDeviceKeys.add(key);
        } else {
          legacyKeys.add(key);
        }
      }
      for (const lk of legacyKeys) {
        excludedDeviceKeys.delete(lk);
      }
      if (excludedDeviceKeys.size === 0) {
        excludedDeviceKeys = undefined;
      }
    }
  }

  // Always push to buffer first to guarantee redundancy (unless suppressed for
  // excluded-only streaming clients).
  if (shouldBuffer) {
    replyBuffer.push(
      payload,
      excludedDeviceKeys ? { excludeDevices: excludedDeviceKeys } : undefined,
    );
  }

  const rawPayload = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === 1) {
      if (
        excludeFeature &&
        ws.data?.features instanceof Set &&
        ws.data.features.has(excludeFeature)
      ) {
        continue;
      }
      wsSendAccepted(ws, rawPayload);
    }
  }
  return id;
}

/**
 * Broadcast an ephemeral Phase-3 control frame ONLY to open sockets that
 * declared `feature` during `client_hello`. Never touches `replyBuffer` and
 * never sends to legacy sockets without `client_hello`.
 */
export function broadcastToCapable(
  feature: string,
  frame: Record<string, unknown>,
): number {
  const raw = JSON.stringify(frame);
  let sent = 0;
  for (const ws of Array.from(clients)) {
    if (
      ws.readyState === 1 &&
      ws.data?.features instanceof Set &&
      ws.data.features.has(feature)
    ) {
      if (wsSendAccepted(ws, raw)) {
        sent++;
      }
    }
  }
  return sent;
}

/**
 * Unicast a Phase-3 control frame to a single open socket that completed
 * `client_hello` (and optionally declared `requiredFeature`). Never touches
 * `replyBuffer`.
 */
export function sendControlToClient(
  ws: HitlWebSocket,
  frame: Record<string, unknown>,
  requiredFeature?: string,
): boolean {
  if (ws.readyState !== 1) return false;
  if (!(ws.data?.features instanceof Set)) return false;
  if (requiredFeature && !ws.data.features.has(requiredFeature)) return false;
  return wsSendAccepted(ws, JSON.stringify(frame));
}

/**
 * SPEC-HITL-CC-001 Phase 4 AC#26 — synchronously send buffered replies to
 * `ws` in arrival order, removing each entry from `buffer` ONLY AFTER
 * `ws.send` succeeds (peek + per-entry commit). If `ws.readyState`
 * transitions out of OPEN mid-loop, remaining entries stay in the buffer
 * for replay on the next reconnect.
 *
 * This function is intentionally synchronous (no awaits) so that callers
 * invoking it from a Bun WS `open` handler are guaranteed all sends finish
 * before any subsequent `broadcastReply` call can race on the new client —
 * Bun runs handlers single-threaded and cannot interleave between
 * `clients.add(ws)` and this loop's completion.
 *
 * Returns `{sent, oldestQueuedAt}`. `oldestQueuedAt` is null when `sent === 0`.
 */
export function drainBufferToClientSync(
  ws: HitlWebSocket,
  buffer: ReplyBuffer = replyBuffer,
): { sent: number; oldestQueuedAt: number | null } {
  const deviceKey = getClientDeviceKey(ws);
  const peeked = buffer.peekForDevice(deviceKey);
  if (peeked.length === 0) return { sent: 0, oldestQueuedAt: null };
  // sequence-sort puts the earliest-pushed entry first, but under clock
  // rollback that entry's queuedAt is NOT necessarily the minimum — scan
  // the whole peek to find the true oldest wall-clock value for audit.
  let oldestQueuedAt = peeked[0]!.queuedAt;
  for (const e of peeked) {
    if (e.queuedAt < oldestQueuedAt) oldestQueuedAt = e.queuedAt;
  }
  let sent = 0;
  for (const entry of peeked) {
    if (ws.readyState !== 1) break;
    // entry.raw is the JSON.stringify(payload) cached at push time —
    // re-using it avoids re-serializing on every reconnect.
    if (!wsSendAccepted(ws, entry.raw)) break;
    sent++;
  }
  return { sent, oldestQueuedAt: sent > 0 ? oldestQueuedAt : null };
}

/**
 * Async wrapper around drainBufferToClientSync that also emits the
 * `phone_offline_buffer_drain` audit line. The `audit` parameter is
 * injected for test isolation. Returns the number of entries actually sent
 * to `ws` (matches the value of `replies_drained` in the emitted audit line).
 */
export async function drainBufferToClient(
  ws: HitlWebSocket,
  buffer: ReplyBuffer = replyBuffer,
  audit: (line: BufferDrainAuditLine) => Promise<void> = appendBufferDrainAudit,
  nowMs: () => number = () => Date.now(),
): Promise<number> {
  const { sent, oldestQueuedAt } = drainBufferToClientSync(ws, buffer);
  if (sent === 0 || oldestQueuedAt === null) return 0;
  const oldestSeconds = Math.max(0, Math.floor((nowMs() - oldestQueuedAt) / 1000));
  const deviceId = getClientDeviceKey(ws);
  await audit({
    ts: new Date().toISOString(),
    instance_id: process.env.HITL_INSTANCE_ID ?? "unknown",
    event: "phone_offline_buffer_drain",
    replies_drained: sent,
    oldest_buffered_seconds: oldestSeconds,
    ...(deviceId ? { device_id: deviceId } : {}),
  });
  return sent;
}

/**
 * Sanitize a phone-supplied attachment filename so it cannot escape the
 * inbox directory via path traversal (inbound sibling of #25 outbound
 * allowlist hardening). Basename-only; strip leading dots / null bytes /
 * residual path separators. Falls back to `fallback` when the result is
 * empty or not a safe single path segment.
 */
export function sanitizeAttachmentFileName(
  fileName: string | undefined,
  fallback: string,
): string {
  if (!fileName || typeof fileName !== "string") return fallback;
  // Normalize Windows separators then take basename (handles absolute + ../).
  // Note: on some platforms basename("/") is "/" (not ""); strip separators
  // explicitly so join(inbox, name) can never collapse to the inbox dir.
  const base = basename(fileName.replace(/\\/g, "/"));
  const cleaned = base
    .replace(/^\.+/, "")
    .replace(/\0/g, "")
    .replace(/[/\\]/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

function extensionFromMediaType(
  mediaType: string | undefined,
  isImage: boolean,
): string {
  const raw = mediaType?.includes("/")
    ? (mediaType.split("/")[1]?.split(";")[0] ?? "")
    : "";
  const ext = raw.replace(/[^a-zA-Z0-9]/g, "");
  if (ext) return ext;
  return isImage ? "jpg" : "bin";
}

/**
 * Save attachments (images + files) to the inbox directory and return
 * updated content with file paths appended as `[Image: …]` / `[File: …]`.
 *
 * Every attachment with non-empty `data` is persisted — not just `type=image`.
 * Phone codec (SPEC-HITL-CC-001 Phase 6 AC#31) stamps `type: "file"` for
 * non-image mimes; silent fall-through was the #36 bug.
 */
export async function processAttachments(
  message: string,
  attachments?: HitlAttachment[],
): Promise<string> {
  if (!attachments || attachments.length === 0) return message;

  const inboxDir = join(
    process.env.HOME?.trim() || homedir(),
    ".claude",
    "channels",
    "hitl-channel",
    "inbox",
  );
  await mkdir(inboxDir, { recursive: true });
  const resolvedInbox = resolve(inboxDir);

  let contentForNotification = message;

  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== "object") {
      process.stderr.write(
        `[hitl-channel] Skipping attachment (invalid entry)\n`,
      );
      continue;
    }

    if (!attachment.data || typeof attachment.data !== "string") {
      process.stderr.write(
        `[hitl-channel] Skipping attachment (missing data): type=${attachment.type ?? "unknown"} fileName=${attachment.fileName ?? "(none)"}\n`,
      );
      continue;
    }

    const isImage = attachment.type === "image";
    const ext = extensionFromMediaType(attachment.media_type, isImage);
    const fallback = isImage
      ? `img_${Date.now()}.${ext}`
      : `file_${Date.now()}.${ext}`;
    const fileName = sanitizeAttachmentFileName(attachment.fileName, fallback);
    // Reject residual separator / empty segments even if sanitize regresses.
    if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
      process.stderr.write(
        `[hitl-channel] Skipping attachment (unsafe fileName after sanitize): fileName=${fileName}\n`,
      );
      continue;
    }
    const filePath = join(inboxDir, fileName);
    const resolvedPath = resolve(filePath);

    // Only allow strict child files of the inbox — not the inbox dir itself
    // (e.g. join(inbox, "/") / join(inbox, "") collapsing to inboxDir) and
    // not anything outside it.
    const inboxPrefix = resolvedInbox.endsWith(sep)
      ? resolvedInbox
      : resolvedInbox + sep;
    const isStrictChild =
      resolvedPath.startsWith(inboxPrefix) &&
      resolvedPath.length > inboxPrefix.length;
    if (!isStrictChild) {
      process.stderr.write(
        `[hitl-channel] Skipping attachment (path not a strict inbox child): fileName=${fileName}\n`,
      );
      continue;
    }

    let buffer: Buffer;
    try {
      buffer = Buffer.from(attachment.data, "base64");
    } catch (err) {
      process.stderr.write(
        `[hitl-channel] Skipping attachment (base64 decode failed): fileName=${fileName} ${err instanceof Error ? err.message : err}\n`,
      );
      continue;
    }

    await Bun.write(filePath, buffer);

    const marker = isImage ? "Image" : "File";
    contentForNotification += `\n\n[${marker}: ${filePath}]`;
    process.stderr.write(
      `[hitl-channel] Saved ${isImage ? "image" : "file"}: ${filePath} (${buffer.length} bytes)\n`,
    );
  }

  return contentForNotification;
}

export type InteractionMode = "voice" | "text";

const VOICE_MODE_DEFAULT_SESSION = "*";
// SPEC-HITL-APP-10841 Phase 3 — per-(deviceKey, normalizedSessionId) voice loop state.
// Owned in http_bridge so both channel and daemon modes share one source of truth.
// Value is `true` for active voice mode, or `false` for a per-session text opt-out
// that overrides an active `"*"` wildcard without disabling other sessions on the device.
const voiceModeByDevice = new Map<string, Map<string, boolean>>();
const voiceModeEpochByDevice = new Map<string, number>();

export function getVoiceModeEpoch(deviceKey?: string | null): number {
  const devKey = normalizeVoiceDeviceKey(deviceKey);
  if (!devKey) return 0;
  return voiceModeEpochByDevice.get(devKey) ?? 0;
}

function bumpVoiceModeEpoch(devKey: string): void {
  voiceModeEpochByDevice.set(devKey, (voiceModeEpochByDevice.get(devKey) ?? 0) + 1);
}

function normalizeInteractionMode(raw: unknown): InteractionMode | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "voice" || trimmed === "text") {
    return trimmed;
  }
  return undefined;
}

function normalizeVoiceSessionId(sessionId?: string | null): string | undefined {
  if (typeof sessionId !== "string") return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeVoiceDeviceKey(deviceKey?: string | null): string | undefined {
  if (typeof deviceKey !== "string") return undefined;
  const trimmed = deviceKey.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractInboundSessionId(body: HitlMessage): string | undefined {
  const raw =
    (body as Record<string, unknown>).sessionId ??
    (body as Record<string, unknown>).acpSessionId ??
    body.metadata?.sessionId ??
    body.metadata?.acpSessionId;
  return normalizeVoiceSessionId(typeof raw === "string" ? raw : undefined);
}

export function setVoiceModeState(
  deviceKey: string,
  enabled: boolean,
  sessionId?: string | null,
): void {
  const devKey = normalizeVoiceDeviceKey(deviceKey);
  if (!devKey) return;
  const normSid = normalizeVoiceSessionId(sessionId);

  if (enabled) {
    let sessions = voiceModeByDevice.get(devKey);
    if (!sessions) {
      sessions = new Map<string, boolean>();
      voiceModeByDevice.set(devKey, sessions);
    }
    if (!normSid) {
      // Enabling device-wide wildcard clears any prior per-session text opt-outs.
      for (const [sid, active] of Array.from(sessions.entries())) {
        if (!active) sessions.delete(sid);
      }
      sessions.set(VOICE_MODE_DEFAULT_SESSION, true);
    } else {
      sessions.set(normSid, true);
    }
    bumpVoiceModeEpoch(devKey);
    return;
  }

  clearVoiceModeForDevice(devKey, normSid);
}

export function clearVoiceModeForDevice(
  deviceKey: string,
  sessionId?: string | null,
): void {
  const devKey = normalizeVoiceDeviceKey(deviceKey);
  if (!devKey) return;
  const normSid = normalizeVoiceSessionId(sessionId);
  if (!normSid) {
    if (voiceModeByDevice.delete(devKey)) {
      bumpVoiceModeEpoch(devKey);
    }
    return;
  }
  const sessions = voiceModeByDevice.get(devKey);
  if (!sessions) return;
  if (sessions.get(VOICE_MODE_DEFAULT_SESSION) === true) {
    // Preserve device-wide wildcard for other sessions while explicitly opting
    // this session out into text mode.
    sessions.set(normSid, false);
    bumpVoiceModeEpoch(devKey);
    return;
  }
  const deleted = sessions.delete(normSid);
  let anyActive = false;
  for (const active of sessions.values()) {
    if (active) {
      anyActive = true;
      break;
    }
  }
  if (!anyActive) {
    voiceModeByDevice.delete(devKey);
  }
  if (deleted || !anyActive) {
    bumpVoiceModeEpoch(devKey);
  }
}

function deviceHasVoiceForSession(
  sessions: Map<string, boolean>,
  normalizedSessionId?: string,
): boolean {
  if (sessions.size === 0) return false;
  if (normalizedSessionId !== undefined) {
    const explicit = sessions.get(normalizedSessionId);
    if (explicit !== undefined) {
      return explicit;
    }
    return sessions.get(VOICE_MODE_DEFAULT_SESSION) === true;
  }
  for (const active of sessions.values()) {
    if (active) return true;
  }
  return false;
}

export function isVoiceModeActive(
  sessionId?: string,
  deviceKey?: string,
): boolean {
  const normSid = normalizeVoiceSessionId(sessionId);
  const devKey = normalizeVoiceDeviceKey(deviceKey);
  if (devKey !== undefined) {
    const sessions = voiceModeByDevice.get(devKey);
    if (!sessions) return false;
    return deviceHasVoiceForSession(sessions, normSid);
  }
  for (const sessions of voiceModeByDevice.values()) {
    if (deviceHasVoiceForSession(sessions, normSid)) {
      return true;
    }
  }
  return false;
}

export function resetVoiceModeStateForTests(): void {
  voiceModeByDevice.clear();
  voiceModeEpochByDevice.clear();
}

export interface InboundMessage {
  text: string;
  attachments?: HitlAttachment[];
  meta: Record<string, unknown>;
  senderDeviceId?: string;
  senderDeviceKey?: string;
  sessionId?: string;
  voiceModeEpoch?: number;
}

const INTERACTIVE_CONTROL_FRAMES = new Set([
  "session_new",
  "session_resume",
  "session_set_model",
  "cancel_turn",
  "host_run_start",
  "host_run_message",
  "host_run_cancel",
  "p2p_post_message",
  "p2p_stop_thread",
  "p2p_resolve_approval",
]);

function touchClientInteraction(tokenHash: string, nowIso: string): void {
  lastUseByPhone.set(tokenHash, nowIso);
  for (const ws of Array.from(clients)) {
    if (ws.readyState === 1 && ws.data?.tokenHash === tokenHash) {
      ws.data.lastSeen = nowIso;
      ws.data.lastInteractionAt = nowIso;
    }
  }
}

export interface InboundHandlers {
  onInbound(input: InboundMessage): Promise<{ acpSessionId?: string | null } | void>;
  onPairingCode(code: string): void | Promise<void>;
  onClientOpen?(send: (frame: Record<string, unknown>) => boolean): void;
  onClientHello?(ws: HitlWebSocket): void | Promise<void>;
  onControlFrame?(ws: HitlWebSocket, frame: Record<string, unknown>): void | Promise<void>;
}

export type { InstanceCapabilities };

export type P2pPeerHandler = (
  payload: Record<string, unknown>,
  verified: P2pVerifiedRequest,
) =>
  | Promise<Response | Record<string, unknown> | void>
  | Response
  | Record<string, unknown>
  | void;

export interface HttpBridgeOptions {
  port?: number;
  mode?: "channel" | "daemon";
  harness?: string;
  capabilities?: Partial<InstanceCapabilities>;
  /**
   * When provided (daemon and server entrypoints), persists un-ACKed replies
   * and known devices to `<getChannelHome()>/reply-outbox-<safeId>.jsonl`.
   * When omitted (isolated unit tests), resets `replyBuffer` in memory.
   */
  replyOutboxInstanceId?: string;
  /** Optional explicit advertised peer URL override (defaults to resolveAdvertisedPeerUrl). */
  peerUrl?: string | null;
  /** Optional network interface snapshot override for peerUrl discovery (primarily for tests). */
  networkInterfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Optional SPEC-HITL-APP-10848 SQLite-WAL Thread Owner instance. */
  p2pOwner?: P2pThreadOwner | null;
  /** Optional peer execution hooks for `/p2p/peers/*` routes. */
  onP2pPeerRunStart?: P2pPeerHandler;
  onP2pPeerRunMessage?: P2pPeerHandler;
  onP2pPeerRunCancel?: P2pPeerHandler;
}

export interface NormalizedInbound {
  text: string;
  rawMessage: string;
  attachments?: HitlAttachment[];
  metadata?: Record<string, any>;
  meta: Record<string, unknown>;
  isEmpty: boolean;
}

function isInboundHandlers(target: Server | InboundHandlers): target is InboundHandlers {
  return (
    typeof (target as InboundHandlers).onInbound === "function" &&
    typeof (target as InboundHandlers).onPairingCode === "function"
  );
}

/**
 * Shared normaliser for both `POST /` and WebSocket chat frames so metadata
 * flattening, `batch_id -> request_id` mapping, `client_message_id`, and
 * `questions_batch_response` formatting match identically across transports.
 */
export function normalizeInboundPayload(body: HitlMessage): NormalizedInbound {
  const rawMessage =
    typeof body.message === "string" && body.message.length > 0
      ? body.message
      : typeof body.content === "string"
        ? body.content
        : String(body.message ?? body.content ?? "");
  const senderId = String(body.sender_id ?? "unknown");
  const agentId = body.agent_id ? String(body.agent_id) : undefined;
  const attachments = body.attachments;
  const clientMessageId =
    typeof body.id === "string" && body.id.length > 0 ? body.id : undefined;

  const choicesId =
    typeof body.choices_id === "string" && body.choices_id.trim().length > 0
      ? body.choices_id.trim()
      : typeof body.metadata?.choices_id === "string" &&
          body.metadata.choices_id.trim().length > 0
        ? body.metadata.choices_id.trim()
        : undefined;
  const optionId =
    typeof body.option_id === "string" && body.option_id.trim().length > 0
      ? body.option_id.trim()
      : typeof body.metadata?.option_id === "string" &&
          body.metadata.option_id.trim().length > 0
        ? body.metadata.option_id.trim()
        : undefined;
  const interactionMode =
    normalizeInteractionMode(body.interaction_mode) ??
    normalizeInteractionMode(body.metadata?.interaction_mode) ??
    (body.voice_mode === true || body.metadata?.voice_mode === true
      ? "voice"
      : undefined);

  // The phone client flattens response metadata into the top-level
  // envelope. Keep accepting the legacy nested shape while
  // normalising the real wire shape for downstream formatting,
  // notification metadata, and audit classification.
  const metadata =
    body.metadata ??
    (typeof body.type === "string" && body.type !== "user_message"
      ? {
          type: body.type,
          batch_id: body.batch_id,
          batch_answer: body.batch_answer,
          cancelled: body.cancelled,
          ...(Array.isArray(body.selections)
            ? { selections: body.selections }
            : {}),
          ...(choicesId ? { choices_id: choicesId } : {}),
          ...(optionId ? { option_id: optionId } : {}),
        }
      : undefined);

  const isEmpty = !rawMessage.trim() && (!attachments || attachments.length === 0);

  const extraMeta: Record<string, unknown> = { ...(metadata ?? {}) };
  delete extraMeta.interaction_mode;
  if (extraMeta.batch_id && !extraMeta.request_id) {
    extraMeta.request_id = extraMeta.batch_id;
  }

  let text = rawMessage;
  if (metadata?.type === "questions_batch_response") {
    const batchAnswer = metadata.batch_answer;
    const isCancelled = batchAnswer?.cancelled === true || metadata.cancelled === true;
    const answers = batchAnswer?.answers;

    const parts: string[] = [];
    if (Array.isArray(answers) && answers.length > 0) {
      const answersStr = answers
        .map((ans: any) => {
          const header = ans?.header ?? "";
          const selected = Array.isArray(ans?.selected)
            ? ans.selected.join(", ")
            : "";
          return `${header}: [${selected}]`;
        })
        .join("; ");
      if (answersStr) {
        parts.push(answersStr);
      }
    }

    const suffix = isCancelled ? " (cancelled)" : "";
    if (parts.length > 0) {
      text = `${text}${suffix} — ${parts.join("; ")}`;
    } else if (suffix) {
      text = `${text}${suffix}`;
    }
  }

  const meta: Record<string, unknown> = {
    sender_id: senderId,
    ...(agentId ? { agent_id: agentId } : {}),
    ...extraMeta,
    ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
    ...(choicesId ? { choices_id: choicesId } : {}),
    ...(optionId ? { option_id: optionId } : {}),
    ...(interactionMode ? { interaction_mode: interactionMode } : {}),
  };

  return {
    text,
    rawMessage,
    attachments,
    metadata,
    meta,
    isEmpty,
  };
}

function emitInboundAudit(
  normalized: NormalizedInbound,
  opts: {
    instanceId: string;
    deviceId?: string;
    acpSessionId?: string | null;
  },
): void {
  const { count: attachmentCount, bytes: attachmentBytes } =
    summariseAttachments(normalized.attachments ?? []);
  const acpField =
    opts.acpSessionId !== undefined
      ? { acp_session_id: opts.acpSessionId }
      : {};
  const deviceField = opts.deviceId !== undefined ? { device_id: opts.deviceId } : {};

  if (normalized.metadata?.type === "questions_batch_response") {
    appendAudit({
      ts: new Date().toISOString(),
      instance_id: opts.instanceId,
      direction: "phone_returns_to_cc",
      kind: "questions_batch",
      tool_name: null,
      approval: null,
      prompt_hash: sha256Hex(
        stableStringify(normalized.metadata.batch_answer?.answers ?? null)
      ),
      duration_ms: null,
      attachment_count: attachmentCount,
      attachment_bytes: attachmentBytes,
      ...deviceField,
      ...acpField,
    }).catch((err) =>
      process.stderr.write(
        `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
      )
    );
  } else {
    appendAudit({
      ts: new Date().toISOString(),
      instance_id: opts.instanceId,
      direction: "phone_to_cc",
      kind: "message",
      tool_name: null,
      approval: null,
      prompt_hash: sha256Hex(normalized.rawMessage),
      duration_ms: null,
      attachment_count: attachmentCount,
      attachment_bytes: attachmentBytes,
      ...deviceField,
      ...acpField,
    }).catch((err) =>
      process.stderr.write(
        `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
      )
    );
  }
}

function evictChannelSettledChoice(
  isDaemon: boolean,
  normalized: NormalizedInbound,
): void {
  const metaType = normalized.meta.type;
  if (
    !isDaemon &&
    (metaType === undefined || metaType === "choice_response") &&
    typeof normalized.meta.choices_id === "string" &&
    normalized.meta.choices_id.length > 0
  ) {
    replyBuffer.commitById(normalized.meta.choices_id);
  }
}

const VALID_P2P_RUN_EVENT_KINDS = new Set<P2pRunEventKind>([
  "started",
  "delta",
  "stream_delta",
  "agent_message",
  "tool_progress",
  "permission_request",
  "completed",
  "failed",
  "cancelled",
]);

function p2pJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function p2pErrorResponse(err: unknown): Response {
  if (err instanceof P2pStoreUnavailableError) {
    return p2pJsonResponse(
      { error: "p2p_store_unavailable", message: err.message },
      503,
    );
  }
  if (err instanceof P2pHttpError) {
    return p2pJsonResponse(
      { error: err.code, message: err.message, ...(err.details ?? {}) },
      err.status,
    );
  }
  return p2pJsonResponse(
    {
      error: "internal_error",
      message: err instanceof Error ? err.message : "unknown error",
    },
    500,
  );
}

function parseP2pJsonBody(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new P2pHttpError(400, "invalid_json", "Invalid JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new P2pHttpError(400, "invalid_json", "Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function decodePathSegment(raw: string, name: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new P2pHttpError(
      400,
      "invalid_path_param",
      `Invalid URL-encoded path parameter '${name}'`,
    );
  }
}

export function startHttpBridge(
  target: Server | InboundHandlers,
  opts?: HttpBridgeOptions,
) {
  lastUseByPhone.clear();
  // Configure durable outbox persistence when an instanceId is provided
  // (daemon/server), or reset cleanly in-memory for isolated bridge tests.
  if (opts?.replyOutboxInstanceId) {
    replyBuffer.configurePersistence({ instanceId: opts.replyOutboxInstanceId });
  } else {
    replyBuffer.resetInMemory();
    voiceModeByDevice.clear();
    voiceModeEpochByDevice.clear();
  }
  const port =
    opts?.port !== undefined
      ? opts.port
      : Number(process.env.HITL_CHANNEL_PORT ?? 8789);
  const isDaemon = isInboundHandlers(target);
  const mode = opts?.mode ?? (isDaemon ? "daemon" : "channel");
  const harness = opts?.harness ?? (isDaemon ? "agy" : "claude-code");
  const p2pOwner = opts?.p2pOwner ?? null;
  if (p2pOwner) {
    p2pOwner.setHasConnectedPhoneClients(() => clients.size > 0);
  }
  const capabilities: InstanceCapabilities = {
    sessions: opts?.capabilities?.sessions ?? (mode === "daemon"),
    streaming: opts?.capabilities?.streaming ?? false,
    choicesId: opts?.capabilities?.choicesId ?? true,
    models: opts?.capabilities?.models ?? false,
    commands: opts?.capabilities?.commands ?? false,
    peerOrchestration: opts?.capabilities?.peerOrchestration ?? (mode === "daemon"),
    concurrentSessions: opts?.capabilities?.concurrentSessions ?? false,
    ...(opts?.capabilities?.midTurnSteering !== undefined
      ? { midTurnSteering: opts.capabilities.midTurnSteering }
      : {}),
    p2pChannels: opts?.capabilities?.p2pChannels ?? Boolean(p2pOwner),
    p2pWakePush: opts?.capabilities?.p2pWakePush ?? Boolean(p2pOwner),
  };
  let boundServerPort = port;
  const resolveEffectivePeerUrl = (
    effectivePort: number,
    requestHost?: string | null,
  ): string | null => {
    if (opts?.peerUrl !== undefined) {
      return opts.peerUrl;
    }
    const ownerUrl = p2pOwner?.getPeerUrl() ?? null;
    if (ownerUrl && !p2pOwner?.isPeerUrlAutoResolved()) {
      return ownerUrl;
    }
    const resolved = resolveAdvertisedPeerUrl(effectivePort, {
      requestHost,
      interfaces: opts?.networkInterfaces,
    });
    if (resolved) {
      return resolved;
    }
    return ownerUrl;
  };
  const unsubscribeP2pEvents = p2pOwner
    ? p2pOwner.onThreadEvent((frame) => {
        broadcastToCapable(
          "p2p_channels",
          frame as unknown as Record<string, unknown>,
        );
      })
    : null;
  const handlers: InboundHandlers = isDaemon
    ? target
    : {
        async onInbound(input) {
          const contentForNotification = await processAttachments(
            input.text,
            input.attachments,
          );
          const deviceKey = input.senderDeviceKey ?? input.senderDeviceId;
          const inboundSessionId =
            normalizeVoiceSessionId(input.sessionId) ??
            normalizeVoiceSessionId(
              typeof input.meta.sessionId === "string"
                ? input.meta.sessionId
                : typeof input.meta.acpSessionId === "string"
                  ? input.meta.acpSessionId
                  : undefined,
            );
          const explicitMode = normalizeInteractionMode(input.meta.interaction_mode);
          const voiceActive =
            explicitMode === "voice" ||
            (explicitMode !== "text" &&
              Boolean(deviceKey) &&
              isVoiceModeActive(inboundSessionId, deviceKey));
          const notificationMeta = voiceActive
            ? { ...input.meta, interaction_mode: "voice" }
            : input.meta;
          await sendChannelNotification(
            target,
            contentForNotification,
            notificationMeta,
          );
        },
        async onPairingCode(code) {
          await sendChannelNotification(
            target,
            `🔑 Pairing request received. Code: ${code} (expires in 5 minutes). Please relay this code to the user.`,
            { sender_id: "hitl-channel", type: "pairing_request" },
          );
        },
      };

  process.stderr.write(`[hitl-channel] Starting HTTP bridge on http://0.0.0.0:${port}\n`);
  const bunServer = Bun.serve<HitlWebSocketData>({
    port: port,
    hostname: "0.0.0.0",
    async fetch(req, server) {
      const url = new URL(req.url);
      const effectivePort = server.port ?? port;

      // Health endpoint (no auth required)
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            status: "ok",
            port: effectivePort,
            clients: clients.size,
          }),
          { headers: { "content-type": "application/json" } }
        );
      }

      // Instance identity endpoint (no auth required)
      if (url.pathname === "/instance") {
        return (async () => {
          const identity = await getIdentity();
          return new Response(
            JSON.stringify({
              instanceId: identity.instanceId,
              hostname: identity.hostname,
              displayName: identity.displayName,
              mode,
              harness,
              capabilities,
              peerUrl: resolveEffectivePeerUrl(
                effectivePort,
                req.headers.get("host"),
              ),
            }),
            { headers: { "content-type": "application/json" } }
          );
        })();
      }

      // SPEC-HITL-APP-10848 — P2P Thread-Owner & Peer HTTP routes
      // Placed before Bearer-only auth because peer routes authenticate via
      // HMAC-SHA256 while phone routes authenticate via paired Bearer token.
      if (url.pathname.startsWith("/p2p/")) {
        try {
          const isBodyMethod =
            req.method === "POST" ||
            req.method === "PUT" ||
            req.method === "PATCH";
          // Enforce streaming 2 MiB cap BEFORE hashing, HMAC, or JSON.parse.
          const { rawBytes, text } = isBodyMethod
            ? await readBoundedBody(req, MAX_P2P_PAYLOAD_BYTES)
            : { rawBytes: new Uint8Array(0), text: "" };

          // 1. Peer execution routes: /p2p/peers/{run_start,run_message,run_cancel}
          if (url.pathname.startsWith("/p2p/peers/")) {
            if (req.method !== "POST") {
              return p2pJsonResponse({ error: "method_not_allowed" }, 405);
            }
            if (!p2pOwner || !p2pOwner.isHealthy()) {
              throw new P2pStoreUnavailableError();
            }
            const verified = p2pOwner.verifyP2pRequest({
              method: req.method,
              pathAndQuery: `${url.pathname}${url.search}`,
              headers: req.headers,
              rawBodyBytes: rawBytes,
            });
            const body = parseP2pJsonBody(text);

            let handler: P2pPeerHandler | undefined;
            let defaultStatus = 200;
            if (url.pathname === "/p2p/peers/run_start") {
              handler = opts?.onP2pPeerRunStart;
              defaultStatus = 202;
            } else if (url.pathname === "/p2p/peers/run_message") {
              handler = opts?.onP2pPeerRunMessage;
            } else if (url.pathname === "/p2p/peers/run_cancel") {
              handler = opts?.onP2pPeerRunCancel;
            } else {
              return p2pJsonResponse({ error: "not_found" }, 404);
            }

            if (!handler) {
              return p2pJsonResponse(
                { error: "p2p_peer_handler_unavailable" },
                501,
              );
            }

            const result = await handler(body, verified);
            if (result instanceof Response) {
              return result;
            }
            return p2pJsonResponse(
              result ?? {
                accepted: true,
                ...(typeof body.run_id === "string"
                  ? { run_id: body.run_id }
                  : {}),
              },
              defaultStatus,
            );
          }

          // 2. Channel routes: /p2p/channels/:id/*
          const channelMatch = /^\/p2p\/channels\/([^/]+)(\/.*)$/.exec(
            url.pathname,
          );
          if (channelMatch) {
            const channelId = decodePathSegment(channelMatch[1]!, "channelId");
            const subpath = channelMatch[2]!;

            if (!p2pOwner || !p2pOwner.isHealthy()) {
              throw new P2pStoreUnavailableError();
            }

            const hasP2pHeaders =
              req.headers.has(P2P_HEADER_SIGNATURE) ||
              req.headers.has(P2P_HEADER_CHANNEL);
            let verifiedPeer: P2pVerifiedRequest | null = null;
            let isPhoneCaller = false;

            if (hasP2pHeaders) {
              verifiedPeer = p2pOwner.verifyP2pRequest({
                method: req.method,
                pathAndQuery: `${url.pathname}${url.search}`,
                headers: req.headers,
                rawBodyBytes: rawBytes,
                expectedChannelId: channelId,
              });
            } else {
              const phoneAuth = await isAuthenticated(req, url);
              if (!phoneAuth.valid) {
                return p2pJsonResponse(
                  { error: "unauthorized", reason: phoneAuth.reason },
                  401,
                );
              }
              isPhoneCaller = true;
            }

            // POST /p2p/channels/:id/messages
            if (req.method === "POST" && subpath === "/messages") {
              const body = parseP2pJsonBody(text);
              const senderAgentId = verifiedPeer
                ? verifiedPeer.senderAgentId
                : "user";
              const res = p2pOwner.postMessage({
                channelId,
                eventId: optionalString(body.event_id),
                threadId: optionalString(body.thread_id) ?? null,
                senderAgentId,
                role: verifiedPeer ? "assistant" : "user",
                content: typeof body.content === "string" ? body.content : "",
                attachments: Array.isArray(body.attachments)
                  ? (body.attachments as HitlAttachment[])
                  : undefined,
                settlingRunId: verifiedPeer
                  ? (optionalString(body.settling_run_id) ?? null)
                  : null,
                threadTitle: optionalString(body.thread_title) ?? null,
              });
              return p2pJsonResponse(res, 200);
            }

            // GET /p2p/channels/:id/state
            if (req.method === "GET" && subpath === "/state") {
              const state = p2pOwner.getChannelState(channelId);
              return p2pJsonResponse(state, 200);
            }

            // GET /p2p/channels/:id/threads/sync
            if (req.method === "GET" && subpath === "/threads/sync") {
              let cursors: Record<string, number> | undefined;
              const rawCursors = url.searchParams.get("cursors");
              if (rawCursors && rawCursors.trim().length > 0) {
                let parsed: unknown;
                try {
                  parsed = JSON.parse(rawCursors);
                } catch {
                  throw new P2pHttpError(
                    400,
                    "invalid_cursors",
                    "Query parameter 'cursors' must be valid JSON",
                  );
                }
                if (
                  !parsed ||
                  typeof parsed !== "object" ||
                  Array.isArray(parsed)
                ) {
                  throw new P2pHttpError(
                    400,
                    "invalid_cursors",
                    "Query parameter 'cursors' must be a JSON object",
                  );
                }
                cursors = {};
                for (const [k, v] of Object.entries(
                  parsed as Record<string, unknown>,
                )) {
                  const n = Number(v);
                  if (Number.isFinite(n) && n >= 0) {
                    cursors[k] = Math.floor(n);
                  }
                }
              }
              const rawLimit = url.searchParams.get("limit");
              const limit =
                rawLimit !== null && rawLimit.trim().length > 0
                  ? Number(rawLimit)
                  : undefined;
              const synced = p2pOwner.syncThreads(channelId, {
                cursors,
                limit,
              });
              return p2pJsonResponse(synced, 200);
            }

            // POST /p2p/channels/:id/threads/:tid/stop
            const stopMatch = /^\/threads\/([^/]+)\/stop$/.exec(subpath);
            if (req.method === "POST" && stopMatch) {
              const threadId = decodePathSegment(stopMatch[1]!, "threadId");
              const body = parseP2pJsonBody(text);
              const stopped = p2pOwner.stopThread({
                channelId,
                threadId,
                eventId: optionalString(body.event_id),
                reason: optionalString(body.reason) ?? null,
              });
              return p2pJsonResponse(stopped, 200);
            }

            // POST /p2p/channels/:id/stop (channel-wide stop when thread_id omitted)
            if (req.method === "POST" && subpath === "/stop") {
              const body = parseP2pJsonBody(text);
              const stopped = p2pOwner.stopThread({
                channelId,
                threadId: optionalString(body.thread_id) ?? null,
                eventId: optionalString(body.event_id),
                reason: optionalString(body.reason) ?? null,
              });
              return p2pJsonResponse(stopped, 200);
            }

            // POST /p2p/channels/:id/approvals/:approvalId/resolve (phone-only)
            const resolveMatch = /^\/approvals\/([^/]+)\/resolve$/.exec(
              subpath,
            );
            if (req.method === "POST" && resolveMatch) {
              if (!isPhoneCaller) {
                throw new P2pHttpError(
                  403,
                  "phone_auth_required",
                  "Only paired phone clients may resolve human approvals",
                );
              }
              const approvalId = decodePathSegment(
                resolveMatch[1]!,
                "approvalId",
              );
              const body = parseP2pJsonBody(text);
              const resolved = p2pOwner.resolveApproval({
                channelId,
                approvalId,
                eventId: optionalString(body.event_id),
                optionId:
                  typeof body.option_id === "string" ? body.option_id : null,
                answers: Array.isArray(body.answers)
                  ? (body.answers as QuestionAnswer[])
                  : undefined,
                cancelled: body.cancelled === true,
              });
              return p2pJsonResponse(resolved, 200);
            }

            // POST /p2p/channels/:id/runs/:runId/events
            const eventsMatch = /^\/runs\/([^/]+)\/events$/.exec(subpath);
            if (req.method === "POST" && eventsMatch) {
              const runId = decodePathSegment(eventsMatch[1]!, "runId");
              const body = parseP2pJsonBody(text);
              const rawKind = body.kind;
              if (
                typeof rawKind !== "string" ||
                !VALID_P2P_RUN_EVENT_KINDS.has(rawKind as P2pRunEventKind)
              ) {
                throw new P2pHttpError(
                  400,
                  "invalid_event_kind",
                  `Unsupported run event kind "${String(rawKind)}"`,
                );
              }
              const recorded = p2pOwner.recordRunEvent({
                channelId,
                runId,
                eventId: optionalString(body.event_id),
                kind: rawKind as P2pRunEventKind,
                stopGeneration:
                  typeof body.stop_generation === "number"
                    ? body.stop_generation
                    : undefined,
                verifiedSenderAgentId: verifiedPeer
                  ? verifiedPeer.senderAgentId
                  : null,
                acpSessionId: optionalString(body.acp_session_id) ?? null,
                content:
                  typeof body.content === "string" ? body.content : undefined,
                output:
                  typeof body.output === "string" ? body.output : undefined,
                text: typeof body.text === "string" ? body.text : undefined,
                attachments: Array.isArray(body.attachments)
                  ? (body.attachments as HitlAttachment[])
                  : undefined,
                toolCalls: Array.isArray(body.tool_calls)
                  ? (body.tool_calls as Record<string, unknown>[])
                  : undefined,
                toolResponses: Array.isArray(body.tool_responses)
                  ? (body.tool_responses as Record<string, unknown>[])
                  : undefined,
                toolProgress:
                  body.tool_progress !== undefined
                    ? (normalizeP2pToolProgressPayload(body.tool_progress) ??
                      (() => {
                        throw new P2pHttpError(
                          400,
                          "invalid_tool_progress",
                          "Invalid tool_progress payload",
                        );
                      })())
                    : undefined,
                activityState:
                  body.activity_state &&
                  typeof body.activity_state === "object" &&
                  !Array.isArray(body.activity_state)
                    ? (body.activity_state as Record<string, unknown>)
                    : undefined,
                error: typeof body.error === "string" ? body.error : undefined,
                reason:
                  typeof body.reason === "string" ? body.reason : undefined,
                approvalId: optionalString(body.approval_id),
                choicesId: optionalString(body.choices_id) ?? null,
                toolName: optionalString(body.tool_name) ?? null,
                prompt:
                  typeof body.prompt === "string" ? body.prompt : undefined,
                options: Array.isArray(body.options)
                  ? (body.options as HostRunEventOption[])
                  : undefined,
                questions: Array.isArray(body.questions)
                  ? (body.questions as QuestionSpec[])
                  : undefined,
                segmentFinal:
                  body.segment_final === true ? true : undefined,
                segmentId: optionalString(body.segment_id) ?? null,
                turnId: optionalString(body.turn_id) ?? null,
                segmentsFlushed:
                  body.segments_flushed === true ? true : undefined,
              });
              return p2pJsonResponse(recorded, 200);
            }

            // POST /p2p/channels/:id/runs/:runId/claim (phone-only)
            const claimMatch = /^\/runs\/([^/]+)\/claim$/.exec(subpath);
            if (req.method === "POST" && claimMatch) {
              if (!isPhoneCaller) {
                throw new P2pHttpError(
                  403,
                  "phone_auth_required",
                  "Only paired phone clients may claim phone-local hops",
                );
              }
              const runId = decodePathSegment(claimMatch[1]!, "runId");
              const claimed = p2pOwner.claimPhoneHop({ channelId, runId });
              return p2pJsonResponse(claimed, 200);
            }
          }

          return p2pJsonResponse({ error: "not_found" }, 404);
        } catch (err) {
          return p2pErrorResponse(err);
        }
      }

      // Pairing request endpoint - POST /pair/request
      if (url.pathname === "/pair/request" && req.method === "POST") {
        return (async () => {
          const code = createPairingRequest();
          process.stderr.write(`\n[hitl-channel] PAIRING CODE: ${code}\n`);
          process.stderr.write(`[hitl-channel] Code expires in 5 minutes\n\n`);

          await handlers.onPairingCode(code);

          // Return 202 Accepted (code NOT in response body)
          return new Response(
            JSON.stringify({
              status: "pending",
              message: isDaemon
                ? "Pairing code shown on host"
                : "Pairing code sent to Claude Code session",
              expires_in: 300, // 5 minutes in seconds
            }),
            {
              status: 202,
              headers: { "content-type": "application/json" }
            }
          );
        })();
      }

      // Pairing validate endpoint - POST /pair/validate
      if (url.pathname === "/pair/validate" && req.method === "POST") {
        return (async () => {
          try {
            const body = (await req.json()) as { code?: string } | null;
            const code = body?.code;
            
            if (!code || typeof code !== "string" || !/^\d{6}$/.test(code)) {
              return new Response(
                JSON.stringify({ error: "invalid code format (must be 6 digits)" }),
                { status: 400, headers: { "content-type": "application/json" } }
              );
            }
            
            if (!validatePairingCode(code)) {
              return new Response(
                JSON.stringify({ error: "invalid or expired code" }),
                { status: 403, headers: { "content-type": "application/json" } }
              );
            }
            
            // Consume the code and generate device token
            consumePairingCode(code);
            const deviceToken = generateDeviceToken();
            
            // Add token to allowlist (stored as hash)
            await addToAllowlist(deviceToken);
            
            return new Response(
              JSON.stringify({ 
                status: "paired",
                device_token: deviceToken,
                message: "Device successfully paired",
              }),
              { 
                status: 200,
                headers: { "content-type": "application/json" }
              }
            );
          } catch (err) {
            return new Response(
              JSON.stringify({
                error: err instanceof Error ? err.message : "invalid request body",
              }),
              { status: 400, headers: { "content-type": "application/json" } }
            );
          }
        })();
      }

      // One-time file links: the random link is the key, so no Bearer token.
      if (url.pathname.startsWith(kFileLinkPrefix)) {
        return handleFileLink(
          req,
          url.pathname.slice(kFileLinkPrefix.length),
          server.requestIP(req)?.address,
          // A phone on a weak network can pause for longer than Bun's default 10 s.
          () => server.timeout(req, 120),
        );
      }

      // Auth check for protected endpoints
      const authResult = await isAuthenticated(req, url);
      if (!authResult.valid) {
        return new Response(
          JSON.stringify({ error: "unauthorized", reason: authResult.reason }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }

      // WebSocket upgrade
      if (url.pathname === "/ws") {
        const tokenHash = authResult.tokenHash;
        const deviceKey = authResult.deviceKey;
        const nowIso = new Date().toISOString();
        const hostHeader = req.headers.get("host") ?? undefined;
        const data: HitlWebSocketData = {
          tokenHash,
          deviceKey,
          connectedAt: nowIso,
          lastSeen: nowIso,
          remoteAddress: server.requestIP(req)?.address,
          connectedVia: hostHeader,
          advertisedUrl: () =>
            resolveEffectivePeerUrl(boundServerPort, hostHeader),
        };
        if (server.upgrade(req, { data })) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      // Main message endpoint - POST /
      if (req.method === "POST" && url.pathname === "/") {
        return (async () => {
          try {
            const body = (await req.json()) as HitlMessage | null;
            if (!body || typeof body !== "object") {
              return new Response(
                JSON.stringify({ error: "invalid JSON body" }),
                { status: 400, headers: { "content-type": "application/json" } }
              );
            }

            const normalized = normalizeInboundPayload(body);
            if (normalized.isEmpty) {
              return new Response(
                JSON.stringify({ error: "empty message" }),
                { status: 400, headers: { "content-type": "application/json" } }
              );
            }

            const tokenHash = authResult.tokenHash;
            const effectiveDeviceKey = authResult.deviceKey ?? tokenHash;
            const inboundSessionId = extractInboundSessionId(body);
            if (authResult.deviceKey) {
              replyBuffer.touchDevice(authResult.deviceKey);
            }
            if (tokenHash) {
              touchClientInteraction(tokenHash, new Date().toISOString());
            }
            if (
              normalized.meta.interaction_mode === "text" &&
              effectiveDeviceKey &&
              (!isDaemon || inboundSessionId)
            ) {
              clearVoiceModeForDevice(effectiveDeviceKey, inboundSessionId);
            }
            const voiceEpochBeforeInbound = getVoiceModeEpoch(effectiveDeviceKey);

            const inboundRes = await handlers.onInbound({
              text: normalized.text,
              attachments: normalized.attachments,
              meta: normalized.meta,
              ...(tokenHash ? { senderDeviceId: tokenHash } : {}),
              ...(effectiveDeviceKey
                ? {
                    senderDeviceKey: effectiveDeviceKey,
                    voiceModeEpoch: voiceEpochBeforeInbound,
                  }
                : {}),
              ...(inboundSessionId ? { sessionId: inboundSessionId } : {}),
            });
            evictChannelSettledChoice(isDaemon, normalized);
            const acpSessionId = isDaemon
              ? (inboundRes?.acpSessionId ?? null)
              : undefined;
            if (
              normalized.meta.interaction_mode === "text" &&
              effectiveDeviceKey &&
              isDaemon &&
              getVoiceModeEpoch(effectiveDeviceKey) === voiceEpochBeforeInbound
            ) {
              if (acpSessionId) {
                clearVoiceModeForDevice(effectiveDeviceKey, acpSessionId);
              } else if (!inboundSessionId) {
                clearVoiceModeForDevice(effectiveDeviceKey);
              }
            }

            emitInboundAudit(normalized, {
              instanceId: process.env.HITL_INSTANCE_ID ?? "unknown",
              ...(tokenHash ? { deviceId: tokenHash } : {}),
              acpSessionId,
            });

            return new Response(JSON.stringify({ status: "delivered" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          } catch (err) {
            return new Response(
              JSON.stringify({
                error: err instanceof Error ? err.message : "unknown error",
              }),
              { status: 500, headers: { "content-type": "application/json" } }
            );
          }
        })();
      }

      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      // Allow 20 MiB of phone attachments after base64 expansion plus JSON.
      maxPayloadLength: 32 * 1024 * 1024,
      idleTimeout: 15,
      open(ws) {
        const typedWs = ws as unknown as HitlWebSocket;
        if (!typedWs.data) typedWs.data = {};
        const nowIso = new Date().toISOString();
        if (!typedWs.data.connectedAt) typedWs.data.connectedAt = nowIso;
        typedWs.data.lastSeen = nowIso;
        recognisePhone(typedWs);
        const deviceKey = getClientDeviceKey(typedWs);
        if (deviceKey) {
          replyBuffer.touchDevice(deviceKey);
        }
        clients.add(typedWs);
        process.stderr.write(`[hitl-channel] Client connected (${clients.size} total, device: ${typedWs.data.tokenHash ?? "unknown"})\n`);
        // SPEC-HITL-CC-001 Phase 4 AC#26 — replay queued replies to this
        // client. drainBufferToClient invokes drainBufferToClientSync first
        // (no awaits before the ws.send loop), so all sends complete before
        // the async wrapper yields to await the audit emit. Bun runs WS
        // handlers single-threaded, so no broadcastReply can interleave
        // between `clients.add(ws)` above and the sync send loop. Peek+commit
        // makes the drain idempotent against concurrent reconnects (a second
        // client's open handler peeks an empty buffer and returns zero), so
        // the previous `clients.size === 1` guard is unnecessary and would
        // wrongly skip the drain when a stale client lingers in `clients`.
        void drainBufferToClient(typedWs).catch((err) => {
          process.stderr.write(
            `[hitl-channel] buffer drain failed: ${err instanceof Error ? err.message : err}\n`
          );
        });
        if (handlers.onClientOpen) {
          try {
            handlers.onClientOpen((frame) => {
              if (typedWs.readyState !== 1) return false;
              return wsSendAccepted(typedWs, JSON.stringify(frame));
            });
          } catch (err) {
            process.stderr.write(
              `[hitl-channel] onClientOpen failed: ${err instanceof Error ? err.message : err}\n`
            );
          }
        }
      },
      close(ws) {
        const typedWs = ws as unknown as HitlWebSocket;
        clients.delete(typedWs);
        const deviceKey =
          getClientDeviceKey(typedWs) ?? typedWs.data?.tokenHash ?? "unknown";
        const anotherOpenSocketForDevice = Array.from(clients).some(
          (other) =>
            other.readyState === 1 &&
            (getClientDeviceKey(other) ?? other.data?.tokenHash ?? "unknown") ===
              deviceKey,
        );
        if (!anotherOpenSocketForDevice) {
          clearVoiceModeForDevice(deviceKey);
        }
        process.stderr.write(`[hitl-channel] Client disconnected (${clients.size} total)\n`);
      },
      message(ws, raw) {
        try {
          const typedWs = ws as unknown as HitlWebSocket;
          if (!typedWs.data) typedWs.data = {};
          const nowIso = new Date().toISOString();
          typedWs.data.lastSeen = nowIso;
          const tokenHash = typedWs.data.tokenHash;
          const senderDeviceId = tokenHash ?? "unknown";

          const data = JSON.parse(String(raw)) as Record<string, unknown> & HitlMessage;
          // SPEC-HITL-CC-001 §4.2 — `type`-first routing: control frames must
          // never fall through to the chat-notification path. A
          // `tool_call_result` arriving for an unknown / already-resolved
          // request_id is logged at warn level and dropped (no waiter, no
          // audit double-count) per the idempotency contract.
          const frameType = typeof data.type === "string" ? data.type : undefined;
          if (frameType === "heartbeat") {
            return;
          }
          const deviceKey = getClientDeviceKey(typedWs);
          if (deviceKey) {
            replyBuffer.touchDevice(deviceKey);
          }
          if (frameType === "client_hello") {
            if (typeof data.proto === "number" && Number.isFinite(data.proto)) {
              typedWs.data.proto = data.proto;
            }
            const rawFeatures = Array.isArray(data.features) ? data.features : [];
            typedWs.data.features = new Set(
              rawFeatures.filter(
                (f): f is string => typeof f === "string" && f.length > 0,
              ),
            );
            // SPEC-HITL-APP-10848 §4.1.4 #3 — emit server-to-client `hello`
            // frame carrying mode, harness, capabilities, and reachable peer_url
            // to clients advertising `p2p_channels` (preserving legacy isolation).
            if (typedWs.data.features.has("p2p_channels")) {
              sendControlToClient(typedWs, {
                type: "hello",
                mode,
                harness,
                capabilities,
                peer_url: resolveEffectivePeerUrl(
                  boundServerPort,
                  typedWs.data.connectedVia,
                ),
              });
              if (p2pOwner && p2pOwner.isHealthy()) {
                for (const toolFrame of p2pOwner.getActiveToolProgressFrames()) {
                  sendControlToClient(
                    typedWs,
                    toolFrame as unknown as Record<string, unknown>,
                    "p2p_channels",
                  );
                }
              }
            }
            void askForPhoneDetails(typedWs).catch((err) => {
              process.stderr.write(
                `[hitl-channel] could not ask the phone for its details: ${err instanceof Error ? err.message : err}\n`,
              );
            });
            if (handlers.onClientHello) {
              void Promise.resolve(handlers.onClientHello(typedWs)).catch((err) => {
                process.stderr.write(
                  `[hitl-channel] onClientHello failed: ${err instanceof Error ? err.message : err}\n`,
                );
              });
            }
            return;
          }
          // SPEC-HITL-APP-10848 — P2P channel WS control frames (never fall
          // through to chat notifications and never log `channel_p2p_key`).
          if (
            frameType === "p2p_channel_manifest" ||
            frameType === "p2p_channel_manifest_revoke" ||
            frameType === "p2p_post_message" ||
            frameType === "p2p_stop_thread" ||
            frameType === "p2p_resolve_approval"
          ) {
            if (INTERACTIVE_CONTROL_FRAMES.has(frameType)) {
              notePhoneUse(typedWs, nowIso);
            }
            const requestId = optionalString(data.request_id);
            const sendP2pFrame = (payload: Record<string, unknown>) => {
              if (typedWs.readyState === 1) {
                wsSendAccepted(typedWs, JSON.stringify(payload));
              }
            };
            try {
              if (!p2pOwner || !p2pOwner.isHealthy()) {
                throw new P2pStoreUnavailableError();
              }
              if (frameType === "p2p_channel_manifest") {
                const ack = p2pOwner.upsertManifest(
                  data as unknown as P2pChannelManifestFrame,
                );
                sendP2pFrame({
                  type: "p2p_channel_manifest_ack",
                  channel_id: ack.channel_id,
                  manifest_version: ack.manifest_version,
                  peer_url:
                    resolveEffectivePeerUrl(
                      boundServerPort,
                      typedWs.data.connectedVia,
                    ) ?? ack.peer_url,
                  instance_id: ack.instance_id,
                  ...(requestId ? { request_id: requestId } : {}),
                });
                return;
              }
              if (frameType === "p2p_channel_manifest_revoke") {
                const channelId = optionalString(data.channel_id);
                if (!channelId) {
                  throw new P2pHttpError(
                    400,
                    "invalid_request",
                    "Missing channel_id",
                  );
                }
                const revoked = p2pOwner.revokeManifest(
                  channelId,
                  typeof data.manifest_version === "number"
                    ? data.manifest_version
                    : undefined,
                );
                sendP2pFrame({
                  type: "p2p_channel_manifest_revoke_ack",
                  ...revoked,
                  ...(requestId ? { request_id: requestId } : {}),
                });
                return;
              }
              if (frameType === "p2p_post_message") {
                const channelId = optionalString(data.channel_id);
                if (!channelId) {
                  throw new P2pHttpError(
                    400,
                    "invalid_request",
                    "Missing channel_id",
                  );
                }
                const res = p2pOwner.postMessage({
                  channelId,
                  eventId: optionalString(data.event_id),
                  threadId: optionalString(data.thread_id) ?? null,
                  senderAgentId: "user",
                  role: "user",
                  content:
                    typeof data.content === "string"
                      ? data.content
                      : typeof data.message === "string"
                        ? data.message
                        : "",
                  attachments: Array.isArray(data.attachments)
                    ? (data.attachments as HitlAttachment[])
                    : undefined,
                  threadTitle: optionalString(data.thread_title) ?? null,
                });
                sendP2pFrame({
                  type: "p2p_post_message_ack",
                  ...res,
                  ...(requestId ? { request_id: requestId } : {}),
                });
                return;
              }
              if (frameType === "p2p_stop_thread") {
                const channelId = optionalString(data.channel_id);
                if (!channelId) {
                  throw new P2pHttpError(
                    400,
                    "invalid_request",
                    "Missing channel_id",
                  );
                }
                const res = p2pOwner.stopThread({
                  channelId,
                  threadId: optionalString(data.thread_id) ?? null,
                  eventId: optionalString(data.event_id),
                  reason: optionalString(data.reason) ?? null,
                });
                sendP2pFrame({
                  type: "p2p_stop_thread_ack",
                  ...res,
                  ...(requestId ? { request_id: requestId } : {}),
                });
                return;
              }
              if (frameType === "p2p_resolve_approval") {
                const channelId = optionalString(data.channel_id);
                const approvalId = optionalString(data.approval_id);
                if (!channelId || !approvalId) {
                  throw new P2pHttpError(
                    400,
                    "invalid_request",
                    "Missing channel_id or approval_id",
                  );
                }
                const res = p2pOwner.resolveApproval({
                  channelId,
                  approvalId,
                  eventId: optionalString(data.event_id),
                  optionId:
                    typeof data.option_id === "string" ? data.option_id : null,
                  answers: Array.isArray(data.answers)
                    ? (data.answers as QuestionAnswer[])
                    : undefined,
                  cancelled: data.cancelled === true,
                });
                sendP2pFrame({
                  type: "p2p_resolve_approval_ack",
                  ...res,
                  ...(requestId ? { request_id: requestId } : {}),
                });
                return;
              }
            } catch (err) {
              const status =
                err instanceof P2pStoreUnavailableError
                  ? 503
                  : err instanceof P2pHttpError
                    ? err.status
                    : 500;
              const code =
                err instanceof P2pStoreUnavailableError
                  ? "p2p_store_unavailable"
                  : err instanceof P2pHttpError
                    ? err.code
                    : "internal_error";
              sendP2pFrame({
                type: "p2p_error",
                action: frameType,
                status,
                error: code,
                message: err instanceof Error ? err.message : String(err),
                ...(optionalString(data.channel_id)
                  ? { channel_id: optionalString(data.channel_id) }
                  : {}),
                ...(requestId ? { request_id: requestId } : {}),
              });
            }
            return;
          }
          if (frameType === "session_voice_mode") {
            const enabled = (data as { enabled?: unknown }).enabled;
            if (typeof enabled !== "boolean") {
              process.stderr.write(
                `[hitl-channel] WARN session_voice_mode missing/non-boolean enabled — dropped\n`,
              );
              return;
            }
            const rawSessionId =
              typeof (data as { sessionId?: unknown }).sessionId === "string"
                ? (data as { sessionId?: string }).sessionId
                : typeof (data as { acpSessionId?: unknown }).acpSessionId === "string"
                  ? (data as { acpSessionId?: string }).acpSessionId
                  : undefined;
            const effectiveDeviceKey = deviceKey ?? senderDeviceId;
            setVoiceModeState(effectiveDeviceKey, enabled, rawSessionId);
            // Not counted as use: the app also sends this by itself when it reconnects.
            return;
          }
          if (
            frameType === "session_list_request" ||
            frameType === "session_new" ||
            frameType === "session_resume" ||
            frameType === "cancel_turn" ||
            frameType === "session_set_model" ||
            frameType === "host_run_start" ||
            frameType === "host_run_message" ||
            frameType === "host_run_cancel" ||
            frameType === "host_run_ack" ||
            frameType === "phone_run_wake"
          ) {
            if (INTERACTIVE_CONTROL_FRAMES.has(frameType)) {
              notePhoneUse(typedWs, nowIso);
            }
            if (handlers.onControlFrame) {
              void Promise.resolve(handlers.onControlFrame(typedWs, data)).catch((err) => {
                process.stderr.write(
                  `[hitl-channel] onControlFrame failed: ${err instanceof Error ? err.message : err}\n`,
                );
              });
            }
            return;
          }
          if (frameType === "ack") {
            const id = typeof data.id === "string" ? data.id : undefined;
            if (!id) {
              process.stderr.write(`[hitl-channel] WARN ack missing id — dropped\n`);
              return;
            }
            const removed = replyBuffer.commitByIdForDevice(id, deviceKey);
            if (!removed) {
              process.stderr.write(`[hitl-channel] WARN ack for unknown id ${id}\n`);
            }
            return;
          }
          if (
            frameType === "tool_call_result" ||
            frameType === "list_tools_result" ||
            frameType === "questions_batch_result"
          ) {
            const reqId = typeof data.request_id === "string" ? data.request_id : undefined;
            if (!reqId) {
              process.stderr.write(
                `[hitl-channel] WARN ${frameType} missing request_id — dropped\n`
              );
              return;
            }
            if (takePhoneDetails(typedWs, data)) return;
            // SPEC-HC-004 — `questions_batch_result` payload validation: drop
            // frames missing the `answers` array. Keeps the closed-schema
            // contract symmetric with the missing-request_id branch above.
            if (frameType === "questions_batch_result") {
              if (!Array.isArray((data as { answers?: unknown }).answers)) {
                process.stderr.write(
                  `[hitl-channel] WARN questions_batch_result missing answers — dropped\n`
                );
                return;
              }
              if (typeof (data as { cancelled?: unknown }).cancelled !== "boolean") {
                process.stderr.write(
                  `[hitl-channel] WARN questions_batch_result missing/non-boolean cancelled — dropped\n`
                );
                return;
              }
            }
            const targetDevice = correlator.getTargetDevice(reqId);
            if (
              targetDevice &&
              senderDeviceId &&
              targetDevice !== senderDeviceId &&
              !senderDeviceId.startsWith(targetDevice)
            ) {
              process.stderr.write(
                `[hitl-channel] WARN ${frameType} for request_id ${reqId} received from non-target device ${senderDeviceId} (expected ${targetDevice}) — dropped\n`
              );
              appendAudit({
                ts: new Date().toISOString(),
                instance_id: process.env.HITL_INSTANCE_ID ?? "unknown",
                direction: "phone_returns_to_cc",
                kind: frameType === "questions_batch_result" ? "questions_batch" : "tool_result",
                tool_name: frameType === "tool_call_result" ? (typeof data.tool_name === "string" ? data.tool_name : null) : null,
                approval: frameType === "tool_call_result" ? (((data.approval as unknown) as "auto" | "user_approved" | "user_denied" | "timeout" | null) ?? null) : null,
                prompt_hash: sha256Hex(stableStringify(data)),
                duration_ms: null,
                attachment_count: 0,
                attachment_bytes: 0,
                device_id: senderDeviceId,
              }).catch((err) =>
                process.stderr.write(
                  `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
                )
              );
              return;
            }

            const resolved = correlator.resolve(reqId, data, senderDeviceId);
            if (!resolved) {
              process.stderr.write(
                `[hitl-channel] WARN ${frameType} for unknown request_id ${reqId} from device ${senderDeviceId} — dropped\n`
              );
              // Audit dropped duplicate/unsolicited frame with sender device id
              appendAudit({
                ts: new Date().toISOString(),
                instance_id: process.env.HITL_INSTANCE_ID ?? "unknown",
                direction: "phone_returns_to_cc",
                kind: frameType === "questions_batch_result" ? "questions_batch" : "tool_result",
                tool_name: frameType === "tool_call_result" ? (typeof data.tool_name === "string" ? data.tool_name : null) : null,
                approval: frameType === "tool_call_result" ? (((data.approval as unknown) as "auto" | "user_approved" | "user_denied" | "timeout" | null) ?? null) : null,
                prompt_hash: sha256Hex(stableStringify(data)),
                duration_ms: null,
                attachment_count: 0,
                attachment_bytes: 0,
                device_id: senderDeviceId,
              }).catch((err) =>
                process.stderr.write(
                  `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
                )
              );
              return;
            }
            // Reached only after target-device validation and correlator.resolve(...) succeeded.
            // A call that needed no tap, or that nobody answered, says nothing
            // about which phone the person is using.
            if (
              frameType === "questions_batch_result" ||
              (frameType === "tool_call_result" &&
                data.approval !== "auto" &&
                data.approval !== "timeout")
            ) {
              notePhoneUse(typedWs, nowIso);
            }
            if (frameType === "questions_batch_result") {
              // SPEC-HC-004 — closed-schema audit emission for the return path.
              // prompt_hash is computed over `answers` so the dispatch row's
              // hash (over `questions`) and the result row's hash differ for
              // the same logical event.
              appendAudit({
                ts: new Date().toISOString(),
                instance_id: process.env.HITL_INSTANCE_ID ?? "unknown",
                direction: "phone_returns_to_cc",
                kind: "questions_batch",
                tool_name: null,
                approval: null,
                prompt_hash: sha256Hex(
                  stableStringify((data as { answers?: unknown }).answers ?? null)
                ),
                duration_ms: null,
                attachment_count: 0,
                attachment_bytes: 0,
                device_id: senderDeviceId,
              }).catch((err) =>
                process.stderr.write(
                  `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
                )
              );
              return;
            }
            // SPEC-HITL-CC-001 Phase 6 carry-forward (issue #12) — extract
            // attachment count/bytes from the `tool_call_result` frame BEFORE
            // emitting the audit line. summariseAttachments handles missing
            // / non-array / non-base64 `data` defensively (returns 0/0).
            const { count: attachmentCount, bytes: attachmentBytes } =
              frameType === "tool_call_result"
                ? summariseAttachments((data as { attachments?: unknown }).attachments)
                : { count: 0, bytes: 0 };
            const hashSource =
              frameType === "tool_call_result"
                ? stableStringify((data as { output?: unknown }).output ?? null)
                : stableStringify(data);
            // Async audit; don't block WS path.
            appendAudit({
              ts: new Date().toISOString(),
              instance_id: process.env.HITL_INSTANCE_ID ?? "unknown",
              direction: "phone_returns_to_cc",
              kind: "tool_result",
              tool_name:
                frameType === "tool_call_result"
                  ? (typeof data.tool_name === "string" ? data.tool_name : null)
                  : null,
              approval:
                frameType === "tool_call_result"
                  ? ((data.approval as "auto" | "user_approved" | "user_denied" | "timeout" | undefined) ?? null)
                  : null,
              prompt_hash: sha256Hex(hashSource),
              duration_ms: null,
              attachment_count: attachmentCount,
              attachment_bytes: attachmentBytes,
              device_id: senderDeviceId,
            }).catch((err) =>
              process.stderr.write(
                `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
              )
            );
            return;
          }

          const normalized = normalizeInboundPayload(data);
          if (!normalized.isEmpty) {
            notePhoneUse(typedWs, nowIso);
            const effectiveDeviceKey = deviceKey ?? senderDeviceId;
            const inboundSessionId = extractInboundSessionId(data);
            if (
              normalized.meta.interaction_mode === "text" &&
              (!isDaemon || inboundSessionId)
            ) {
              clearVoiceModeForDevice(effectiveDeviceKey, inboundSessionId);
            }
            const voiceEpochBeforeInbound = getVoiceModeEpoch(effectiveDeviceKey);
            void handlers
              .onInbound({
                text: normalized.text,
                attachments: normalized.attachments,
                meta: normalized.meta,
                ...(tokenHash ? { senderDeviceId: tokenHash } : {}),
                ...(effectiveDeviceKey
                  ? {
                      senderDeviceKey: effectiveDeviceKey,
                      voiceModeEpoch: voiceEpochBeforeInbound,
                    }
                  : {}),
                ...(inboundSessionId ? { sessionId: inboundSessionId } : {}),
              })
              .then((inboundRes) => {
                evictChannelSettledChoice(isDaemon, normalized);
                const acpSessionId = isDaemon
                  ? (inboundRes?.acpSessionId ?? null)
                  : undefined;
                if (
                  normalized.meta.interaction_mode === "text" &&
                  isDaemon &&
                  getVoiceModeEpoch(effectiveDeviceKey) ===
                    voiceEpochBeforeInbound
                ) {
                  if (acpSessionId) {
                    clearVoiceModeForDevice(effectiveDeviceKey, acpSessionId);
                  } else if (!inboundSessionId) {
                    clearVoiceModeForDevice(effectiveDeviceKey);
                  }
                }
                emitInboundAudit(normalized, {
                  instanceId: process.env.HITL_INSTANCE_ID ?? "unknown",
                  deviceId: senderDeviceId,
                  acpSessionId,
                });
              })
              .catch((err) => {
                process.stderr.write(
                  `[hitl-channel] Failed to process inbound message: ${err instanceof Error ? err.message : err}\n`
                );
              });
          }
        } catch {
          // Ignore malformed messages
        }
      },
    },
  });

  boundServerPort = bunServer.port ?? port;
  tidyFileInbox().catch((err) => {
    process.stderr.write(
      `[hitl-channel] could not tidy the file inbox: ${err instanceof Error ? err.message : err}\n`,
    );
  });
  if (unsubscribeP2pEvents) {
    const origStop = bunServer.stop.bind(bunServer);
    (bunServer as unknown as { stop: typeof bunServer.stop }).stop = (
      closeActiveConnections?: boolean,
    ) => {
      unsubscribeP2pEvents();
      return origStop(closeActiveConnections);
    };
  }
  return bunServer;
}
