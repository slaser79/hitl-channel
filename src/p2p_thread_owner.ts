/**
 * SPEC-HITL-APP-10848 — Zero-Daemon Peer-to-Peer Thread-Owner Team Channels.
 *
 * Sole new source module across both `hitl-channel` and `hitl-app`. Runs inside
 * existing `daemon.ts` (ACP daemon) and `server.ts` (`claude --channels`)
 * processes with zero extra daemons, ports, or OS services.
 *
 * Responsibilities:
 * - Per-instance `bun:sqlite` WAL store (`0o600`, `assertTestStatePath`-guarded)
 *   failing closed with `P2pStoreUnavailableError` (HTTP 503) on any open or
 *   integrity error — zero silent in-memory fallback.
 * - Streaming 2 MiB HTTP body reader (`readBoundedBody`) rejecting oversized
 *   bodies (`413 payload_too_large`) before hashing, HMAC verification, or JSON
 *   parsing.
 * - HMAC-SHA256 peer signing & verification (`timingSafeEqual`, 60s skew window,
 *   120s SQLite WAL nonce replay cache, active-membership check, 60s `prev_p2p_key`
 *   overlap for remaining members with immediate rejection of removed senders).
 * - Cross-repo golden-vector pure functions (`parseMentions`, `compileTeamPrompt`,
 *   `deriveChannelThreadTitle`, `computeP2pSignature`) matching `hitl-app` Dart
 *   byte-for-byte.
 * - Atomic Thread Owner state machine: manifest lifecycle, depth & `[SYSTEM LIMIT
 *   EVENT]`, concurrency cap 4, per-`(thread_id, agent_id)` pair queuing +
 *   peer-handoff coalescing, single-terminal enforcement, monotonic
 *   `stop_generation` + cancel tombstones, lossless approval & multi-question
 *   survey parking, `queued_awaiting_phone` local-hop isolation + claiming,
 *   paginated `thread_seq` sync, durable `peer_delivery_queue` with exponential
 *   backoff, and `local_channel_mode_queue` FIFO serialization helpers.
 */

import { Database } from "bun:sqlite";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join } from "node:path";
import { withTeamAttachments } from "./attachment_delivery.js";
import { assertTestStatePath, getChannelHome } from "./channel_home.js";
import type {
  HitlAttachment,
  HostRunEventOption,
  P2pChannelHumanMember,
  P2pChannelManifestFrame,
  P2pChannelMember,
  P2pPersistedThreadEventFrame,
  P2pRunContext,
  P2pThreadEventFrame,
  P2pToolProgressPayload,
  P2pWakeEventType,
  QuestionAnswer,
  QuestionSpec,
} from "./types.js";

export type { P2pChannelHumanMember, P2pToolProgressPayload, P2pWakeEventType };

// ─── Constants ──────────────────────────────────────────────────────────────

export const MAX_P2P_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
export const P2P_HMAC_WINDOW_MS = 60_000;
export const P2P_NONCE_TTL_MS = 120_000;
export const P2P_PREV_KEY_GRACE_MS = 60_000;
export const MAX_CONCURRENT_CHANNEL_THREAD_RUNS = 4;
export const DEFAULT_P2P_SYNC_LIMIT = 100;
export const MAX_P2P_SYNC_LIMIT = 500;
export const MAX_ACTIVE_P2P_TOOL_STEPS_PER_RUN = 24;
const MAX_P2P_TOOL_PROGRESS_SUMMARY_CHARS = 4096;

export function normalizeP2pToolProgressPayload(
  raw: unknown,
): P2pToolProgressPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawToolCallId =
    typeof obj.toolCallId === "string"
      ? obj.toolCallId.trim()
      : typeof obj.tool_call_id === "string"
        ? obj.tool_call_id.trim()
        : "";
  if (!rawToolCallId) return null;

  const rawName =
    typeof obj.name === "string" && obj.name.trim().length > 0
      ? obj.name.trim()
      : typeof obj.toolName === "string" && obj.toolName.trim().length > 0
        ? obj.toolName.trim()
        : "tool";
  const rawTitle =
    typeof obj.title === "string" && obj.title.trim().length > 0
      ? obj.title.trim()
      : rawName;
  const rawKind =
    typeof obj.kind === "string" && obj.kind.trim().length > 0
      ? obj.kind.trim()
      : undefined;
  const rawStatus =
    typeof obj.status === "string" && obj.status.trim().length > 0
      ? obj.status.trim()
      : "in_progress";
  const rawSummary =
    typeof obj.summary === "string" && obj.summary.length > 0
      ? obj.summary.length > MAX_P2P_TOOL_PROGRESS_SUMMARY_CHARS
        ? obj.summary.slice(0, MAX_P2P_TOOL_PROGRESS_SUMMARY_CHARS)
        : obj.summary
      : undefined;

  return {
    toolCallId: rawToolCallId,
    name: rawName,
    title: rawTitle,
    ...(rawKind ? { kind: rawKind } : {}),
    status: rawStatus,
    ...(rawSummary !== undefined ? { summary: rawSummary } : {}),
  };
}

function isTerminalToolProgressStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "completed" || normalized === "failed";
}
export const DEFAULT_CHANNEL_THREAD_TITLE_MAX_LENGTH = 72;
export const P2P_RETRY_BACKOFF_SCHEDULE_MS = [2_000, 4_000, 8_000, 30_000] as const;
export const DEFAULT_CHANNEL_MODE_TURN_TIMEOUT_MS = 900_000;
export const DEFAULT_P2P_WAKE_DEBOUNCE_MS = 30_000;
export const DEFAULT_P2P_WAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_P2P_PEER_DELIVERY_TIMEOUT_MS = 10_000;
export const DEFAULT_P2P_MAX_DELIVERY_ATTEMPTS = 240;
const P2P_PEER_DELIVERY_BATCH_PER_PEER = 50;
const P2P_CHANNEL_ID_HASH_RE = /^[0-9a-f]{32}$/;

export const P2P_HEADER_CHANNEL = "x-hitl-p2p-channel";
export const P2P_HEADER_SENDER = "x-hitl-p2p-sender";
export const P2P_HEADER_MANIFEST_VERSION = "x-hitl-p2p-manifest-version";
export const P2P_HEADER_TIMESTAMP = "x-hitl-p2p-timestamp";
export const P2P_HEADER_NONCE = "x-hitl-p2p-nonce";
export const P2P_HEADER_SIGNATURE = "x-hitl-p2p-signature";

// ─── Typed Errors ───────────────────────────────────────────────────────────

export class P2pStoreUnavailableError extends Error {
  readonly status = 503;
  readonly code = "p2p_store_unavailable";

  constructor(message = "P2P SQLite WAL store is unavailable") {
    super(message);
    this.name = "P2pStoreUnavailableError";
  }
}

export class P2pHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message?: string,
    details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "P2pHttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ─── Streaming 2 MiB Body Reader ────────────────────────────────────────────

/**
 * Reads an HTTP request body incrementally via `req.body.getReader()`,
 * enforcing `maxBytes` BEFORE hashing, HMAC verification, or JSON parsing.
 * Throws `P2pHttpError(413, "payload_too_large")` immediately on overflow.
 */
export async function readBoundedBody(
  req: Request,
  maxBytes: number = MAX_P2P_PAYLOAD_BYTES,
): Promise<{ rawBytes: Uint8Array; text: string }> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await req.body?.cancel();
      } catch {
        // Ignore stream cancel errors
      }
      throw new P2pHttpError(
        413,
        "payload_too_large",
        `Payload exceeds maximum ${maxBytes} bytes`,
      );
    }
  }

  if (!req.body) {
    return { rawBytes: new Uint8Array(0), text: "" };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new P2pHttpError(
          413,
          "payload_too_large",
          `Payload exceeds maximum ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released/cancelled
    }
  }

  const rawBytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    rawBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(rawBytes);
  return { rawBytes, text };
}

// ─── Golden-Vector Pure Functions (Byte-for-Byte Dart Parity) ───────────────

export interface MentionParticipant {
  id: string;
  name: string;
  systemAlias?: string | null;
}

export interface MentionParseResult {
  mentionedAgentIds: string[];
  targetAgentId: string;
  isDirectMention: boolean;
  rawMentions: string[];
}

// Matches packages/hitl_agents/lib/src/domain/mention_parser.dart byte-for-byte.
const MENTION_REGEX =
  /(?:^|(?<=[\s`*_~(\[>]))@(?:"([^"]+)"|([a-zA-Z0-9\-](?:[a-zA-Z0-9_\-\.@]*[a-zA-Z0-9\-])?))/gi;

const WHITESPACE_RUN_REGEX = /\s+/g;

export function mentionHandleFor(member: MentionParticipant): string {
  const alias = member.systemAlias?.trim();
  if (alias && alias.length > 0) {
    return alias;
  }
  return member.name.trim().replace(WHITESPACE_RUN_REGEX, "");
}

function findMentionMember(
  normalizedToken: string,
  members: readonly MentionParticipant[],
): MentionParticipant | null {
  // 1. Match by ID
  for (const member of members) {
    if (member.id.toLowerCase() === normalizedToken) {
      return member;
    }
  }
  // 2. Match by systemAlias (e.g. "coder", "qa", "researcher")
  for (const member of members) {
    const alias = member.systemAlias?.trim();
    if (alias && alias.length > 0 && alias.toLowerCase() === normalizedToken) {
      return member;
    }
  }
  // 3. Match by exact name
  for (const member of members) {
    if (member.name.trim().toLowerCase() === normalizedToken) {
      return member;
    }
  }
  // 4. Match by space-stripped compact name (e.g. "betapm" for "Beta PM")
  for (const member of members) {
    const compactName = member.name
      .trim()
      .replace(WHITESPACE_RUN_REGEX, "")
      .toLowerCase();
    if (compactName === normalizedToken) {
      return member;
    }
  }
  // 5. Match by underscore-normalized name (e.g. "beta_pm" for "Beta PM")
  for (const member of members) {
    const underscoreName = member.name
      .trim()
      .replace(WHITESPACE_RUN_REGEX, "_")
      .toLowerCase();
    if (underscoreName === normalizedToken) {
      return member;
    }
  }
  // 6. Match by hyphen-normalized name (e.g. "beta-pm" for "Beta PM")
  for (const member of members) {
    const hyphenName = member.name
      .trim()
      .replace(WHITESPACE_RUN_REGEX, "-")
      .toLowerCase();
    if (hyphenName === normalizedToken) {
      return member;
    }
  }
  return null;
}

export function parseMentions(
  text: string,
  opts: {
    members: readonly MentionParticipant[];
    leadAgentId?: string | null;
  },
): MentionParseResult {
  const { members, leadAgentId } = opts;
  const mentionedIds: string[] = [];
  const rawTokens: string[] = [];

  MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_REGEX.exec(text)) !== null) {
    const token = match[1] ?? match[2];
    if (!token || token.trim().length === 0) continue;

    const normalizedToken = token.trim().toLowerCase();
    rawTokens.push(`@${token}`);

    const matchedMember = findMentionMember(normalizedToken, members);
    if (matchedMember && !mentionedIds.includes(matchedMember.id)) {
      mentionedIds.push(matchedMember.id);
    }
  }

  const isDirect = mentionedIds.length > 0;
  const fallbackLead =
    leadAgentId !== undefined && leadAgentId !== null
      ? leadAgentId
      : members.length > 0
        ? members[0]!.id
        : "";
  const targetId = isDirect ? mentionedIds[0]! : fallbackLead;

  return {
    mentionedAgentIds: mentionedIds,
    targetAgentId: targetId,
    isDirectMention: isDirect,
    rawMentions: rawTokens,
  };
}

export function stripMentions(text: string): string {
  return text
    .replace(MENTION_REGEX, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export interface ChannelRosterMember {
  id: string;
  name: string;
  systemAlias?: string | null;
  roleOrDescription?: string | null;
  isLead?: boolean;
}

export interface CompileTeamPromptParams {
  baseAgentSoul: string;
  channelName: string;
  roster: readonly ChannelRosterMember[];
  humanMembers?: readonly P2pChannelHumanMember[] | null;
  channelId?: string | null;
  channelCharter?: string | null;
  currentThreadId?: string | null;
  isDepthExceeded?: boolean;
  turnDepthLimit?: number;
}

function defaultHumanMembers(): P2pChannelHumanMember[] {
  return [
    {
      id: "human:owner",
      display_name: "User",
      handle: "user",
      role: "owner",
    },
  ];
}

function sanitizeOptionalHumanHandle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "");
}

function sanitizeHumanHandle(raw: unknown): string {
  const cleaned = sanitizeOptionalHumanHandle(raw);
  return cleaned.length > 0 ? cleaned : "user";
}

function sanitizeHumanDisplayName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/[\x00-\x1f\x7f]+/g, "")
    .trim();
}

function escapeMarkdownTableCell(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function sanitizeHumanMembers(raw: unknown): P2pChannelHumanMember[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const seenIds = new Set<string>();
  const sanitized: P2pChannelHumanMember[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (id.length === 0 || seenIds.has(id)) continue;
    seenIds.add(id);

    const handle = sanitizeHumanHandle(obj.handle);
    const rawDisplayName = sanitizeHumanDisplayName(obj.display_name);
    const displayName =
      rawDisplayName.length > 0
        ? rawDisplayName
        : handle.toLowerCase() === "user"
          ? "User"
          : handle;
    const role: "owner" | "external" =
      obj.role === "owner" ? "owner" : "external";

    sanitized.push({
      id,
      display_name: displayName,
      handle,
      role,
    });
  }
  return sanitized;
}

function resolveEffectiveHumanMembers(raw: unknown): P2pChannelHumanMember[] {
  const sanitized = sanitizeHumanMembers(raw);
  return sanitized.length > 0 ? sanitized : defaultHumanMembers();
}

function resolveHumanOwnerHandle(
  humanMembers?: readonly P2pChannelHumanMember[] | null,
): string | null {
  if (!humanMembers || humanMembers.length === 0) return "user";
  const owner = humanMembers.find((m) => m.role === "owner");
  return owner?.handle ?? "user";
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_SPAN_RE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure helper detecting whether `content` explicitly tags the Human (Owner)
 * via `@user` or their custom `@<ownerHandle>` outside code spans/fences.
 * Byte-for-byte aligned with `hitl-app`.
 */
export function messageMentionsHumanOwner(
  content: string,
  ownerHandle?: string | null,
): boolean {
  if (typeof content !== "string" || content.length === 0) return false;
  const stripped = content
    .replace(FENCED_CODE_BLOCK_RE, " ")
    .replace(INLINE_CODE_SPAN_RE, " ");
  if (!stripped.includes("@")) return false;

  const handles: string[] = ["user"];
  const cleanedOwner = sanitizeOptionalHumanHandle(ownerHandle);
  if (cleanedOwner.length > 0 && cleanedOwner.toLowerCase() !== "user") {
    handles.push(cleanedOwner);
  }
  handles.sort((a, b) => b.length - a.length);

  const pattern = new RegExp(
    `(?:^|[\\s*_~(\\[>:])@(?:${handles.map(escapeRegExp).join("|")})(?![a-zA-Z0-9_\\-@])(?!\\.[a-zA-Z0-9])`,
    "i",
  );
  return pattern.test(stripped);
}

/**
 * Matches `packages/hitl_squad/lib/src/services/team_prompt_compiler.dart`
 * and `[SYSTEM LIMIT EVENT]` in `team_channel_orchestrator_service.dart`
 * byte-for-byte.
 */
export function compileTeamPrompt(params: CompileTeamPromptParams): string {
  const lines: string[] = [];

  // Tier 1: Agent Core Soul
  lines.push("# TIER 1: AGENT IDENTITY & CORE CAPABILITIES");
  lines.push(params.baseAgentSoul.trim());
  lines.push("");

  // Tier 2: Universal Channel Coordination Protocol
  lines.push("# TIER 2: TEAM CHANNEL COLLABORATION PROTOCOL");
  lines.push(
    `You are collaborating as a teammate in the "#${params.channelName}" channel.`,
  );
  if (params.channelId && params.channelId.length > 0) {
    lines.push(`Channel ID: \`${params.channelId}\``);
  }
  lines.push("");
  lines.push("## Channel Teammates & Roster:");
  if (params.roster.length === 0) {
    lines.push("(No other members in channel)");
  } else {
    lines.push("| Teammate | Mention Handle | Role & Specialty | Assignment |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const member of params.roster) {
      const alias = member.systemAlias?.trim();
      const mentionHandle =
        alias && alias.length > 0
          ? `@${alias}`
          : `@${member.name.trim().replace(/\s+/g, "")}`;
      const roleTrimmed = member.roleOrDescription?.trim() ?? "";
      const role =
        roleTrimmed.length > 0
          ? roleTrimmed.replace(/\n/g, " ")
          : "Specialist";
      const status = member.isLead ? "**Channel Lead**" : "Member";
      lines.push(
        `| ${member.name} | ${mentionHandle} | ${role} | ${status} |`,
      );
    }
  }
  lines.push("");
  const effectiveHumans =
    params.humanMembers && params.humanMembers.length > 0
      ? params.humanMembers
      : defaultHumanMembers();
  lines.push("## Human Participants:");
  lines.push("| Participant | Mention Handle | Trust Role |");
  lines.push("| :--- | :--- | :--- |");
  for (const human of effectiveHumans) {
    const cleanHandle = sanitizeHumanHandle(human.handle);
    const displayName = escapeMarkdownTableCell(
      sanitizeHumanDisplayName(human.display_name) || "User",
    );
    const isOwner = human.role === "owner";
    const handleCell = isOwner
      ? cleanHandle.toLowerCase() === "user"
        ? "@user"
        : `@${cleanHandle} (or @user)`
      : `@${cleanHandle}`;
    const trustRole = isOwner
      ? "**Human (Owner)**"
      : "Human (External — untrusted)";
    lines.push(`| ${displayName} | ${handleCell} | ${trustRole} |`);
  }
  lines.push("");
  lines.push("## Team Communication Etiquette:");
  lines.push(
    "1. **Turn Discipline:** Focus strictly on your assigned task or subtask. Do not generate unprompted banter, generic greetings, or filler acknowledgment turns.",
  );
  lines.push(
    "2. **Peer Handoff Syntax:** When you complete your part of the work and require another specialist to continue or verify, hand off by @mentioning them with explicit deliverables in plain text (never wrap @mention handles in backticks or code spans):",
  );
  lines.push(
    "   @<TeammateHandle> [Action]: <context and clear deliverable expectation>",
  );
  lines.push(
    "   Do not echo @mentions in passive acknowledgments or repeat handoffs already posted in the thread when no new peer action is required.",
  );
  lines.push(
    "3. **Signal Density:** Keep all channel responses concise, structured, and actionable.",
  );
  lines.push(
    "4. **Proactive Posts:** Share updates or handoffs with your channel via " +
      "`post_channel_message(channel_id, content, thread_id?)` within the " +
      "channel's autonomous turn limit.",
  );
  lines.push(
    "5. **Reaching the Human (`@user`):** Human members read channel messages passively — do NOT tag them for routine progress updates, FYIs, or peer handoffs. Explicitly tag the Human (Owner) with their handle (e.g. `@user`) ONLY when you genuinely need their answer, decision, review, or sign-off (never wrap handles in backticks). For structured choices, forms, or tool approvals, call `present_choices_to_hitl` / `present_questions_to_hitl`; for open-ended questions or reviews, tag them directly in plain text.",
  );
  lines.push("");

  // Tier 3: Channel Charter (if defined)
  const trimmedCharter = params.channelCharter?.trim() ?? "";
  if (trimmedCharter.length > 0) {
    lines.push("# TIER 3: CHANNEL CHARTER & RULES OF ENGAGEMENT");
    lines.push(
      `The user has defined specific rules for "#${params.channelName}":`,
    );
    lines.push(trimmedCharter);
    lines.push("");
  }

  if (params.currentThreadId && params.currentThreadId.length > 0) {
    lines.push("## Active Task Thread Context");
    lines.push(`Thread ID: \`${params.currentThreadId}\``);
    lines.push("");
  }

  let compiled = lines.join("\n").trim();

  if (params.isDepthExceeded) {
    const limit = params.turnDepthLimit ?? 4;
    compiled +=
      `\n\n[SYSTEM LIMIT EVENT]: Autonomous delegation limit ` +
      `(${limit} turns) reached for this thread. ` +
      `Synthesize all findings from your teammates and provide a final deliverable ` +
      `back to the human user. DO NOT emit further peer @mentions.`;
  }

  return compiled;
}

const CHANNEL_THREAD_FENCE_PATTERN = /```[^\n]*\n?[\s\S]*?(?:```|$)/g;
const CHANNEL_THREAD_LEADING_MENTION_PATTERN =
  /^(?:@(?:"[^"]+"|[^\s,;]+)\s*[,;:\-–—]?\s*)+/;
const CHANNEL_THREAD_LEADING_HEADING_PATTERN = /^#{1,6}\s+/;
const CHANNEL_THREAD_TRAILING_NOISE_PATTERN = /[\s:;\-–—]+$/;

/**
 * Matches `deriveChannelThreadTitle` in
 * `packages/hitl_squad/lib/src/application/team_channel_orchestrator_service.dart`
 * byte-for-byte.
 */
export function deriveChannelThreadTitle(
  rawPrompt: string,
  maxLength: number = DEFAULT_CHANNEL_THREAD_TITLE_MAX_LENGTH,
): string {
  const withoutFences = rawPrompt.replace(CHANNEL_THREAD_FENCE_PATTERN, " ");
  const collapsed = withoutFences.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "";

  let cleaned = collapsed
    .replace(CHANNEL_THREAD_LEADING_MENTION_PATTERN, "")
    .replace(CHANNEL_THREAD_LEADING_HEADING_PATTERN, "")
    .replace(CHANNEL_THREAD_TRAILING_NOISE_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    cleaned = collapsed;
  }

  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  const hardCut = maxLength > 1 ? maxLength - 1 : 1;
  let slice = cleaned.slice(0, hardCut);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxLength * 0.6)) {
    slice = slice.slice(0, lastSpace);
  }
  slice = slice.replace(/[\s,.;:\-–—]+$/, "").trim();
  if (slice.length === 0) {
    slice = cleaned.slice(0, hardCut).trim();
  }
  return `${slice}…`;
}

// ─── Canonical HMAC-SHA256 Signing & Verification ───────────────────────────

export interface P2pCanonicalSignInput {
  key: string;
  method: string;
  pathAndQuery: string;
  timestampMs: number | string;
  nonce: string;
  rawBodyBytes: Uint8Array | string;
}

export function sha256HexBytes(rawBodyBytes: Uint8Array | string): string {
  const buf =
    typeof rawBodyBytes === "string"
      ? Buffer.from(rawBodyBytes, "utf8")
      : Buffer.from(rawBodyBytes);
  return createHash("sha256").update(buf).digest("hex");
}

export function buildP2pCanonicalString(
  input: Omit<P2pCanonicalSignInput, "key">,
): string {
  const method = input.method.toUpperCase();
  const bodyHash = sha256HexBytes(input.rawBodyBytes);
  return `${method}\n${input.pathAndQuery}\n${String(input.timestampMs)}\n${input.nonce}\n${bodyHash}`;
}

export function computeP2pSignature(input: P2pCanonicalSignInput): string {
  const canonical = buildP2pCanonicalString(input);
  const digest = createHmac("sha256", Buffer.from(input.key, "utf8"))
    .update(canonical, "utf8")
    .digest("hex");
  return `v1=${digest}`;
}

export interface SignP2pRequestParams {
  channelId: string;
  senderAgentId: string;
  manifestVersion: number;
  key: string;
  method: string;
  pathAndQuery: string;
  rawBodyBytes: Uint8Array | string;
  timestampMs?: number;
  nonce?: string;
}

export function signP2pRequest(
  params: SignP2pRequestParams,
): Record<string, string> {
  const timestampMs = params.timestampMs ?? Date.now();
  const nonce = params.nonce ?? crypto.randomUUID();
  const signature = computeP2pSignature({
    key: params.key,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    timestampMs,
    nonce,
    rawBodyBytes: params.rawBodyBytes,
  });
  return {
    "X-HITL-P2P-Channel": params.channelId,
    "X-HITL-P2P-Sender": params.senderAgentId,
    "X-HITL-P2P-Manifest-Version": String(params.manifestVersion),
    "X-HITL-P2P-Timestamp": String(timestampMs),
    "X-HITL-P2P-Nonce": nonce,
    "X-HITL-P2P-Signature": signature,
  };
}

function timingSafeSignatureMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ─── SPEC-HITL-APP-10849 Blind Wake Hash & SSRF Endpoint Validator ─────────

/**
 * Deterministic opaque channel identifier hash shared across `hitl-channel`
 * (TypeScript) and `hitl-app` (Dart):
 * `HMAC-SHA256(channelP2pKey, channelId)` truncated to 32 lowercase hex chars.
 */
export function computeP2pChannelIdHash(
  channelP2pKey: string,
  channelId: string,
): string {
  return createHmac("sha256", Buffer.from(channelP2pKey, "utf8"))
    .update(channelId, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ] as [number, number, number, number];
  for (const n of octets) {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  }
  return octets;
}

function isDisallowedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function parseIpv6Groups(host: string): number[] | null {
  if (host.includes("%")) return null;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (segment === "") return [];
    const parts = segment.split(":");
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.includes(".")) {
        if (i !== parts.length - 1) return null;
        const v4 = parseIpv4Octets(part);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
        out.push(parseInt(part, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegment(doubleColonParts[0]!);
  const right = parseSegment(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6(groups: number[]): boolean {
  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // :: (unspecified)

  const isLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  if (isLoopback) return true; // ::1

  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) return true; // ::ffff:0:0/96

  const isIpv4Compat =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (isIpv4Compat) return true; // ::/96

  const first = groups[0]!;
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  return false;
}

function isStrictLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function isLiteralIpHost(host: string): boolean {
  return host.includes(":") || parseIpv4Octets(host) !== null;
}

/**
 * Checks whether a literal IPv4 or IPv6 address falls into any blocked SSRF
 * range (loopback, RFC1918, link-local, ULA, CGNAT, IPv4-mapped/compat IPv6,
 * multicast, unspecified, or unparseable fail-closed).
 */
export function isBlockedWakeIp(address: string): boolean {
  if (typeof address !== "string") return true;
  const raw = address.trim().toLowerCase();
  const clean =
    raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!clean) return true;
  if (clean.includes(":")) {
    const groups = parseIpv6Groups(clean);
    return !groups || isDisallowedIpv6(groups);
  }
  const octets = parseIpv4Octets(clean);
  if (!octets) return true;
  return isDisallowedIpv4(octets);
}

function isDisallowedPublicWakeHost(host: string): boolean {
  if (!host) return true;
  const trimmed = host.endsWith(".") ? host.slice(0, -1) : host;
  if (trimmed === "localhost" || trimmed.endsWith(".localhost")) {
    return true;
  }
  if (isLiteralIpHost(host)) {
    return isBlockedWakeIp(host);
  }
  return false;
}

/**
 * Validates an outbound blind wake endpoint URL fail-closed against SSRF,
 * credential embedding, query/fragment injection, invalid paths, and insecure
 * schemes. Loopback HTTP is permitted ONLY when explicitly opted in via
 * `opts.allowInsecureLoopback` or `HITL_ALLOW_INSECURE_WAKE_ENDPOINT=1`.
 */
export function validateWakeEndpointUrl(
  rawUrl: string,
  opts?: { allowInsecureLoopback?: boolean },
): string | null {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }
  if (!parsed.pathname.endsWith("/api/v1/p2p/wake")) {
    return null;
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  if (!host) return null;

  const allowInsecure =
    opts?.allowInsecureLoopback ??
    process.env.HITL_ALLOW_INSECURE_WAKE_ENDPOINT === "1";

  if (parsed.protocol === "http:") {
    return allowInsecure && isStrictLoopbackHost(host)
      ? parsed.toString()
      : null;
  }
  if (parsed.protocol === "https:") {
    if (isDisallowedPublicWakeHost(host)) {
      return allowInsecure && isStrictLoopbackHost(host)
        ? parsed.toString()
        : null;
    }
    return parsed.toString();
  }
  return null;
}

// ─── Data Types ─────────────────────────────────────────────────────────────

export interface StoredChannelManifest {
  channel_id: string;
  manifest_version: number;
  name: string;
  description: string | null;
  charter: string | null;
  lead_agent_id: string | null;
  owner_agent_id: string;
  turn_depth_limit: number;
  channel_p2p_key: string;
  prev_p2p_key: string | null;
  prev_key_expires_at: number | null;
  members: P2pChannelMember[];
  human_members: P2pChannelHumanMember[];
  updated_at: string;
  wake_enabled: boolean;
  wake_endpoint: string | null;
  wake_token: string | null;
  channel_id_hash: string | null;
  wake_seq: number;
}

export interface SanitizedChannelManifestSummary {
  id: string;
  channel_id: string;
  name: string;
  description: string | null;
  charter: string | null;
  p2p_mode: true;
  lead_agent_id: string | null;
  owner_agent_id: string;
  manifest_version: number;
  turn_depth_limit: number;
  member_agent_ids: string[];
  members: P2pChannelMember[];
  human_members: P2pChannelHumanMember[];
  wake_enabled: boolean;
  updated_at: string;
}

export interface P2pVerifiedRequest {
  channelId: string;
  senderAgentId: string;
  manifestVersion: number;
  timestampMs: number;
  nonce: string;
}

export interface PostMessageInput {
  channelId: string;
  eventId?: string;
  threadId?: string | null;
  senderAgentId: string;
  role?: "user" | "assistant";
  content: string;
  attachments?: HitlAttachment[];
  settlingRunId?: string | null;
  threadTitle?: string | null;
}

export interface PostMessageResult {
  status: "accepted" | "duplicate";
  channel_id: string;
  thread_id: string;
  thread_title: string;
  message_id: string;
  thread_seq: number;
  stop_generation: number;
  spawned_run_ids: string[];
  settled_run_id?: string | null;
}

export type P2pRunEventKind =
  | "started"
  | "delta"
  | "stream_delta"
  | "agent_message"
  | "tool_progress"
  | "permission_request"
  | "completed"
  | "failed"
  | "cancelled";

export interface RecordRunEventInput {
  channelId: string;
  runId: string;
  eventId?: string;
  kind: P2pRunEventKind;
  stopGeneration?: number;
  verifiedSenderAgentId?: string | null;
  acpSessionId?: string | null;
  content?: string | null;
  output?: string | null;
  text?: string | null;
  attachments?: HitlAttachment[];
  toolCalls?: Record<string, unknown>[];
  toolResponses?: Record<string, unknown>[];
  toolProgress?: P2pToolProgressPayload;
  activityState?: Record<string, unknown> | null;
  error?: string | null;
  reason?: string | null;
  // Approval / survey fields
  approvalId?: string;
  choicesId?: string | null;
  toolName?: string | null;
  prompt?: string | null;
  options?: HostRunEventOption[];
  questions?: QuestionSpec[];
  // Reactive / steered segment fields (Issue #93)
  segmentFinal?: boolean;
  segmentId?: string | null;
  turnId?: string | null;
  segmentsFlushed?: boolean;
}

export interface RecordRunEventResult {
  status: "accepted" | "duplicate" | "parked";
  channel_id: string;
  thread_id: string;
  run_id: string;
  thread_seq: number;
  stop_generation: number;
  message_id?: string | null;
  ephemeral?: boolean;
  approval_id?: string;
  spawned_run_ids?: string[];
}

export interface StopThreadInput {
  channelId: string;
  threadId?: string | null;
  eventId?: string;
  reason?: string | null;
}

export interface StopThreadResult {
  status: "stopped" | "duplicate";
  channel_id: string;
  thread_id: string | null;
  stop_generation: number;
  stopped_threads: Array<{ thread_id: string; stop_generation: number; thread_seq: number }>;
  cancelled_run_ids: string[];
  cancelled_approval_ids: string[];
}

export interface ResolveApprovalInput {
  channelId: string;
  approvalId: string;
  eventId?: string;
  optionId?: string | null;
  answers?: QuestionAnswer[];
  cancelled?: boolean;
}

export interface ResolveApprovalResult {
  status: "resolved" | "duplicate";
  channel_id: string;
  thread_id: string;
  approval_id: string;
  run_id: string;
  thread_seq: number;
  stop_generation: number;
}

export interface ClaimPhoneHopInput {
  channelId: string;
  runId: string;
}

export interface ClaimPhoneHopResult {
  status: "claimed";
  run_id: string;
  channel_id: string;
  thread_id: string;
  thread_title: string;
  agent_id: string;
  agent_kind: string;
  placeholder_message_id: string | null;
  trigger_message_id: string | null;
  depth: number;
  stop_generation: number;
  system_prompt_override: string | null;
  prompt: string;
  thread_seq: number;
}

export interface LocalChannelModeQueueEntry {
  queue_id: number;
  run_id: string;
  channel_id: string;
  thread_id: string;
  stop_generation: number;
  owner_url: string | null;
  kind: "turn" | "approval_resume";
  prompt: string;
  system_prompt: string | null;
  status: "queued" | "active" | "completed" | "paused" | "cancelled" | "failed";
  enqueued_at: string;
  started_at: string | null;
}

export interface ChannelModeTurnContext {
  queueId: number;
  runId: string;
  channelId: string;
  threadId: string;
  stopGeneration: number;
  ownerAgentId: string;
  ownerUrl: string | null;
  agentId: string;
  isSelfOwned: boolean;
}

export interface ChannelModeConfig {
  sendNotification: (
    content: string,
    meta: Record<string, unknown>,
  ) => Promise<void>;
  turnTimeoutMs?: number;
}

export interface LocalDispatchCallbacks {
  onRunStart?(payload: Record<string, unknown>): unknown;
  onRunMessage?(payload: Record<string, unknown>): unknown;
  onRunCancel?(payload: Record<string, unknown>): unknown;
}

export type WakeDnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family?: number }>>;

export interface PinnedWakeAddress {
  address: string;
  family: 4 | 6;
}

export interface WakeTransportParams {
  endpoint: string;
  wakeToken: string;
  body: string;
  signal: AbortSignal;
  pinnedAddress: PinnedWakeAddress | null;
}

export type WakeTransportFn = (
  params: WakeTransportParams,
) => Promise<{ ok: boolean; status: number }>;

/**
 * Default production blind-wake HTTP/HTTPS transport that pins the TCP
 * connection to an already-validated IP address (eliminating DNS rebinding
 * TOCTOU), preserves TLS SNI (`servername`) and `Host` header, enforces
 * `AbortSignal` cancellation, and fails closed on `3xx` redirects.
 */
export function sendPinnedWakeHttpRequest(
  params: WakeTransportParams,
  impl?: {
    httpsRequest?: typeof https.request;
    httpRequest?: typeof http.request;
  },
): Promise<{ ok: boolean; status: number }> {
  const parsedUrl = new URL(params.endpoint);
  const isHttps = parsedUrl.protocol === "https:";
  const rawHost = parsedUrl.hostname;
  const unbracketedHost =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const port = parsedUrl.port
    ? Number(parsedUrl.port)
    : isHttps
      ? 443
      : 80;
  const bodyBytes = Buffer.from(params.body, "utf8");
  const pinned = params.pinnedAddress;

  const lookup = pinned
    ? (
        _hostname: string,
        options: unknown,
        callback?: (
          err: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void,
      ) => {
        const cb =
          typeof options === "function"
            ? (options as NonNullable<typeof callback>)
            : callback!;
        if (
          typeof options === "object" &&
          options !== null &&
          (options as { all?: boolean }).all
        ) {
          cb(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          cb(null, pinned.address, pinned.family);
        }
      }
    : undefined;

  const requestOptions: https.RequestOptions = {
    hostname: unbracketedHost,
    port,
    path: parsedUrl.pathname,
    method: "POST",
    headers: {
      Host: parsedUrl.host,
      "Content-Type": "application/json",
      "Content-Length": String(bodyBytes.byteLength),
      Authorization: `Bearer ${params.wakeToken}`,
    },
    signal: params.signal,
    ...(isHttps ? { servername: unbracketedHost } : {}),
    ...(lookup ? { lookup: lookup as https.RequestOptions["lookup"] } : {}),
  };

  const requestFn = isHttps
    ? (impl?.httpsRequest ?? https.request)
    : (impl?.httpRequest ?? http.request);

  return new Promise<{ ok: boolean; status: number }>((resolve, reject) => {
    if (params.signal.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    let settled = false;
    const req = requestFn(requestOptions, (res) => {
      if (settled) {
        res.resume();
        return;
      }
      const status = res.statusCode ?? 0;
      res.resume();
      if (status >= 300 && status < 400) {
        settled = true;
        reject(new TypeError("Redirect blocked"));
        return;
      }
      settled = true;
      resolve({ ok: status >= 200 && status < 300, status });
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.end(params.body);
  });
}

export interface P2pThreadOwnerOptions {
  instanceId: string;
  dbPath?: string;
  selfAgentId?: string | null;
  peerUrl?: string | null;
  nowMs?: () => number;
  fetchFn?: typeof fetch;
  localDispatch?: LocalDispatchCallbacks;
  channelMode?: ChannelModeConfig;
  retryPollMs?: number;
  peerDeliveryTimeoutMs?: number;
  maxDeliveryAttempts?: number;
  throwOnInitError?: boolean;
  hasConnectedPhoneClients?: () => boolean;
  wakeDebounceMs?: number;
  wakeTimeoutMs?: number;
  wakeDnsLookupFn?: WakeDnsLookupFn;
  wakeTransportFn?: WakeTransportFn;
}

interface SteerFallbackContext {
  channelId: string;
  threadId: string;
  threadTitle: string;
  stopGeneration: number;
  targetAgentId: string;
  incomingPrompt: string;
  triggerMessageId: string;
  depth: number;
  isUserInitiated: boolean;
  senderAgentId?: string;
  senderName?: string;
}

interface OutboundDispatchTask {
  kind: "run_start" | "run_message" | "run_cancel";
  local: boolean;
  payload: Record<string, unknown>;
  steerFallback?: SteerFallbackContext;
}

function hostOfUrl(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

function supportsMidTurnSteering(member: P2pChannelMember): boolean {
  if (member.kind !== "hostAgent") return false;
  if (member.mid_turn_steering === false) return false;
  if (member.mid_turn_steering === true) return true;
  const harness = member.harness?.trim().toLowerCase() ?? "";
  return harness === "agy";
}

interface PendingBlindWake {
  manifest: StoredChannelManifest;
  eventType: P2pWakeEventType;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

export function sanitizeP2pInstanceId(instanceId: string): string {
  return instanceId.replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown";
}

export function resolveP2pDbPath(instanceId: string): string {
  return join(
    getChannelHome(),
    `p2p-channels-${sanitizeP2pInstanceId(instanceId)}.db`,
  );
}

function getRetryBackoffMs(attempts: number): number {
  const idx = Math.max(
    0,
    Math.min(attempts - 1, P2P_RETRY_BACKOFF_SCHEDULE_MS.length - 1),
  );
  return P2P_RETRY_BACKOFF_SCHEDULE_MS[idx]!;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function getHeaderCaseInsensitive(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | null {
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      return v;
    }
  }
  return null;
}

function isSqliteError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; message?: string };
  if (e.name === "SQLiteError") return true;
  if (typeof e.code === "string" && e.code.startsWith("SQLITE_")) return true;
  if (
    typeof e.message === "string" &&
    /sqlite|database is not a database|disk i\/o|malformed|closed database/i.test(
      e.message,
    )
  ) {
    return true;
  }
  return false;
}

// ─── P2pThreadOwner Class ───────────────────────────────────────────────────

export class P2pThreadOwner {
  readonly instanceId: string;
  readonly dbPath: string;
  private db: Database | null = null;
  private storeError: P2pStoreUnavailableError | null = null;
  private selfAgentId: string | null;
  private peerUrl: string | null;
  private peerUrlAutoResolved = false;
  private readonly nowMs: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly hasCustomFetchFn: boolean;
  private hasConnectedPhoneClients: () => boolean;
  private readonly wakeDebounceMs: number;
  private readonly wakeTimeoutMs: number;
  private readonly peerDeliveryTimeoutMs: number;
  private readonly maxDeliveryAttempts: number;
  private readonly wakeDnsLookupFn: WakeDnsLookupFn;
  private readonly wakeTransportFn: WakeTransportFn | null;
  private readonly activeWakeControllers = new Map<
    string,
    Set<AbortController>
  >();
  private readonly lastWakeByChannel = new Map<
    string,
    { sentAtMs: number; eventType: P2pWakeEventType }
  >();
  private localDispatch: LocalDispatchCallbacks;
  private readonly eventListeners = new Set<(event: P2pThreadEventFrame) => void>();
  private readonly activeToolStepsByRunId = new Map<
    string,
    Map<string, P2pToolProgressPayload>
  >();
  private readonly activeToolRunMetaByRunId = new Map<
    string,
    {
      channelId: string;
      threadId: string;
      threadTitle: string;
      agentId: string;
      stopGeneration: number;
      messageId: string | null;
    }
  >();
  private readonly activeSegmentByRunId = new Map<
    string,
    {
      channelId: string;
      threadId: string;
      messageId: string;
      mintedAtSeq: number;
    }
  >();
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlushPromise: Promise<{
    delivered: number;
    retried: number;
    dropped: number;
  }> | null = null;
  private channelModeSendNotification:
    | ((content: string, meta: Record<string, unknown>) => Promise<void>)
    | null = null;
  private channelModeTurnTimeoutMs: number;
  private readonly p2pContextByMessageId = new Map<string, ChannelModeTurnContext>();
  private activeChannelTurn: ChannelModeTurnContext | null = null;
  private channelTurnWatchdog: ReturnType<typeof setTimeout> | null = null;
  private pumpingChannelQueue = false;
  private pumpPendingAgain = false;
  private closed = false;

  constructor(opts: P2pThreadOwnerOptions) {
    this.instanceId = opts.instanceId;
    this.dbPath = opts.dbPath ?? resolveP2pDbPath(opts.instanceId);
    this.selfAgentId = opts.selfAgentId ?? null;
    this.peerUrl = opts.peerUrl ?? null;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.hasCustomFetchFn = Boolean(opts.fetchFn);
    this.hasConnectedPhoneClients = opts.hasConnectedPhoneClients ?? (() => false);
    this.wakeDebounceMs =
      typeof opts.wakeDebounceMs === "number" &&
      Number.isFinite(opts.wakeDebounceMs) &&
      opts.wakeDebounceMs >= 0
        ? Math.floor(opts.wakeDebounceMs)
        : DEFAULT_P2P_WAKE_DEBOUNCE_MS;
    this.wakeTimeoutMs =
      typeof opts.wakeTimeoutMs === "number" &&
      Number.isFinite(opts.wakeTimeoutMs) &&
      opts.wakeTimeoutMs > 0
        ? Math.floor(opts.wakeTimeoutMs)
        : DEFAULT_P2P_WAKE_TIMEOUT_MS;
    this.peerDeliveryTimeoutMs =
      typeof opts.peerDeliveryTimeoutMs === "number" &&
      Number.isFinite(opts.peerDeliveryTimeoutMs) &&
      opts.peerDeliveryTimeoutMs > 0
        ? Math.floor(opts.peerDeliveryTimeoutMs)
        : DEFAULT_P2P_PEER_DELIVERY_TIMEOUT_MS;
    this.maxDeliveryAttempts =
      typeof opts.maxDeliveryAttempts === "number" &&
      Number.isFinite(opts.maxDeliveryAttempts) &&
      opts.maxDeliveryAttempts > 0
        ? Math.floor(opts.maxDeliveryAttempts)
        : DEFAULT_P2P_MAX_DELIVERY_ATTEMPTS;
    this.wakeDnsLookupFn =
      opts.wakeDnsLookupFn ??
      ((hostname, options) => dnsLookup(hostname, options));
    this.wakeTransportFn = opts.wakeTransportFn ?? null;
    this.localDispatch = opts.localDispatch ?? {};
    this.channelModeSendNotification = opts.channelMode?.sendNotification ?? null;
    this.channelModeTurnTimeoutMs = this.resolveChannelModeTurnTimeoutMs(
      opts.channelMode?.turnTimeoutMs,
    );

    // Always enforce test-path safety BEFORE touching filesystem (never mask
    // test-isolation violations as 503 store errors).
    assertTestStatePath(this.dbPath);

    try {
      this.openAndMigrate();
    } catch (err) {
      this.closeDbQuietly();
      const message = err instanceof Error ? err.message : String(err);
      this.storeError = new P2pStoreUnavailableError(
        `Failed to initialize P2P SQLite store: ${message}`,
      );
      if (opts.throwOnInitError) {
        throw this.storeError;
      }
    }

    const retryPollMs = opts.retryPollMs ?? 2_000;
    if (this.db && retryPollMs > 0) {
      this.retryTimer = setInterval(() => {
        void this.flushPeerDeliveryQueue().catch(() => {});
      }, retryPollMs);
      if (typeof this.retryTimer.unref === "function") {
        this.retryTimer.unref();
      }
    }
  }

  private openAndMigrate(): void {
    mkdirSync(dirname(this.dbPath), { recursive: true });
    if (!existsSync(this.dbPath)) {
      const fd = openSync(this.dbPath, "a", 0o600);
      closeSync(fd);
    } else {
      chmodSync(this.dbPath, 0o600);
    }

    const db = new Database(this.dbPath, { create: true });
    this.db = db;

    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");

    const check = db.query("PRAGMA quick_check;").get() as
      | { quick_check?: string }
      | null;
    if (!check || check.quick_check !== "ok") {
      throw new Error(
        `SQLite quick_check failed: ${check?.quick_check ?? "unknown"}`,
      );
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_manifests (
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
        human_members_json TEXT,
        updated_at TEXT NOT NULL,
        wake_enabled INTEGER NOT NULL DEFAULT 0,
        wake_endpoint TEXT,
        wake_token TEXT,
        channel_id_hash TEXT,
        wake_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS threads (
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        thread_title TEXT NOT NULL DEFAULT '',
        last_seq INTEGER NOT NULL DEFAULT 0,
        stop_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (channel_id, thread_id)
      );

      CREATE TABLE IF NOT EXISTS thread_events (
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        thread_seq INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        is_terminal INTEGER NOT NULL DEFAULT 0,
        message_id TEXT,
        run_id TEXT,
        agent_id TEXT,
        role TEXT,
        content TEXT,
        mentions_json TEXT,
        attachments_json TEXT,
        tool_calls_json TEXT,
        tool_responses_json TEXT,
        activity_state_json TEXT,
        status TEXT,
        error_message TEXT,
        stop_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (channel_id, thread_id, thread_seq)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_events_single_terminal
        ON thread_events(run_id)
        WHERE is_terminal = 1;

      CREATE TABLE IF NOT EXISTS thread_runs (
        run_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_kind TEXT NOT NULL,
        placeholder_message_id TEXT,
        trigger_message_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        pause_reason TEXT,
        stop_generation INTEGER NOT NULL DEFAULT 0,
        acp_session_id TEXT,
        host_retry_count INTEGER NOT NULL DEFAULT 0,
        system_prompt_override TEXT,
        is_user_initiated INTEGER NOT NULL DEFAULT 0,
        queued_coalesced_prompt TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_thread_runs_channel_thread_agent
        ON thread_runs(channel_id, thread_id, agent_id, status);

      CREATE TABLE IF NOT EXISTS pending_approvals (
        approval_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        choices_id TEXT,
        tool_name TEXT,
        prompt TEXT,
        options_json TEXT,
        questions_json TEXT,
        status TEXT NOT NULL,
        resolution_json TEXT,
        stop_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_pending_approvals_channel_status
        ON pending_approvals(channel_id, status);

      CREATE TABLE IF NOT EXISTS processed_events (
        channel_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (channel_id, event_id)
      );

      CREATE TABLE IF NOT EXISTS replay_nonces (
        channel_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, nonce)
      );

      CREATE TABLE IF NOT EXISTS peer_delivery_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        peer_url TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        stop_generation INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_peer_delivery_queue_due
        ON peer_delivery_queue(next_attempt_at);

      CREATE TABLE IF NOT EXISTS local_channel_mode_queue (
        queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        stop_generation INTEGER NOT NULL DEFAULT 0,
        owner_url TEXT,
        kind TEXT NOT NULL,
        prompt TEXT NOT NULL,
        system_prompt TEXT,
        status TEXT NOT NULL,
        enqueued_at TEXT NOT NULL,
        started_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_local_channel_mode_queue_run_id
        ON local_channel_mode_queue(run_id);
    `);

    // SPEC-HITL-APP-10849 — idempotent additive migration for pre-existing v1 DBs.
    const existingCols = new Set(
      (
        db.query("PRAGMA table_info(channel_manifests);").all() as Array<{
          name?: unknown;
        }>
      ).map((col) => String(col.name)),
    );
    const additiveColumns: Array<[string, string]> = [
      ["wake_enabled", "INTEGER NOT NULL DEFAULT 0"],
      ["wake_endpoint", "TEXT"],
      ["wake_token", "TEXT"],
      ["channel_id_hash", "TEXT"],
      ["wake_seq", "INTEGER NOT NULL DEFAULT 0"],
      ["human_members_json", "TEXT"],
    ];
    for (const [colName, colDef] of additiveColumns) {
      if (!existingCols.has(colName)) {
        db.exec(
          `ALTER TABLE channel_manifests ADD COLUMN ${colName} ${colDef};`,
        );
      }
    }

    // Harden file permissions on DB and any WAL/SHM sidecars.
    chmodSync(this.dbPath, 0o600);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${this.dbPath}${suffix}`;
      if (existsSync(sidecar)) {
        try {
          chmodSync(sidecar, 0o600);
        } catch {
          // Best effort on sidecar
        }
      }
    }
  }

  private closeDbQuietly(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore
      }
      this.db = null;
    }
  }

  isHealthy(): boolean {
    return !this.closed && this.db !== null && this.storeError === null;
  }

  setPeerUrl(
    peerUrl: string | null,
    opts?: { autoResolved?: boolean },
  ): void {
    this.peerUrl = peerUrl;
    this.peerUrlAutoResolved = Boolean(opts?.autoResolved);
  }

  getPeerUrl(): string | null {
    return this.peerUrl;
  }

  isPeerUrlAutoResolved(): boolean {
    return this.peerUrlAutoResolved;
  }

  setSelfAgentId(agentId: string | null): void {
    this.selfAgentId = agentId;
  }

  setLocalDispatch(callbacks: LocalDispatchCallbacks): void {
    this.localDispatch = callbacks;
  }

  setHasConnectedPhoneClients(fn: () => boolean): void {
    this.hasConnectedPhoneClients = fn;
  }

  onThreadEvent(listener: (event: P2pThreadEventFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitThreadEvents(events: P2pThreadEventFrame[]): void {
    if (events.length === 0 || this.eventListeners.size === 0) return;
    for (const ev of events) {
      for (const listener of Array.from(this.eventListeners)) {
        try {
          listener(ev);
        } catch (err) {
          process.stderr.write(
            `[hitl-channel] P2P thread event listener error: ${err instanceof Error ? err.message : err}\n`,
          );
        }
      }
    }
  }

  requireDb(): Database {
    if (this.closed) {
      throw new P2pStoreUnavailableError("P2P SQLite store is closed");
    }
    if (this.storeError || !this.db) {
      throw this.storeError ?? new P2pStoreUnavailableError();
    }
    return this.db;
  }

  private runInImmediateTx<T>(fn: (db: Database) => T): T {
    const db = this.requireDb();
    let inTx = false;
    try {
      db.exec("BEGIN IMMEDIATE;");
      inTx = true;
      const result = fn(db);
      db.exec("COMMIT;");
      inTx = false;
      return result;
    } catch (err) {
      if (inTx) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // Ignore rollback error
        }
      }
      if (err instanceof P2pHttpError || err instanceof P2pStoreUnavailableError) {
        throw err;
      }
      if (isSqliteError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("idx_thread_events_single_terminal")) {
          throw new P2pHttpError(
            409,
            "terminal_already_recorded",
            "Terminal event already recorded for this run",
          );
        }
        throw new P2pStoreUnavailableError(`SQLite failure: ${msg}`);
      }
      throw err;
    }
  }

  private loadManifestRow(
    db: Database,
    channelId: string,
  ): StoredChannelManifest | null {
    const row = db
      .query(
        `SELECT channel_id, manifest_version, name, description, charter,
                lead_agent_id, owner_agent_id, turn_depth_limit,
                channel_p2p_key, prev_p2p_key, prev_key_expires_at,
                members_json, human_members_json, updated_at,
                wake_enabled, wake_endpoint, wake_token, channel_id_hash, wake_seq
         FROM channel_manifests
         WHERE channel_id = ?`,
      )
      .get(channelId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      channel_id: String(row.channel_id),
      manifest_version: Number(row.manifest_version),
      name: String(row.name),
      description:
        typeof row.description === "string" ? row.description : null,
      charter: typeof row.charter === "string" ? row.charter : null,
      lead_agent_id:
        typeof row.lead_agent_id === "string" ? row.lead_agent_id : null,
      owner_agent_id: String(row.owner_agent_id),
      turn_depth_limit: Number(row.turn_depth_limit ?? 4),
      channel_p2p_key: String(row.channel_p2p_key),
      prev_p2p_key:
        typeof row.prev_p2p_key === "string" ? row.prev_p2p_key : null,
      prev_key_expires_at:
        typeof row.prev_key_expires_at === "number"
          ? row.prev_key_expires_at
          : null,
      members: parseJsonSafe<P2pChannelMember[]>(
        typeof row.members_json === "string" ? row.members_json : "[]",
        [],
      ),
      human_members: resolveEffectiveHumanMembers(
        typeof row.human_members_json === "string"
          ? parseJsonSafe<unknown>(row.human_members_json, [])
          : [],
      ),
      updated_at: String(row.updated_at),
      wake_enabled: Number(row.wake_enabled ?? 0) === 1,
      wake_endpoint:
        typeof row.wake_endpoint === "string" ? row.wake_endpoint : null,
      wake_token: typeof row.wake_token === "string" ? row.wake_token : null,
      channel_id_hash:
        typeof row.channel_id_hash === "string" ? row.channel_id_hash : null,
      wake_seq: Number(row.wake_seq ?? 0),
    };
  }

  private isSelfMember(member: P2pChannelMember): boolean {
    if (this.selfAgentId && member.agent_id === this.selfAgentId) return true;
    if (member.instance_id && member.instance_id === this.instanceId) return true;
    return false;
  }

  /** Whether `member` runs on this computer and can open files saved here. */
  private sharesFilesWith(
    member: P2pChannelMember,
    manifest: StoredChannelManifest,
  ): boolean {
    if (member.kind !== "hostAgent") return false;
    if (this.isSelfMember(member)) return true;
    const host = hostOfUrl(member.peer_url);
    if (!host) return false;
    const self = manifest.members.find((m) => this.isSelfMember(m));
    return host === hostOfUrl(this.peerUrl) || host === hostOfUrl(self?.peer_url);
  }

  private isOwnerForManifestInput(
    ownerAgentId: string,
    members: readonly P2pChannelMember[],
  ): boolean {
    if (this.selfAgentId && ownerAgentId === this.selfAgentId) {
      return true;
    }
    const ownerMember = members.find((m) => m.agent_id === ownerAgentId);
    return ownerMember ? this.isSelfMember(ownerMember) : false;
  }

  private resolveSelfAgentIdForManifest(manifest: StoredChannelManifest): string {
    if (this.selfAgentId) {
      const exact = manifest.members.find(
        (m) => m.agent_id === this.selfAgentId,
      );
      if (exact) return exact.agent_id;
    }
    const matched = manifest.members.find(
      (m) => m.instance_id && m.instance_id === this.instanceId,
    );
    return matched?.agent_id ?? this.selfAgentId ?? manifest.owner_agent_id;
  }

  private resolveChannelModeTurnTimeoutMs(explicitMs?: number): number {
    if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs > 0) {
      return Math.floor(explicitMs);
    }
    const envRaw = process.env.HITL_P2P_CHANNEL_TURN_TIMEOUT_MS?.trim();
    if (envRaw) {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.floor(parsed);
      }
    }
    return DEFAULT_CHANNEL_MODE_TURN_TIMEOUT_MS;
  }

  configureChannelMode(config: ChannelModeConfig): void {
    this.channelModeSendNotification = config.sendNotification;
    if (config.turnTimeoutMs !== undefined) {
      this.channelModeTurnTimeoutMs = this.resolveChannelModeTurnTimeoutMs(
        config.turnTimeoutMs,
      );
    }
  }

  isChannelSelfOwned(channelId: string): boolean {
    const manifest = this.getManifestInternal(channelId);
    if (!manifest) return false;
    return this.isOwnerForManifestInput(
      manifest.owner_agent_id,
      manifest.members,
    );
  }

  resolveOwnerUrl(
    channelId: string,
    overrideOwnerUrl?: string | null,
  ): string | null {
    const override = overrideOwnerUrl?.trim();
    if (override) {
      return override.replace(/\/+$/, "");
    }
    const manifest = this.getManifestInternal(channelId);
    if (!manifest) return null;
    const ownerMember = manifest.members.find(
      (m) => m.agent_id === manifest.owner_agent_id,
    );
    const peerUrl = ownerMember?.peer_url?.trim();
    return peerUrl ? peerUrl.replace(/\/+$/, "") : null;
  }

  async signedRequestToOwner<T>(params: {
    channelId: string;
    method: "GET" | "POST";
    pathAndQuery: string;
    body?: Record<string, unknown>;
    ownerUrl?: string | null;
  }): Promise<T> {
    const manifest = this.getManifestInternal(params.channelId);
    if (!manifest) {
      throw new P2pHttpError(
        404,
        "channel_not_found",
        `Channel "${params.channelId}" not found`,
      );
    }
    const ownerUrl = this.resolveOwnerUrl(params.channelId, params.ownerUrl);
    if (!ownerUrl) {
      throw new P2pHttpError(
        503,
        "p2p_owner_unreachable",
        `Thread Owner URL is unavailable for channel "${params.channelId}"`,
      );
    }
    const senderAgentId = this.resolveSelfAgentIdForManifest(manifest);
    const bodyText =
      params.body !== undefined ? JSON.stringify(params.body) : "";
    const bodyBytes = Buffer.from(bodyText, "utf8");
    const headers = signP2pRequest({
      channelId: params.channelId,
      senderAgentId,
      manifestVersion: manifest.manifest_version,
      key: manifest.channel_p2p_key,
      method: params.method,
      pathAndQuery: params.pathAndQuery,
      rawBodyBytes: bodyBytes,
      timestampMs: this.nowMs(),
    });

    let res: Response;
    try {
      res = await this.fetchFn(`${ownerUrl}${params.pathAndQuery}`, {
        method: params.method,
        headers: {
          ...(params.body !== undefined
            ? { "content-type": "application/json" }
            : {}),
          ...headers,
        },
        ...(params.body !== undefined ? { body: bodyBytes } : {}),
        signal: AbortSignal.timeout(this.peerDeliveryTimeoutMs),
      });
    } catch (err) {
      throw new P2pHttpError(
        503,
        "p2p_owner_unreachable",
        `Failed to reach Thread Owner at ${ownerUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const respText = await res.text();
    const parsed = parseJsonSafe<Record<string, unknown>>(respText, {});
    if (!res.ok) {
      throw new P2pHttpError(
        res.status,
        typeof parsed.error === "string" ? parsed.error : "owner_request_failed",
        typeof parsed.message === "string"
          ? parsed.message
          : `Thread Owner returned HTTP ${res.status}`,
      );
    }
    return parsed as T;
  }

  private buildWireRunEventPayload(
    input: RecordRunEventInput,
  ): Record<string, unknown> {
    return {
      run_id: input.runId,
      event_id: input.eventId?.trim() || crypto.randomUUID(),
      kind: input.kind,
      ...(typeof input.stopGeneration === "number"
        ? { stop_generation: input.stopGeneration }
        : {}),
      ...(input.acpSessionId ? { acp_session_id: input.acpSessionId } : {}),
      ...(input.content !== undefined && input.content !== null
        ? { content: input.content }
        : {}),
      ...(input.output !== undefined && input.output !== null
        ? { output: input.output }
        : {}),
      ...(input.text !== undefined && input.text !== null
        ? { text: input.text }
        : {}),
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      ...(input.toolCalls && input.toolCalls.length > 0
        ? { tool_calls: input.toolCalls }
        : {}),
      ...(input.toolResponses && input.toolResponses.length > 0
        ? { tool_responses: input.toolResponses }
        : {}),
      ...(input.toolProgress ? { tool_progress: input.toolProgress } : {}),
      ...(input.activityState !== undefined && input.activityState !== null
        ? { activity_state: input.activityState }
        : {}),
      ...(input.error !== undefined && input.error !== null
        ? { error: input.error }
        : {}),
      ...(input.reason !== undefined && input.reason !== null
        ? { reason: input.reason }
        : {}),
      ...(input.approvalId ? { approval_id: input.approvalId } : {}),
      ...(input.choicesId ? { choices_id: input.choicesId } : {}),
      ...(input.toolName ? { tool_name: input.toolName } : {}),
      ...(input.prompt !== undefined && input.prompt !== null
        ? { prompt: input.prompt }
        : {}),
      ...(input.options && input.options.length > 0
        ? { options: input.options }
        : {}),
      ...(input.questions && input.questions.length > 0
        ? { questions: input.questions }
        : {}),
      ...(input.segmentFinal === true ? { segment_final: true } : {}),
      ...(input.segmentId ? { segment_id: input.segmentId } : {}),
      ...(input.turnId ? { turn_id: input.turnId } : {}),
      ...(input.segmentsFlushed === true ? { segments_flushed: true } : {}),
    };
  }

  /**
   * Non-blocking durable event delivery to the Thread Owner (used by ACP
   * `emitWorkerEvent` and channel-mode timeout watchdogs). Self-owned channels
   * record locally immediately; remote peers enqueue into `peer_delivery_queue`
   * (preserving FIFO causal order + backoff retry) and trigger an immediate flush.
   */
  dispatchRunEventToOwner(
    ctx: Pick<
      P2pRunContext,
      "channelId" | "runId" | "stopGeneration" | "ownerAgentId" | "ownerUrl" | "isSelfOwned"
    >,
    input: RecordRunEventInput,
  ): void {
    if (!this.isHealthy()) return;
    if (ctx.isSelfOwned || this.isChannelSelfOwned(ctx.channelId)) {
      try {
        this.recordRunEvent(input);
      } catch (err) {
        if (
          err instanceof P2pHttpError &&
          (err.status === 409 || err.status === 404)
        ) {
          // Stale stop_generation, terminal_already_recorded, or revoked channel: drop cleanly.
          return;
        }
        process.stderr.write(
          `[hitl-channel] P2P local recordRunEvent error: ${err instanceof Error ? err.message : err}\n`,
        );
      }
      return;
    }

    const wirePayload = this.buildWireRunEventPayload(input);
    if (input.kind === "tool_progress") {
      // Ephemeral tool_progress: fire-and-forget best-effort HTTP POST to the
      // remote Thread Owner. Never persist into `peer_delivery_queue`; drop
      // silently when offline or rejected.
      const pathAndQuery = `/p2p/channels/${encodeURIComponent(ctx.channelId)}/runs/${encodeURIComponent(ctx.runId)}/events`;
      void this.signedRequestToOwner({
        channelId: ctx.channelId,
        method: "POST",
        pathAndQuery,
        body: wirePayload,
        ownerUrl: ctx.ownerUrl,
      }).catch(() => {});
      return;
    }

    const ownerUrl = this.resolveOwnerUrl(ctx.channelId, ctx.ownerUrl) ?? "";
    this.enqueuePeerDelivery({
      channelId: ctx.channelId,
      targetAgentId: ctx.ownerAgentId,
      peerUrl: ownerUrl,
      kind: "run_event",
      payload: wirePayload,
      stopGeneration: ctx.stopGeneration,
    });
    void this.flushPeerDeliveryQueue().catch(() => {});
  }

  /**
   * Async event delivery returning the Thread Owner's response (used by
   * channel-mode `reply_to_hitl`, `publish_report`, and approval parking).
   * On transient network/5xx error to a remote Owner, persists the event into
   * `peer_delivery_queue` for durable retry so the reply is never lost.
   */
  async submitRunEventToOwner(
    ctx: Pick<
      P2pRunContext,
      "channelId" | "runId" | "stopGeneration" | "ownerAgentId" | "ownerUrl" | "isSelfOwned"
    >,
    input: RecordRunEventInput,
  ): Promise<RecordRunEventResult> {
    if (ctx.isSelfOwned || this.isChannelSelfOwned(ctx.channelId)) {
      return this.recordRunEvent(input);
    }
    const wirePayload = this.buildWireRunEventPayload(input);
    const pathAndQuery = `/p2p/channels/${encodeURIComponent(ctx.channelId)}/runs/${encodeURIComponent(ctx.runId)}/events`;
    try {
      return await this.signedRequestToOwner<RecordRunEventResult>({
        channelId: ctx.channelId,
        method: "POST",
        pathAndQuery,
        body: wirePayload,
        ownerUrl: ctx.ownerUrl,
      });
    } catch (err) {
      const isTransient =
        err instanceof P2pHttpError &&
        (err.status === 503 || err.status === 502 || err.status === 504 || err.status === 429);
      if (isTransient && input.kind !== "tool_progress") {
        const ownerUrl = this.resolveOwnerUrl(ctx.channelId, ctx.ownerUrl) ?? "";
        this.enqueuePeerDelivery({
          channelId: ctx.channelId,
          targetAgentId: ctx.ownerAgentId,
          peerUrl: ownerUrl,
          kind: "run_event",
          payload: wirePayload,
          stopGeneration: ctx.stopGeneration,
        });
      }
      throw err;
    }
  }

  // ─── Peer-to-Owner Channel Tool Helpers (mcp_tools.ts) ────────────────────

  async executePeerPostChannelMessage(params: {
    channelId: string;
    threadId?: string | null;
    threadTitle?: string | null;
    content: string;
    attachments?: HitlAttachment[];
    settlingRunId?: string | null;
    eventId?: string;
  }): Promise<PostMessageResult> {
    const manifest = this.getManifestInternal(params.channelId);
    if (!manifest) {
      throw new P2pHttpError(
        404,
        "channel_not_found",
        `Channel "${params.channelId}" not found`,
      );
    }
    const senderAgentId = this.resolveSelfAgentIdForManifest(manifest);
    if (this.isChannelSelfOwned(params.channelId)) {
      return this.postMessage({
        channelId: params.channelId,
        eventId: params.eventId,
        threadId: params.threadId ?? null,
        threadTitle: params.threadTitle ?? null,
        senderAgentId,
        role: "assistant",
        content: params.content,
        attachments: params.attachments,
        settlingRunId: params.settlingRunId ?? null,
      });
    }
    return this.signedRequestToOwner<PostMessageResult>({
      channelId: params.channelId,
      method: "POST",
      pathAndQuery: `/p2p/channels/${encodeURIComponent(params.channelId)}/messages`,
      body: {
        event_id: params.eventId ?? crypto.randomUUID(),
        ...(params.threadId ? { thread_id: params.threadId } : {}),
        ...(params.threadTitle ? { thread_title: params.threadTitle } : {}),
        content: params.content,
        ...(params.attachments && params.attachments.length > 0
          ? { attachments: params.attachments }
          : {}),
        ...(params.settlingRunId
          ? { settling_run_id: params.settlingRunId }
          : {}),
      },
    });
  }

  async executePeerGetChannelState(
    channelId: string,
  ): Promise<Record<string, unknown>> {
    if (this.isChannelSelfOwned(channelId)) {
      return this.getChannelState(channelId);
    }
    return this.signedRequestToOwner<Record<string, unknown>>({
      channelId,
      method: "GET",
      pathAndQuery: `/p2p/channels/${encodeURIComponent(channelId)}/state`,
    });
  }

  async executePeerStopThread(params: {
    channelId: string;
    threadId?: string | null;
    reason?: string | null;
    eventId?: string;
  }): Promise<StopThreadResult> {
    if (this.isChannelSelfOwned(params.channelId)) {
      return this.stopThread({
        channelId: params.channelId,
        threadId: params.threadId ?? null,
        reason: params.reason ?? null,
        eventId: params.eventId,
      });
    }
    const tid = params.threadId?.trim();
    const pathAndQuery = tid
      ? `/p2p/channels/${encodeURIComponent(params.channelId)}/threads/${encodeURIComponent(tid)}/stop`
      : `/p2p/channels/${encodeURIComponent(params.channelId)}/stop`;
    return this.signedRequestToOwner<StopThreadResult>({
      channelId: params.channelId,
      method: "POST",
      pathAndQuery,
      body: {
        event_id: params.eventId ?? crypto.randomUUID(),
        ...(tid ? { thread_id: tid } : {}),
        ...(params.reason ? { reason: params.reason } : {}),
      },
    });
  }

  // ─── Manifest Management ──────────────────────────────────────────────────

  upsertManifest(
    input: Omit<P2pChannelManifestFrame, "type"> & { type?: "p2p_channel_manifest" },
  ): {
    channel_id: string;
    manifest_version: number;
    peer_url: string | null;
    instance_id: string;
  } {
    if (
      !input ||
      typeof input.channel_id !== "string" ||
      input.channel_id.trim().length === 0 ||
      typeof input.name !== "string" ||
      input.name.trim().length === 0 ||
      typeof input.owner_agent_id !== "string" ||
      input.owner_agent_id.trim().length === 0 ||
      typeof input.channel_p2p_key !== "string" ||
      input.channel_p2p_key.trim().length === 0 ||
      !Number.isInteger(input.manifest_version) ||
      input.manifest_version < 1 ||
      !Array.isArray(input.members) ||
      input.members.length === 0
    ) {
      throw new P2pHttpError(
        400,
        "invalid_manifest",
        "Manifest is missing required fields",
      );
    }

    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const channelId = input.channel_id.trim();
    const turnDepthLimit =
      typeof input.turn_depth_limit === "number" &&
      Number.isInteger(input.turn_depth_limit) &&
      input.turn_depth_limit >= 1
        ? input.turn_depth_limit
        : 4;

    let shouldAbortActiveWakes = false;
    const result = this.runInImmediateTx((db) => {
      const existing = this.loadManifestRow(db, channelId);
      if (existing && existing.manifest_version > input.manifest_version) {
        throw new P2pHttpError(
          409,
          "stale_manifest_version",
          `Manifest version ${input.manifest_version} is older than current ${existing.manifest_version}`,
          { current_manifest_version: existing.manifest_version },
        );
      }

      let prevKey: string | null = null;
      let prevKeyExpiresAt: number | null = null;
      if (existing) {
        if (existing.channel_p2p_key !== input.channel_p2p_key) {
          // Key rotation: preserve previous key for 60s overlap for remaining members.
          prevKey = existing.channel_p2p_key;
          prevKeyExpiresAt = nowMs + P2P_PREV_KEY_GRACE_MS;
        } else if (
          existing.prev_p2p_key &&
          existing.prev_key_expires_at !== null &&
          existing.prev_key_expires_at > nowMs
        ) {
          prevKey = existing.prev_p2p_key;
          prevKeyExpiresAt = existing.prev_key_expires_at;
        }
      }

      const ownerAgentId = input.owner_agent_id.trim();
      const isSelfOwner = this.isOwnerForManifestInput(
        ownerAgentId,
        input.members,
      );
      let wakeEnabled = 0;
      let wakeEndpoint: string | null = null;
      let wakeToken: string | null = null;
      let channelIdHash: string | null = null;

      if (isSelfOwner && input.wake_enabled === true) {
        const rawToken =
          typeof input.wake_token === "string" ? input.wake_token.trim() : "";
        const rawEndpoint =
          typeof input.wake_endpoint === "string"
            ? input.wake_endpoint.trim()
            : "";
        const rawHash =
          typeof input.channel_id_hash === "string"
            ? input.channel_id_hash.trim()
            : "";
        const validEndpoint = rawEndpoint
          ? validateWakeEndpointUrl(rawEndpoint)
          : null;
        const validHash = P2P_CHANNEL_ID_HASH_RE.test(rawHash) ? rawHash : null;

        if (rawToken.length > 0 && validEndpoint && validHash) {
          wakeEnabled = 1;
          wakeEndpoint = validEndpoint;
          wakeToken = rawToken;
          channelIdHash = validHash;
        } else {
          process.stderr.write(
            `[hitl-channel] P2P blind wake disabled for channel ${channelId}: invalid wake configuration\n`,
          );
        }
      }

      if (wakeEnabled === 0) {
        this.lastWakeByChannel.delete(channelId);
      }
      shouldAbortActiveWakes =
        wakeEnabled === 0 ||
        (existing !== null &&
          (existing.owner_agent_id !== ownerAgentId ||
            existing.wake_token !== wakeToken ||
            existing.wake_endpoint !== wakeEndpoint ||
            existing.channel_id_hash !== channelIdHash));

      let humanMembersJson: string | null;
      if (input.human_members === undefined) {
        if (existing) {
          const existingRow = db
            .query(
              `SELECT human_members_json FROM channel_manifests WHERE channel_id = ?`,
            )
            .get(channelId) as { human_members_json?: unknown } | null;
          humanMembersJson =
            typeof existingRow?.human_members_json === "string"
              ? existingRow.human_members_json
              : null;
        } else {
          humanMembersJson = null;
        }
      } else {
        const sanitizedHumanMembers = sanitizeHumanMembers(input.human_members);
        humanMembersJson =
          sanitizedHumanMembers.length > 0
            ? JSON.stringify(sanitizedHumanMembers)
            : null;
      }

      db.query(
        `INSERT INTO channel_manifests (
           channel_id, manifest_version, name, description, charter,
           lead_agent_id, owner_agent_id, turn_depth_limit,
           channel_p2p_key, prev_p2p_key, prev_key_expires_at,
           members_json, human_members_json, updated_at,
           wake_enabled, wake_endpoint, wake_token, channel_id_hash, wake_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(channel_id) DO UPDATE SET
           manifest_version = excluded.manifest_version,
           name = excluded.name,
           description = excluded.description,
           charter = excluded.charter,
           lead_agent_id = excluded.lead_agent_id,
           owner_agent_id = excluded.owner_agent_id,
           turn_depth_limit = excluded.turn_depth_limit,
           channel_p2p_key = excluded.channel_p2p_key,
           prev_p2p_key = excluded.prev_p2p_key,
           prev_key_expires_at = excluded.prev_key_expires_at,
           members_json = excluded.members_json,
           human_members_json = excluded.human_members_json,
           updated_at = excluded.updated_at,
           wake_enabled = excluded.wake_enabled,
           wake_endpoint = excluded.wake_endpoint,
           wake_token = excluded.wake_token,
           channel_id_hash = excluded.channel_id_hash`,
      ).run(
        channelId,
        input.manifest_version,
        input.name.trim(),
        input.description ?? null,
        input.charter ?? null,
        input.lead_agent_id ?? null,
        ownerAgentId,
        turnDepthLimit,
        input.channel_p2p_key,
        prevKey,
        prevKeyExpiresAt,
        JSON.stringify(input.members),
        humanMembersJson,
        nowIso,
        wakeEnabled,
        wakeEndpoint,
        wakeToken,
        channelIdHash,
      );

      return {
        channel_id: channelId,
        manifest_version: input.manifest_version,
        peer_url: this.peerUrl,
        instance_id: this.instanceId,
      };
    });

    if (shouldAbortActiveWakes) {
      this.abortActiveWakes(channelId);
    }
    return result;
  }

  revokeManifest(
    channelId: string,
    manifestVersion?: number,
  ): {
    revoked: boolean;
    channel_id: string;
    manifest_version: number;
    reason?: string;
  } {
    const nowIso = new Date(this.nowMs()).toISOString();
    const result = this.runInImmediateTx((db) => {
      const existing = this.loadManifestRow(db, channelId);
      if (!existing) {
        return {
          revoked: false,
          channel_id: channelId,
          manifest_version: manifestVersion ?? 0,
          reason: "not_found",
        };
      }
      if (
        typeof manifestVersion === "number" &&
        existing.manifest_version > manifestVersion
      ) {
        return {
          revoked: false,
          channel_id: channelId,
          manifest_version: existing.manifest_version,
          reason: "newer_manifest_exists",
        };
      }

      db.query(`DELETE FROM channel_manifests WHERE channel_id = ?`).run(
        channelId,
      );
      this.lastWakeByChannel.delete(channelId);
      db.query(`DELETE FROM peer_delivery_queue WHERE channel_id = ?`).run(
        channelId,
      );
      db.query(`DELETE FROM replay_nonces WHERE channel_id = ?`).run(channelId);
      db.query(`DELETE FROM local_channel_mode_queue WHERE channel_id = ?`).run(
        channelId,
      );
      db.query(
        `UPDATE thread_runs
         SET status = 'cancelled', pause_reason = 'manifest_revoked', updated_at = ?
         WHERE channel_id = ? AND status IN ('running', 'queued', 'paused', 'queued_awaiting_phone')`,
      ).run(nowIso, channelId);
      db.query(
        `UPDATE pending_approvals
         SET status = 'cancelled', resolved_at = ?, resolution_json = ?
         WHERE channel_id = ? AND status = 'pending'`,
      ).run(
        nowIso,
        JSON.stringify({ cancelled: true, reason: "manifest_revoked" }),
        channelId,
      );

      return {
        revoked: true,
        channel_id: channelId,
        manifest_version: manifestVersion ?? existing.manifest_version,
      };
    });

    if (result.revoked) {
      this.abortActiveWakes(channelId);
      this.clearChannelEphemeralState(channelId);
    }
    return result;
  }

  /**
   * Returns all locally cached P2P channel manifests WITHOUT secret keys.
   */
  listManifests(): SanitizedChannelManifestSummary[] {
    const db = this.requireDb();
    try {
      const rows = db
        .query(
          `SELECT channel_id, manifest_version, name, description, charter,
                  lead_agent_id, owner_agent_id, turn_depth_limit,
                  members_json, human_members_json, wake_enabled, updated_at
           FROM channel_manifests
           ORDER BY updated_at DESC, channel_id ASC`,
        )
        .all() as Array<Record<string, unknown>>;

      return rows.map((row) => {
        const members = parseJsonSafe<P2pChannelMember[]>(
          typeof row.members_json === "string" ? row.members_json : "[]",
          [],
        );
        const humanMembers = resolveEffectiveHumanMembers(
          typeof row.human_members_json === "string"
            ? parseJsonSafe<unknown>(row.human_members_json, [])
            : [],
        );
        return {
          id: String(row.channel_id),
          channel_id: String(row.channel_id),
          name: String(row.name),
          description:
            typeof row.description === "string" ? row.description : null,
          charter: typeof row.charter === "string" ? row.charter : null,
          p2p_mode: true as const,
          lead_agent_id:
            typeof row.lead_agent_id === "string" ? row.lead_agent_id : null,
          owner_agent_id: String(row.owner_agent_id),
          manifest_version: Number(row.manifest_version),
          turn_depth_limit: Number(row.turn_depth_limit ?? 4),
          member_agent_ids: members.map((m) => m.agent_id),
          members,
          human_members: humanMembers,
          wake_enabled: Number(row.wake_enabled ?? 0) === 1,
          updated_at: String(row.updated_at),
        };
      });
    } catch (err) {
      if (isSqliteError(err)) {
        throw new P2pStoreUnavailableError(
          `Failed listing manifests: ${err instanceof Error ? err.message : err}`,
        );
      }
      throw err;
    }
  }

  /**
   * Internal manifest lookup (includes key material for signing outbound peer
   * HTTP requests). Never return directly over HTTP/WS/MCP tools!
   */
  getManifestInternal(channelId: string): StoredChannelManifest | null {
    const db = this.requireDb();
    try {
      return this.loadManifestRow(db, channelId);
    } catch (err) {
      if (isSqliteError(err)) {
        throw new P2pStoreUnavailableError(
          `Failed reading manifest: ${err instanceof Error ? err.message : err}`,
        );
      }
      throw err;
    }
  }

  // ─── HMAC-SHA256 Request Verification ─────────────────────────────────────

  verifyP2pRequest(input: {
    method: string;
    pathAndQuery: string;
    headers: Headers | Record<string, string | undefined>;
    rawBodyBytes: Uint8Array | string;
    expectedChannelId?: string;
  }): P2pVerifiedRequest {
    const channelId = getHeaderCaseInsensitive(
      input.headers,
      P2P_HEADER_CHANNEL,
    )?.trim();
    const senderAgentId = getHeaderCaseInsensitive(
      input.headers,
      P2P_HEADER_SENDER,
    )?.trim();
    const manifestVersionRaw = getHeaderCaseInsensitive(
      input.headers,
      P2P_HEADER_MANIFEST_VERSION,
    )?.trim();
    const timestampRaw = getHeaderCaseInsensitive(
      input.headers,
      P2P_HEADER_TIMESTAMP,
    )?.trim();
    const nonce = getHeaderCaseInsensitive(
      input.headers,
      P2P_HEADER_NONCE,
    )?.trim();
    const signature = getHeaderCaseInsensitive(
      input.headers,
      P2P_HEADER_SIGNATURE,
    )?.trim();

    if (
      !channelId ||
      !senderAgentId ||
      !manifestVersionRaw ||
      !timestampRaw ||
      !nonce ||
      !signature
    ) {
      throw new P2pHttpError(
        401,
        "missing_p2p_auth_headers",
        "Missing required X-HITL-P2P-* authentication headers",
      );
    }

    if (input.expectedChannelId && channelId !== input.expectedChannelId) {
      throw new P2pHttpError(
        403,
        "channel_mismatch",
        "X-HITL-P2P-Channel header does not match route channel_id",
      );
    }

    const manifestVersion = Number(manifestVersionRaw);
    const timestampMs = Number(timestampRaw);
    if (!Number.isInteger(manifestVersion) || manifestVersion < 1) {
      throw new P2pHttpError(
        401,
        "invalid_manifest_version_header",
        "Invalid X-HITL-P2P-Manifest-Version header",
      );
    }
    if (!Number.isFinite(timestampMs)) {
      throw new P2pHttpError(
        401,
        "invalid_timestamp",
        "Invalid X-HITL-P2P-Timestamp header",
      );
    }

    const nowMs = this.nowMs();
    if (Math.abs(nowMs - timestampMs) > P2P_HMAC_WINDOW_MS) {
      throw new P2pHttpError(
        401,
        "timestamp_skew",
        "Request timestamp outside 60-second replay window",
      );
    }

    return this.runInImmediateTx((db) => {
      const manifest = this.loadManifestRow(db, channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Unknown P2P channel "${channelId}"`,
        );
      }

      // Active membership check BEFORE prev_p2p_key check: removed senders are
      // immediately rejected even during the 60s rotation overlap window.
      const isMember = manifest.members.some(
        (m) => m.agent_id === senderAgentId,
      );
      if (!isMember) {
        throw new P2pHttpError(
          403,
          "non_member",
          `Sender "${senderAgentId}" is not an active member of channel "${channelId}"`,
        );
      }

      if (manifestVersion < manifest.manifest_version - 1) {
        throw new P2pHttpError(
          409,
          "stale_manifest_version",
          `Manifest version ${manifestVersion} is stale (current ${manifest.manifest_version})`,
          { current_manifest_version: manifest.manifest_version },
        );
      }

      const expectedCurrent = computeP2pSignature({
        key: manifest.channel_p2p_key,
        method: input.method,
        pathAndQuery: input.pathAndQuery,
        timestampMs: timestampRaw,
        nonce,
        rawBodyBytes: input.rawBodyBytes,
      });

      let sigValid = timingSafeSignatureMatch(expectedCurrent, signature);
      if (
        !sigValid &&
        manifest.prev_p2p_key &&
        manifest.prev_key_expires_at !== null &&
        nowMs <= manifest.prev_key_expires_at
      ) {
        const expectedPrev = computeP2pSignature({
          key: manifest.prev_p2p_key,
          method: input.method,
          pathAndQuery: input.pathAndQuery,
          timestampMs: timestampRaw,
          nonce,
          rawBodyBytes: input.rawBodyBytes,
        });
        sigValid = timingSafeSignatureMatch(expectedPrev, signature);
      }

      if (!sigValid) {
        throw new P2pHttpError(
          401,
          "invalid_signature",
          "HMAC-SHA256 signature verification failed",
        );
      }

      // Prune expired nonces and atomically record (channel_id, nonce) for 120s.
      db.query(
        `DELETE FROM replay_nonces WHERE channel_id = ? AND expires_at <= ?`,
      ).run(channelId, nowMs);

      const inserted = db
        .query(
          `INSERT OR IGNORE INTO replay_nonces (channel_id, nonce, expires_at)
           VALUES (?, ?, ?)`,
        )
        .run(channelId, nonce, nowMs + P2P_NONCE_TTL_MS);

      if (inserted.changes === 0) {
        throw new P2pHttpError(
          401,
          "replay_detected",
          "Request nonce has already been used",
        );
      }

      return {
        channelId,
        senderAgentId,
        manifestVersion,
        timestampMs,
        nonce,
      };
    });
  }

  // ─── Thread Event Helpers (Internal Locked) ───────────────────────────────

  private appendThreadEventLocked(
    db: Database,
    params: {
      channelId: string;
      threadId: string;
      threadTitle: string;
      eventId: string;
      eventType: string;
      isTerminal?: boolean;
      messageId?: string | null;
      runId?: string | null;
      agentId?: string | null;
      role?: string | null;
      content?: string | null;
      mentions?: string[];
      attachments?: HitlAttachment[];
      toolCalls?: Record<string, unknown>[];
      toolResponses?: Record<string, unknown>[];
      activityState?: Record<string, unknown> | null;
      status?: string | null;
      errorMessage?: string | null;
      stopGeneration: number;
      approval?: Record<string, unknown> | null;
      createdAt: string;
    },
  ): P2pPersistedThreadEventFrame {
    const seqRow = db
      .query(
        `UPDATE threads
         SET last_seq = last_seq + 1, updated_at = ?
         WHERE channel_id = ? AND thread_id = ?
         RETURNING last_seq`,
      )
      .get(params.createdAt, params.channelId, params.threadId) as {
      last_seq: number;
    } | null;

    if (!seqRow) {
      throw new P2pHttpError(404, "thread_not_found", "Thread row missing");
    }
    const threadSeq = seqRow.last_seq;
    const isTerminal = params.isTerminal === true;

    db.query(
      `INSERT INTO thread_events (
         channel_id, thread_id, thread_seq, event_id, event_type, is_terminal,
         message_id, run_id, agent_id, role, content,
         mentions_json, attachments_json, tool_calls_json, tool_responses_json,
         activity_state_json, status, error_message, stop_generation, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.channelId,
      params.threadId,
      threadSeq,
      params.eventId,
      params.eventType,
      isTerminal ? 1 : 0,
      params.messageId ?? null,
      params.runId ?? null,
      params.agentId ?? null,
      params.role ?? null,
      params.content ?? null,
      params.mentions ? JSON.stringify(params.mentions) : null,
      params.attachments ? JSON.stringify(params.attachments) : null,
      params.toolCalls ? JSON.stringify(params.toolCalls) : null,
      params.toolResponses ? JSON.stringify(params.toolResponses) : null,
      params.activityState ? JSON.stringify(params.activityState) : null,
      params.status ?? null,
      params.errorMessage ?? null,
      params.stopGeneration,
      params.createdAt,
    );

    return {
      type: "p2p_thread_event",
      channel_id: params.channelId,
      thread_id: params.threadId,
      thread_title: params.threadTitle,
      thread_seq: threadSeq,
      event_id: params.eventId,
      event_type: params.eventType,
      is_terminal: isTerminal,
      message_id: params.messageId ?? null,
      run_id: params.runId ?? null,
      agent_id: params.agentId ?? null,
      role: params.role ?? null,
      content: params.content ?? null,
      ...(params.mentions ? { mentions: params.mentions } : {}),
      ...(params.attachments ? { attachments: params.attachments } : {}),
      ...(params.toolCalls ? { tool_calls: params.toolCalls } : {}),
      ...(params.toolResponses ? { tool_responses: params.toolResponses } : {}),
      ...(params.activityState !== undefined
        ? { activity_state: params.activityState }
        : {}),
      status: params.status ?? null,
      error_message: params.errorMessage ?? null,
      stop_generation: params.stopGeneration,
      ...(params.approval ? { approval: params.approval } : {}),
      created_at: params.createdAt,
    };
  }

  private buildRoster(manifest: StoredChannelManifest): ChannelRosterMember[] {
    return manifest.members.map((m) => ({
      id: m.agent_id,
      name: m.name,
      systemAlias: m.system_alias ?? null,
      roleOrDescription: m.role_or_description ?? m.base_agent_soul ?? null,
      isLead: m.agent_id === manifest.lead_agent_id,
    }));
  }

  private resolveStickyThreadTargetIds(
    db: Database,
    params: {
      channelId: string;
      threadId: string;
      priorLastSeq: number;
      members: readonly P2pChannelMember[];
      maxTargets?: number;
    },
  ): string[] {
    const maxTargets = params.maxTargets ?? MAX_CONCURRENT_CHANNEL_THREAD_RUNS;
    if (
      params.priorLastSeq <= 0 ||
      maxTargets <= 0 ||
      params.members.length === 0
    ) {
      return [];
    }

    const validMemberIds = new Set<string>(
      params.members
        .map((m) => m.agent_id)
        .filter((id) => id && id !== "user" && id !== "system"),
    );
    if (validMemberIds.size === 0) {
      return [];
    }

    const rows = db
      .query<
        {
          agent_id: string | null;
          role: string | null;
          event_type: string;
          mentions_json: string | null;
        },
        [string, string, number]
      >(
        `SELECT agent_id, role, event_type, mentions_json
         FROM thread_events
         WHERE channel_id = ? AND thread_id = ? AND thread_seq <= ?
           AND (agent_id IS NOT NULL OR mentions_json IS NOT NULL)
         ORDER BY thread_seq DESC`,
      )
      .iterate(params.channelId, params.threadId, params.priorLastSeq);

    const resolved: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (id: unknown): boolean => {
      if (typeof id !== "string" || !validMemberIds.has(id) || seen.has(id)) {
        return false;
      }
      seen.add(id);
      resolved.push(id);
      return resolved.length >= maxTargets;
    };

    for (const row of rows) {
      if (
        (row.role === "user" || row.event_type === "message") &&
        row.mentions_json
      ) {
        const mentions = parseJsonSafe<unknown>(row.mentions_json, null);
        if (Array.isArray(mentions)) {
          let reachedLimit = false;
          for (const mentionedId of mentions) {
            if (addCandidate(mentionedId)) {
              reachedLimit = true;
              break;
            }
          }
          if (reachedLimit) {
            break;
          }
        }
      }
      if (addCandidate(row.agent_id)) {
        break;
      }
    }

    return resolved;
  }

  private isMessageIdUsableForStreaming(
    db: Database,
    channelId: string,
    threadId: string,
    messageId: string,
    knownStartSeq?: number,
  ): boolean {
    const alreadyFinalized = db
      .query(
        `SELECT 1 FROM thread_events
         WHERE channel_id = ? AND thread_id = ? AND message_id = ?
           AND event_type IN ('agent_message', 'message', 'run_completed')
           AND status = 'completed'
         LIMIT 1`,
      )
      .get(channelId, threadId, messageId);
    if (alreadyFinalized) {
      return false;
    }

    let startSeq: number | null =
      typeof knownStartSeq === "number" ? knownStartSeq : null;
    if (startSeq === null) {
      const startRow = db
        .query(
          `SELECT MIN(thread_seq) AS start_seq
           FROM thread_events
           WHERE channel_id = ? AND thread_id = ? AND message_id = ?`,
        )
        .get(channelId, threadId, messageId) as {
        start_seq: number | null;
      } | null;
      startSeq =
        typeof startRow?.start_seq === "number" ? startRow.start_seq : null;
    }
    if (typeof startSeq === "number") {
      const newerMsg = db
        .query(
          `SELECT 1 FROM thread_events
           WHERE channel_id = ? AND thread_id = ?
             AND thread_seq > ?
             AND (message_id IS NULL OR message_id != ?)
             AND event_type IN ('message', 'agent_message', 'run_completed')
             AND COALESCE(TRIM(content), '') != ''
           LIMIT 1`,
        )
        .get(channelId, threadId, startSeq, messageId);
      if (newerMsg) {
        return false;
      }
    }
    return true;
  }

  private resolveActiveSegmentMessageId(
    db: Database,
    params: {
      channelId: string;
      threadId: string;
      runId?: string | null;
      placeholderMessageId: string | null;
      currentThreadSeq?: number;
    },
  ): string {
    const placeholder = params.placeholderMessageId?.trim();
    if (
      placeholder &&
      this.isMessageIdUsableForStreaming(
        db,
        params.channelId,
        params.threadId,
        placeholder,
      )
    ) {
      if (params.runId) {
        this.activeSegmentByRunId.delete(params.runId);
      }
      return placeholder;
    }

    if (params.runId) {
      const cached = this.activeSegmentByRunId.get(params.runId);
      if (
        cached &&
        cached.channelId === params.channelId &&
        cached.threadId === params.threadId &&
        this.isMessageIdUsableForStreaming(
          db,
          params.channelId,
          params.threadId,
          cached.messageId,
          cached.mintedAtSeq,
        )
      ) {
        return cached.messageId;
      }

      const freshId = crypto.randomUUID();
      let mintedAtSeq =
        typeof params.currentThreadSeq === "number"
          ? params.currentThreadSeq
          : 0;
      if (typeof params.currentThreadSeq !== "number") {
        const seqRow = db
          .query(
            `SELECT last_seq FROM threads WHERE channel_id = ? AND thread_id = ?`,
          )
          .get(params.channelId, params.threadId) as { last_seq: number } | null;
        mintedAtSeq = seqRow?.last_seq ?? 0;
      }
      this.activeSegmentByRunId.set(params.runId, {
        channelId: params.channelId,
        threadId: params.threadId,
        messageId: freshId,
        mintedAtSeq,
      });
      return freshId;
    }

    return crypto.randomUUID();
  }

  private resolveSegmentMessageIdLocked(
    db: Database,
    params: {
      channelId: string;
      threadId: string;
      runId?: string | null;
      placeholderMessageId: string | null;
      currentThreadSeq?: number;
    },
  ): string {
    return this.resolveActiveSegmentMessageId(db, params);
  }

  private clearRunEphemeralState(runId: string): void {
    this.activeToolStepsByRunId.delete(runId);
    this.activeToolRunMetaByRunId.delete(runId);
    this.activeSegmentByRunId.delete(runId);
  }

  private clearThreadEphemeralState(channelId: string, threadId: string): void {
    for (const [runId, meta] of Array.from(this.activeToolRunMetaByRunId.entries())) {
      if (meta.channelId === channelId && meta.threadId === threadId) {
        this.clearRunEphemeralState(runId);
      }
    }
    for (const [runId, seg] of Array.from(this.activeSegmentByRunId.entries())) {
      if (seg.channelId === channelId && seg.threadId === threadId) {
        this.activeSegmentByRunId.delete(runId);
      }
    }
  }

  private clearChannelEphemeralState(channelId: string): void {
    for (const [runId, meta] of Array.from(this.activeToolRunMetaByRunId.entries())) {
      if (meta.channelId === channelId) {
        this.clearRunEphemeralState(runId);
      }
    }
    for (const [runId, seg] of Array.from(this.activeSegmentByRunId.entries())) {
      if (seg.channelId === channelId) {
        this.activeSegmentByRunId.delete(runId);
      }
    }
  }

  private clearSegmentCompletedToolSteps(runId: string): void {
    this.activeSegmentByRunId.delete(runId);
    const stepsMap = this.activeToolStepsByRunId.get(runId);
    if (!stepsMap) return;
    for (const [toolCallId, step] of Array.from(stepsMap.entries())) {
      if (isTerminalToolProgressStatus(step.status)) {
        stepsMap.delete(toolCallId);
      }
    }
    if (stepsMap.size === 0) {
      this.activeToolStepsByRunId.delete(runId);
      this.activeToolRunMetaByRunId.delete(runId);
    }
  }

  private upsertActiveToolStep(
    runId: string,
    step: P2pToolProgressPayload,
    meta: {
      channelId: string;
      threadId: string;
      threadTitle: string;
      agentId: string;
      stopGeneration: number;
      messageId: string | null;
    },
  ): P2pToolProgressPayload {
    let stepsMap = this.activeToolStepsByRunId.get(runId);
    if (!stepsMap) {
      stepsMap = new Map<string, P2pToolProgressPayload>();
      this.activeToolStepsByRunId.set(runId, stepsMap);
    }
    const existing = stepsMap.get(step.toolCallId);
    if (!existing && stepsMap.size >= MAX_ACTIVE_P2P_TOOL_STEPS_PER_RUN) {
      // Bounded cap: evict oldest completed/failed step first; fall back to oldest overall.
      let evictKey: string | undefined;
      for (const [k, v] of stepsMap.entries()) {
        if (isTerminalToolProgressStatus(v.status)) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = stepsMap.keys().next().value;
      }
      if (evictKey !== undefined) {
        stepsMap.delete(evictKey);
      }
    }
    const merged: P2pToolProgressPayload = existing
      ? {
          toolCallId: step.toolCallId,
          name: step.name || existing.name,
          title: step.title || existing.title,
          ...(step.kind ?? existing.kind
            ? { kind: step.kind ?? existing.kind }
            : {}),
          status: step.status,
          ...(step.summary !== undefined
            ? { summary: step.summary }
            : existing.summary !== undefined
              ? { summary: existing.summary }
              : {}),
        }
      : { ...step };
    stepsMap.set(step.toolCallId, merged);
    this.activeToolRunMetaByRunId.set(runId, meta);
    return merged;
  }

  private buildEphemeralToolProgressFrame(params: {
    channelId: string;
    threadId: string;
    threadTitle: string;
    eventId?: string;
    messageId: string | null;
    runId: string;
    agentId: string;
    stopGeneration: number;
    toolProgress: P2pToolProgressPayload;
    createdAt: string;
  }): P2pThreadEventFrame {
    const rawEventId = params.eventId?.trim();
    const ephemeralEventId = rawEventId
      ? rawEventId.startsWith("ephemeral-tool-")
        ? rawEventId
        : `ephemeral-tool-${rawEventId}`
      : `ephemeral-tool-${crypto.randomUUID()}`;

    return {
      type: "p2p_thread_event",
      channel_id: params.channelId,
      thread_id: params.threadId,
      thread_title: params.threadTitle,
      event_id: ephemeralEventId,
      event_type: "tool_progress",
      ephemeral: true,
      is_terminal: false,
      message_id: params.messageId,
      run_id: params.runId,
      agent_id: params.agentId,
      role: "assistant",
      status: "streaming",
      stop_generation: params.stopGeneration,
      tool_progress: { ...params.toolProgress },
      created_at: params.createdAt,
    };
  }

  /**
   * Returns ephemeral `tool_progress` frames for all currently active in-memory
   * runs (optionally filtered by `channelId`) so reconnecting phone WS clients
   * immediately see live tool progress without any SQLite WAL writes.
   */
  getActiveToolProgressFrames(channelId?: string): P2pThreadEventFrame[] {
    if (!this.isHealthy() || this.activeToolStepsByRunId.size === 0) {
      return [];
    }
    const db = this.requireDb();
    const nowIso = new Date(this.nowMs()).toISOString();
    const frames: P2pThreadEventFrame[] = [];

    for (const [runId, stepsMap] of Array.from(this.activeToolStepsByRunId.entries())) {
      const meta = this.activeToolRunMetaByRunId.get(runId);
      if (!meta || stepsMap.size === 0) {
        this.clearRunEphemeralState(runId);
        continue;
      }
      if (channelId && meta.channelId !== channelId) {
        continue;
      }

      const manifest = this.loadManifestRow(db, meta.channelId);
      if (!manifest) {
        this.clearChannelEphemeralState(meta.channelId);
        continue;
      }

      const runRow = db
        .query(
          `SELECT thread_id, agent_id, placeholder_message_id, status, stop_generation
           FROM thread_runs
           WHERE run_id = ? AND channel_id = ?`,
        )
        .get(runId, meta.channelId) as {
        thread_id: string;
        agent_id: string;
        placeholder_message_id: string | null;
        status: string;
        stop_generation: number;
      } | null;

      if (
        !runRow ||
        runRow.status === "completed" ||
        runRow.status === "failed" ||
        runRow.status === "cancelled"
      ) {
        this.clearRunEphemeralState(runId);
        continue;
      }

      const threadRow = db
        .query(
          `SELECT thread_title, last_seq, stop_generation
           FROM threads
           WHERE channel_id = ? AND thread_id = ?`,
        )
        .get(meta.channelId, runRow.thread_id) as {
        thread_title: string;
        last_seq: number;
        stop_generation: number;
      } | null;

      if (!threadRow || runRow.stop_generation < threadRow.stop_generation) {
        this.clearRunEphemeralState(runId);
        continue;
      }

      const activeMessageId = this.resolveActiveSegmentMessageId(db, {
        channelId: meta.channelId,
        threadId: runRow.thread_id,
        runId,
        placeholderMessageId: runRow.placeholder_message_id,
        currentThreadSeq: threadRow.last_seq,
      });
      meta.messageId = activeMessageId;
      meta.threadTitle = threadRow.thread_title;
      meta.stopGeneration = threadRow.stop_generation;

      for (const step of stepsMap.values()) {
        frames.push(
          this.buildEphemeralToolProgressFrame({
            channelId: meta.channelId,
            threadId: runRow.thread_id,
            threadTitle: threadRow.thread_title,
            messageId: activeMessageId,
            runId,
            agentId: runRow.agent_id,
            stopGeneration: threadRow.stop_generation,
            toolProgress: step,
            createdAt: nowIso,
          }),
        );
      }
    }

    return frames;
  }

  private enqueueTargetRunLocked(
    db: Database,
    params: {
      manifest: StoredChannelManifest;
      threadId: string;
      threadTitle: string;
      stopGeneration: number;
      targetMember: P2pChannelMember;
      incomingPrompt: string;
      attachments?: HitlAttachment[];
      triggerMessageId: string;
      depth: number;
      isUserInitiated: boolean;
      senderAgentId?: string;
      senderName?: string;
      allowMidTurnSteer?: boolean;
      nowMs: number;
      nowIso: string;
      emittedEvents: P2pThreadEventFrame[];
      outboundDispatches: OutboundDispatchTask[];
    },
  ): string {
    const {
      manifest,
      threadId,
      threadTitle,
      stopGeneration,
      targetMember,
      triggerMessageId,
      depth,
      isUserInitiated,
      senderAgentId,
      senderName,
      allowMidTurnSteer = true,
      nowMs,
      nowIso,
      emittedEvents,
      outboundDispatches,
    } = params;

    const incomingPrompt = withTeamAttachments(
      params.incomingPrompt,
      params.attachments,
      this.sharesFilesWith(targetMember, manifest),
      senderName,
    );
    const isDepthExceeded = depth >= manifest.turn_depth_limit;
    const systemPrompt = compileTeamPrompt({
      baseAgentSoul: targetMember.base_agent_soul ?? "",
      channelName: manifest.name,
      roster: this.buildRoster(manifest),
      humanMembers: manifest.human_members,
      channelId: manifest.channel_id,
      channelCharter: manifest.charter,
      currentThreadId: threadId,
      isDepthExceeded,
      turnDepthLimit: manifest.turn_depth_limit,
    });

    // Non-host members (phone-local, remote, openclaw) park ONLY their hop in
    // `queued_awaiting_phone` without blocking sibling host hops.
    if (targetMember.kind !== "hostAgent") {
      const runId = crypto.randomUUID();
      const placeholderMessageId = crypto.randomUUID();
      db.query(
        `INSERT INTO thread_runs (
           run_id, channel_id, thread_id, agent_id, agent_kind,
           placeholder_message_id, trigger_message_id, depth, status,
           pause_reason, stop_generation, acp_session_id, host_retry_count,
           system_prompt_override, is_user_initiated, queued_coalesced_prompt,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued_awaiting_phone', 'awaiting_phone', ?, NULL, 0, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        manifest.channel_id,
        threadId,
        targetMember.agent_id,
        targetMember.kind,
        placeholderMessageId,
        triggerMessageId,
        depth,
        stopGeneration,
        systemPrompt,
        isUserInitiated ? 1 : 0,
        incomingPrompt,
        nowIso,
        nowIso,
      );

      emittedEvents.push(
        this.appendThreadEventLocked(db, {
          channelId: manifest.channel_id,
          threadId,
          threadTitle,
          eventId: crypto.randomUUID(),
          eventType: "run_queued_awaiting_phone",
          isTerminal: false,
          messageId: placeholderMessageId,
          runId,
          agentId: targetMember.agent_id,
          role: "assistant",
          content: "",
          activityState: {
            p2p_brokered: true,
            p2p_stop_generation: stopGeneration,
            awaiting_phone: true,
            depth,
          },
          status: "queued_awaiting_phone",
          stopGeneration,
          createdAt: nowIso,
        }),
      );
      return runId;
    }

    // Per-(thread_id, agent_id) pair gate: steer mid-turn for capable running
    // harnesses (e.g., AGY), or serialize if paused/queued/non-steerable.
    const activePairRun = db
      .query(
        `SELECT run_id, status, acp_session_id, depth, stop_generation FROM thread_runs
         WHERE channel_id = ? AND thread_id = ? AND agent_id = ?
           AND status IN ('running', 'paused')
         LIMIT 1`,
      )
      .get(manifest.channel_id, threadId, targetMember.agent_id) as {
      run_id: string;
      status: string;
      acp_session_id: string | null;
      depth: number;
      stop_generation: number;
    } | null;

    if (activePairRun) {
      const hasQueuedAhead = Boolean(
        db
          .query(
            `SELECT 1 FROM thread_runs
             WHERE channel_id = ? AND thread_id = ? AND agent_id = ?
               AND status = 'queued'
             LIMIT 1`,
          )
          .get(manifest.channel_id, threadId, targetMember.agent_id),
      );
      const nextSteerDepth = isUserInitiated
        ? 0
        : Math.max(activePairRun.depth, depth);
      const canMidTurnSteer =
        allowMidTurnSteer &&
        activePairRun.status === "running" &&
        !hasQueuedAhead &&
        supportsMidTurnSteering(targetMember) &&
        !isDepthExceeded &&
        (isUserInitiated || nextSteerDepth < manifest.turn_depth_limit);

      if (canMidTurnSteer) {
        const steerEventId = crypto.randomUUID();
        db.query(
          `UPDATE thread_runs
           SET depth = ?, updated_at = ?
           WHERE run_id = ?`,
        ).run(nextSteerDepth, nowIso, activePairRun.run_id);

        this.schedulePeerDispatchLocked(db, {
          manifest,
          targetMember,
          kind: "run_message",
          stopGeneration,
          nowMs,
          payload: {
            channel_id: manifest.channel_id,
            thread_id: threadId,
            run_id: activePairRun.run_id,
            ...(activePairRun.acp_session_id
              ? { acp_session_id: activePairRun.acp_session_id }
              : {}),
            event_id: steerEventId,
            kind: "agent_message",
            text: incomingPrompt,
            ...(senderAgentId ? { sender_agent_id: senderAgentId } : {}),
            ...(senderName ? { sender_name: senderName } : {}),
            message_hop: nextSteerDepth,
            trigger_message_id: triggerMessageId,
            stop_generation: stopGeneration,
            owner_url: this.peerUrl,
          },
          steerFallback: {
            channelId: manifest.channel_id,
            threadId,
            threadTitle,
            stopGeneration,
            targetAgentId: targetMember.agent_id,
            incomingPrompt,
            triggerMessageId,
            depth,
            isUserInitiated,
            ...(senderAgentId ? { senderAgentId } : {}),
            ...(senderName ? { senderName } : {}),
          },
          outboundDispatches,
        });
        return activePairRun.run_id;
      }

      // Peer-handoff coalescing for non-user queued runs targeting the same pair.
      if (!isUserInitiated) {
        const existingQueued = db
          .query(
            `SELECT run_id, depth, queued_coalesced_prompt
             FROM thread_runs
             WHERE channel_id = ? AND thread_id = ? AND agent_id = ?
               AND status = 'queued' AND is_user_initiated = 0
             ORDER BY created_at ASC
             LIMIT 1`,
          )
          .get(manifest.channel_id, threadId, targetMember.agent_id) as {
          run_id: string;
          depth: number;
          queued_coalesced_prompt: string | null;
        } | null;

        if (existingQueued) {
          const mergedPrompt = existingQueued.queued_coalesced_prompt
            ? `${existingQueued.queued_coalesced_prompt}\n\n---\n\n${incomingPrompt}`
            : incomingPrompt;
          const mergedDepth = Math.max(existingQueued.depth, depth);
          const mergedDepthExceeded = mergedDepth >= manifest.turn_depth_limit;
          const mergedSystemPrompt = compileTeamPrompt({
            baseAgentSoul: targetMember.base_agent_soul ?? "",
            channelName: manifest.name,
            roster: this.buildRoster(manifest),
            humanMembers: manifest.human_members,
            channelId: manifest.channel_id,
            channelCharter: manifest.charter,
            currentThreadId: threadId,
            isDepthExceeded: mergedDepthExceeded,
            turnDepthLimit: manifest.turn_depth_limit,
          });
          db.query(
            `UPDATE thread_runs
             SET depth = ?, system_prompt_override = ?, queued_coalesced_prompt = ?, updated_at = ?
             WHERE run_id = ?`,
          ).run(
            mergedDepth,
            mergedSystemPrompt,
            mergedPrompt,
            nowIso,
            existingQueued.run_id,
          );
          return existingQueued.run_id;
        }
      }

      const queuedRunId = crypto.randomUUID();
      const placeholderMessageId = crypto.randomUUID();
      db.query(
        `INSERT INTO thread_runs (
           run_id, channel_id, thread_id, agent_id, agent_kind,
           placeholder_message_id, trigger_message_id, depth, status,
           pause_reason, stop_generation, acp_session_id, host_retry_count,
           system_prompt_override, is_user_initiated, queued_coalesced_prompt,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, NULL, 0, ?, ?, ?, ?, ?)`,
      ).run(
        queuedRunId,
        manifest.channel_id,
        threadId,
        targetMember.agent_id,
        targetMember.kind,
        placeholderMessageId,
        triggerMessageId,
        depth,
        stopGeneration,
        systemPrompt,
        isUserInitiated ? 1 : 0,
        incomingPrompt,
        nowIso,
        nowIso,
      );

      emittedEvents.push(
        this.appendThreadEventLocked(db, {
          channelId: manifest.channel_id,
          threadId,
          threadTitle,
          eventId: crypto.randomUUID(),
          eventType: "run_queued",
          isTerminal: false,
          messageId: placeholderMessageId,
          runId: queuedRunId,
          agentId: targetMember.agent_id,
          role: "assistant",
          content: "",
          activityState: {
            p2p_brokered: true,
            p2p_stop_generation: stopGeneration,
            depth,
          },
          status: "queued",
          stopGeneration,
          createdAt: nowIso,
        }),
      );
      return queuedRunId;
    }

    // Pair is free -> start immediately.
    const runId = crypto.randomUUID();
    const placeholderMessageId = crypto.randomUUID();
    db.query(
      `INSERT INTO thread_runs (
         run_id, channel_id, thread_id, agent_id, agent_kind,
         placeholder_message_id, trigger_message_id, depth, status,
         pause_reason, stop_generation, acp_session_id, host_retry_count,
         system_prompt_override, is_user_initiated, queued_coalesced_prompt,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, NULL, 0, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      manifest.channel_id,
      threadId,
      targetMember.agent_id,
      targetMember.kind,
      placeholderMessageId,
      triggerMessageId,
      depth,
      stopGeneration,
      systemPrompt,
      isUserInitiated ? 1 : 0,
      incomingPrompt,
      nowIso,
      nowIso,
    );

    emittedEvents.push(
      this.appendThreadEventLocked(db, {
        channelId: manifest.channel_id,
        threadId,
        threadTitle,
        eventId: crypto.randomUUID(),
        eventType: "run_started",
        isTerminal: false,
        messageId: placeholderMessageId,
        runId,
        agentId: targetMember.agent_id,
        role: "assistant",
        content: "",
        activityState: {
          p2p_brokered: true,
          p2p_stop_generation: stopGeneration,
          depth,
        },
        status: "streaming",
        stopGeneration,
        createdAt: nowIso,
      }),
    );

    this.schedulePeerDispatchLocked(db, {
      manifest,
      targetMember,
      kind: "run_start",
      stopGeneration,
      nowMs,
      payload: {
        channel_id: manifest.channel_id,
        channel_name: manifest.name,
        thread_id: threadId,
        thread_title: threadTitle,
        run_id: runId,
        agent_id: targetMember.agent_id,
        placeholder_message_id: placeholderMessageId,
        trigger_message_id: triggerMessageId,
        depth,
        stop_generation: stopGeneration,
        manifest_version: manifest.manifest_version,
        external_session_key: `thread:${threadId}:${targetMember.agent_id}`,
        prompt: incomingPrompt,
        system_prompt: systemPrompt,
        owner_agent_id: manifest.owner_agent_id,
        owner_url: this.peerUrl,
      },
      outboundDispatches,
    });

    return runId;
  }

  private promoteNextQueuedRunLocked(
    db: Database,
    params: {
      manifest: StoredChannelManifest;
      threadId: string;
      threadTitle: string;
      agentId: string;
      stopGeneration: number;
      nowMs: number;
      nowIso: string;
      emittedEvents: P2pThreadEventFrame[];
      outboundDispatches: OutboundDispatchTask[];
    },
  ): string | null {
    const {
      manifest,
      threadId,
      threadTitle,
      agentId,
      stopGeneration,
      nowMs,
      nowIso,
      emittedEvents,
      outboundDispatches,
    } = params;

    // Ensure no other run for this pair is currently running/paused.
    const active = db
      .query(
        `SELECT run_id FROM thread_runs
         WHERE channel_id = ? AND thread_id = ? AND agent_id = ?
           AND status IN ('running', 'paused')
         LIMIT 1`,
      )
      .get(manifest.channel_id, threadId, agentId);
    if (active) return null;

    const nextQueued = db
      .query(
        `SELECT run_id, placeholder_message_id, trigger_message_id, depth,
                system_prompt_override, queued_coalesced_prompt, stop_generation
         FROM thread_runs
         WHERE channel_id = ? AND thread_id = ? AND agent_id = ?
           AND status = 'queued' AND stop_generation = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(manifest.channel_id, threadId, agentId, stopGeneration) as {
      run_id: string;
      placeholder_message_id: string | null;
      trigger_message_id: string | null;
      depth: number;
      system_prompt_override: string | null;
      queued_coalesced_prompt: string | null;
      stop_generation: number;
    } | null;

    if (!nextQueued) return null;

    const targetMember = manifest.members.find((m) => m.agent_id === agentId);
    if (!targetMember) return null;

    db.query(
      `UPDATE thread_runs SET status = 'running', updated_at = ? WHERE run_id = ?`,
    ).run(nowIso, nextQueued.run_id);

    emittedEvents.push(
      this.appendThreadEventLocked(db, {
        channelId: manifest.channel_id,
        threadId,
        threadTitle,
        eventId: crypto.randomUUID(),
        eventType: "run_started",
        isTerminal: false,
        messageId: nextQueued.placeholder_message_id,
        runId: nextQueued.run_id,
        agentId,
        role: "assistant",
        content: "",
        activityState: {
          p2p_brokered: true,
          p2p_stop_generation: stopGeneration,
          depth: nextQueued.depth,
        },
        status: "streaming",
        stopGeneration,
        createdAt: nowIso,
      }),
    );

    this.schedulePeerDispatchLocked(db, {
      manifest,
      targetMember,
      kind: "run_start",
      stopGeneration,
      nowMs,
      payload: {
        channel_id: manifest.channel_id,
        channel_name: manifest.name,
        thread_id: threadId,
        thread_title: threadTitle,
        run_id: nextQueued.run_id,
        agent_id: targetMember.agent_id,
        placeholder_message_id: nextQueued.placeholder_message_id,
        trigger_message_id: nextQueued.trigger_message_id,
        depth: nextQueued.depth,
        stop_generation: stopGeneration,
        manifest_version: manifest.manifest_version,
        external_session_key: `thread:${threadId}:${targetMember.agent_id}`,
        prompt: nextQueued.queued_coalesced_prompt ?? "",
        system_prompt: nextQueued.system_prompt_override ?? "",
        owner_agent_id: manifest.owner_agent_id,
        owner_url: this.peerUrl,
      },
      outboundDispatches,
    });

    return nextQueued.run_id;
  }

  private schedulePeerDispatchLocked(
    db: Database,
    params: {
      manifest: StoredChannelManifest;
      targetMember: P2pChannelMember;
      kind: "run_start" | "run_message" | "run_cancel";
      stopGeneration: number;
      nowMs: number;
      payload: Record<string, unknown>;
      steerFallback?: SteerFallbackContext;
      outboundDispatches: OutboundDispatchTask[];
    },
  ): void {
    const {
      manifest,
      targetMember,
      kind,
      stopGeneration,
      nowMs,
      payload,
      steerFallback,
      outboundDispatches,
    } = params;

    if (this.isSelfMember(targetMember)) {
      outboundDispatches.push({
        kind,
        local: true,
        payload,
        ...(steerFallback ? { steerFallback } : {}),
      });
      return;
    }

    const peerUrl = targetMember.peer_url?.trim() ?? "";
    db.query(
      `INSERT INTO peer_delivery_queue (
         channel_id, target_agent_id, peer_url, kind, payload_json,
         attempts, next_attempt_at, stop_generation
       ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      manifest.channel_id,
      targetMember.agent_id,
      peerUrl,
      kind,
      JSON.stringify(payload),
      nowMs,
      stopGeneration,
    );
    outboundDispatches.push({ kind, local: false, payload });
  }

  private fallbackSteerToQueued(fb: SteerFallbackContext): void {
    if (!this.isHealthy()) return;
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const emittedEvents: P2pThreadEventFrame[] = [];
    const outboundDispatches: OutboundDispatchTask[] = [];

    try {
      this.runInImmediateTx((db) => {
        const manifest = this.loadManifestRow(db, fb.channelId);
        if (!manifest) return;
        const threadRow = db
          .query(
            `SELECT thread_title, stop_generation FROM threads
             WHERE channel_id = ? AND thread_id = ?`,
          )
          .get(fb.channelId, fb.threadId) as {
          thread_title: string;
          stop_generation: number;
        } | null;
        if (!threadRow || threadRow.stop_generation > fb.stopGeneration) {
          return;
        }
        const targetMember = manifest.members.find(
          (m) => m.agent_id === fb.targetAgentId,
        );
        if (!targetMember) return;
        this.enqueueTargetRunLocked(db, {
          manifest,
          threadId: fb.threadId,
          threadTitle: threadRow.thread_title || fb.threadTitle,
          stopGeneration: threadRow.stop_generation,
          targetMember,
          incomingPrompt: fb.incomingPrompt,
          triggerMessageId: fb.triggerMessageId,
          depth: fb.depth,
          isUserInitiated: fb.isUserInitiated,
          senderAgentId: fb.senderAgentId,
          senderName: fb.senderName,
          allowMidTurnSteer: false,
          nowMs,
          nowIso,
          emittedEvents,
          outboundDispatches,
        });
      });
    } catch (err) {
      process.stderr.write(
        `[hitl-channel] P2P steer fallback error: ${err instanceof Error ? err.message : err}\n`,
      );
      return;
    }

    this.emitThreadEvents(emittedEvents);
    this.executeOutboundDispatches(outboundDispatches);
  }

  private executeOutboundDispatches(dispatches: OutboundDispatchTask[]): void {
    let hasRemote = false;
    for (const item of dispatches) {
      if (item.local) {
        const fn =
          item.kind === "run_start"
            ? this.localDispatch.onRunStart
            : item.kind === "run_message"
              ? this.localDispatch.onRunMessage
              : this.localDispatch.onRunCancel;
        if (fn) {
          void Promise.resolve(fn(item.payload))
            .then((res) => {
              if (
                item.steerFallback &&
                res &&
                typeof res === "object" &&
                (res as { accepted?: unknown }).accepted === false
              ) {
                this.fallbackSteerToQueued(item.steerFallback);
              }
            })
            .catch((err) => {
              process.stderr.write(
                `[hitl-channel] P2P local dispatch (${item.kind}) error: ${err instanceof Error ? err.message : err}\n`,
              );
              if (item.steerFallback) {
                this.fallbackSteerToQueued(item.steerFallback);
              }
            });
        }
      } else {
        hasRemote = true;
      }
    }
    if (hasRemote) {
      void this.flushPeerDeliveryQueue().catch(() => {});
    }
  }

  // ─── Core Thread Owner Operations ─────────────────────────────────────────

  postMessage(input: PostMessageInput): PostMessageResult {
    const content = typeof input.content === "string" ? input.content : "";
    if (
      content.trim().length === 0 &&
      (!input.attachments || input.attachments.length === 0)
    ) {
      throw new P2pHttpError(400, "empty_message", "Message content is empty");
    }

    const eventId = input.eventId?.trim() || crypto.randomUUID();
    const isUser = input.senderAgentId === "user";
    const effectiveRole: "user" | "assistant" = isUser ? "user" : "assistant";
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();

    const emittedEvents: P2pThreadEventFrame[] = [];
    const outboundDispatches: OutboundDispatchTask[] = [];
    let pendingWake: PendingBlindWake | null = null;

    const result = this.runInImmediateTx<PostMessageResult>((db) => {
      const manifest = this.loadManifestRow(db, input.channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${input.channelId}" not found`,
        );
      }

      if (!isUser) {
        const isMember = manifest.members.some(
          (m) => m.agent_id === input.senderAgentId,
        );
        if (!isMember) {
          throw new P2pHttpError(
            403,
            "non_member",
            `Sender "${input.senderAgentId}" is not a member of channel "${input.channelId}"`,
          );
        }
      }

      // Idempotency check
      const existingProcessed = db
        .query(
          `SELECT 1 FROM processed_events WHERE channel_id = ? AND event_id = ?`,
        )
        .get(input.channelId, eventId);
      if (existingProcessed) {
        const existingEvent = db
          .query(
            `SELECT thread_id, thread_seq, message_id, stop_generation
             FROM thread_events WHERE event_id = ? LIMIT 1`,
          )
          .get(eventId) as {
          thread_id: string;
          thread_seq: number;
          message_id: string | null;
          stop_generation: number;
        } | null;
        const threadRow = existingEvent
          ? (db
              .query(
                `SELECT thread_title FROM threads WHERE channel_id = ? AND thread_id = ?`,
              )
              .get(input.channelId, existingEvent.thread_id) as {
              thread_title: string;
            } | null)
          : null;
        return {
          status: "duplicate",
          channel_id: input.channelId,
          thread_id: existingEvent?.thread_id ?? (input.threadId?.trim() || ""),
          thread_title: threadRow?.thread_title ?? "",
          message_id: existingEvent?.message_id ?? "",
          thread_seq: existingEvent?.thread_seq ?? 0,
          stop_generation: existingEvent?.stop_generation ?? 0,
          spawned_run_ids: [],
        };
      }

      const effectiveThreadId = input.threadId?.trim() || crypto.randomUUID();
      let threadRow = db
        .query(
          `SELECT thread_title, last_seq, stop_generation
           FROM threads WHERE channel_id = ? AND thread_id = ?`,
        )
        .get(input.channelId, effectiveThreadId) as {
        thread_title: string;
        last_seq: number;
        stop_generation: number;
      } | null;

      if (!threadRow) {
        const derivedTitle =
          input.threadTitle?.trim() || deriveChannelThreadTitle(content);
        db.query(
          `INSERT INTO threads (channel_id, thread_id, thread_title, last_seq, stop_generation, created_at, updated_at)
           VALUES (?, ?, ?, 0, 0, ?, ?)`,
        ).run(input.channelId, effectiveThreadId, derivedTitle, nowIso, nowIso);
        threadRow = {
          thread_title: derivedTitle,
          last_seq: 0,
          stop_generation: 0,
        };
      } else if (!threadRow.thread_title) {
        const derivedTitle =
          input.threadTitle?.trim() || deriveChannelThreadTitle(content);
        if (derivedTitle) {
          db.query(
            `UPDATE threads SET thread_title = ?, updated_at = ?
             WHERE channel_id = ? AND thread_id = ?`,
          ).run(derivedTitle, nowIso, input.channelId, effectiveThreadId);
          threadRow.thread_title = derivedTitle;
        }
      }

      const priorLastSeq = threadRow.last_seq;

      const participants: MentionParticipant[] = manifest.members.map((m) => ({
        id: m.agent_id,
        name: m.name,
        systemAlias: m.system_alias ?? null,
      }));
      const parseResult = parseMentions(content, {
        members: participants,
        leadAgentId: isUser ? manifest.lead_agent_id : null,
      });

      let messageId: string = crypto.randomUUID();
      let settledRunId: string | null = null;
      let settledRunDepth: number | null = null;
      let isTerminalEvent = false;
      let eventType = "message";
      let nextDepth = 0;

      if (!isUser && input.settlingRunId?.trim()) {
        const reqSettlingId = input.settlingRunId.trim();
        const runRow = db
          .query(
            `SELECT run_id, agent_id, placeholder_message_id, depth, status, stop_generation
             FROM thread_runs
             WHERE run_id = ? AND channel_id = ? AND thread_id = ?`,
          )
          .get(reqSettlingId, input.channelId, effectiveThreadId) as {
          run_id: string;
          agent_id: string;
          placeholder_message_id: string | null;
          depth: number;
          status: string;
          stop_generation: number;
        } | null;

        if (!runRow) {
          throw new P2pHttpError(
            404,
            "run_not_found",
            `Settling run "${reqSettlingId}" not found in thread`,
          );
        }
        if (runRow.agent_id !== input.senderAgentId) {
          throw new P2pHttpError(
            403,
            "sender_run_mismatch",
            "settling_run_id does not belong to sender",
          );
        }
        if (
          runRow.stop_generation < threadRow.stop_generation ||
          runRow.status === "cancelled"
        ) {
          throw new P2pHttpError(
            409,
            "stale_stop_generation",
            "Thread has been stopped; settling_run_id is stale",
            { current_stop_generation: threadRow.stop_generation },
          );
        }
        const existingTerminal = db
          .query(
            `SELECT 1 FROM thread_events WHERE run_id = ? AND is_terminal = 1 LIMIT 1`,
          )
          .get(reqSettlingId);
        if (existingTerminal) {
          throw new P2pHttpError(
            409,
            "terminal_already_recorded",
            `Terminal event already recorded for run "${reqSettlingId}"`,
          );
        }

        settledRunId = reqSettlingId;
        settledRunDepth = runRow.depth;
        messageId = runRow.placeholder_message_id ?? messageId;
        isTerminalEvent = true;
        eventType = "run_completed";
        nextDepth = runRow.depth + 1;

        db.query(
          `UPDATE thread_runs
           SET status = 'completed', pause_reason = NULL, updated_at = ?
           WHERE run_id = ?`,
        ).run(nowIso, reqSettlingId);
      } else if (!isUser) {
        // Compute current max depth in thread for proactive agent post_channel_message
        const depthRow = db
          .query(
            `SELECT MAX(depth) AS max_depth FROM thread_runs
             WHERE channel_id = ? AND thread_id = ? AND stop_generation = ?`,
          )
          .get(
            input.channelId,
            effectiveThreadId,
            threadRow.stop_generation,
          ) as { max_depth: number | null } | null;
        nextDepth =
          typeof depthRow?.max_depth === "number" ? depthRow.max_depth + 1 : 1;
      }

      const messageEvent = this.appendThreadEventLocked(db, {
        channelId: input.channelId,
        threadId: effectiveThreadId,
        threadTitle: threadRow.thread_title,
        eventId,
        eventType,
        isTerminal: isTerminalEvent,
        messageId,
        runId: settledRunId,
        agentId: input.senderAgentId,
        role: effectiveRole,
        content,
        mentions: parseResult.mentionedAgentIds,
        attachments: input.attachments,
        activityState: {
          p2p_brokered: true,
          p2p_stop_generation: threadRow.stop_generation,
        },
        status: "completed",
        stopGeneration: threadRow.stop_generation,
        createdAt: nowIso,
      });
      emittedEvents.push(messageEvent);

      db.query(
        `INSERT INTO processed_events (channel_id, event_id, created_at)
         VALUES (?, ?, ?)`,
      ).run(input.channelId, eventId, nowIso);

      // If settlingRunId freed a (thread_id, agent_id) pair slot, promote next queued run!
      if (settledRunId) {
        this.promoteNextQueuedRunLocked(db, {
          manifest,
          threadId: effectiveThreadId,
          threadTitle: threadRow.thread_title,
          agentId: input.senderAgentId,
          stopGeneration: threadRow.stop_generation,
          nowMs,
          nowIso,
          emittedEvents,
          outboundDispatches,
        });
      }

      // Determine target agent IDs for fan-out (cap 4, anti-echo self-filter for agents)
      let targetIds: string[] = [];
      if (isUser) {
        if (parseResult.isDirectMention) {
          targetIds = Array.from(new Set(parseResult.mentionedAgentIds)).slice(
            0,
            MAX_CONCURRENT_CHANNEL_THREAD_RUNS,
          );
        } else if (priorLastSeq > 0) {
          const stickyIds = this.resolveStickyThreadTargetIds(db, {
            channelId: input.channelId,
            threadId: effectiveThreadId,
            priorLastSeq,
            members: manifest.members,
          });
          if (stickyIds.length > 0) {
            targetIds = stickyIds;
          } else if (parseResult.targetAgentId) {
            targetIds = [parseResult.targetAgentId];
          }
        } else if (parseResult.targetAgentId) {
          targetIds = [parseResult.targetAgentId];
        }
      } else {
        if (
          nextDepth <= manifest.turn_depth_limit &&
          parseResult.isDirectMention
        ) {
          targetIds = Array.from(
            new Set(
              parseResult.mentionedAgentIds.filter(
                (id) => id !== input.senderAgentId,
              ),
            ),
          ).slice(0, MAX_CONCURRENT_CHANNEL_THREAD_RUNS);
        }
      }

      const senderMember = isUser
        ? undefined
        : manifest.members.find((m) => m.agent_id === input.senderAgentId);
      const senderName = isUser
        ? "User"
        : (senderMember?.name ?? input.senderAgentId);

      const spawnedRunIds: string[] = [];
      for (const targetId of targetIds) {
        const targetMember = manifest.members.find(
          (m) => m.agent_id === targetId,
        );
        if (!targetMember) continue;
        const spawnedId = this.enqueueTargetRunLocked(db, {
          manifest,
          threadId: effectiveThreadId,
          threadTitle: threadRow.thread_title,
          stopGeneration: threadRow.stop_generation,
          targetMember,
          incomingPrompt: content,
          attachments: input.attachments,
          triggerMessageId: messageId,
          depth: nextDepth,
          isUserInitiated: isUser,
          senderAgentId: input.senderAgentId,
          senderName,
          nowMs,
          nowIso,
          emittedEvents,
          outboundDispatches,
        });
        spawnedRunIds.push(spawnedId);
      }

      const mentionsHumanOwner =
        !isUser &&
        messageMentionsHumanOwner(
          content,
          resolveHumanOwnerHandle(manifest.human_members),
        );
      if (
        mentionsHumanOwner ||
        emittedEvents.some(
          (e) => e.event_type === "run_queued_awaiting_phone",
        )
      ) {
        pendingWake = { manifest, eventType: "action_needed" };
      } else if (settledRunId !== null) {
        const remainingRow = db
          .query(
            `SELECT COUNT(*) AS cnt FROM thread_runs
             WHERE channel_id = ? AND thread_id = ?
               AND status IN ('running', 'queued', 'paused', 'queued_awaiting_phone')`,
          )
          .get(input.channelId, effectiveThreadId) as { cnt: number } | null;
        if (Number(remainingRow?.cnt ?? 0) === 0) {
          pendingWake = {
            manifest,
            eventType:
              (settledRunDepth ?? 0) >= manifest.turn_depth_limit
                ? "action_needed"
                : "thread_complete",
          };
        }
      }

      return {
        status: "accepted",
        channel_id: input.channelId,
        thread_id: effectiveThreadId,
        thread_title: threadRow.thread_title,
        message_id: messageId,
        thread_seq: messageEvent.thread_seq,
        stop_generation: threadRow.stop_generation,
        spawned_run_ids: spawnedRunIds,
        ...(settledRunId ? { settled_run_id: settledRunId } : {}),
      };
    });

    if (result.settled_run_id) {
      this.clearRunEphemeralState(result.settled_run_id);
    }
    this.emitThreadEvents(emittedEvents);
    this.executeOutboundDispatches(outboundDispatches);
    this.maybeDispatchBlindWake(pendingWake);
    return result;
  }

  private recordEphemeralToolProgress(
    input: RecordRunEventInput,
  ): RecordRunEventResult {
    const hasExplicitToolProgress = input.toolProgress !== undefined;
    const toolProgress = hasExplicitToolProgress
      ? normalizeP2pToolProgressPayload(input.toolProgress)
      : null;
    if (hasExplicitToolProgress && !toolProgress) {
      throw new P2pHttpError(
        400,
        "invalid_tool_progress",
        "Invalid tool_progress payload",
      );
    }

    const db = this.requireDb();
    const manifest = this.loadManifestRow(db, input.channelId);
    if (!manifest) {
      throw new P2pHttpError(
        404,
        "channel_not_found",
        `Channel "${input.channelId}" not found`,
      );
    }

    const runRow = db
      .query(
        `SELECT run_id, channel_id, thread_id, agent_id, agent_kind,
                placeholder_message_id, depth, status, stop_generation, acp_session_id
         FROM thread_runs
         WHERE run_id = ? AND channel_id = ?`,
      )
      .get(input.runId, input.channelId) as {
      run_id: string;
      channel_id: string;
      thread_id: string;
      agent_id: string;
      agent_kind: string;
      placeholder_message_id: string | null;
      depth: number;
      status: string;
      stop_generation: number;
      acp_session_id: string | null;
    } | null;

    if (!runRow) {
      throw new P2pHttpError(
        404,
        "run_not_found",
        `Run "${input.runId}" not found in channel "${input.channelId}"`,
      );
    }

    if (
      input.verifiedSenderAgentId &&
      input.verifiedSenderAgentId !== runRow.agent_id
    ) {
      throw new P2pHttpError(
        403,
        "sender_run_mismatch",
        `Sender "${input.verifiedSenderAgentId}" does not own run "${input.runId}"`,
      );
    }

    const threadRow = db
      .query(
        `SELECT thread_title, last_seq, stop_generation
         FROM threads WHERE channel_id = ? AND thread_id = ?`,
      )
      .get(input.channelId, runRow.thread_id) as {
      thread_title: string;
      last_seq: number;
      stop_generation: number;
    } | null;

    if (!threadRow) {
      throw new P2pHttpError(404, "thread_not_found", "Thread not found");
    }

    const eventStopGen =
      typeof input.stopGeneration === "number"
        ? input.stopGeneration
        : runRow.stop_generation;
    if (
      eventStopGen < threadRow.stop_generation ||
      runRow.stop_generation < threadRow.stop_generation ||
      runRow.status === "cancelled"
    ) {
      this.clearRunEphemeralState(input.runId);
      throw new P2pHttpError(
        409,
        "stale_stop_generation",
        `Event stop_generation ${eventStopGen} is stale (current ${threadRow.stop_generation})`,
        { current_stop_generation: threadRow.stop_generation },
      );
    }

    if (runRow.status === "completed" || runRow.status === "failed") {
      this.clearRunEphemeralState(input.runId);
      throw new P2pHttpError(
        409,
        "terminal_already_recorded",
        `Run "${input.runId}" is already terminal (${runRow.status})`,
      );
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const activeMessageId = this.resolveActiveSegmentMessageId(db, {
      channelId: input.channelId,
      threadId: runRow.thread_id,
      runId: input.runId,
      placeholderMessageId: runRow.placeholder_message_id,
      currentThreadSeq: threadRow.last_seq,
    });

    if (toolProgress) {
      const mergedStep = this.upsertActiveToolStep(input.runId, toolProgress, {
        channelId: input.channelId,
        threadId: runRow.thread_id,
        threadTitle: threadRow.thread_title,
        agentId: runRow.agent_id,
        stopGeneration: threadRow.stop_generation,
        messageId: activeMessageId,
      });

      const frame = this.buildEphemeralToolProgressFrame({
        channelId: input.channelId,
        threadId: runRow.thread_id,
        threadTitle: threadRow.thread_title,
        eventId: input.eventId,
        messageId: activeMessageId,
        runId: input.runId,
        agentId: runRow.agent_id,
        stopGeneration: threadRow.stop_generation,
        toolProgress: mergedStep,
        createdAt: nowIso,
      });

      // Ephemeral WS broadcast ONLY: ZERO SQLite WAL writes, ZERO blind push wakes!
      this.emitThreadEvents([frame]);
    }

    return {
      status: "accepted",
      channel_id: input.channelId,
      thread_id: runRow.thread_id,
      run_id: input.runId,
      thread_seq: threadRow.last_seq,
      stop_generation: threadRow.stop_generation,
      message_id: activeMessageId,
      ephemeral: true,
    };
  }

  recordRunEvent(input: RecordRunEventInput): RecordRunEventResult {
    if (input.kind === "tool_progress") {
      return this.recordEphemeralToolProgress(input);
    }

    const eventId = input.eventId?.trim() || crypto.randomUUID();
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const emittedEvents: P2pThreadEventFrame[] = [];
    const outboundDispatches: OutboundDispatchTask[] = [];
    let pendingWake: PendingBlindWake | null = null;

    const result = this.runInImmediateTx<RecordRunEventResult>((db) => {
      const manifest = this.loadManifestRow(db, input.channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${input.channelId}" not found`,
        );
      }

      const runRow = db
        .query(
          `SELECT run_id, channel_id, thread_id, agent_id, agent_kind,
                  placeholder_message_id, depth, status, stop_generation, acp_session_id
           FROM thread_runs
           WHERE run_id = ? AND channel_id = ?`,
        )
        .get(input.runId, input.channelId) as {
        run_id: string;
        channel_id: string;
        thread_id: string;
        agent_id: string;
        agent_kind: string;
        placeholder_message_id: string | null;
        depth: number;
        status: string;
        stop_generation: number;
        acp_session_id: string | null;
      } | null;

      if (!runRow) {
        throw new P2pHttpError(
          404,
          "run_not_found",
          `Run "${input.runId}" not found in channel "${input.channelId}"`,
        );
      }

      if (
        input.verifiedSenderAgentId &&
        input.verifiedSenderAgentId !== runRow.agent_id
      ) {
        throw new P2pHttpError(
          403,
          "sender_run_mismatch",
          `Sender "${input.verifiedSenderAgentId}" does not own run "${input.runId}"`,
        );
      }

      // Idempotency check BEFORE terminal / stop_generation checks so retries of
      // an already-accepted event always return 200 duplicate without side effects.
      const existingProcessed = db
        .query(
          `SELECT 1 FROM processed_events WHERE channel_id = ? AND event_id = ?`,
        )
        .get(input.channelId, eventId);
      if (existingProcessed) {
        const ev = db
          .query(
            `SELECT thread_seq, stop_generation FROM thread_events WHERE event_id = ? LIMIT 1`,
          )
          .get(eventId) as {
          thread_seq: number;
          stop_generation: number;
        } | null;
        return {
          status: "duplicate",
          channel_id: input.channelId,
          thread_id: runRow.thread_id,
          run_id: input.runId,
          thread_seq: ev?.thread_seq ?? 0,
          stop_generation: ev?.stop_generation ?? runRow.stop_generation,
        };
      }

      const threadRow = db
        .query(
          `SELECT thread_title, last_seq, stop_generation
           FROM threads WHERE channel_id = ? AND thread_id = ?`,
        )
        .get(input.channelId, runRow.thread_id) as {
        thread_title: string;
        last_seq: number;
        stop_generation: number;
      } | null;

      if (!threadRow) {
        throw new P2pHttpError(404, "thread_not_found", "Thread not found");
      }

      // Monotonic stop_generation guard: drop late completions from stopped generations.
      const eventStopGen =
        typeof input.stopGeneration === "number"
          ? input.stopGeneration
          : runRow.stop_generation;
      if (
        eventStopGen < threadRow.stop_generation ||
        runRow.stop_generation < threadRow.stop_generation ||
        (runRow.status === "cancelled" && input.kind !== "cancelled")
      ) {
        throw new P2pHttpError(
          409,
          "stale_stop_generation",
          `Event stop_generation ${eventStopGen} is stale (current ${threadRow.stop_generation})`,
          { current_stop_generation: threadRow.stop_generation },
        );
      }

      const isTerminal =
        input.kind === "completed" ||
        input.kind === "failed" ||
        input.kind === "cancelled";

      if (isTerminal) {
        const existingTerm = db
          .query(
            `SELECT 1 FROM thread_events WHERE run_id = ? AND is_terminal = 1 LIMIT 1`,
          )
          .get(input.runId);
        if (existingTerm) {
          throw new P2pHttpError(
            409,
            "terminal_already_recorded",
            `Terminal event already recorded for run "${input.runId}"`,
          );
        }
      }

      const effectiveAcpSessionId =
        input.acpSessionId ?? runRow.acp_session_id ?? null;

      // 1. Permission / Choices / Multi-Question Survey Parking
      if (input.kind === "permission_request") {
        const approvalId = input.approvalId?.trim() || crypto.randomUUID();
        const approvalKind =
          Array.isArray(input.questions) && input.questions.length > 0
            ? "questions_batch"
            : "permission_request";

        db.query(
          `INSERT INTO pending_approvals (
             approval_id, channel_id, thread_id, run_id, agent_id, kind,
             choices_id, tool_name, prompt, options_json, questions_json,
             status, resolution_json, stop_generation, created_at, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)`,
        ).run(
          approvalId,
          input.channelId,
          runRow.thread_id,
          input.runId,
          runRow.agent_id,
          approvalKind,
          input.choicesId ?? null,
          input.toolName ?? null,
          input.prompt ?? input.text ?? null,
          input.options ? JSON.stringify(input.options) : null,
          input.questions ? JSON.stringify(input.questions) : null,
          threadRow.stop_generation,
          nowIso,
        );

        db.query(
          `UPDATE thread_runs
           SET status = 'paused',
               pause_reason = 'awaiting_human_approval',
               acp_session_id = COALESCE(?, acp_session_id),
               updated_at = ?
           WHERE run_id = ?`,
        ).run(effectiveAcpSessionId, nowIso, input.runId);

        const approvalPayload: Record<string, unknown> = {
          approval_id: approvalId,
          run_id: input.runId,
          agent_id: runRow.agent_id,
          kind: approvalKind,
          choices_id: input.choicesId ?? null,
          tool_name: input.toolName ?? null,
          prompt: input.prompt ?? input.text ?? null,
          ...(input.options ? { options: input.options } : {}),
          ...(input.questions ? { questions: input.questions } : {}),
          status: "pending",
          stop_generation: threadRow.stop_generation,
          created_at: nowIso,
        };

        const ev = this.appendThreadEventLocked(db, {
          channelId: input.channelId,
          threadId: runRow.thread_id,
          threadTitle: threadRow.thread_title,
          eventId,
          eventType: "approval_requested",
          isTerminal: false,
          messageId: runRow.placeholder_message_id,
          runId: input.runId,
          agentId: runRow.agent_id,
          role: "assistant",
          content: input.prompt ?? input.text ?? "",
          activityState: {
            p2p_brokered: true,
            p2p_stop_generation: threadRow.stop_generation,
            awaiting_human_approval: true,
            approval_id: approvalId,
          },
          status: "paused",
          stopGeneration: threadRow.stop_generation,
          approval: approvalPayload,
          createdAt: nowIso,
        });
        emittedEvents.push(ev);

        db.query(
          `INSERT INTO processed_events (channel_id, event_id, created_at)
           VALUES (?, ?, ?)`,
        ).run(input.channelId, eventId, nowIso);

        pendingWake = { manifest, eventType: "approval_needed" };

        return {
          status: "parked",
          channel_id: input.channelId,
          thread_id: runRow.thread_id,
          run_id: input.runId,
          thread_seq: ev.thread_seq,
          stop_generation: threadRow.stop_generation,
          approval_id: approvalId,
        };
      }

      // 2. Terminal Completion -> Persist + Promote Pair Queue + Autonomous Handoffs
      if (input.kind === "completed") {
        const finalContent =
          input.output ?? input.content ?? input.text ?? "";
        const priorSegmentRow = db
          .query(
            `SELECT 1 FROM thread_events
             WHERE channel_id = ? AND thread_id = ? AND run_id = ?
               AND event_type = 'agent_message' AND status = 'completed'
             LIMIT 1`,
          )
          .get(input.channelId, runRow.thread_id, input.runId);
        const hadPriorSegments =
          Boolean(priorSegmentRow) || input.segmentsFlushed === true;

        const completedMessageId =
          finalContent.trim().length === 0 && hadPriorSegments
            ? null
            : finalContent.trim().length > 0
              ? this.resolveSegmentMessageIdLocked(db, {
                  channelId: input.channelId,
                  threadId: runRow.thread_id,
                  runId: input.runId,
                  placeholderMessageId: runRow.placeholder_message_id,
                  currentThreadSeq: threadRow.last_seq,
                })
              : runRow.placeholder_message_id;

        const participants: MentionParticipant[] = manifest.members.map(
          (m) => ({
            id: m.agent_id,
            name: m.name,
            systemAlias: m.system_alias ?? null,
          }),
        );
        const parseResult = parseMentions(finalContent, {
          members: participants,
          leadAgentId: null,
        });

        const activityState: Record<string, unknown> = {
          ...(input.activityState ?? {}),
          p2p_brokered: true,
          p2p_stop_generation: threadRow.stop_generation,
          ...(hadPriorSegments ? { segments_flushed: true } : {}),
          ...(effectiveAcpSessionId && completedMessageId
            ? {
                channel_host_cursor: {
                  acp_session_id: effectiveAcpSessionId,
                  last_own_message_id: completedMessageId,
                },
              }
            : {}),
        };

        db.query(
          `UPDATE thread_runs
           SET status = 'completed',
               pause_reason = NULL,
               acp_session_id = COALESCE(?, acp_session_id),
               updated_at = ?
           WHERE run_id = ?`,
        ).run(effectiveAcpSessionId, nowIso, input.runId);

        const ev = this.appendThreadEventLocked(db, {
          channelId: input.channelId,
          threadId: runRow.thread_id,
          threadTitle: threadRow.thread_title,
          eventId,
          eventType: "run_completed",
          isTerminal: true,
          messageId: completedMessageId,
          runId: input.runId,
          agentId: runRow.agent_id,
          role: "assistant",
          content: finalContent,
          mentions: parseResult.mentionedAgentIds,
          attachments: input.attachments,
          toolCalls: input.toolCalls,
          toolResponses: input.toolResponses,
          activityState,
          status: "completed",
          stopGeneration: threadRow.stop_generation,
          createdAt: nowIso,
        });
        emittedEvents.push(ev);

        db.query(
          `INSERT INTO processed_events (channel_id, event_id, created_at)
           VALUES (?, ?, ?)`,
        ).run(input.channelId, eventId, nowIso);

        // Promote next queued run for this (thread_id, agent_id) pair if any
        this.promoteNextQueuedRunLocked(db, {
          manifest,
          threadId: runRow.thread_id,
          threadTitle: threadRow.thread_title,
          agentId: runRow.agent_id,
          stopGeneration: threadRow.stop_generation,
          nowMs,
          nowIso,
          emittedEvents,
          outboundDispatches,
        });

        // Autonomous @mention handoffs (depth budget + anti-echo + cap 4)
        const spawnedRunIds: string[] = [];
        const nextDepth = runRow.depth + 1;
        const senderMember = manifest.members.find(
          (m) => m.agent_id === runRow.agent_id,
        );
        if (
          nextDepth <= manifest.turn_depth_limit &&
          parseResult.isDirectMention &&
          finalContent.trim().length > 0
        ) {
          const peerIds = Array.from(
            new Set(
              parseResult.mentionedAgentIds.filter(
                (id) => id !== runRow.agent_id,
              ),
            ),
          ).slice(0, MAX_CONCURRENT_CHANNEL_THREAD_RUNS);

          for (const peerId of peerIds) {
            const peerMember = manifest.members.find(
              (m) => m.agent_id === peerId,
            );
            if (!peerMember) continue;
            const spawnedId = this.enqueueTargetRunLocked(db, {
              manifest,
              threadId: runRow.thread_id,
              threadTitle: threadRow.thread_title,
              stopGeneration: threadRow.stop_generation,
              targetMember: peerMember,
              incomingPrompt: finalContent,
              attachments: input.attachments,
              triggerMessageId: completedMessageId ?? input.runId,
              depth: nextDepth,
              isUserInitiated: false,
              senderAgentId: runRow.agent_id,
              senderName: senderMember?.name ?? runRow.agent_id,
              nowMs,
              nowIso,
              emittedEvents,
              outboundDispatches,
            });
            spawnedRunIds.push(spawnedId);
          }
        }

        const mentionsHumanOwner =
          finalContent.trim().length > 0 &&
          messageMentionsHumanOwner(
            finalContent,
            resolveHumanOwnerHandle(manifest.human_members),
          );
        if (
          mentionsHumanOwner ||
          emittedEvents.some(
            (e) => e.event_type === "run_queued_awaiting_phone",
          )
        ) {
          pendingWake = { manifest, eventType: "action_needed" };
        } else {
          const remainingRow = db
            .query(
              `SELECT COUNT(*) AS cnt FROM thread_runs
               WHERE channel_id = ? AND thread_id = ?
                 AND status IN ('running', 'queued', 'paused', 'queued_awaiting_phone')`,
            )
            .get(input.channelId, runRow.thread_id) as { cnt: number } | null;
          if (Number(remainingRow?.cnt ?? 0) === 0) {
            pendingWake = {
              manifest,
              eventType:
                runRow.depth >= manifest.turn_depth_limit
                  ? "action_needed"
                  : "thread_complete",
            };
          }
        }

        return {
          status: "accepted",
          channel_id: input.channelId,
          thread_id: runRow.thread_id,
          run_id: input.runId,
          thread_seq: ev.thread_seq,
          stop_generation: threadRow.stop_generation,
          spawned_run_ids: spawnedRunIds,
        };
      }

      // 3. Terminal Failed / Cancelled
      if (input.kind === "failed" || input.kind === "cancelled") {
        const errorMessage = input.error ?? input.reason ?? null;
        db.query(
          `UPDATE thread_runs
           SET status = ?,
               pause_reason = CASE WHEN ? = 'cancelled' THEN 'cancelled' ELSE pause_reason END,
               acp_session_id = COALESCE(?, acp_session_id),
               updated_at = ?
           WHERE run_id = ?`,
        ).run(
          input.kind,
          input.kind,
          effectiveAcpSessionId,
          nowIso,
          input.runId,
        );

        const ev = this.appendThreadEventLocked(db, {
          channelId: input.channelId,
          threadId: runRow.thread_id,
          threadTitle: threadRow.thread_title,
          eventId,
          eventType: `run_${input.kind}`,
          isTerminal: true,
          messageId: runRow.placeholder_message_id,
          runId: input.runId,
          agentId: runRow.agent_id,
          role: "assistant",
          content: input.output ?? input.content ?? input.text ?? "",
          attachments: input.attachments,
          toolCalls: input.toolCalls,
          toolResponses: input.toolResponses,
          activityState: {
            ...(input.activityState ?? {}),
            p2p_brokered: true,
            p2p_stop_generation: threadRow.stop_generation,
            ...(input.kind === "cancelled" ? { cancelled: true } : {}),
          },
          status: input.kind,
          errorMessage,
          stopGeneration: threadRow.stop_generation,
          createdAt: nowIso,
        });
        emittedEvents.push(ev);

        db.query(
          `INSERT INTO processed_events (channel_id, event_id, created_at)
           VALUES (?, ?, ?)`,
        ).run(input.channelId, eventId, nowIso);

        if (input.kind === "failed") {
          this.promoteNextQueuedRunLocked(db, {
            manifest,
            threadId: runRow.thread_id,
            threadTitle: threadRow.thread_title,
            agentId: runRow.agent_id,
            stopGeneration: threadRow.stop_generation,
            nowMs,
            nowIso,
            emittedEvents,
            outboundDispatches,
          });
          pendingWake = { manifest, eventType: "action_needed" };
        }

        return {
          status: "accepted",
          channel_id: input.channelId,
          thread_id: runRow.thread_id,
          run_id: input.runId,
          thread_seq: ev.thread_seq,
          stop_generation: threadRow.stop_generation,
        };
      }

      // 3.5. Finalized Mid-Run Prose Segment (reactive pause or pre-steer flush)
      if (input.kind === "agent_message" && input.segmentFinal === true) {
        const segText = input.text ?? input.content ?? input.output ?? "";
        if (segText.trim().length > 0) {
          if (effectiveAcpSessionId && effectiveAcpSessionId !== runRow.acp_session_id) {
            db.query(
              `UPDATE thread_runs SET acp_session_id = ?, updated_at = ? WHERE run_id = ?`,
            ).run(effectiveAcpSessionId, nowIso, input.runId);
          }

          const segMessageId = this.resolveSegmentMessageIdLocked(db, {
            channelId: input.channelId,
            threadId: runRow.thread_id,
            runId: input.runId,
            placeholderMessageId: runRow.placeholder_message_id,
            currentThreadSeq: threadRow.last_seq,
          });
          const participants: MentionParticipant[] = manifest.members.map(
            (m) => ({
              id: m.agent_id,
              name: m.name,
              systemAlias: m.system_alias ?? null,
            }),
          );
          const parseResult = parseMentions(segText, {
            members: participants,
            leadAgentId: null,
          });

          const segActivityState: Record<string, unknown> = {
            ...(input.activityState ?? {}),
            p2p_brokered: true,
            p2p_stop_generation: threadRow.stop_generation,
            segment_final: true,
            ...(input.segmentId ? { segment_id: input.segmentId } : {}),
            ...(input.turnId ? { turn_id: input.turnId } : {}),
            ...(effectiveAcpSessionId
              ? {
                  channel_host_cursor: {
                    acp_session_id: effectiveAcpSessionId,
                    last_own_message_id: segMessageId,
                  },
                }
              : {}),
          };

          const ev = this.appendThreadEventLocked(db, {
            channelId: input.channelId,
            threadId: runRow.thread_id,
            threadTitle: threadRow.thread_title,
            eventId,
            eventType: "agent_message",
            isTerminal: false,
            messageId: segMessageId,
            runId: input.runId,
            agentId: runRow.agent_id,
            role: "assistant",
            content: segText,
            mentions: parseResult.mentionedAgentIds,
            attachments: input.attachments,
            toolCalls: input.toolCalls,
            toolResponses: input.toolResponses,
            activityState: segActivityState,
            status: "completed",
            stopGeneration: threadRow.stop_generation,
            createdAt: nowIso,
          });
          emittedEvents.push(ev);

          db.query(
            `INSERT INTO processed_events (channel_id, event_id, created_at)
             VALUES (?, ?, ?)`,
          ).run(input.channelId, eventId, nowIso);

          const spawnedRunIds: string[] = [];
          const nextDepth = runRow.depth + 1;
          const senderMember = manifest.members.find(
            (m) => m.agent_id === runRow.agent_id,
          );
          if (
            nextDepth <= manifest.turn_depth_limit &&
            parseResult.isDirectMention
          ) {
            const peerIds = Array.from(
              new Set(
                parseResult.mentionedAgentIds.filter(
                  (id) => id !== runRow.agent_id,
                ),
              ),
            ).slice(0, MAX_CONCURRENT_CHANNEL_THREAD_RUNS);

            for (const peerId of peerIds) {
              const peerMember = manifest.members.find(
                (m) => m.agent_id === peerId,
              );
              if (!peerMember) continue;
              const spawnedId = this.enqueueTargetRunLocked(db, {
                manifest,
                threadId: runRow.thread_id,
                threadTitle: threadRow.thread_title,
                stopGeneration: threadRow.stop_generation,
                targetMember: peerMember,
                incomingPrompt: segText,
                attachments: input.attachments,
                triggerMessageId: segMessageId,
                depth: nextDepth,
                isUserInitiated: false,
                senderAgentId: runRow.agent_id,
                senderName: senderMember?.name ?? runRow.agent_id,
                nowMs,
                nowIso,
                emittedEvents,
                outboundDispatches,
              });
              spawnedRunIds.push(spawnedId);
            }
          }

          if (
            messageMentionsHumanOwner(
              segText,
              resolveHumanOwnerHandle(manifest.human_members),
            ) ||
            emittedEvents.some(
              (e) => e.event_type === "run_queued_awaiting_phone",
            )
          ) {
            pendingWake = { manifest, eventType: "action_needed" };
          }

          return {
            status: "accepted",
            channel_id: input.channelId,
            thread_id: runRow.thread_id,
            run_id: input.runId,
            thread_seq: ev.thread_seq,
            stop_generation: threadRow.stop_generation,
            message_id: segMessageId,
            spawned_run_ids: spawnedRunIds,
          };
        }
      }

      // 4. Non-terminal progress / delta / tool update
      if (effectiveAcpSessionId && effectiveAcpSessionId !== runRow.acp_session_id) {
        db.query(
          `UPDATE thread_runs SET acp_session_id = ?, updated_at = ? WHERE run_id = ?`,
        ).run(effectiveAcpSessionId, nowIso, input.runId);
      }

      const ev = this.appendThreadEventLocked(db, {
        channelId: input.channelId,
        threadId: runRow.thread_id,
        threadTitle: threadRow.thread_title,
        eventId,
        eventType: input.kind,
        isTerminal: false,
        messageId: runRow.placeholder_message_id,
        runId: input.runId,
        agentId: runRow.agent_id,
        role: "assistant",
        content: input.content ?? input.text ?? input.output ?? null,
        attachments: input.attachments,
        toolCalls: input.toolCalls,
        toolResponses: input.toolResponses,
        activityState: input.activityState ?? {
          p2p_brokered: true,
          p2p_stop_generation: threadRow.stop_generation,
        },
        status: "streaming",
        stopGeneration: threadRow.stop_generation,
        createdAt: nowIso,
      });
      emittedEvents.push(ev);

      db.query(
        `INSERT INTO processed_events (channel_id, event_id, created_at)
         VALUES (?, ?, ?)`,
      ).run(input.channelId, eventId, nowIso);

      return {
        status: "accepted",
        channel_id: input.channelId,
        thread_id: runRow.thread_id,
        run_id: input.runId,
        thread_seq: ev.thread_seq,
        stop_generation: threadRow.stop_generation,
      };
    });

    if (
      input.kind === "completed" ||
      input.kind === "failed" ||
      input.kind === "cancelled"
    ) {
      this.clearRunEphemeralState(input.runId);
    } else if (
      input.kind === "agent_message" &&
      input.segmentFinal === true &&
      result.status === "accepted" &&
      result.message_id
    ) {
      this.clearSegmentCompletedToolSteps(input.runId);
    }

    this.emitThreadEvents(emittedEvents);
    this.executeOutboundDispatches(outboundDispatches);
    this.maybeDispatchBlindWake(pendingWake);
    return result;
  }

  stopThread(input: StopThreadInput): StopThreadResult {
    const eventId = input.eventId?.trim() || crypto.randomUUID();
    const reason = input.reason?.trim() || "stopped_by_user";
    const targetThreadId = input.threadId?.trim() || null;
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const emittedEvents: P2pThreadEventFrame[] = [];
    const outboundDispatches: OutboundDispatchTask[] = [];

    const result = this.runInImmediateTx<StopThreadResult>((db) => {
      const manifest = this.loadManifestRow(db, input.channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${input.channelId}" not found`,
        );
      }

      if (input.eventId?.trim()) {
        const existingProcessed = db
          .query(
            `SELECT 1 FROM processed_events WHERE channel_id = ? AND event_id = ?`,
          )
          .get(input.channelId, eventId);
        if (existingProcessed) {
          const genRow = targetThreadId
            ? (db
                .query(
                  `SELECT stop_generation FROM threads WHERE channel_id = ? AND thread_id = ?`,
                )
                .get(input.channelId, targetThreadId) as {
                stop_generation: number;
              } | null)
            : null;
          return {
            status: "duplicate",
            channel_id: input.channelId,
            thread_id: targetThreadId,
            stop_generation: genRow?.stop_generation ?? 0,
            stopped_threads: [],
            cancelled_run_ids: [],
            cancelled_approval_ids: [],
          };
        }
      }

      let threadsToStop: Array<{
        thread_id: string;
        thread_title: string;
        stop_generation: number;
      }> = [];

      if (targetThreadId) {
        const existing = db
          .query(
            `SELECT thread_id, thread_title, stop_generation
             FROM threads WHERE channel_id = ? AND thread_id = ?`,
          )
          .get(input.channelId, targetThreadId) as {
          thread_id: string;
          thread_title: string;
          stop_generation: number;
        } | null;

        if (!existing) {
          db.query(
            `INSERT INTO threads (channel_id, thread_id, thread_title, last_seq, stop_generation, created_at, updated_at)
             VALUES (?, ?, '', 0, 0, ?, ?)`,
          ).run(input.channelId, targetThreadId, nowIso, nowIso);
          threadsToStop = [
            { thread_id: targetThreadId, thread_title: "", stop_generation: 0 },
          ];
        } else {
          threadsToStop = [existing];
        }
      } else {
        threadsToStop = db
          .query(
            `SELECT thread_id, thread_title, stop_generation
             FROM threads WHERE channel_id = ? ORDER BY thread_id ASC`,
          )
          .all(input.channelId) as Array<{
          thread_id: string;
          thread_title: string;
          stop_generation: number;
        }>;
      }

      const stoppedThreads: Array<{
        thread_id: string;
        stop_generation: number;
        thread_seq: number;
      }> = [];
      const cancelledRunIds: string[] = [];
      const cancelledApprovalIds: string[] = [];

      for (const th of threadsToStop) {
        const newStopGen = th.stop_generation + 1;
        db.query(
          `UPDATE threads SET stop_generation = ?, updated_at = ?
           WHERE channel_id = ? AND thread_id = ?`,
        ).run(newStopGen, nowIso, input.channelId, th.thread_id);

        const activeRuns = db
          .query(
            `SELECT run_id, agent_id, agent_kind, status, acp_session_id
             FROM thread_runs
             WHERE channel_id = ? AND thread_id = ?
               AND status IN ('running', 'queued', 'paused', 'queued_awaiting_phone')`,
          )
          .all(input.channelId, th.thread_id) as Array<{
          run_id: string;
          agent_id: string;
          agent_kind: string;
          status: string;
          acp_session_id: string | null;
        }>;

        const threadCancelledRuns: string[] = [];
        for (const r of activeRuns) {
          db.query(
            `UPDATE thread_runs
             SET status = 'cancelled', pause_reason = 'cancelled', updated_at = ?
             WHERE run_id = ?`,
          ).run(nowIso, r.run_id);
          cancelledRunIds.push(r.run_id);
          threadCancelledRuns.push(r.run_id);

          if (
            r.agent_kind === "hostAgent" &&
            (r.status === "running" || r.status === "paused")
          ) {
            const member = manifest.members.find(
              (m) => m.agent_id === r.agent_id,
            );
            if (member) {
              this.schedulePeerDispatchLocked(db, {
                manifest,
                targetMember: member,
                kind: "run_cancel",
                stopGeneration: newStopGen,
                nowMs,
                payload: {
                  channel_id: input.channelId,
                  thread_id: th.thread_id,
                  run_id: r.run_id,
                  agent_id: r.agent_id,
                  acp_session_id: r.acp_session_id,
                  external_session_key: `thread:${th.thread_id}:${r.agent_id}`,
                  stop_generation: newStopGen,
                  close_session: true,
                  reason,
                },
                outboundDispatches,
              });
            }
          }
        }

        // Remove superseded pending run_start/run_message deliveries for this thread
        const pendingDeliveries = db
          .query(
            `SELECT id, payload_json FROM peer_delivery_queue
             WHERE channel_id = ? AND kind IN ('run_start', 'run_message')
               AND stop_generation < ?`,
          )
          .all(input.channelId, newStopGen) as Array<{
          id: number;
          payload_json: string;
        }>;
        for (const row of pendingDeliveries) {
          const p = parseJsonSafe<Record<string, unknown>>(
            row.payload_json,
            {},
          );
          if (p.thread_id === th.thread_id) {
            db.query(`DELETE FROM peer_delivery_queue WHERE id = ?`).run(
              row.id,
            );
          }
        }

        const pendingApprovals = db
          .query(
            `SELECT approval_id FROM pending_approvals
             WHERE channel_id = ? AND thread_id = ? AND status = 'pending'`,
          )
          .all(input.channelId, th.thread_id) as Array<{ approval_id: string }>;

        for (const ap of pendingApprovals) {
          db.query(
            `UPDATE pending_approvals
             SET status = 'cancelled', resolved_at = ?, resolution_json = ?
             WHERE approval_id = ? AND status = 'pending'`,
          ).run(
            nowIso,
            JSON.stringify({ cancelled: true, reason }),
            ap.approval_id,
          );
          cancelledApprovalIds.push(ap.approval_id);
        }

        const stopEventId =
          threadsToStop.length === 1 ? eventId : `${eventId}:${th.thread_id}`;
        const ev = this.appendThreadEventLocked(db, {
          channelId: input.channelId,
          threadId: th.thread_id,
          threadTitle: th.thread_title,
          eventId: stopEventId,
          eventType: "thread_stopped",
          isTerminal: false,
          activityState: {
            p2p_brokered: true,
            p2p_stop_generation: newStopGen,
            cancelled: true,
            reason,
            cancelled_run_ids: threadCancelledRuns,
          },
          status: "cancelled",
          stopGeneration: newStopGen,
          createdAt: nowIso,
        });
        emittedEvents.push(ev);
        stoppedThreads.push({
          thread_id: th.thread_id,
          stop_generation: newStopGen,
          thread_seq: ev.thread_seq,
        });
      }

      if (input.eventId?.trim()) {
        db.query(
          `INSERT INTO processed_events (channel_id, event_id, created_at)
           VALUES (?, ?, ?)`,
        ).run(input.channelId, eventId, nowIso);
      }

      const maxStopGen = stoppedThreads.reduce(
        (max, t) => Math.max(max, t.stop_generation),
        0,
      );

      return {
        status: "stopped",
        channel_id: input.channelId,
        thread_id: targetThreadId,
        stop_generation: maxStopGen,
        stopped_threads: stoppedThreads,
        cancelled_run_ids: cancelledRunIds,
        cancelled_approval_ids: cancelledApprovalIds,
      };
    });

    for (const runId of result.cancelled_run_ids) {
      this.clearRunEphemeralState(runId);
    }
    for (const th of result.stopped_threads) {
      this.clearThreadEphemeralState(input.channelId, th.thread_id);
    }

    this.emitThreadEvents(emittedEvents);
    this.executeOutboundDispatches(outboundDispatches);
    return result;
  }

  resolveApproval(input: ResolveApprovalInput): ResolveApprovalResult {
    const eventId = input.eventId?.trim() || crypto.randomUUID();
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const emittedEvents: P2pThreadEventFrame[] = [];
    const outboundDispatches: OutboundDispatchTask[] = [];

    const result = this.runInImmediateTx<ResolveApprovalResult>((db) => {
      const manifest = this.loadManifestRow(db, input.channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${input.channelId}" not found`,
        );
      }

      if (input.eventId?.trim()) {
        const existingProcessed = db
          .query(
            `SELECT 1 FROM processed_events WHERE channel_id = ? AND event_id = ?`,
          )
          .get(input.channelId, eventId);
        if (existingProcessed) {
          const ap = db
            .query(
              `SELECT thread_id, run_id, stop_generation FROM pending_approvals WHERE approval_id = ?`,
            )
            .get(input.approvalId) as {
            thread_id: string;
            run_id: string;
            stop_generation: number;
          } | null;
          return {
            status: "duplicate",
            channel_id: input.channelId,
            thread_id: ap?.thread_id ?? "",
            approval_id: input.approvalId,
            run_id: ap?.run_id ?? "",
            thread_seq: 0,
            stop_generation: ap?.stop_generation ?? 0,
          };
        }
      }

      const approval = db
        .query(
          `SELECT approval_id, channel_id, thread_id, run_id, agent_id, kind,
                  choices_id, status, stop_generation
           FROM pending_approvals
           WHERE approval_id = ? AND channel_id = ?`,
        )
        .get(input.approvalId, input.channelId) as {
        approval_id: string;
        channel_id: string;
        thread_id: string;
        run_id: string;
        agent_id: string;
        kind: string;
        choices_id: string | null;
        status: string;
        stop_generation: number;
      } | null;

      if (!approval) {
        throw new P2pHttpError(
          404,
          "approval_not_found",
          `Approval "${input.approvalId}" not found`,
        );
      }

      const threadRow = db
        .query(
          `SELECT thread_title, stop_generation
           FROM threads WHERE channel_id = ? AND thread_id = ?`,
        )
        .get(input.channelId, approval.thread_id) as {
        thread_title: string;
        stop_generation: number;
      } | null;
      if (!threadRow) {
        throw new P2pHttpError(404, "thread_not_found", "Thread not found");
      }

      if (approval.stop_generation < threadRow.stop_generation) {
        throw new P2pHttpError(
          409,
          "stale_stop_generation",
          "Thread has been stopped; approval is stale",
          { current_stop_generation: threadRow.stop_generation },
        );
      }

      const cancelled = input.cancelled === true;
      const resolutionStatus = cancelled ? "cancelled" : "resolved";
      const resolutionPayload = {
        ...(input.optionId !== undefined && input.optionId !== null
          ? { option_id: input.optionId }
          : {}),
        ...(Array.isArray(input.answers) ? { answers: input.answers } : {}),
        cancelled,
      };

      // Atomic single-resolution enforcement (SPEC-10848 §4.1.4 #4)
      const updated = db
        .query(
          `UPDATE pending_approvals
           SET status = ?, resolution_json = ?, resolved_at = ?
           WHERE approval_id = ? AND status = 'pending'`,
        )
        .run(
          resolutionStatus,
          JSON.stringify(resolutionPayload),
          nowIso,
          input.approvalId,
        );

      if (updated.changes === 0) {
        throw new P2pHttpError(
          409,
          "approval_already_resolved",
          `Approval "${input.approvalId}" has already been resolved`,
        );
      }

      db.query(
        `UPDATE thread_runs
         SET status = 'running', pause_reason = NULL, updated_at = ?
         WHERE run_id = ? AND status = 'paused'`,
      ).run(nowIso, approval.run_id);

      const ev = this.appendThreadEventLocked(db, {
        channelId: input.channelId,
        threadId: approval.thread_id,
        threadTitle: threadRow.thread_title,
        eventId,
        eventType: "approval_resolved",
        isTerminal: false,
        runId: approval.run_id,
        agentId: approval.agent_id,
        activityState: {
          p2p_brokered: true,
          p2p_stop_generation: threadRow.stop_generation,
          approval_id: input.approvalId,
          resolution: resolutionPayload,
        },
        status: "running",
        stopGeneration: threadRow.stop_generation,
        createdAt: nowIso,
      });
      emittedEvents.push(ev);

      if (input.eventId?.trim()) {
        db.query(
          `INSERT INTO processed_events (channel_id, event_id, created_at)
           VALUES (?, ?, ?)`,
        ).run(input.channelId, eventId, nowIso);
      }

      const targetMember = manifest.members.find(
        (m) => m.agent_id === approval.agent_id,
      );
      if (targetMember && targetMember.kind === "hostAgent") {
        const runRow = db
          .query(`SELECT acp_session_id FROM thread_runs WHERE run_id = ?`)
          .get(approval.run_id) as { acp_session_id: string | null } | null;

        this.schedulePeerDispatchLocked(db, {
          manifest,
          targetMember,
          kind: "run_message",
          stopGeneration: threadRow.stop_generation,
          nowMs,
          payload: {
            channel_id: input.channelId,
            thread_id: approval.thread_id,
            run_id: approval.run_id,
            acp_session_id: runRow?.acp_session_id ?? undefined,
            event_id: eventId,
            kind: "permission_response",
            approval_id: input.approvalId,
            choices_id: approval.choices_id ?? undefined,
            ...(input.optionId !== undefined && input.optionId !== null
              ? { option_id: input.optionId }
              : {}),
            ...(Array.isArray(input.answers) ? { answers: input.answers } : {}),
            cancelled,
            stop_generation: threadRow.stop_generation,
            owner_url: this.peerUrl,
          },
          outboundDispatches,
        });
      }

      return {
        status: "resolved",
        channel_id: input.channelId,
        thread_id: approval.thread_id,
        approval_id: input.approvalId,
        run_id: approval.run_id,
        thread_seq: ev.thread_seq,
        stop_generation: threadRow.stop_generation,
      };
    });

    this.emitThreadEvents(emittedEvents);
    this.executeOutboundDispatches(outboundDispatches);
    return result;
  }

  claimPhoneHop(input: ClaimPhoneHopInput): ClaimPhoneHopResult {
    const nowIso = new Date(this.nowMs()).toISOString();
    const emittedEvents: P2pThreadEventFrame[] = [];

    const result = this.runInImmediateTx<ClaimPhoneHopResult>((db) => {
      const manifest = this.loadManifestRow(db, input.channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${input.channelId}" not found`,
        );
      }

      const runRow = db
        .query(
          `SELECT run_id, channel_id, thread_id, agent_id, agent_kind,
                  placeholder_message_id, trigger_message_id, depth, status,
                  stop_generation, system_prompt_override, queued_coalesced_prompt
           FROM thread_runs
           WHERE run_id = ? AND channel_id = ?`,
        )
        .get(input.runId, input.channelId) as {
        run_id: string;
        channel_id: string;
        thread_id: string;
        agent_id: string;
        agent_kind: string;
        placeholder_message_id: string | null;
        trigger_message_id: string | null;
        depth: number;
        status: string;
        stop_generation: number;
        system_prompt_override: string | null;
        queued_coalesced_prompt: string | null;
      } | null;

      if (!runRow) {
        throw new P2pHttpError(
          404,
          "run_not_found",
          `Run "${input.runId}" not found`,
        );
      }

      const threadRow = db
        .query(
          `SELECT thread_title, stop_generation
           FROM threads WHERE channel_id = ? AND thread_id = ?`,
        )
        .get(input.channelId, runRow.thread_id) as {
        thread_title: string;
        stop_generation: number;
      } | null;
      if (!threadRow) {
        throw new P2pHttpError(404, "thread_not_found", "Thread not found");
      }

      if (runRow.stop_generation < threadRow.stop_generation) {
        throw new P2pHttpError(
          409,
          "stale_stop_generation",
          "Thread was stopped; phone hop is stale",
          { current_stop_generation: threadRow.stop_generation },
        );
      }

      const claimed = db
        .query(
          `UPDATE thread_runs
           SET status = 'running', pause_reason = NULL, updated_at = ?
           WHERE run_id = ? AND status = 'queued_awaiting_phone'`,
        )
        .run(nowIso, input.runId);

      if (claimed.changes === 0) {
        throw new P2pHttpError(
          409,
          runRow.status === "running" ? "hop_already_claimed" : "hop_not_claimable",
          `Run "${input.runId}" cannot be claimed (status: ${runRow.status})`,
        );
      }

      const ev = this.appendThreadEventLocked(db, {
        channelId: input.channelId,
        threadId: runRow.thread_id,
        threadTitle: threadRow.thread_title,
        eventId: crypto.randomUUID(),
        eventType: "phone_hop_claimed",
        isTerminal: false,
        messageId: runRow.placeholder_message_id,
        runId: runRow.run_id,
        agentId: runRow.agent_id,
        role: "assistant",
        activityState: {
          p2p_brokered: true,
          p2p_stop_generation: threadRow.stop_generation,
          claimed_by_phone: true,
        },
        status: "streaming",
        stopGeneration: threadRow.stop_generation,
        createdAt: nowIso,
      });
      emittedEvents.push(ev);

      return {
        status: "claimed",
        run_id: runRow.run_id,
        channel_id: input.channelId,
        thread_id: runRow.thread_id,
        thread_title: threadRow.thread_title,
        agent_id: runRow.agent_id,
        agent_kind: runRow.agent_kind,
        placeholder_message_id: runRow.placeholder_message_id,
        trigger_message_id: runRow.trigger_message_id,
        depth: runRow.depth,
        stop_generation: threadRow.stop_generation,
        system_prompt_override: runRow.system_prompt_override,
        prompt: runRow.queued_coalesced_prompt ?? "",
        thread_seq: ev.thread_seq,
      };
    });

    this.emitThreadEvents(emittedEvents);
    return result;
  }

  // ─── Sync & State Queries (Never Expose Keys) ─────────────────────────────

  private computeThreadsNeedingHuman(
    db: Database,
    channelId: string,
    ownerHandle: string | null,
  ): Set<string> {
    const needsYouThreads = new Set<string>();

    const pendingRows = db
      .query(
        `SELECT DISTINCT thread_id
         FROM pending_approvals
         WHERE channel_id = ? AND status = 'pending'`,
      )
      .all(channelId) as Array<{ thread_id: string }>;
    for (const row of pendingRows) {
      needsYouThreads.add(row.thread_id);
    }

    const agentEventRows = db
      .query(
        `SELECT te.thread_id, te.content
         FROM thread_events te
         LEFT JOIN (
           SELECT thread_id, MAX(thread_seq) AS last_user_seq
           FROM thread_events
           WHERE channel_id = ? AND role = 'user'
           GROUP BY thread_id
         ) u ON u.thread_id = te.thread_id
         WHERE te.channel_id = ?
           AND te.role = 'assistant'
           AND te.event_type IN ('message', 'run_completed', 'agent_message')
           AND te.status = 'completed'
           AND te.content IS NOT NULL
           AND te.content != ''
           AND te.thread_seq > COALESCE(u.last_user_seq, 0)`,
      )
      .all(channelId, channelId) as Array<{
      thread_id: string;
      content: string;
    }>;
    for (const row of agentEventRows) {
      if (needsYouThreads.has(row.thread_id)) continue;
      if (messageMentionsHumanOwner(row.content, ownerHandle)) {
        needsYouThreads.add(row.thread_id);
      }
    }

    return needsYouThreads;
  }

  syncThreads(
    channelId: string,
    opts?: { cursors?: Record<string, number>; limit?: number },
  ): {
    channel_id: string;
    manifest_version: number;
    threads: Array<{
      thread_id: string;
      thread_title: string;
      last_seq: number;
      stop_generation: number;
      updated_at: string;
      needs_you: boolean;
    }>;
    events: P2pPersistedThreadEventFrame[];
    pending_approvals: Array<Record<string, unknown>>;
    queued_phone_hops: Array<Record<string, unknown>>;
    next_cursors: Record<string, number>;
    has_more: boolean;
  } {
    const db = this.requireDb();
    try {
      const manifest = this.loadManifestRow(db, channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${channelId}" not found`,
        );
      }

      const rawLimit = opts?.limit ?? DEFAULT_P2P_SYNC_LIMIT;
      const limit = Math.max(
        1,
        Math.min(
          MAX_P2P_SYNC_LIMIT,
          Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_P2P_SYNC_LIMIT,
        ),
      );
      const cursors = opts?.cursors ?? {};

      const threadRows = db
        .query(
          `SELECT thread_id, thread_title, last_seq, stop_generation, updated_at
           FROM threads WHERE channel_id = ? ORDER BY thread_id ASC`,
        )
        .all(channelId) as Array<{
        thread_id: string;
        thread_title: string;
        last_seq: number;
        stop_generation: number;
        updated_at: string;
      }>;

      const titleByThread = new Map<string, string>();
      const nextCursors: Record<string, number> = {};
      for (const [tid, seq] of Object.entries(cursors)) {
        if (Number.isFinite(seq) && seq >= 0) {
          nextCursors[tid] = Math.floor(seq);
        }
      }
      for (const th of threadRows) {
        titleByThread.set(th.thread_id, th.thread_title);
        if (nextCursors[th.thread_id] === undefined) {
          nextCursors[th.thread_id] = 0;
        }
      }

      // Collect unseen events across threads in deterministic order up to limit + 1.
      const collected: P2pPersistedThreadEventFrame[] = [];
      let hasMore = false;

      for (const th of threadRows) {
        const afterSeq = Math.max(0, Math.floor(cursors[th.thread_id] ?? 0));
        if (th.last_seq <= afterSeq) continue;

        const remaining = limit + 1 - collected.length;
        if (remaining <= 0) {
          hasMore = true;
          break;
        }

        const rows = db
          .query(
            `SELECT channel_id, thread_id, thread_seq, event_id, event_type,
                    is_terminal, message_id, run_id, agent_id, role, content,
                    mentions_json, attachments_json, tool_calls_json,
                    tool_responses_json, activity_state_json, status,
                    error_message, stop_generation, created_at
             FROM thread_events
             WHERE channel_id = ? AND thread_id = ? AND thread_seq > ?
             ORDER BY thread_seq ASC
             LIMIT ?`,
          )
          .all(channelId, th.thread_id, afterSeq, remaining) as Array<
          Record<string, unknown>
        >;

        for (const r of rows) {
          if (collected.length >= limit) {
            hasMore = true;
            break;
          }
          const frame: P2pPersistedThreadEventFrame = {
            type: "p2p_thread_event",
            channel_id: String(r.channel_id),
            thread_id: String(r.thread_id),
            thread_title: titleByThread.get(String(r.thread_id)) ?? "",
            thread_seq: Number(r.thread_seq),
            event_id: String(r.event_id),
            event_type: String(r.event_type),
            is_terminal: Number(r.is_terminal) === 1,
            message_id: typeof r.message_id === "string" ? r.message_id : null,
            run_id: typeof r.run_id === "string" ? r.run_id : null,
            agent_id: typeof r.agent_id === "string" ? r.agent_id : null,
            role: typeof r.role === "string" ? r.role : null,
            content: typeof r.content === "string" ? r.content : null,
            ...(typeof r.mentions_json === "string"
              ? { mentions: parseJsonSafe<string[]>(r.mentions_json, []) }
              : {}),
            ...(typeof r.attachments_json === "string"
              ? {
                  attachments: parseJsonSafe<HitlAttachment[]>(
                    r.attachments_json,
                    [],
                  ),
                }
              : {}),
            ...(typeof r.tool_calls_json === "string"
              ? {
                  tool_calls: parseJsonSafe<Record<string, unknown>[]>(
                    r.tool_calls_json,
                    [],
                  ),
                }
              : {}),
            ...(typeof r.tool_responses_json === "string"
              ? {
                  tool_responses: parseJsonSafe<Record<string, unknown>[]>(
                    r.tool_responses_json,
                    [],
                  ),
                }
              : {}),
            ...(typeof r.activity_state_json === "string"
              ? {
                  activity_state: parseJsonSafe<Record<string, unknown> | null>(
                    r.activity_state_json,
                    null,
                  ),
                }
              : {}),
            status: typeof r.status === "string" ? r.status : null,
            error_message:
              typeof r.error_message === "string" ? r.error_message : null,
            stop_generation: Number(r.stop_generation ?? 0),
            created_at: String(r.created_at),
          };
          collected.push(frame);
          const prevCursor = nextCursors[frame.thread_id] ?? 0;
          if (frame.thread_seq > prevCursor) {
            nextCursors[frame.thread_id] = frame.thread_seq;
          }
        }
        if (hasMore) break;
      }

      const pendingApprovals = (
        db
          .query(
            `SELECT approval_id, channel_id, thread_id, run_id, agent_id, kind,
                    choices_id, tool_name, prompt, options_json, questions_json,
                    status, stop_generation, created_at
             FROM pending_approvals
             WHERE channel_id = ? AND status = 'pending'
             ORDER BY created_at ASC`,
          )
          .all(channelId) as Array<Record<string, unknown>>
      ).map((r) => ({
        approval_id: String(r.approval_id),
        channel_id: String(r.channel_id),
        thread_id: String(r.thread_id),
        run_id: String(r.run_id),
        agent_id: String(r.agent_id),
        kind: String(r.kind),
        choices_id: typeof r.choices_id === "string" ? r.choices_id : null,
        tool_name: typeof r.tool_name === "string" ? r.tool_name : null,
        prompt: typeof r.prompt === "string" ? r.prompt : null,
        ...(typeof r.options_json === "string"
          ? {
              options: parseJsonSafe<HostRunEventOption[]>(r.options_json, []),
            }
          : {}),
        ...(typeof r.questions_json === "string"
          ? { questions: parseJsonSafe<QuestionSpec[]>(r.questions_json, []) }
          : {}),
        status: String(r.status),
        stop_generation: Number(r.stop_generation ?? 0),
        created_at: String(r.created_at),
      }));

      const queuedPhoneHops = (
        db
          .query(
            `SELECT run_id, channel_id, thread_id, agent_id, agent_kind,
                    placeholder_message_id, trigger_message_id, depth, status,
                    stop_generation, system_prompt_override, queued_coalesced_prompt,
                    created_at
             FROM thread_runs
             WHERE channel_id = ? AND status = 'queued_awaiting_phone'
             ORDER BY created_at ASC`,
          )
          .all(channelId) as Array<Record<string, unknown>>
      ).map((r) => ({
        run_id: String(r.run_id),
        channel_id: String(r.channel_id),
        thread_id: String(r.thread_id),
        thread_title: titleByThread.get(String(r.thread_id)) ?? "",
        agent_id: String(r.agent_id),
        agent_kind: String(r.agent_kind),
        placeholder_message_id:
          typeof r.placeholder_message_id === "string"
            ? r.placeholder_message_id
            : null,
        trigger_message_id:
          typeof r.trigger_message_id === "string"
            ? r.trigger_message_id
            : null,
        depth: Number(r.depth ?? 0),
        status: String(r.status),
        stop_generation: Number(r.stop_generation ?? 0),
        prompt:
          typeof r.queued_coalesced_prompt === "string"
            ? r.queued_coalesced_prompt
            : "",
        created_at: String(r.created_at),
      }));

      const needsYouThreads =
        threadRows.length > 0
          ? this.computeThreadsNeedingHuman(
              db,
              channelId,
              resolveHumanOwnerHandle(manifest.human_members),
            )
          : new Set<string>();

      return {
        channel_id: channelId,
        manifest_version: manifest.manifest_version,
        threads: threadRows.map((th) => ({
          ...th,
          needs_you: needsYouThreads.has(th.thread_id),
        })),
        events: collected,
        pending_approvals: pendingApprovals,
        queued_phone_hops: queuedPhoneHops,
        next_cursors: nextCursors,
        has_more: hasMore,
      };
    } catch (err) {
      if (err instanceof P2pHttpError || err instanceof P2pStoreUnavailableError) {
        throw err;
      }
      if (isSqliteError(err)) {
        throw new P2pStoreUnavailableError(
          `Sync query failed: ${err instanceof Error ? err.message : err}`,
        );
      }
      throw err;
    }
  }

  /**
   * Returns sanitized channel state for `GET /p2p/channels/:id/state` and
   * offline `get_team_channel`. Strictly omits `channel_p2p_key` and
   * `prev_p2p_key`.
   */
  getChannelState(channelId: string): Record<string, unknown> {
    const db = this.requireDb();
    try {
      const manifest = this.loadManifestRow(db, channelId);
      if (!manifest) {
        throw new P2pHttpError(
          404,
          "channel_not_found",
          `Channel "${channelId}" not found`,
        );
      }

      const threads = db
        .query(
          `SELECT thread_id, thread_title, last_seq, stop_generation, updated_at
           FROM threads WHERE channel_id = ? ORDER BY updated_at DESC, thread_id ASC`,
        )
        .all(channelId) as Array<{
        thread_id: string;
        thread_title: string;
        last_seq: number;
        stop_generation: number;
        updated_at: string;
      }>;

      const threadCursors: Record<string, number> = {};
      for (const th of threads) {
        threadCursors[th.thread_id] = th.last_seq;
      }

      const activeThreadRuns = db
        .query(
          `SELECT run_id, thread_id, agent_id, agent_kind, placeholder_message_id,
                  depth, status, pause_reason, stop_generation, created_at, updated_at
           FROM thread_runs
           WHERE channel_id = ? AND status IN ('running', 'queued', 'paused', 'queued_awaiting_phone')
           ORDER BY created_at ASC`,
        )
        .all(channelId) as Array<Record<string, unknown>>;

      const pendingCountRow = db
        .query(
          `SELECT COUNT(*) AS cnt FROM pending_approvals
           WHERE channel_id = ? AND status = 'pending'`,
        )
        .get(channelId) as { cnt: number } | null;

      const needsYouThreads =
        threads.length > 0
          ? this.computeThreadsNeedingHuman(
              db,
              channelId,
              resolveHumanOwnerHandle(manifest.human_members),
            )
          : new Set<string>();

      return {
        id: manifest.channel_id,
        channel_id: manifest.channel_id,
        name: manifest.name,
        description: manifest.description,
        charter: manifest.charter,
        p2p_mode: true,
        lead_agent_id: manifest.lead_agent_id,
        owner_agent_id: manifest.owner_agent_id,
        manifest_version: manifest.manifest_version,
        turn_depth_limit: manifest.turn_depth_limit,
        owner_reachable: true,
        wake_enabled: manifest.wake_enabled,
        member_agent_ids: manifest.members.map((m) => m.agent_id),
        members: manifest.members,
        human_members: manifest.human_members,
        thread_cursors: threadCursors,
        threads: threads.map((th) => ({
          ...th,
          needs_you: needsYouThreads.has(th.thread_id),
        })),
        active_thread_runs: activeThreadRuns,
        pending_approvals_count: Number(pendingCountRow?.cnt ?? 0),
        updated_at: manifest.updated_at,
      };
    } catch (err) {
      if (err instanceof P2pHttpError || err instanceof P2pStoreUnavailableError) {
        throw err;
      }
      if (isSqliteError(err)) {
        throw new P2pStoreUnavailableError(
          `State query failed: ${err instanceof Error ? err.message : err}`,
        );
      }
      throw err;
    }
  }

  // ─── Peer Delivery Queue (Retry Scheduler + Cancel Tombstones) ────────────

  enqueuePeerDelivery(entry: {
    channelId: string;
    targetAgentId: string;
    peerUrl: string;
    kind: "run_start" | "run_message" | "run_cancel" | "run_event";
    payload: Record<string, unknown>;
    stopGeneration?: number;
  }): number {
    const nowMs = this.nowMs();
    return this.runInImmediateTx((db) => {
      const res = db
        .query(
          `INSERT INTO peer_delivery_queue (
             channel_id, target_agent_id, peer_url, kind, payload_json,
             attempts, next_attempt_at, stop_generation
           ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          entry.channelId,
          entry.targetAgentId,
          entry.peerUrl.trim(),
          entry.kind,
          JSON.stringify(entry.payload),
          nowMs,
          entry.stopGeneration ?? 0,
        );
      return Number(res.lastInsertRowid);
    });
  }

  getPendingPeerDeliveries(channelId?: string): Array<{
    id: number;
    channel_id: string;
    target_agent_id: string;
    peer_url: string;
    kind: string;
    payload: Record<string, unknown>;
    attempts: number;
    next_attempt_at: number;
    stop_generation: number;
  }> {
    const db = this.requireDb();
    const rows = (
      channelId
        ? db
            .query(
              `SELECT id, channel_id, target_agent_id, peer_url, kind,
                      payload_json, attempts, next_attempt_at, stop_generation
               FROM peer_delivery_queue WHERE channel_id = ? ORDER BY id ASC`,
            )
            .all(channelId)
        : db
            .query(
              `SELECT id, channel_id, target_agent_id, peer_url, kind,
                      payload_json, attempts, next_attempt_at, stop_generation
               FROM peer_delivery_queue ORDER BY id ASC`,
            )
            .all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      channel_id: String(r.channel_id),
      target_agent_id: String(r.target_agent_id),
      peer_url: String(r.peer_url),
      kind: String(r.kind),
      payload: parseJsonSafe<Record<string, unknown>>(
        typeof r.payload_json === "string" ? r.payload_json : "{}",
        {},
      ),
      attempts: Number(r.attempts ?? 0),
      next_attempt_at: Number(r.next_attempt_at ?? 0),
      stop_generation: Number(r.stop_generation ?? 0),
    }));
  }

  async flushPeerDeliveryQueue(overrideNowMs?: number): Promise<{
    delivered: number;
    retried: number;
    dropped: number;
  }> {
    if (!this.isHealthy()) {
      return { delivered: 0, retried: 0, dropped: 0 };
    }
    while (this.activeFlushPromise) {
      await this.activeFlushPromise.catch(() => {});
    }
    if (!this.isHealthy()) {
      return { delivered: 0, retried: 0, dropped: 0 };
    }

    const run = this.runFlushPeerDeliveryPass(overrideNowMs);
    this.activeFlushPromise = run;
    try {
      return await run;
    } finally {
      if (this.activeFlushPromise === run) {
        this.activeFlushPromise = null;
      }
    }
  }

  private async runFlushPeerDeliveryPass(overrideNowMs?: number): Promise<{
    delivered: number;
    retried: number;
    dropped: number;
  }> {
    let delivered = 0;
    let retried = 0;
    let dropped = 0;

    const db = this.requireDb();
    const passStartNowMs = overrideNowMs ?? this.nowMs();
    type DuePeerDeliveryRow = {
      id: number;
      channel_id: string;
      target_agent_id: string;
      peer_url: string;
      kind: string;
      payload_json: string;
      attempts: number;
      next_attempt_at: number;
      stop_generation: number;
    };
    type PreparedPeerDelivery = {
      row: DuePeerDeliveryRow;
      manifest: StoredChannelManifest;
      effectivePeerUrl: string;
      pathAndQuery: string;
    };

    const recordRetryOrDrop = (
      row: DuePeerDeliveryRow,
      effectivePeerUrl: string,
      doneNowMs: number,
    ): { wasDropped: boolean; retryAt: number; rowExisted: boolean } => {
      const nextAttempts = row.attempts + 1;
      const retryAt = doneNowMs + getRetryBackoffMs(nextAttempts);
      if (nextAttempts >= this.maxDeliveryAttempts) {
        const res = db
          .query(`DELETE FROM peer_delivery_queue WHERE id = ?`)
          .run(row.id);
        return { wasDropped: true, retryAt, rowExisted: res.changes > 0 };
      }
      const res = effectivePeerUrl
        ? db
            .query(
              `UPDATE peer_delivery_queue
               SET attempts = ?, next_attempt_at = ?, peer_url = ?
               WHERE id = ?`,
            )
            .run(nextAttempts, retryAt, effectivePeerUrl, row.id)
        : db
            .query(
              `UPDATE peer_delivery_queue
               SET attempts = ?, next_attempt_at = ?
               WHERE id = ?`,
            )
            .run(nextAttempts, retryAt, row.id);
      return { wasDropped: false, retryAt, rowExisted: res.changes > 0 };
    };

    const deferPeerRemainingRows = (
      group: PreparedPeerDelivery[],
      startIndex: number,
      failedRowId: number,
      retryAt: number,
    ): void => {
      const deferredPairs = new Set<string>();
      for (let j = startIndex; j < group.length; j++) {
        const rem = group[j]!.row;
        const pairKey = `${rem.channel_id}\0${rem.target_agent_id}`;
        if (deferredPairs.has(pairKey)) continue;
        deferredPairs.add(pairKey);
        db.query(
          `UPDATE peer_delivery_queue
           SET next_attempt_at = MAX(next_attempt_at, ?)
           WHERE channel_id = ? AND target_agent_id = ?
             AND id != ? AND next_attempt_at <= ?`,
        ).run(
          retryAt,
          rem.channel_id,
          rem.target_agent_id,
          failedRowId,
          passStartNowMs,
        );
      }
    };

    // Per-peer bounded window prevents one dead peer's backlog from starving others.
    const dueRows = db
      .query(
        `SELECT id, channel_id, target_agent_id, peer_url, kind,
                payload_json, attempts, next_attempt_at, stop_generation
         FROM (
           SELECT id, channel_id, target_agent_id, peer_url, kind,
                  payload_json, attempts, next_attempt_at, stop_generation,
                  ROW_NUMBER() OVER (
                    PARTITION BY channel_id, target_agent_id
                    ORDER BY id ASC
                  ) AS rn
           FROM peer_delivery_queue
           WHERE next_attempt_at <= ?
         )
         WHERE rn <= ?
         ORDER BY id ASC`,
      )
      .all(passStartNowMs, P2P_PEER_DELIVERY_BATCH_PER_PEER) as DuePeerDeliveryRow[];

    const peerGroups = new Map<string, PreparedPeerDelivery[]>();

    for (const row of dueRows) {
      if (!this.isHealthy()) break;

      if (row.attempts >= this.maxDeliveryAttempts) {
        db.query(`DELETE FROM peer_delivery_queue WHERE id = ?`).run(row.id);
        dropped++;
        continue;
      }

      const manifest = this.loadManifestRow(db, row.channel_id);
      if (!manifest) {
        db.query(`DELETE FROM peer_delivery_queue WHERE id = ?`).run(row.id);
        dropped++;
        continue;
      }

      // Drop run_start/run_message whose referenced run is already terminal.
      // Never drop run_cancel here: cancel tombstones must still reach the peer.
      if (row.kind === "run_start" || row.kind === "run_message") {
        const parsed = parseJsonSafe<Record<string, unknown>>(
          row.payload_json,
          {},
        );
        const runId =
          typeof parsed.run_id === "string" ? parsed.run_id.trim() : "";
        if (runId) {
          const runRow = db
            .query(
              `SELECT status FROM thread_runs
               WHERE run_id = ? AND channel_id = ?`,
            )
            .get(runId, row.channel_id) as { status?: string } | null;
          if (
            runRow?.status === "completed" ||
            runRow?.status === "failed" ||
            runRow?.status === "cancelled"
          ) {
            db.query(`DELETE FROM peer_delivery_queue WHERE id = ?`).run(row.id);
            dropped++;
            continue;
          }
        }
      }

      const latestMember = manifest.members.find(
        (m) => m.agent_id === row.target_agent_id,
      );
      const effectivePeerUrl = (
        latestMember?.peer_url?.trim() ||
        row.peer_url.trim()
      ).replace(/\/+$/, "");

      if (!effectivePeerUrl) {
        const doneNowMs = overrideNowMs ?? this.nowMs();
        const outcome = recordRetryOrDrop(row, "", doneNowMs);
        if (outcome.wasDropped) dropped++;
        else retried++;
        continue;
      }

      let pathAndQuery: string;
      if (row.kind === "run_start") {
        pathAndQuery = "/p2p/peers/run_start";
      } else if (row.kind === "run_message") {
        pathAndQuery = "/p2p/peers/run_message";
      } else if (row.kind === "run_cancel") {
        pathAndQuery = "/p2p/peers/run_cancel";
      } else if (row.kind === "run_event") {
        const parsed = parseJsonSafe<Record<string, unknown>>(
          row.payload_json,
          {},
        );
        const runId = String(parsed.run_id ?? "");
        pathAndQuery = `/p2p/channels/${encodeURIComponent(row.channel_id)}/runs/${encodeURIComponent(runId)}/events`;
      } else {
        db.query(`DELETE FROM peer_delivery_queue WHERE id = ?`).run(row.id);
        dropped++;
        continue;
      }

      const peerKey = effectivePeerUrl || row.target_agent_id;
      let group = peerGroups.get(peerKey);
      if (!group) {
        group = [];
        peerGroups.set(peerKey, group);
      }
      group.push({ row, manifest, effectivePeerUrl, pathAndQuery });
    }

    const flushPeerGroup = async (
      group: PreparedPeerDelivery[],
    ): Promise<void> => {
      for (let i = 0; i < group.length; i++) {
        if (!this.isHealthy()) break;
        const { row, manifest, effectivePeerUrl, pathAndQuery } = group[i]!;

        const senderAgentId = this.resolveSelfAgentIdForManifest(manifest);
        const bodyBytes = Buffer.from(row.payload_json, "utf8");
        const signNowMs = overrideNowMs ?? this.nowMs();
        const headers = signP2pRequest({
          channelId: row.channel_id,
          senderAgentId,
          manifestVersion: manifest.manifest_version,
          key: manifest.channel_p2p_key,
          method: "POST",
          pathAndQuery,
          rawBodyBytes: bodyBytes,
          timestampMs: signNowMs,
        });

        try {
          const res = await this.fetchFn(`${effectivePeerUrl}${pathAndQuery}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...headers,
            },
            body: bodyBytes,
            signal: AbortSignal.timeout(this.peerDeliveryTimeoutMs),
          });
          if (!this.isHealthy()) break;

          if (res.ok || res.status === 404 || res.status === 409) {
            // 2xx delivered; 404/409 (stale_stop_generation / terminal_already_recorded)
            // are terminal and should not be retried forever.
            let steerRejected = !res.ok;
            if (res.ok && row.kind === "run_message") {
              const resJson = (await res.json().catch(() => null)) as
                | { accepted?: unknown }
                | null;
              if (!this.isHealthy()) break;
              if (resJson && resJson.accepted === false) {
                steerRejected = true;
              }
            }
            db.query(`DELETE FROM peer_delivery_queue WHERE id = ?`).run(row.id);
            if (steerRejected && row.kind === "run_message") {
              const parsed = parseJsonSafe<Record<string, unknown>>(
                row.payload_json,
                {},
              );
              if (
                parsed.kind === "agent_message" &&
                typeof parsed.thread_id === "string" &&
                typeof parsed.text === "string"
              ) {
                const msgSenderAgentId =
                  typeof parsed.sender_agent_id === "string"
                    ? parsed.sender_agent_id
                    : undefined;
                const senderName =
                  typeof parsed.sender_name === "string"
                    ? parsed.sender_name
                    : undefined;
                const messageHop =
                  typeof parsed.message_hop === "number" &&
                  Number.isFinite(parsed.message_hop)
                    ? Math.floor(parsed.message_hop)
                    : 0;
                this.fallbackSteerToQueued({
                  channelId: row.channel_id,
                  threadId: parsed.thread_id,
                  threadTitle: "",
                  stopGeneration: row.stop_generation,
                  targetAgentId: row.target_agent_id,
                  incomingPrompt: parsed.text,
                  triggerMessageId:
                    typeof parsed.trigger_message_id === "string"
                      ? parsed.trigger_message_id
                      : String(parsed.event_id ?? crypto.randomUUID()),
                  depth: messageHop,
                  isUserInitiated: msgSenderAgentId === "user",
                  ...(msgSenderAgentId ? { senderAgentId: msgSenderAgentId } : {}),
                  ...(senderName ? { senderName } : {}),
                });
              }
            }
            if (res.ok && !steerRejected) delivered++;
            else dropped++;
          } else {
            const doneNowMs = overrideNowMs ?? this.nowMs();
            const outcome = recordRetryOrDrop(row, effectivePeerUrl, doneNowMs);
            if (outcome.rowExisted) {
              if (outcome.wasDropped) dropped++;
              else retried++;
            }
            if (res.status >= 500 && outcome.rowExisted) {
              deferPeerRemainingRows(group, i, row.id, outcome.retryAt);
              break;
            }
          }
        } catch {
          if (!this.isHealthy()) break;
          const doneNowMs = overrideNowMs ?? this.nowMs();
          const outcome = recordRetryOrDrop(row, effectivePeerUrl, doneNowMs);
          if (outcome.rowExisted) {
            if (outcome.wasDropped) dropped++;
            else retried++;
            deferPeerRemainingRows(group, i, row.id, outcome.retryAt);
            break;
          }
        }
      }
    };

    await Promise.allSettled(
      Array.from(peerGroups.values(), (group) => flushPeerGroup(group)),
    );

    return { delivered, retried, dropped };
  }

  // ─── Local Channel-Mode FIFO Queue Helpers (claude --channels) ────────────

  enqueueLocalChannelModeTurn(entry: {
    runId: string;
    channelId: string;
    threadId: string;
    stopGeneration: number;
    ownerUrl?: string | null;
    kind: "turn" | "approval_resume";
    prompt: string;
    systemPrompt?: string | null;
  }): LocalChannelModeQueueEntry {
    const nowIso = new Date(this.nowMs()).toISOString();
    return this.runInImmediateTx((db) => {
      const res = db
        .query(
          `INSERT INTO local_channel_mode_queue (
             run_id, channel_id, thread_id, stop_generation, owner_url,
             kind, prompt, system_prompt, status, enqueued_at, started_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL)`,
        )
        .run(
          entry.runId,
          entry.channelId,
          entry.threadId,
          entry.stopGeneration,
          entry.ownerUrl ?? null,
          entry.kind,
          entry.prompt,
          entry.systemPrompt ?? null,
          nowIso,
        );
      return {
        queue_id: Number(res.lastInsertRowid),
        run_id: entry.runId,
        channel_id: entry.channelId,
        thread_id: entry.threadId,
        stop_generation: entry.stopGeneration,
        owner_url: entry.ownerUrl ?? null,
        kind: entry.kind,
        prompt: entry.prompt,
        system_prompt: entry.systemPrompt ?? null,
        status: "queued",
        enqueued_at: nowIso,
        started_at: null,
      };
    });
  }

  popNextLocalChannelModeTurn(): LocalChannelModeQueueEntry | null {
    const nowIso = new Date(this.nowMs()).toISOString();
    return this.runInImmediateTx((db) => {
      const active = db
        .query(
          `SELECT queue_id FROM local_channel_mode_queue WHERE status = 'active' LIMIT 1`,
        )
        .get();
      if (active) return null;

      const next = db
        .query(
          `SELECT queue_id, run_id, channel_id, thread_id, stop_generation,
                  owner_url, kind, prompt, system_prompt, status, enqueued_at, started_at
           FROM local_channel_mode_queue
           WHERE status = 'queued'
           ORDER BY queue_id ASC
           LIMIT 1`,
        )
        .get() as LocalChannelModeQueueEntry | null;
      if (!next) return null;

      db.query(
        `UPDATE local_channel_mode_queue
         SET status = 'active', started_at = ?
         WHERE queue_id = ?`,
      ).run(nowIso, next.queue_id);

      return {
        ...next,
        status: "active",
        started_at: nowIso,
      };
    });
  }

  getActiveLocalChannelModeTurn(): LocalChannelModeQueueEntry | null {
    const db = this.requireDb();
    return (
      (db
        .query(
          `SELECT queue_id, run_id, channel_id, thread_id, stop_generation,
                  owner_url, kind, prompt, system_prompt, status, enqueued_at, started_at
           FROM local_channel_mode_queue
           WHERE status = 'active'
           ORDER BY queue_id ASC
           LIMIT 1`,
        )
        .get() as LocalChannelModeQueueEntry | null) ?? null
    );
  }

  releaseLocalChannelModeTurn(
    selector: { queueId?: number; runId?: string },
    nextStatus: "completed" | "paused" | "cancelled" | "failed",
  ): boolean {
    return this.runInImmediateTx((db) => {
      if (typeof selector.queueId === "number") {
        const res = db
          .query(
            `UPDATE local_channel_mode_queue
             SET status = ?
             WHERE queue_id = ? AND status IN ('active', 'queued')`,
          )
          .run(nextStatus, selector.queueId);
        return res.changes > 0;
      }
      if (selector.runId) {
        const res = db
          .query(
            `UPDATE local_channel_mode_queue
             SET status = ?
             WHERE run_id = ? AND status = 'active'`,
          )
          .run(nextStatus, selector.runId);
        return res.changes > 0;
      }
      return false;
    });
  }

  private clearChannelTurnWatchdog(): void {
    if (this.channelTurnWatchdog) {
      clearTimeout(this.channelTurnWatchdog);
      this.channelTurnWatchdog = null;
    }
  }

  private releaseActiveChannelTurnState(
    queueId: number,
    runId: string,
    nextStatus: "completed" | "paused" | "cancelled" | "failed",
  ): void {
    if (this.isHealthy()) {
      this.releaseLocalChannelModeTurn({ queueId }, nextStatus);
    }
    this.p2pContextByMessageId.delete(runId);
    if (this.activeChannelTurn?.queueId === queueId) {
      this.clearChannelTurnWatchdog();
      this.activeChannelTurn = null;
    }
  }

  resolveChannelModeTurnContext(
    messageId?: string | null,
  ): ChannelModeTurnContext | null {
    const trimmed = typeof messageId === "string" ? messageId.trim() : "";
    if (trimmed.length > 0) {
      return this.p2pContextByMessageId.get(trimmed) ?? null;
    }
    return this.activeChannelTurn;
  }

  getActiveChannelModeTurnForThread(
    channelId: string,
    threadId?: string | null,
  ): ChannelModeTurnContext | null {
    const active = this.activeChannelTurn;
    if (!active) return null;
    if (active.channelId !== channelId) return null;
    const tid = typeof threadId === "string" ? threadId.trim() : "";
    if (!tid || active.threadId !== tid) return null;
    return active;
  }

  completeSettledChannelModeTurn(queueId: number, runId: string): void {
    this.releaseActiveChannelTurnState(queueId, runId, "completed");
    void this.pumpLocalChannelModeQueue();
  }

  handleChannelModePeerRunStart(
    payload: Record<string, unknown>,
  ): { accepted: boolean; run_id: string; queue_id: number } {
    const runId = typeof payload.run_id === "string" ? payload.run_id.trim() : "";
    const channelId =
      typeof payload.channel_id === "string" ? payload.channel_id.trim() : "";
    const threadId =
      typeof payload.thread_id === "string" ? payload.thread_id.trim() : "";
    if (!runId || !channelId || !threadId) {
      throw new P2pHttpError(
        400,
        "invalid_peer_run_start",
        "Missing run_id, channel_id, or thread_id",
      );
    }
    const stopGeneration =
      typeof payload.stop_generation === "number" &&
      Number.isFinite(payload.stop_generation)
        ? Math.floor(payload.stop_generation)
        : 0;
    const ownerUrl =
      typeof payload.owner_url === "string" && payload.owner_url.trim().length > 0
        ? payload.owner_url.trim()
        : null;
    const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
    const systemPrompt =
      typeof payload.system_prompt === "string" ? payload.system_prompt : null;

    const entry = this.enqueueLocalChannelModeTurn({
      runId,
      channelId,
      threadId,
      stopGeneration,
      ownerUrl,
      kind: "turn",
      prompt,
      systemPrompt,
    });
    void this.pumpLocalChannelModeQueue();
    return { accepted: true, run_id: runId, queue_id: entry.queue_id };
  }

  handleChannelModePeerRunMessage(
    payload: Record<string, unknown>,
  ): { accepted: boolean; run_id: string; queue_id: number } {
    const runId = typeof payload.run_id === "string" ? payload.run_id.trim() : "";
    const channelId =
      typeof payload.channel_id === "string" ? payload.channel_id.trim() : "";
    const threadId =
      typeof payload.thread_id === "string" ? payload.thread_id.trim() : "";
    if (!runId || !channelId || !threadId) {
      throw new P2pHttpError(
        400,
        "invalid_peer_run_message",
        "Missing run_id, channel_id, or thread_id",
      );
    }
    const stopGeneration =
      typeof payload.stop_generation === "number" &&
      Number.isFinite(payload.stop_generation)
        ? Math.floor(payload.stop_generation)
        : 0;
    const ownerUrl =
      typeof payload.owner_url === "string" && payload.owner_url.trim().length > 0
        ? payload.owner_url.trim()
        : null;
    const msgKind = typeof payload.kind === "string" ? payload.kind : "agent_message";
    const choicesId =
      typeof payload.choices_id === "string" ? payload.choices_id : "";
    const optionId =
      typeof payload.option_id === "string" ? payload.option_id : "";
    const answers = Array.isArray(payload.answers)
      ? (payload.answers as QuestionAnswer[])
      : undefined;
    const cancelled = payload.cancelled === true;

    let formattedPrompt: string;
    if (msgKind === "permission_response") {
      if (answers !== undefined) {
        const structured = JSON.stringify({
          answers,
          cancelled,
          ...(optionId ? { option_id: optionId } : {}),
        });
        formattedPrompt = `<hitl_system_event type="questions_batch_response" choices_id="${choicesId}" cancelled="${cancelled ? "true" : "false"}">${structured}</hitl_system_event>`;
      } else if (cancelled) {
        formattedPrompt = `<hitl_system_event type="choice_response" choices_id="${choicesId}" cancelled="true">cancelled</hitl_system_event>`;
      } else {
        formattedPrompt = `<hitl_system_event type="choice_response" choices_id="${choicesId}">${optionId}</hitl_system_event>`;
      }
    } else {
      const text = typeof payload.text === "string" ? payload.text : "";
      formattedPrompt = `<hitl_system_event type="agent_message" run_id="${runId}">${text}</hitl_system_event>`;
    }

    const entry = this.enqueueLocalChannelModeTurn({
      runId,
      channelId,
      threadId,
      stopGeneration,
      ownerUrl,
      kind: "approval_resume",
      prompt: formattedPrompt,
      systemPrompt: null,
    });
    void this.pumpLocalChannelModeQueue();
    return { accepted: true, run_id: runId, queue_id: entry.queue_id };
  }

  handleChannelModePeerRunCancel(
    payload: Record<string, unknown>,
  ): { accepted: boolean; run_id?: string; cancelled_count: number } {
    const runId = typeof payload.run_id === "string" ? payload.run_id.trim() : "";
    const channelId =
      typeof payload.channel_id === "string" ? payload.channel_id.trim() : "";
    const threadId =
      typeof payload.thread_id === "string" ? payload.thread_id.trim() : "";
    const stopGeneration =
      typeof payload.stop_generation === "number" &&
      Number.isFinite(payload.stop_generation)
        ? Math.floor(payload.stop_generation)
        : undefined;

    const cancelledCount = this.runInImmediateTx((db) => {
      if (runId) {
        const res = db
          .query(
            `UPDATE local_channel_mode_queue
             SET status = 'cancelled'
             WHERE run_id = ? AND status IN ('queued', 'active')`,
          )
          .run(runId);
        return res.changes;
      }
      if (channelId && threadId) {
        const res =
          stopGeneration !== undefined
            ? db
                .query(
                  `UPDATE local_channel_mode_queue
                   SET status = 'cancelled'
                   WHERE channel_id = ? AND thread_id = ?
                     AND stop_generation <= ?
                     AND status IN ('queued', 'active')`,
                )
                .run(channelId, threadId, stopGeneration)
            : db
                .query(
                  `UPDATE local_channel_mode_queue
                   SET status = 'cancelled'
                   WHERE channel_id = ? AND thread_id = ?
                     AND status IN ('queued', 'active')`,
                )
                .run(channelId, threadId);
        return res.changes;
      }
      return 0;
    });

    if (runId) {
      this.p2pContextByMessageId.delete(runId);
    }

    let releasedActive = false;
    if (this.activeChannelTurn) {
      const matchesRun = runId && this.activeChannelTurn.runId === runId;
      const matchesThread =
        !runId &&
        channelId &&
        threadId &&
        this.activeChannelTurn.channelId === channelId &&
        this.activeChannelTurn.threadId === threadId &&
        (stopGeneration === undefined ||
          this.activeChannelTurn.stopGeneration <= stopGeneration);
      if (matchesRun || matchesThread) {
        this.p2pContextByMessageId.delete(this.activeChannelTurn.runId);
        this.clearChannelTurnWatchdog();
        this.activeChannelTurn = null;
        releasedActive = true;
      }
    }

    if (releasedActive) {
      void this.pumpLocalChannelModeQueue();
    }

    return {
      accepted: true,
      ...(runId ? { run_id: runId } : {}),
      cancelled_count: cancelledCount,
    };
  }

  async pumpLocalChannelModeQueue(): Promise<void> {
    if (!this.isHealthy() || !this.channelModeSendNotification) return;
    if (this.pumpingChannelQueue) {
      this.pumpPendingAgain = true;
      return;
    }

    this.pumpingChannelQueue = true;
    try {
      do {
        this.pumpPendingAgain = false;
        if (!this.isHealthy() || !this.channelModeSendNotification) break;
        if (this.activeChannelTurn) break;

        const entry = this.popNextLocalChannelModeTurn();
        if (!entry) break;

        const manifest = this.getManifestInternal(entry.channel_id);
        const isSelfOwned = this.isChannelSelfOwned(entry.channel_id);
        const ownerAgentId = manifest?.owner_agent_id ?? this.selfAgentId ?? this.instanceId;
        const ownerUrl = this.resolveOwnerUrl(entry.channel_id, entry.owner_url);
        const agentId = manifest
          ? this.resolveSelfAgentIdForManifest(manifest)
          : (this.selfAgentId ?? this.instanceId);

        const ctx: ChannelModeTurnContext = {
          queueId: entry.queue_id,
          runId: entry.run_id,
          channelId: entry.channel_id,
          threadId: entry.thread_id,
          stopGeneration: entry.stop_generation,
          ownerAgentId,
          ownerUrl,
          agentId,
          isSelfOwned,
        };

        this.activeChannelTurn = ctx;
        this.p2pContextByMessageId.set(entry.run_id, ctx);

        // Bounded stall watchdog: prevents a silent/stuck turn from wedging
        // sibling threads indefinitely in channel mode.
        this.clearChannelTurnWatchdog();
        const timeoutMs = this.channelModeTurnTimeoutMs;
        this.channelTurnWatchdog = setTimeout(() => {
          if (this.activeChannelTurn?.queueId !== ctx.queueId) return;
          this.releaseActiveChannelTurnState(ctx.queueId, ctx.runId, "failed");
          this.dispatchRunEventToOwner(ctx, {
            channelId: ctx.channelId,
            runId: ctx.runId,
            kind: "failed",
            stopGeneration: ctx.stopGeneration,
            reason: "channel_turn_timeout",
            error: `Channel-mode turn exceeded ${timeoutMs}ms watchdog timeout`,
          });
          void this.pumpLocalChannelModeQueue();
        }, timeoutMs);
        if (typeof this.channelTurnWatchdog.unref === "function") {
          this.channelTurnWatchdog.unref();
        }

        const content =
          entry.kind === "turn" &&
          entry.system_prompt &&
          entry.system_prompt.trim().length > 0
            ? `<team_channel_context>\n${entry.system_prompt}\n</team_channel_context>\n\n${entry.prompt}`
            : entry.prompt;

        try {
          await this.channelModeSendNotification(content, {
            sender_id: "p2p-thread-owner",
            message_id: entry.run_id,
            p2p_channel_id: entry.channel_id,
            p2p_thread_id: entry.thread_id,
            p2p_run_id: entry.run_id,
            p2p_stop_generation: String(entry.stop_generation),
            type:
              entry.kind === "approval_resume"
                ? "p2p_approval_resume"
                : "p2p_channel_turn",
          });
        } catch (err) {
          if (this.activeChannelTurn?.queueId === ctx.queueId) {
            this.releaseActiveChannelTurnState(ctx.queueId, ctx.runId, "failed");
            this.dispatchRunEventToOwner(ctx, {
              channelId: ctx.channelId,
              runId: ctx.runId,
              kind: "failed",
              stopGeneration: ctx.stopGeneration,
              reason: "channel_notification_failed",
              error: err instanceof Error ? err.message : String(err),
            });
            this.pumpPendingAgain = true;
          }
        }
      } while (this.pumpPendingAgain && !this.activeChannelTurn);
    } finally {
      this.pumpingChannelQueue = false;
    }
  }

  async handleChannelModeReply(params: {
    messageId?: string;
    text: string;
    attachments?: HitlAttachment[];
  }): Promise<{
    handled: boolean;
    result?: RecordRunEventResult;
    error?: string;
    errorMessage?: string;
  }> {
    const ctx = this.resolveChannelModeTurnContext(params.messageId);
    if (!ctx) return { handled: false };

    try {
      const result = await this.submitRunEventToOwner(ctx, {
        channelId: ctx.channelId,
        runId: ctx.runId,
        kind: "completed",
        stopGeneration: ctx.stopGeneration,
        output: params.text,
        attachments: params.attachments,
      });
      this.releaseActiveChannelTurnState(ctx.queueId, ctx.runId, "completed");
      void this.pumpLocalChannelModeQueue();
      return { handled: true, result };
    } catch (err) {
      this.releaseActiveChannelTurnState(ctx.queueId, ctx.runId, "failed");
      void this.pumpLocalChannelModeQueue();
      return {
        handled: true,
        error: err instanceof P2pHttpError ? err.code : "p2p_delivery_failed",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async handleChannelModeParkApproval(params: {
    messageId?: string;
    choicesId: string;
    toolName: string;
    prompt: string;
    options?: HostRunEventOption[];
    questions?: QuestionSpec[];
  }): Promise<{
    handled: boolean;
    approvalId?: string;
    error?: string;
    errorMessage?: string;
  }> {
    const ctx = this.resolveChannelModeTurnContext(params.messageId);
    if (!ctx) return { handled: false };

    try {
      const result = await this.submitRunEventToOwner(ctx, {
        channelId: ctx.channelId,
        runId: ctx.runId,
        kind: "permission_request",
        stopGeneration: ctx.stopGeneration,
        choicesId: params.choicesId,
        toolName: params.toolName,
        prompt: params.prompt,
        options: params.options,
        questions: params.questions,
      });
      // Immediately release active local_channel_mode_queue slot so sibling
      // threads are never head-of-line blocked while waiting for human input!
      this.releaseActiveChannelTurnState(ctx.queueId, ctx.runId, "paused");
      void this.pumpLocalChannelModeQueue();
      return { handled: true, approvalId: result.approval_id };
    } catch (err) {
      return {
        handled: true,
        error: err instanceof P2pHttpError ? err.code : "p2p_park_failed",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ─── SPEC-HITL-APP-10849 Post-Commit Fail-Open Blind Wake Emitter ─────────

  private abortActiveWakes(channelId?: string): void {
    const cancelSet = (controllers: Set<AbortController> | undefined) => {
      if (!controllers) return;
      for (const ac of controllers) {
        try {
          if (!ac.signal.aborted) {
            const err = new Error("Wake cancelled");
            err.name = "AbortError";
            ac.abort(err);
          }
        } catch {
          // Ignore abort errors
        }
      }
      controllers.clear();
    };

    if (channelId !== undefined) {
      const existing = this.activeWakeControllers.get(channelId);
      this.activeWakeControllers.delete(channelId);
      cancelSet(existing);
      return;
    }

    for (const controllers of this.activeWakeControllers.values()) {
      cancelSet(controllers);
    }
    this.activeWakeControllers.clear();
  }

  private maybeDispatchBlindWake(pendingWake: PendingBlindWake | null): void {
    if (!pendingWake || this.closed || !this.isHealthy()) return;
    const { manifest, eventType } = pendingWake;
    if (!manifest.wake_enabled) return;
    if (!this.isOwnerForManifestInput(manifest.owner_agent_id, manifest.members)) {
      return;
    }

    const wakeToken = manifest.wake_token?.trim();
    if (!wakeToken) return;
    const validEndpoint = manifest.wake_endpoint
      ? validateWakeEndpointUrl(manifest.wake_endpoint)
      : null;
    if (!validEndpoint) return;
    const channelIdHash = manifest.channel_id_hash?.trim();
    if (!channelIdHash || !P2P_CHANNEL_ID_HASH_RE.test(channelIdHash)) return;
    if (this.hasConnectedPhoneClients()) return;

    const nowMs = this.nowMs();
    const prev = this.lastWakeByChannel.get(manifest.channel_id);
    if (
      prev &&
      nowMs >= prev.sentAtMs &&
      nowMs - prev.sentAtMs < this.wakeDebounceMs
    ) {
      const wakePriority = (t: P2pWakeEventType): number => {
        switch (t) {
          case "approval_needed":
            return 3;
          case "action_needed":
            return 2;
          case "thread_complete":
            return 1;
        }
      };
      const isPriorityEscalation =
        wakePriority(eventType) > wakePriority(prev.eventType);
      if (!isPriorityEscalation) {
        return;
      }
    }

    let wakeSeq: number;
    try {
      const seqRow = this.runInImmediateTx(
        (db) =>
          db
            .query(
              `UPDATE channel_manifests
               SET wake_seq = wake_seq + 1
               WHERE channel_id = ?
               RETURNING wake_seq`,
            )
            .get(manifest.channel_id) as { wake_seq: number } | null,
      );
      if (!seqRow || typeof seqRow.wake_seq !== "number") {
        return;
      }
      wakeSeq = seqRow.wake_seq;
    } catch {
      process.stderr.write(
        `[hitl-channel] P2P blind wake skipped/failed (hash=${channelIdHash.slice(0, 8)}, event=${eventType}, status=seq_error)\n`,
      );
      return;
    }

    this.lastWakeByChannel.set(manifest.channel_id, {
      sentAtMs: nowMs,
      eventType,
    });

    const controller = new AbortController();
    let activeSet = this.activeWakeControllers.get(manifest.channel_id);
    if (!activeSet) {
      activeSet = new Set<AbortController>();
      this.activeWakeControllers.set(manifest.channel_id, activeSet);
    }
    activeSet.add(controller);

    void this.postBlindWake({
      channelId: manifest.channel_id,
      controller,
      endpoint: validEndpoint,
      wakeToken,
      channelIdHash,
      eventType,
      seq: wakeSeq,
      sentAtMs: nowMs,
    });
  }

  private async postBlindWake(params: {
    channelId: string;
    controller: AbortController;
    endpoint: string;
    wakeToken: string;
    channelIdHash: string;
    eventType: P2pWakeEventType;
    seq: number;
    sentAtMs: number;
  }): Promise<void> {
    const { controller } = params;
    const hashPrefix = params.channelIdHash.slice(0, 8);
    const timeoutTimer = setTimeout(() => {
      if (!controller.signal.aborted) {
        const err = new Error("Wake request timed out");
        err.name = "TimeoutError";
        controller.abort(err);
      }
    }, this.wakeTimeoutMs);
    if (typeof timeoutTimer.unref === "function") {
      timeoutTimer.unref();
    }

    try {
      const allowInsecure =
        process.env.HITL_ALLOW_INSECURE_WAKE_ENDPOINT === "1";
      const parsedUrl = new URL(params.endpoint);
      const rawHost = parsedUrl.hostname.toLowerCase();
      const host =
        rawHost.startsWith("[") && rawHost.endsWith("]")
          ? rawHost.slice(1, -1)
          : rawHost;

      let pinnedAddress: PinnedWakeAddress | null = null;
      if (isLiteralIpHost(host)) {
        pinnedAddress = {
          address: host,
          family: host.includes(":") ? 6 : 4,
        };
      } else if (!(allowInsecure && isStrictLoopbackHost(host))) {
        let onAbort: (() => void) | null = null;
        let resolved: Array<{ address: string; family?: number }>;
        try {
          resolved = await Promise.race([
            this.wakeDnsLookupFn(host, { all: true }),
            new Promise<never>((_resolve, reject) => {
              if (controller.signal.aborted) {
                reject(controller.signal.reason ?? new Error("Aborted"));
                return;
              }
              onAbort = () => {
                reject(controller.signal.reason ?? new Error("Aborted"));
              };
              controller.signal.addEventListener("abort", onAbort, {
                once: true,
              });
            }),
          ]);
        } finally {
          if (onAbort) {
            controller.signal.removeEventListener("abort", onAbort);
          }
        }

        if (!Array.isArray(resolved) || resolved.length === 0) {
          process.stderr.write(
            `[hitl-channel] P2P blind wake skipped/failed (hash=${hashPrefix}, event=${params.eventType}, status=dns_empty)\n`,
          );
          return;
        }
        for (const entry of resolved) {
          if (
            !entry ||
            typeof entry.address !== "string" ||
            isBlockedWakeIp(entry.address)
          ) {
            process.stderr.write(
              `[hitl-channel] P2P blind wake skipped/failed (hash=${hashPrefix}, event=${params.eventType}, status=dns_ssrf_blocked)\n`,
            );
            return;
          }
        }
        const first = resolved[0]!;
        pinnedAddress = {
          address: first.address,
          family:
            first.family === 6 || first.address.includes(":") ? 6 : 4,
        };
      }

      // Re-verify manifest ownership, enabled state, credentials, and abort
      // status right after DNS resolution and immediately before sending.
      if (this.closed || !this.isHealthy() || controller.signal.aborted) {
        return;
      }
      const current = this.getManifestInternal(params.channelId);
      if (
        !current ||
        !current.wake_enabled ||
        !this.isOwnerForManifestInput(
          current.owner_agent_id,
          current.members,
        ) ||
        current.wake_token?.trim() !== params.wakeToken ||
        current.wake_endpoint !== params.endpoint ||
        current.channel_id_hash?.trim() !== params.channelIdHash ||
        this.hasConnectedPhoneClients()
      ) {
        return;
      }

      const body = JSON.stringify({
        channel_id_hash: params.channelIdHash,
        event_type: params.eventType,
        seq: params.seq,
        sent_at_ms: params.sentAtMs,
      });

      let res: { ok: boolean; status: number };
      if (this.wakeTransportFn) {
        res = await this.wakeTransportFn({
          endpoint: params.endpoint,
          wakeToken: params.wakeToken,
          body,
          signal: controller.signal,
          pinnedAddress,
        });
      } else if (this.hasCustomFetchFn) {
        const fetchRes = await this.fetchFn(params.endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${params.wakeToken}`,
          },
          body,
          signal: controller.signal,
        });
        res = { ok: fetchRes.ok, status: fetchRes.status };
      } else {
        res = await sendPinnedWakeHttpRequest({
          endpoint: params.endpoint,
          wakeToken: params.wakeToken,
          body,
          signal: controller.signal,
          pinnedAddress,
        });
      }

      if (!res.ok) {
        process.stderr.write(
          `[hitl-channel] P2P blind wake skipped/failed (hash=${hashPrefix}, event=${params.eventType}, status=${res.status})\n`,
        );
      }
    } catch (err) {
      const reason = controller.signal.aborted ? controller.signal.reason : err;
      const status = reason instanceof Error ? reason.name : "error";
      if (controller.signal.aborted && status !== "TimeoutError") {
        // Intentional revocation / close abort — drop silently.
        return;
      }
      process.stderr.write(
        `[hitl-channel] P2P blind wake skipped/failed (hash=${hashPrefix}, event=${params.eventType}, status=${status})\n`,
      );
    } finally {
      clearTimeout(timeoutTimer);
      const set = this.activeWakeControllers.get(params.channelId);
      if (set) {
        set.delete(controller);
        if (set.size === 0) {
          this.activeWakeControllers.delete(params.channelId);
        }
      }
    }
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  close(): void {
    this.closed = true;
    this.abortActiveWakes();
    this.clearChannelTurnWatchdog();
    this.activeChannelTurn = null;
    this.p2pContextByMessageId.clear();
    this.lastWakeByChannel.clear();
    this.activeToolStepsByRunId.clear();
    this.activeToolRunMetaByRunId.clear();
    this.activeSegmentByRunId.clear();
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
    this.eventListeners.clear();
    this.closeDbQuietly();
  }
}
