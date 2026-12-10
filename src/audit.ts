/**
 * Append-only JSONL audit log per SPEC-HITL-CC-001 §4.2.
 *
 * - One file per UTC day under the channel home's `audit/` directory.
 * - Closed schema enforced via the `AuditEvent` type.
 * - 30-day local retention with oldest-first prune at startup. Pruning is
 *   best-effort and non-blocking.
 */

import { appendFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { assertTestStatePath, getChannelHome } from "./channel_home.js";

const RETENTION_DAYS = 30;

export type AuditDirection =
  | "phone_to_cc"
  | "cc_to_phone"
  | "cc_calls_phone"
  | "phone_returns_to_cc"
  | "harness_to_phone";

export type AuditKind =
  | "message"
  | "pairing_request"
  | "bootstrap"
  | "reply"
  | "choices"
  | "tool_call"
  | "tool_result"
  | "questions_batch"
  | "permission";

export type AuditApproval =
  | "auto"
  | "user_approved"
  | "user_denied"
  | "timeout"
  | "cancelled"
  | null;

export interface AuditEvent {
  ts: string;                    // ISO-8601 UTC
  instance_id: string;
  direction: AuditDirection;
  kind: AuditKind;
  tool_name: string | null;      // null unless kind ∈ {tool_call, tool_result, permission}
  approval: AuditApproval;       // null unless kind ∈ {tool_result, permission}
  prompt_hash: string;           // SHA-256 hex of content / JSON.stringify(arguments)
  duration_ms: number | null;    // null unless this is an outbound result
  // SPEC-HITL-CC-001 Phase 6 carry-forward (issue #12) — attachment metadata
  // for `tool_call_result` frames. Required + closed-schema; non-tool-result
  // lines default to 0/0. Inbound `tool_call_request` attachments (the
  // `cc_calls_phone` direction) stay out of scope: no phone tool today
  // consumes a CC-supplied attachment as input, so the count would always
  // be 0. If/when that changes, extract the same way for symmetry.
  attachment_count: number;      // count of attachments on the source frame
  attachment_bytes: number;      // sum of DECODED bytes across attachments
  device_id?: string | null;     // optional token hash / device identifier
  acp_session_id?: string | null; // SPEC-HC-005: daemon-mode ACP session attribution
}

function utcDateStamp(date = new Date()): string {
  // YYYY-MM-DD in UTC, no time component.
  return date.toISOString().slice(0, 10);
}

export function getAuditDir(): string {
  return join(getChannelHome(), "audit");
}

function currentAuditFile(): string {
  const path = join(getAuditDir(), `${utcDateStamp()}.jsonl`);
  assertTestStatePath(path);
  return path;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Stable JSON stringification to ensure deterministic hashes for audit logs.
 * Sorts object keys alphabetically.
 */
export function stableStringify(obj: any): string {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }

  if (Array.isArray(obj)) {
    return "[" + obj.map(stableStringify).join(",") + "]";
  }

  const sortedKeys = Object.keys(obj).sort();
  const pairs = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`
  );
  return "{" + pairs.join(",") + "}";
}

/**
 * SPEC-HITL-CC-001 Phase 6 carry-forward (issue #12) — summarise an attachment
 * array for audit emission. Returns `{count, bytes}` where:
 *
 * - `count` is `attachments?.length ?? 0` (zero for missing / non-array).
 * - `bytes` is the sum of DECODED base64 byte lengths across all entries with
 *   a well-formed base64 `data` string. Non-string / malformed `data`
 *   contributes 0 — no negative totals, no garbage decode of non-base64
 *   strings.
 *
 * Validation uses a structural regex (alphabet + 0–2 trailing `=` only, with
 * length multiple of 4 after whitespace stripping) so non-base64 strings
 * like `"hello"` or `"=="` cleanly return 0. Whitespace / CR-LF wraps are
 * stripped before validation (PEM-style wrapping is real on the wire).
 *
 * Audit lines must NEVER carry the raw bytes themselves (closed-schema rule
 * + privacy + log size) — callers extract count/bytes via this helper and
 * discard the original array before calling appendAudit.
 */
const BASE64_SHAPE_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodedBase64ByteLength(raw: string): number {
  // Strip all whitespace (spaces, tabs, CR, LF) — PEM-style wrapping is
  // permitted on the wire. Anything else falling outside the base64 alphabet
  // means the string is not base64; return 0 rather than guessing.
  const stripped = raw.replace(/\s+/g, "");
  if (stripped.length === 0) return 0;
  if (stripped.length % 4 !== 0) return 0;
  if (!BASE64_SHAPE_RE.test(stripped)) return 0;
  // Bun / Node natively decode base64 length without allocating a Buffer —
  // exact byte count, handles padding correctly, never returns negative.
  return Buffer.byteLength(stripped, "base64");
}

export function summariseAttachments(
  attachments: unknown,
): { count: number; bytes: number } {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { count: 0, bytes: 0 };
  }
  let bytes = 0;
  for (const a of attachments) {
    if (!a || typeof a !== "object") continue;
    const data = (a as { data?: unknown }).data;
    if (typeof data !== "string" || data.length === 0) continue;
    bytes += decodedBase64ByteLength(data);
  }
  return { count: attachments.length, bytes };
}

const SENSITIVE_AUDIT_KEYS = new Set([
  "wake_token",
  "wake_endpoint",
  "channel_p2p_key",
  "prev_p2p_key",
]);

const WAKE_TOKEN_VALUE_RE = /p2p_wk_[A-Za-z0-9_-]+/g;

function sanitizeAuditValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(WAKE_TOKEN_VALUE_RE, "[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeAuditValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_AUDIT_KEYS.has(k)) continue;
      out[k] = sanitizeAuditValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Append one event line. Errors are swallowed and logged to stderr — audit
 * IO must never block the WS path.
 */
export async function appendAudit(event: AuditEvent): Promise<void> {
  const path = currentAuditFile();
  try {
    await mkdir(dirname(path), { recursive: true });
    const line = JSON.stringify(sanitizeAuditValue(event)) + "\n";
    await appendFile(path, line, { encoding: "utf8" });
  } catch (err) {
    process.stderr.write(
      `[hitl-channel] audit append failed: ${err instanceof Error ? err.message : err}\n`
    );
  }
}

/**
 * SPEC-HITL-CC-001 Phase 4 AC#26 — distinct audit line shape for ReplyBuffer
 * drains. Emitted on each non-empty drain (i.e. when ≥1 buffered reply was
 * replayed to a reconnecting client). Lives in the same daily JSONL file as
 * AuditEvent but uses its own closed schema, discriminated by the `event`
 * field.
 */
export interface BufferDrainAuditLine {
  ts: string;                       // ISO-8601 UTC
  instance_id: string;
  event: "phone_offline_buffer_drain";
  replies_drained: number;          // count of entries replayed
  oldest_buffered_seconds: number;  // floor((now - oldest.queuedAt) / 1000)
  device_id?: string | null;        // optional token hash / device identifier
}

/**
 * Append one `phone_offline_buffer_drain` line. Same fire-and-forget shape
 * as appendAudit — failures are logged to stderr but never block the WS path.
 */
export async function appendBufferDrainAudit(line: BufferDrainAuditLine): Promise<void> {
  const path = currentAuditFile();
  try {
    await mkdir(dirname(path), { recursive: true });
    const raw = JSON.stringify(sanitizeAuditValue(line)) + "\n";
    await appendFile(path, raw, { encoding: "utf8" });
  } catch (err) {
    process.stderr.write(
      `[hitl-channel] buffer-drain audit append failed: ${err instanceof Error ? err.message : err}\n`
    );
  }
}

/**
 * Oldest-first prune of audit files older than RETENTION_DAYS. Best-effort —
 * any failure is logged but does not block startup. Returns the number of
 * files deleted (useful for tests).
 */
export async function pruneOldAuditFiles(now = new Date()): Promise<number> {
  const dir = getAuditDir();
  assertTestStatePath(dir);
  try {
    await mkdir(dir, { recursive: true });
    const entries = await readdir(dir);
    const cutoffMs = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let deleted = 0;
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const filePath = join(dir, name);
      try {
        const st = await stat(filePath);
        if (st.mtimeMs < cutoffMs) {
          await rm(filePath);
          deleted++;
          process.stderr.write(`[hitl-channel] audit pruned ${name}\n`);
        }
      } catch (err) {
        process.stderr.write(
          `[hitl-channel] audit prune skip ${name}: ${err instanceof Error ? err.message : err}\n`
        );
      }
    }
    return deleted;
  } catch (err) {
    process.stderr.write(
      `[hitl-channel] audit prune failed: ${err instanceof Error ? err.message : err}\n`
    );
    return 0;
  }
}
