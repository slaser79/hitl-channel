/**
 * Per-instance ring buffer for WS replies queued while clients are
 * disconnected or offline. SPEC-HITL-CC-001 Phase 4 AC#26 + Issue #71.
 *
 * - Keyed on `agent_id` (empty string when unset).
 * - Per-bucket cap = 64 (overrideable via `capPerAgent`). FIFO eviction once a bucket exceeds the cap.
 * - Total buffered byte budget = 32 MB (overrideable via `maxTotalBytes`).
 *   Evicts oldest entries across buckets first while retaining at least the newest reply.
 * - Entry TTL = 24h. Expired entries are dropped at peek/push/load time,
 *   never replayed.
 * - Per-device ACK tracking (`knownDevices` + `pendingDevices` per entry):
 *   stores a single shared ReplyPayload copy per entry and tracks which known
 *   devices still owe an ACK; deletes the entry only once every pending
 *   device has ACKed (or immediately on wildcard entries when no devices were
 *   registered at push time).
 * - Optional durable atomic JSONL persistence (`reply-outbox-<instanceId>.jsonl`)
 *   with `0o600` atomic write + fsync + rename and corrupt-line quarantine.
 * - Cross-instance isolation: each ReplyBuffer holds its own buckets, so
 *   two daemons (or two test fixtures) never share state.
 *
 * Production delivery via WS uses peekForDevice() + ack-gated
 * commitByIdForDevice() so a WS that drops mid-loop or another connected device
 * ACKing does not lose replies for an offline device.
 * Tests and shutdown paths can use drain() as a convenience (peek + commit-all).
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { assertTestStatePath, getChannelHome } from "./channel_home.js";
import type {
  BufferedOutboundPayload,
  BufferedReply,
  HostRunEventFrame,
} from "./types.js";

/** Per-agent_id ring cap (Issue #71). */
const DEFAULT_CAP_PER_AGENT = 64;
/** SPEC-HITL-CC-001 R2: 24h TTL. */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
/** Default total buffered byte budget across all buckets (32 MB). */
export const REPLY_BUFFER_DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

function sanitizeOutboxId(instanceId: string): string {
  return instanceId.replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown";
}

