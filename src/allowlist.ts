/**
 * Sender allowlist management.
 *
 * - Stored at allowlist.json in the channel home
 * - Device tokens stored as SHA-256 hashes (not plaintext)
 * - Persistent across restarts
 */

import { Database } from "bun:sqlite";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertTestStatePath, getChannelHome } from "./channel_home.js";

function getAllowlistFile(): string {
  const path = join(getChannelHome(), "allowlist.json");
  assertTestStatePath(path);
  return path;
}

export interface AllowlistEntry {
  tokenHash: string;
  addedAt: string;
  lastUsed?: string;
}

export interface AllowlistData {
  entries: Record<string, AllowlistEntry>;
}

export async function loadAllowlist(): Promise<AllowlistData> {
  return readAllowlist(getAllowlistFile());
}

async function readAllowlist(path: string): Promise<AllowlistData> {
  // Older channels truncate and rewrite in place during rolling upgrades.
  // Only a missing file is an empty allowlist.
  for (let attempt = 0; ; attempt++) {
    try {
      const data = JSON.parse(await readFile(path, "utf8"));
      if (!data?.entries || typeof data.entries !== "object" || Array.isArray(data.entries)) {
        throw new SyntaxError("Invalid allowlist entries");
      }
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: {} };
      if (!(error instanceof SyntaxError) || attempt >= 6) throw error;
      await Bun.sleep(10 * 2 ** attempt);
    }
  }
}

async function saveAllowlist(path: string, data: AllowlistData): Promise<void> {
  // Only the lock holder uses this sibling. Discard any interrupted save.
  const temp = path + ".tmp";
  await rm(temp, { force: true });
  const existing = await stat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  try {
    if (existing) {
      // Start private and restore the original mode even under a different umask.
      const file = await open(temp, "wx", 0o600);
      await file.close();
    }
    const content = JSON.stringify(data, null, 2);
    if (await Bun.write(temp, content) !== Buffer.byteLength(content)) {
      throw new Error("Incomplete allowlist write");
    }
    if (existing) await chmod(temp, existing.mode & 0o777);
    // Windows readers can briefly prevent replacement of the destination.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || attempt >= 5 ||
            !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
        await Bun.sleep(15 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function updateAllowlist(
  change: (data: AllowlistData) => boolean,
  lockTimeoutMs = 5000,
): Promise<boolean> {
  const path = getAllowlistFile();
  await mkdir(dirname(path), { recursive: true });
  // SQLite supplies an OS-backed writer lock only. No pairing data lives
  // here, and closing the connection or process releases the lock.
  const lockPath = path + ".lock";
  assertTestStatePath(lockPath);
  const lock = new Database(lockPath);
  try {
    // Wait asynchronously so a writer in this event loop can finish.
    const deadline = performance.now() + lockTimeoutMs;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as Error & { code?: string }).code !== "SQLITE_BUSY") throw error;
        if (performance.now() >= deadline) {
          throw new Error(`Timed out waiting for allowlist writer lock after ${lockTimeoutMs} ms`, { cause: error });
        }
        await Bun.sleep(10);
      }
    }
    const data = await readAllowlist(path);
    if (!change(data)) return false;
    await saveAllowlist(path, data);
    return true;
  } finally {
    lock.close();
  }
}

/**
 * Hash a token using SHA-256.
 */
export function hashToken(token: string): string {
  // Use Bun's SHA256 utility
  const hash = Bun.SHA256.hash(new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hash.buffer as ArrayBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Add a device token to the allowlist.
 * Stores the hash, not the plaintext token.
 */
export async function addToAllowlist(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  await updateAllowlist(({ entries }) => {
    entries[tokenHash] = { tokenHash, addedAt: new Date().toISOString() };
    return true;
  });
  process.stderr.write(`[hitl-channel] Added device to allowlist (hash: ${tokenHash.slice(0, 8)}...)\n`);
}

/**
 * Check if a token is in the allowlist.
 * Updates lastUsed timestamp if found.
 */
export async function isTokenAllowed(token: string): Promise<boolean> {
  const tokenHash = hashToken(token);
  try {
    if (!(await loadAllowlist()).entries[tokenHash]) return false;
  } catch (error) {
    console.error("[hitl-channel] Failed to read allowlist", error);
    return false;
  }

  // Authentication uses the snapshot. Only refresh a pairing that still exists.
  try {
    await updateAllowlist(({ entries }) => {
      if (!entries[tokenHash]) return false;
      entries[tokenHash].lastUsed = new Date().toISOString();
      return true;
    }, 1000);
  } catch (error) {
    console.error("[hitl-channel] Failed to update allowlist lastUsed", error);
  }
  return true;
}

/**
 * Remove a token from the allowlist.
 */
export async function removeFromAllowlist(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  const removed = await updateAllowlist(({ entries }) => {
    if (!entries[tokenHash]) return false;
    delete entries[tokenHash];
    return true;
  });
  if (removed) process.stderr.write(`[hitl-channel] Removed device from allowlist\n`);
}

/**
 * Get all allowlisted entries (for admin/debugging).
 * Returns hashes only, never plaintext tokens.
 */
export async function getAllowlistEntries(): Promise<AllowlistEntry[]> {
  const allowlist = await loadAllowlist();
  return Object.values(allowlist.entries);
}

/**
 * Get the number of allowlisted devices (for testing).
 */
export async function getAllowlistCount(): Promise<number> {
  const allowlist = await loadAllowlist();
  return Object.keys(allowlist.entries).length;
}
