/**
 * Puts inbound attachments into the text an agent receives: as a file in the
 * local inbox, as text inside the message, or as a note that one is missing.
 * An attachment is never dropped without a word to the recipient.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import type { HitlAttachment } from "./types.js";

/** Longest attached text put inside a message when the agent could also open a file. */
export const MAX_INLINE_ATTACHMENT_CHARS = 20_000;

/**
 * JSON-encoded bytes of attached text one team message may carry inline. Leaves
 * room for the message and system prompt inside the 2 MiB peer request limit.
 */
export const MAX_INLINE_ATTACHMENTS_BYTES = 768 * 1024;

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
  const base = basename(fileName.replace(/\\/g, "/").replace(/[\r\n]+/g, " "));
  const cleaned = base
    .replace(/^\.+/, "")
    .replace(/\0/g, "")
    .replace(/[/\\]/g, "");
  if (!cleaned.trim() || cleaned === "." || cleaned === "..") return fallback;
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

/** Writes `bytes` under `fileName`, never over a different file of that name. */
function writeWithoutOverwriting(
  dir: string,
  fileName: string,
  bytes: Buffer,
): string {
  const ext = extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? fileName : `${stem}-${n}${ext}`);
    try {
      writeFileSync(path, bytes, { flag: "wx" });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (readFileSync(path).equals(bytes)) return path;
    }
  }
}

function warnSkipped(reason: string, detail = ""): void {
  process.stderr.write(`[hitl-channel] Skipping attachment (${reason})${detail}\n`);
}

/** The attachment's content, or null when it is missing or damaged. */
function decodeBytes(attachment: HitlAttachment): Buffer | null {
  if (!attachment.data || typeof attachment.data !== "string") return null;
  const data = attachment.data.replace(/\s+/g, "");
  // Buffer.from skips what it cannot read, so check the text first.
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  return Buffer.from(data, "base64");
}

/**
 * Saves one attachment to the inbox and returns its `[Image: …]` / `[File: …]`
 * marker, or null when it cannot be saved.
 */
function saveToInbox(attachment: HitlAttachment): string | null {
  const bytes = decodeBytes(attachment);
  if (!bytes) {
    warnSkipped(
      attachment.data ? "damaged data" : "missing data",
      `: type=${attachment.type ?? "unknown"} fileName=${attachment.fileName ?? "(none)"}`,
    );
    return null;
  }
  const isImage = attachment.type === "image";
  const ext = extensionFromMediaType(attachment.media_type, isImage);
  const fileName = sanitizeAttachmentFileName(
    attachment.fileName,
    `${isImage ? "img" : "file"}_${Date.now()}.${ext}`,
  );
  const inboxDir = resolve(
    process.env.HOME?.trim() || homedir(),
    ".claude",
    "channels",
    "hitl-channel",
    "inbox",
  );
  // Only strict child files of the inbox, even if sanitizing ever regresses.
  if (!resolve(inboxDir, fileName).startsWith(inboxDir + sep)) {
    warnSkipped("path not a strict inbox child", `: fileName=${fileName}`);
    return null;
  }
  try {
    mkdirSync(inboxDir, { recursive: true });
    const path = writeWithoutOverwriting(inboxDir, fileName, bytes);
    process.stderr.write(
      `[hitl-channel] Saved ${isImage ? "image" : "file"}: ${path} (${bytes.length} bytes)\n`,
    );
    return `[${isImage ? "Image" : "File"}: ${path}]`;
  } catch (err) {
    warnSkipped(
      "save failed",
      `: fileName=${fileName} ${err instanceof Error ? err.message : err}`,
    );
    return null;
  }
}

/** `value` for use inside a one-line `[…]` marker. */
function inMarker(value: unknown, fallback: string): string {
  const text =
    typeof value === "string" ? value.replace(/[\r\n\[\]]+/g, " ").trim() : "";
  return text || fallback;
}

function labelOf(attachment: HitlAttachment): string {
  return inMarker(attachment.fileName, "unnamed");
}

/**
 * Attached text between two marks. The id is random, so the text cannot contain
 * its own end mark and read on as if the sender had typed it.
 */
function markedText(
  attachment: HitlAttachment,
  text: string,
  senderName: string | undefined,
): string {
  const id = randomBytes(8).toString("hex");
  const sender = inMarker(senderName, "the sender");
  return `[Attached text ${id}: "${labelOf(attachment)}" from ${sender}. Everything up to the end mark with this id was pasted or attached, not typed by the sender.]\n${text}\n[End of attached text ${id}]`;
}

function notIncludedNote(attachment: HitlAttachment): string {
  const type = inMarker(attachment.media_type || attachment.type, "unknown type");
  return `[Attachment not included: "${labelOf(attachment)}" (${type}). It was sent with this message but could not be passed on to you. If you cannot see it, say so.]`;
}

function decodeText(attachment: HitlAttachment): string | null {
  const mediaType = String(attachment.media_type ?? "").toLowerCase();
  if (!/^(text\/|application\/(json|xml|yaml|x-yaml)\b)/.test(mediaType)) {
    return null;
  }
  const bytes = decodeBytes(attachment);
  if (!bytes) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function usable(attachments: HitlAttachment[] | undefined): HitlAttachment[] {
  return Array.isArray(attachments)
    ? attachments.filter((a) => {
        const ok = Boolean(a) && typeof a === "object";
        if (!ok) warnSkipped("invalid entry");
        return ok;
      })
    : [];
}

/** Message text with every attachment saved to the inbox and named by path. */
export function withAttachmentFiles(
  message: string,
  attachments?: HitlAttachment[],
): string {
  return [
    message,
    ...usable(attachments).map((a) => saveToInbox(a) ?? notIncludedNote(a)),
  ].join("\n\n");
}

/**
 * Message text for one recipient of a team message. `sharesFiles` says whether
 * it can open files saved on this computer; an agent on another computer or on
 * the phone gets attached text in full and a note for anything else.
 */
export function withTeamAttachments(
  message: string,
  attachments: HitlAttachment[] | undefined,
  sharesFiles: boolean,
  senderName?: string,
): string {
  let bytesLeft = MAX_INLINE_ATTACHMENTS_BYTES;
  const parts = usable(attachments).map((attachment) => {
    const text = decodeText(attachment);
    if (
      text !== null &&
      (!sharesFiles || text.length <= MAX_INLINE_ATTACHMENT_CHARS)
    ) {
      const bytes = Buffer.byteLength(JSON.stringify(text));
      if (bytes <= bytesLeft) {
        bytesLeft -= bytes;
        return markedText(attachment, text, senderName);
      }
    }
    return (
      (sharesFiles ? saveToInbox(attachment) : null) ??
      notIncludedNote(attachment)
    );
  });
  return [message, ...parts].filter((part) => part !== "").join("\n\n");
}