function atomicWriteFile0600(filePath: string, content: string): void {
  assertTestStatePath(filePath);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  assertTestStatePath(tmpPath);
  const fd = openSync(tmpPath, "w", 0o600);
  try {
    if (content.length > 0) {
      writeSync(fd, content, 0, "utf8");
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

function quarantineCorruptLines(
  filePath: string,
  corruptLines: string[],
  nowMs: number,
): void {
  const quarantinePath = `${filePath}.corrupt-${nowMs}.jsonl`;
  assertTestStatePath(quarantinePath);
  process.stderr.write(
    `[hitl-channel] ERROR: Quarantining ${corruptLines.length} corrupt line(s) from ${filePath} -> ${quarantinePath}\n`,
  );
  try {
    mkdirSync(dirname(quarantinePath), { recursive: true });
    writeFileSync(quarantinePath, corruptLines.join("\n") + "\n", "utf8");
  } catch (err) {
    process.stderr.write(
      `[hitl-channel] ERROR: Failed to write quarantine file ${quarantinePath}: ${
        err instanceof Error ? err.message : err
      }\n`,
    );
  }
}

interface BufferedReplyEntry extends BufferedReply {
  sequence: number;
  rawBytes: number;
  pendingDevices: Set<string> | null;
}

type PersistedReplyOutboxRecord =
  | {
      type: "known_device";
      deviceKey: string;
      lastActiveAt: number;
    }
  | {
      type: "reply_entry";
      queuedAt: number;
      sequence: number;
      payload: BufferedOutboundPayload;
      pendingDevices: string[] | null;
    };

function isValidBufferedPayload(raw: unknown): raw is BufferedOutboundPayload {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  if (p.type === "reply") {
    return (
      typeof p.id === "string" &&
      p.id.length > 0 &&
      typeof p.text === "string" &&
      typeof p.content === "string" &&
      typeof p.ts === "string"
    );
  }
  if (p.type === "choices") {
    return (
      typeof p.id === "string" &&
      p.id.length > 0 &&
      typeof p.content === "string" &&
      Array.isArray(p.choices) &&
      p.choices.every((c) => typeof c === "string") &&
      typeof p.multiSelect === "boolean" &&
      typeof p.ts === "string"
    );
  }
  return false;
}

export interface ReplyBufferOptions {
  /** Override the per-agent_id ring cap (default 64). */
  capPerAgent?: number;
  /** Override the entry TTL in ms (default 24h). */
  ttlMs?: number;
  /** Override the total buffered byte budget across all buckets (default 32 MB). */
  maxTotalBytes?: number;
  /** Optional instance ID to enable `<getChannelHome()>/reply-outbox-<safeId>.jsonl` persistence. */
  instanceId?: string;
  /** Explicit persistence JSONL file path (overrides instanceId). */
  filePath?: string;
  /** Test-only: override the time source (default Date.now). */
  now?: () => number;
}

export class ReplyBuffer {
  private readonly buckets = new Map<string, BufferedReplyEntry[]>();
  private readonly knownDevices = new Map<string, number>();
  private readonly cap: number;
  private readonly ttlMs: number;
  private readonly maxTotalBytes: number;
  private readonly nowFn: () => number;
  private filePath?: string;
  private nextSequence = 0;

  constructor(opts: ReplyBufferOptions = {}) {
    this.cap = opts.capPerAgent ?? DEFAULT_CAP_PER_AGENT;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.maxTotalBytes = opts.maxTotalBytes ?? REPLY_BUFFER_DEFAULT_MAX_TOTAL_BYTES;
    this.nowFn = opts.now ?? (() => Date.now());
    if (opts.filePath || opts.instanceId) {
      this.configurePersistence({
        filePath: opts.filePath,
        instanceId: opts.instanceId,
      });
    }
  }

  /**
   * Configure or detach durable JSONL persistence. Clears current in-memory state
   * and, when a target path is provided, loads persisted devices and entries.
   */
  configurePersistence(
    opts: { instanceId?: string; filePath?: string } | null,
  ): void {
    this.buckets.clear();
    this.knownDevices.clear();
    this.nextSequence = 0;
    if (!opts) {
      this.filePath = undefined;
      return;
    }
    this.filePath =
      opts.filePath ??
      (opts.instanceId
        ? join(getChannelHome(), `reply-outbox-${sanitizeOutboxId(opts.instanceId)}.jsonl`)
        : undefined);
    if (this.filePath) {
      this.loadFromDisk();
    }
  }

  /** Clear in-memory buffer and known devices and detach any disk file without deleting disk state. */
  resetInMemory(): void {
    this.configurePersistence(null);
  }

  /** Current configured persistence file path, if any. */
  getFilePath(): string | undefined {
    return this.filePath;
  }

  /** Record or refresh activity for an authenticated device key. */
  touchDevice(deviceKey: string): void {
    if (!deviceKey) return;
    const now = this.nowFn();
    const pruned = this.pruneExpiredDevices(now);
    const prev = this.knownDevices.get(deviceKey);
    this.knownDevices.set(deviceKey, now);
    const persistThreshold = Math.min(60_000, Math.max(1, Math.floor(this.ttlMs / 10)));
    if (this.filePath && (pruned || prev === undefined || now - prev >= persistThreshold)) {
      this.persistToDisk();
    }
  }

  /** Snapshot of currently active (non-expired) known device keys and timestamps. */
  getKnownDevices(): Map<string, number> {
    const pruned = this.pruneExpiredDevices();
    if (pruned && this.filePath) {
      this.persistToDisk();
    }
    return new Map(this.knownDevices);
  }

  /**
   * Resolve an explicit device target (exact key or unique prefix) against
   * currently active (non-expired) known devices.
   */
  resolveKnownDeviceKey(targetDevice: string): string | undefined {
    const trimmed = targetDevice.trim();
    if (!trimmed) return undefined;
    const pruned = this.pruneExpiredDevices();
    if (pruned && this.filePath) {
      this.persistToDisk();
    }
    if (this.knownDevices.has(trimmed)) {
      return trimmed;
    }
    const prefixMatches: string[] = [];
    for (const key of this.knownDevices.keys()) {
      if (key.startsWith(trimmed)) {
        prefixMatches.push(key);
      }
    }
    return prefixMatches.length === 1 ? prefixMatches[0] : undefined;
  }

  /**
   * Prune devices inactive past TTL and scrub expired device keys from existing
   * entries' pending sets (deleting entries that no longer owe any active device).
   */
  pruneExpiredDevices(now = this.nowFn()): boolean {
    const cutoff = now - this.ttlMs;
    const expiredKeys: string[] = [];
    for (const [deviceKey, lastActiveAt] of this.knownDevices.entries()) {
      if (lastActiveAt < cutoff) {
        this.knownDevices.delete(deviceKey);
        expiredKeys.push(deviceKey);
      }
    }
    if (expiredKeys.length === 0) return false;

    for (const [bucketKey, bucket] of this.buckets.entries()) {
      const remaining: BufferedReplyEntry[] = [];
      for (const entry of bucket) {
        if (entry.pendingDevices !== null) {
          for (const expired of expiredKeys) {
            entry.pendingDevices.delete(expired);
          }
          if (entry.pendingDevices.size === 0) {
            continue;
          }
        }
        remaining.push(entry);
      }
      if (remaining.length === 0) {
        this.buckets.delete(bucketKey);
      } else if (remaining.length !== bucket.length) {
        this.buckets.set(bucketKey, remaining);
      }
    }
    return true;
  }

  /**
   * Queue an outbound reply or choices frame for later replay. Bucketed by
   * `payload.agent_id`. When a bucket exceeds the cap, the oldest entry in
   * that bucket is evicted FIFO. When total buffered bytes exceed
   * `maxTotalBytes`, oldest entries across buckets are evicted while retaining
   * at least the newest entry.
   */
  push(
    payload: BufferedOutboundPayload,
    opts?: {
      excludeDevices?: ReadonlySet<string>;
      targetDevices?: ReadonlySet<string>;
    },
  ): void {
    const now = this.nowFn();
    const devicesChanged = this.pruneExpiredDevices(now);
    const entriesChanged = this.evictExpired(now);

    let pendingDevices: Set<string> | null = null;
    if (opts?.targetDevices) {
      const targeted = new Set<string>();
      for (const dev of opts.targetDevices) {
        if (dev && !opts.excludeDevices?.has(dev)) {
          targeted.add(dev);
        }
      }
      if (targeted.size === 0) {
        if ((devicesChanged || entriesChanged) && this.filePath) {
          this.persistToDisk();
        }
        return;
      }
      pendingDevices = targeted;
    } else if (this.knownDevices.size > 0) {
      const snapshot = new Set(this.knownDevices.keys());
      if (opts?.excludeDevices) {
        for (const excluded of opts.excludeDevices) {
          snapshot.delete(excluded);
        }
      }
      if (snapshot.size === 0) {
        if ((devicesChanged || entriesChanged) && this.filePath) {
          this.persistToDisk();
        }
        return;
      }
      pendingDevices = snapshot;
    }

    const key = payload.agent_id ?? "";
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = [];
      this.buckets.set(key, bucket);
    }

    const raw = JSON.stringify(payload);
    const rawBytes = Buffer.byteLength(raw, "utf8");

    const entry: BufferedReplyEntry = {
      payload,
      raw,
      rawBytes,
      queuedAt: now,
      sequence: this.nextSequence++,
      pendingDevices,
    };

    bucket.push(entry);
    while (bucket.length > this.cap) {
      bucket.shift();
    }
    this.evictOverByteBudget(entry);
    if (this.filePath) {
      this.persistToDisk();
    }
  }

  /**
   * Snapshot of live (non-expired) entries in arrival order. Expired entries
   * are pruned as a side effect. Buffer state is otherwise NOT modified.
   */
  peek(): BufferedReply[] {
    const now = this.nowFn();
    const devicesChanged = this.pruneExpiredDevices(now);
    const entriesChanged = this.evictExpired(now);
    if ((devicesChanged || entriesChanged) && this.filePath) {
      this.persistToDisk();
    }
    const all: BufferedReplyEntry[] = [];
    for (const bucket of this.buckets.values()) {
      all.push(...bucket);
    }
    all.sort((a, b) => a.sequence - b.sequence);
    return all;
  }

  /**
   * Snapshot of live entries still pending ACK for `deviceKey` (including
   * wildcard `pendingDevices === null` entries) in arrival order.
   */
  peekForDevice(deviceKey?: string): BufferedReply[] {
    const now = this.nowFn();
    const devicesChanged = this.pruneExpiredDevices(now);
    const entriesChanged = this.evictExpired(now);
    if ((devicesChanged || entriesChanged) && this.filePath) {
      this.persistToDisk();
    }
    const matching: BufferedReplyEntry[] = [];
    for (const bucket of this.buckets.values()) {
      for (const entry of bucket) {
        if (
          entry.pendingDevices === null ||
          (typeof deviceKey === "string" &&
            deviceKey.length > 0 &&
            entry.pendingDevices.has(deviceKey))
        ) {
          matching.push(entry);
        }
      }
    }
    matching.sort((a, b) => a.sequence - b.sequence);
    return matching;
  }

  /**
   * Remove a specific entry from the buffer (identified by reference equality
   * on the BufferedReply object returned from peek). Returns true if the
   * entry was found and removed; false if it was already absent (idempotent
   * against double-commit / concurrent drainers).
   */
  commit(entry: BufferedReply): boolean {
    const key = entry.payload.agent_id ?? "";
    const bucket = this.buckets.get(key);
    if (!bucket) return false;
    const idx = bucket.indexOf(entry as BufferedReplyEntry);
    if (idx === -1) return false;
    bucket.splice(idx, 1);
    if (bucket.length === 0) this.buckets.delete(key);
    if (this.filePath) {
      this.persistToDisk();
    }
    return true;
  }

  /**
   * Globally remove a reply from the buffer by its unique ID regardless of
   * remaining pendingDevices. Returns true if found and removed; false if absent.
   */
  commitById(id: string): boolean {
    for (const [key, bucket] of this.buckets.entries()) {
      const idx = bucket.findIndex((e) => e.payload.id === id);
      if (idx !== -1) {
        bucket.splice(idx, 1);
        if (bucket.length === 0) {
          this.buckets.delete(key);
        }
        if (this.filePath) {
          this.persistToDisk();
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Acknowledge receipt of reply `id` for `deviceKey`.
   * - Wildcard entries (`pendingDevices === null`) are deleted immediately.
   * - Device-targeted entries remove `deviceKey` from `pendingDevices` and are
   *   deleted once `pendingDevices` becomes empty.
   * Returns true if this call acknowledged an outstanding entry/device; false
   * if unknown or already acknowledged by `deviceKey`.
   */
  commitByIdForDevice(id: string, deviceKey?: string): boolean {
    for (const [key, bucket] of this.buckets.entries()) {
      const idx = bucket.findIndex((e) => e.payload.id === id);
      if (idx === -1) continue;
      const entry = bucket[idx]!;
      if (entry.pendingDevices === null) {
        bucket.splice(idx, 1);
        if (bucket.length === 0) {
          this.buckets.delete(key);
        }
        if (this.filePath) {
          this.persistToDisk();
        }
        return true;
      }
      if (!deviceKey || !entry.pendingDevices.has(deviceKey)) {
        return false;
      }
      entry.pendingDevices.delete(deviceKey);
      if (entry.pendingDevices.size === 0) {
        bucket.splice(idx, 1);
        if (bucket.length === 0) {
          this.buckets.delete(key);
        }
      }
      if (this.filePath) {
        this.persistToDisk();
      }
      return true;
    }
    return false;
  }

  /**
   * Convenience: peek + commit-all in one call. Returns live entries in
   * arrival order and removes them from the buffer. Expired entries are
   * dropped silently. Preserves registered `knownDevices`.
   */
  drain(): BufferedReply[] {
    const live = this.peek();
    if (live.length === 0) return live;
    this.buckets.clear();
    if (this.filePath) {
      this.persistToDisk();
    }
    return live;
  }

  /** Total entries currently buffered across all agent_id buckets (incl. expired). */
  size(): number {
    let n = 0;
    for (const bucket of this.buckets.values()) n += bucket.length;
    return n;
  }

  /** Total serialized payload bytes currently buffered across all buckets. */
  byteSize(): number {
    let total = 0;
    for (const bucket of this.buckets.values()) {
      for (const entry of bucket) {
        total += entry.rawBytes;
      }
    }
    return total;
  }

  /** Drop expired entries from every bucket. Returns true if any were removed. */
  private evictExpired(now = this.nowFn()): boolean {
    const cutoff = now - this.ttlMs;
    let changed = false;
    for (const [key, bucket] of this.buckets) {
      const live = bucket.filter((e) => e.queuedAt >= cutoff);
      if (live.length !== bucket.length) {
        changed = true;
        if (live.length === 0) {
          this.buckets.delete(key);
        } else {
          this.buckets.set(key, live);
        }
      }
    }
    return changed;
  }

  /**
   * Evict oldest entries across all buckets (by sequence) until total bytes
   * fit within `maxTotalBytes`, always retaining at least `keepEntry` (or the
   * single newest entry).
   */
  private evictOverByteBudget(keepEntry?: BufferedReplyEntry): boolean {
    let totalBytes = 0;
    let totalCount = 0;
    let newestEntry: BufferedReplyEntry | undefined = keepEntry;
    for (const bucket of this.buckets.values()) {
      for (const entry of bucket) {
        totalBytes += entry.rawBytes;
        totalCount++;
        if (!newestEntry || entry.sequence > newestEntry.sequence) {
          newestEntry = entry;
        }
      }
    }
    let evicted = false;
    while (totalBytes > this.maxTotalBytes && totalCount > 1) {
      let oldestKey: string | null = null;
      let oldestIdx = -1;
      let oldestSeq = Infinity;
      for (const [bKey, bucket] of this.buckets.entries()) {
        for (let i = 0; i < bucket.length; i++) {
          const candidate = bucket[i]!;
          if (candidate === newestEntry) continue;
          if (candidate.sequence < oldestSeq) {
            oldestSeq = candidate.sequence;
            oldestKey = bKey;
            oldestIdx = i;
          }
        }
      }
      if (oldestKey === null || oldestIdx === -1) break;
      const bucket = this.buckets.get(oldestKey)!;
      const [removed] = bucket.splice(oldestIdx, 1);
      if (bucket.length === 0) {
        this.buckets.delete(oldestKey);
      }
      if (removed) {
        totalBytes -= removed.rawBytes;
        totalCount--;
        evicted = true;
      }
    }
    return evicted;
  }

  private loadFromDisk(): void {
    const filePath = this.filePath;
    if (!filePath) return;
    assertTestStatePath(filePath);
    if (!existsSync(filePath)) {
      return;
    }

    let rawContent = "";
    try {
      rawContent = readFileSync(filePath, "utf8");
    } catch (err) {
      process.stderr.write(
        `[hitl-channel] ERROR: Failed to read reply outbox ${filePath}: ${
          err instanceof Error ? err.message : err
        }\n`,
      );
      return;
    }

    const lines = rawContent.split(/\r?\n/);
    const corruptLines: string[] = [];
    let maxSeq = -1;
    let needsRewrite = false;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        corruptLines.push(rawLine);
        continue;
      }

      if (!parsed || typeof parsed !== "object") {
        corruptLines.push(rawLine);
        continue;
      }

      const rec = parsed as Record<string, unknown>;
      if (rec.type === "known_device") {
        if (
          typeof rec.deviceKey === "string" &&
          rec.deviceKey.length > 0 &&
          typeof rec.lastActiveAt === "number" &&
          Number.isFinite(rec.lastActiveAt)
        ) {
          const prev = this.knownDevices.get(rec.deviceKey);
          if (prev === undefined || rec.lastActiveAt > prev) {
            this.knownDevices.set(rec.deviceKey, rec.lastActiveAt);
          }
        } else {
          corruptLines.push(rawLine);
        }
        continue;
      }

      if (rec.type === "reply_entry") {
        const queuedAt = rec.queuedAt;
        const sequence = rec.sequence;
        const payload = rec.payload;
        const pendingRaw = rec.pendingDevices;

        const validPending =
          pendingRaw === null ||
          (Array.isArray(pendingRaw) &&
            pendingRaw.every((d) => typeof d === "string" && d.length > 0));

        if (
          typeof queuedAt === "number" &&
          Number.isFinite(queuedAt) &&
          typeof sequence === "number" &&
          Number.isFinite(sequence) &&
          isValidBufferedPayload(payload) &&
          validPending
        ) {
          if (Array.isArray(pendingRaw) && pendingRaw.length === 0) {
            needsRewrite = true;
            continue;
          }
          if (sequence > maxSeq) maxSeq = sequence;
          const raw = JSON.stringify(payload);
          const rawBytes = Buffer.byteLength(raw, "utf8");
          const bucketKey = payload.agent_id ?? "";
          const bucket = this.buckets.get(bucketKey) ?? [];
          bucket.push({
            payload,
            raw,
            rawBytes,
            queuedAt,
            sequence,
            pendingDevices: pendingRaw === null ? null : new Set(pendingRaw as string[]),
          });
          this.buckets.set(bucketKey, bucket);
        } else {
          corruptLines.push(rawLine);
        }
        continue;
      }

      corruptLines.push(rawLine);
    }

    for (const bucket of this.buckets.values()) {
      bucket.sort((a, b) => a.sequence - b.sequence);
    }

    this.nextSequence = maxSeq + 1;

    const now = this.nowFn();
    const prunedDevices = this.pruneExpiredDevices(now);
    const evictedEntries = this.evictExpired(now);
    const evictedBytes = this.evictOverByteBudget();

    if (corruptLines.length > 0) {
      quarantineCorruptLines(filePath, corruptLines, now);
      needsRewrite = true;
    }

    if (needsRewrite || prunedDevices || evictedEntries || evictedBytes) {
      this.persistToDisk();
    }
  }

  private persistToDisk(): void {
    const filePath = this.filePath;
    if (!filePath) return;

    const records: PersistedReplyOutboxRecord[] = [];
    for (const [deviceKey, lastActiveAt] of this.knownDevices.entries()) {
      records.push({
        type: "known_device",
        deviceKey,
        lastActiveAt,
      });
    }

    const allEntries: BufferedReplyEntry[] = [];
    for (const bucket of this.buckets.values()) {
      allEntries.push(...bucket);
    }
    allEntries.sort((a, b) => a.sequence - b.sequence);
    for (const entry of allEntries) {
      records.push({
        type: "reply_entry",
        queuedAt: entry.queuedAt,
        sequence: entry.sequence,
        payload: entry.payload,
        pendingDevices:
          entry.pendingDevices === null ? null : Array.from(entry.pendingDevices),
      });
    }

    const lines = records.map((r) => JSON.stringify(r)).join("\n");
    const content = lines.length > 0 ? `${lines}\n` : "";
    atomicWriteFile0600(filePath, content);
  }
}

// ─── SPEC-HITL-APP-10832 Phase 1a — Disk-Persisted WorkerOutbox ───────────

export const WORKER_OUTBOX_MAX_INLINE_BYTES = 256 * 1024;
const WORKER_OUTBOX_CAP_PER_RUN = 32;

const PINNED_WORKER_EVENT_KINDS = new Set([
  "completed",
  "failed",
  "cancelled",
  "permission_request",
]);

function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    let end = mid;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
    if (Buffer.byteLength(text.slice(0, end), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
  }
  return text.slice(0, end);
}

export function truncateWorkerInlineText(
  raw: string,
  maxBytes = WORKER_OUTBOX_MAX_INLINE_BYTES,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(raw, "utf8");
  if (originalBytes <= maxBytes) {
    return { text: raw, truncated: false, originalBytes };
  }
  const maxSuffix = `\n\n[truncated — ${originalBytes} bytes omitted]`;
  const suffixBudget = Buffer.byteLength(maxSuffix, "utf8");
  const prefixBudget = Math.max(0, maxBytes - suffixBudget);
  const prefix = truncateUtf8Safe(raw, prefixBudget);
  const omittedBytes = Math.max(
    1,
    originalBytes - Buffer.byteLength(prefix, "utf8"),
  );
  const suffix = `\n\n[truncated — ${omittedBytes} bytes omitted]`;
  return {
    text: prefix + suffix,
    truncated: true,
    originalBytes,
  };
}

export interface BufferedWorkerEvent {
  payload: HostRunEventFrame;
  raw: string;
  queuedAt: number;
  sequence: number;
}

interface PersistedWorkerOutboxLine {
  queuedAt: number;
  sequence: number;
  frame: HostRunEventFrame;
}

export interface WorkerOutboxOptions {
  instanceId: string;
  filePath?: string;
  capPerRun?: number;
  ttlMs?: number;
  maxInlineBytes?: number;
  now?: () => number;
}

function isValidWorkerEventFrame(raw: unknown): raw is HostRunEventFrame {
  if (!raw || typeof raw !== "object") return false;
  const f = raw as Record<string, unknown>;
  return (
    f.type === "host_run_event" &&
    typeof f.event_id === "string" &&
    f.event_id.length > 0 &&
    typeof f.run_id === "string" &&
    f.run_id.length > 0 &&
    typeof f.acp_session_id === "string" &&
    typeof f.kind === "string" &&
    typeof f.ts === "string"
  );
}

export class WorkerOutbox {
  readonly filePath: string;
  private readonly buckets = new Map<string, BufferedWorkerEvent[]>();
  private readonly capPerRun: number;
  private readonly ttlMs: number;
  private readonly maxInlineBytes: number;
  private readonly nowFn: () => number;
  private nextSequence = 0;

  constructor(opts: WorkerOutboxOptions) {
    const safeId = sanitizeOutboxId(opts.instanceId);
    this.filePath =
      opts.filePath ?? join(getChannelHome(), `worker-outbox-${safeId}.jsonl`);
    this.capPerRun = opts.capPerRun ?? WORKER_OUTBOX_CAP_PER_RUN;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.maxInlineBytes = opts.maxInlineBytes ?? WORKER_OUTBOX_MAX_INLINE_BYTES;
    this.nowFn = opts.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  private normalizeFrame(frame: HostRunEventFrame): HostRunEventFrame {
    let next: HostRunEventFrame = { ...frame };
    if (PINNED_WORKER_EVENT_KINDS.has(next.kind)) {
      next.pinned = true;
    } else if (next.pinned === undefined) {
      next.pinned = false;
    }

    if (typeof next.output === "string") {
      const res = truncateWorkerInlineText(next.output, this.maxInlineBytes);
      if (res.truncated) {
        next = {
          ...next,
          output: res.text,
          output_truncated: true,
          original_bytes: res.originalBytes,
        };
      }
    }

    if (typeof next.text === "string") {
      const res = truncateWorkerInlineText(next.text, this.maxInlineBytes);
      if (res.truncated) {
        next = {
          ...next,
          text: res.text,
          output_truncated: true,
          original_bytes: next.original_bytes ?? res.originalBytes,
        };
      }
    }

    return next;
  }

  private loadFromDisk(): void {
    assertTestStatePath(this.filePath);
    if (!existsSync(this.filePath)) {
      return;
    }

    let rawContent = "";
    try {
      rawContent = readFileSync(this.filePath, "utf8");
    } catch (err) {
      process.stderr.write(
        `[hitl-channel] ERROR: Failed to read worker outbox ${this.filePath}: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
      return;
    }

    const lines = rawContent.split(/\r?\n/);
    const corruptLines: string[] = [];
    let maxSeq = -1;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        corruptLines.push(rawLine);
        continue;
      }

      let frame: unknown;
      let queuedAt: number | undefined;
      let sequence: number | undefined;
      if (
        parsed &&
        typeof parsed === "object" &&
        "frame" in (parsed as Record<string, unknown>)
      ) {
        const rec = parsed as Partial<PersistedWorkerOutboxLine>;
        frame = rec.frame;
        if (typeof rec.queuedAt === "number" && Number.isFinite(rec.queuedAt)) {
          queuedAt = rec.queuedAt;
        }
        if (typeof rec.sequence === "number" && Number.isFinite(rec.sequence)) {
          sequence = rec.sequence;
        }
      } else {
        frame = parsed;
      }

      if (!isValidWorkerEventFrame(frame)) {
        corruptLines.push(rawLine);
        continue;
      }

      const seq = sequence ?? ++maxSeq;
      if (seq > maxSeq) maxSeq = seq;
      const entryQueuedAt =
        queuedAt ??
        (Number.isFinite(Date.parse(frame.ts)) ? Date.parse(frame.ts) : this.nowFn());
      const normalized = this.normalizeFrame(frame);
      const bucket = this.buckets.get(normalized.run_id) ?? [];
      bucket.push({
        payload: normalized,
        raw: JSON.stringify(normalized),
        queuedAt: entryQueuedAt,
        sequence: seq,
      });
      this.buckets.set(normalized.run_id, bucket);
    }

    this.nextSequence = maxSeq + 1;

    if (corruptLines.length > 0) {
      quarantineCorruptLines(this.filePath, corruptLines, this.nowFn());
      this.persistToDisk();
    }
  }

  private persistToDisk(): void {
    const all: BufferedWorkerEvent[] = [];
    for (const bucket of this.buckets.values()) {
      all.push(...bucket);
    }
    all.sort((a, b) => a.sequence - b.sequence);

    const lines = all
      .map((entry) =>
        JSON.stringify({
          queuedAt: entry.queuedAt,
          sequence: entry.sequence,
          frame: entry.payload,
        } satisfies PersistedWorkerOutboxLine),
      )
      .join("\n");
    const content = lines.length > 0 ? `${lines}\n` : "";
    atomicWriteFile0600(this.filePath, content);
  }

  push(frame: HostRunEventFrame): HostRunEventFrame {
    const normalized = this.normalizeFrame(frame);
    let bucket = this.buckets.get(normalized.run_id);
    if (!bucket) {
      bucket = [];
      this.buckets.set(normalized.run_id, bucket);
    }

    const entry: BufferedWorkerEvent = {
      payload: normalized,
      raw: JSON.stringify(normalized),
      queuedAt: this.nowFn(),
      sequence: this.nextSequence++,
    };
    bucket.push(entry);

    if (bucket.length > this.capPerRun) {
      const existingCompacted = bucket.find(
        (e) => e.payload.kind === "outbox_compacted",
      );
      let droppedNow = 0;
      let firstDroppedSeq: number | null = null;

      const evictOldestUnpinned = (): boolean => {
        const idx = bucket!.findIndex(
          (e) => !e.payload.pinned && e.payload.kind !== "outbox_compacted",
        );
        if (idx === -1) return false;
        const [removed] = bucket!.splice(idx, 1);
        if (removed) {
          if (firstDroppedSeq === null || removed.sequence < firstDroppedSeq) {
            firstDroppedSeq = removed.sequence;
          }
          droppedNow++;
        }
        return true;
      };

      const targetBeforeCompactedNotice = existingCompacted
        ? this.capPerRun
        : this.capPerRun - 1;
      while (bucket.length > targetBeforeCompactedNotice) {
        if (!evictOldestUnpinned()) break;
      }

      if (droppedNow > 0) {
        if (existingCompacted) {
          const prevDropped = existingCompacted.payload.dropped_count ?? 0;
          existingCompacted.payload = {
            ...existingCompacted.payload,
            dropped_count: prevDropped + droppedNow,
            ts: normalized.ts,
          };
          existingCompacted.raw = JSON.stringify(existingCompacted.payload);
        } else {
          const compactedFrame: HostRunEventFrame = {
            type: "host_run_event",
            event_id: globalThis.crypto.randomUUID(),
            run_id: normalized.run_id,
            acp_session_id: normalized.acp_session_id,
            kind: "outbox_compacted",
            pinned: false,
            dropped_count: droppedNow,
            ts: normalized.ts,
          };
          bucket.unshift({
            payload: compactedFrame,
            raw: JSON.stringify(compactedFrame),
            queuedAt: this.nowFn(),
            sequence: firstDroppedSeq ?? this.nextSequence++,
          });
        }
      }
    }

    this.persistToDisk();
    return normalized;
  }

  peek(): BufferedWorkerEvent[] {
    const expired = this.evictExpired();
    if (expired) {
      this.persistToDisk();
    }
    const all: BufferedWorkerEvent[] = [];
    for (const bucket of this.buckets.values()) {
      all.push(...bucket);
    }
    all.sort((a, b) => a.sequence - b.sequence);
    return all;
  }

  commitById(eventId: string): boolean {
    for (const [runId, bucket] of this.buckets.entries()) {
      const idx = bucket.findIndex((e) => e.payload.event_id === eventId);
      if (idx !== -1) {
        bucket.splice(idx, 1);
        if (bucket.length === 0) {
          this.buckets.delete(runId);
        }
        this.persistToDisk();
        return true;
      }
    }
    return false;
  }

  unpinByChoicesId(choicesId: string): boolean {
    let changed = false;
    for (const bucket of this.buckets.values()) {
      for (const entry of bucket) {
        if (
          entry.payload.kind === "permission_request" &&
          entry.payload.choices_id === choicesId &&
          entry.payload.pinned
        ) {
          entry.payload = { ...entry.payload, pinned: false };
          entry.raw = JSON.stringify(entry.payload);
          changed = true;
        }
      }
    }
    if (changed) {
      this.persistToDisk();
    }
    return changed;
  }

  size(): number {
    let n = 0;
    for (const bucket of this.buckets.values()) {
      n += bucket.length;
    }
    return n;
  }

  clear(): void {
    this.buckets.clear();
    this.persistToDisk();
  }

  private evictExpired(): boolean {
    const cutoff = this.nowFn() - this.ttlMs;
    let changed = false;
    for (const [runId, bucket] of this.buckets.entries()) {
      const live = bucket.filter((e) => e.queuedAt >= cutoff);
      if (live.length !== bucket.length) {
        changed = true;
        if (live.length === 0) {
          this.buckets.delete(runId);
        } else {
          this.buckets.set(runId, live);
        }
      }
    }
    return changed;
  }
}
