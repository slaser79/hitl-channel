/**
 * One-time links that move a single file between this computer and the phone
 * over the port the phone already uses (`/files/<id>`).
 *
 * A link carries one file in one direction for one tool call. It is claimed
 * when a transfer starts, freed only if that transfer fails, and dead once the
 * call closes it. The link is the only key, so it
 * is never logged.
 */
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { extname, join } from "node:path";
import { assertTestStatePath, getChannelHome } from "./channel_home.js";
import { sanitizeAttachmentFileName } from "./http_bridge.js";

/** The app's own `download_file` limit; used in both directions. */
export const kMaxTransferBytes = 50 * 1024 * 1024;
export const kInboxKeepDays = 7;
export const kFileLinkPrefix = "/files/";

const kPartialName = ".part";
const kPartialKeepMs = 60 * 60_000;
const kTransferFolderPrefix = "pull-";
const kPictureFolderPrefix = "screenshot-";

/** What the inbox keeps of saved screenshots; the oldest go first. Changed only by tests. */
export const pictureLimits = { count: 200, bytes: 500 * 1024 * 1024 };

export interface ReceivedFile {
  path: string;
  size: number;
  sha256: string;
}

/** Why the last attempt on a link was refused, for the tool's error message. */
export type FileLinkProblem = "empty_upload" | "size_mismatch" | "other_address" | "inbox_unavailable";

abstract class FileLink {
  readonly #id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  readonly urlPath = kFileLinkPrefix + this.#id;
  /** A transfer has begun at least once. */
  started = false;
  busy = false;
  problem?: FileLinkProblem;
  abstract readonly method: "GET" | "PUT";

  constructor(
    readonly size: number,
    readonly allowsAddress: (address: string | undefined) => boolean,
  ) {
    links.set(this.#id, this);
  }

  abstract transfer(req: Request): Promise<Response>;

  protected end(): void {
    links.delete(this.#id);
  }

  /** No transfer can start after this. */
  async close(): Promise<void> {
    this.end();
  }
}

const links = new Map<string, FileLink>();

const refuse = (status: number, error: string) => Response.json({ error }, { status });

export async function handleFileLink(
  req: Request,
  id: string,
  address: string | undefined,
  allowLongPauses: () => void,
): Promise<Response> {
  const link = links.get(id);
  if (!link) return refuse(404, "unknown_link");
  if (!link.allowsAddress(address)) {
    link.problem = "other_address";
    return refuse(404, "unknown_link");
  }
  if (req.method !== link.method) return refuse(405, "wrong_method");
  if (link.busy) return refuse(409, "link_already_used");
  // Claimed before the first await, so two requests can never both get here.
  link.busy = true;
  allowLongPauses();
  return link.transfer(req);
}

// ─── Computer → phone ───────────────────────────────────────────────────────

export class SendLink extends FileLink {
  readonly method = "GET";

  constructor(
    private readonly file: FileHandle,
    size: number,
    allowsAddress: (address: string | undefined) => boolean,
  ) {
    super(size, allowsAddress);
  }

  /**
   * The body is one buffer on purpose. Bun drops Content-Length from streamed
   * bodies, and 1.2.19 ends a failed stream as if it were complete, so a phone
   * could save half a file as a whole one. With a buffer the phone knows the
   * length and both Bun versions report a dropped connection.
   *
   * Bun has no event for "fully sent", so the link stays claimed unless the
   * connection drops.
   */
  async transfer(req: Request): Promise<Response> {
    let mine = true; // A late abort must not free a retry's claim.
    const release = () => {
      if (mine) this.busy = false;
      mine = false;
    };
    req.signal.addEventListener("abort", release);
    try {
      const bytes = new Uint8Array(this.size);
      for (let at = 0; at < this.size; ) {
        const { bytesRead } = await this.file.read(bytes, at, this.size - at, at);
        if (bytesRead === 0) throw new Error("the file became shorter");
        at += bytesRead;
      }
      if ((await this.file.stat()).size !== this.size) throw new Error("the file became longer");
      this.started = true;
      return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
    } catch (err) {
      release();
      this.problem = "size_mismatch";
      log(`could not read the file to send: ${err instanceof Error ? err.message : err}`);
      return refuse(500, "file_unreadable");
    }
  }

  override async close(): Promise<void> {
    await super.close();
    await this.file.close().catch(() => {});
  }
}

/**
 * Open a path that was checked before, and make sure it is still that file:
 * something may have put a link to a secret in its place meanwhile.
 * `path` must have its links resolved.
 */
export async function openChecked(path: string): Promise<FileHandle> {
  const file = await open(path, "r");
  try {
    const [opened, there] = [await file.stat(), await stat(path)];
    if ((await realpath(path)) !== path || opened.ino !== there.ino || opened.dev !== there.dev) {
      throw new Error("the file was replaced after it was checked");
    }
    return file;
  } catch (err) {
    await file.close().catch(() => {});
    throw err;
  }
}

/** Opens the file now, so what was checked is what gets sent. */
export async function openSendLink(opts: {
  path: string;
  size: number;
  allowsAddress?: (address: string | undefined) => boolean;
}): Promise<SendLink> {
  return new SendLink(await openChecked(opts.path), opts.size, opts.allowsAddress ?? (() => true));
}

// ─── Phone → computer ───────────────────────────────────────────────────────

export class ReceiveLink extends FileLink {
  readonly method = "PUT";
  /** Set only once the complete file is in the inbox under its final name. */
  received?: ReceivedFile;
  readonly landed: Promise<void>;
  private markLanded!: () => void;
  private running?: Promise<Response>;
  private readonly stop = new AbortController();

  constructor(
    private readonly name: string,
    size: number,
    allowsAddress: (address: string | undefined) => boolean,
  ) {
    super(size, allowsAddress);
    this.landed = new Promise((resolve) => (this.markLanded = resolve));
  }

  transfer(req: Request): Promise<Response> {
    this.running = this.receive(req).finally(() => {
      this.busy = false;
    });
    return this.running;
  }

  private async receive(req: Request): Promise<Response> {
    const declared = req.headers.get("content-length");
    if (!req.body || declared === "0") {
      this.problem = "empty_upload";
      return refuse(400, "empty_upload");
    }
    if (declared !== null && Number(declared) !== this.size) {
      this.problem = "size_mismatch";
      return refuse(409, "size_mismatch");
    }
    this.problem = undefined;
    this.started = true;

    let folder: string;
    try {
      folder = await newTransferFolder();
    } catch (err) {
      log(`could not use the file inbox: ${err instanceof Error ? err.message : err}`);
      this.problem = "inbox_unavailable";
      return refuse(500, "inbox_unavailable");
    }
    const signal = AbortSignal.any([req.signal, this.stop.signal]);
    const partial = join(folder, kPartialName);
    let file: FileHandle | undefined;
    try {
      file = await open(partial, "wx", 0o600);
      const sha256 = await writeBody(req.body, file, this.size, signal);
      await file.close();
      file = undefined;
      if ((await stat(partial)).size !== this.size) throw new Error("the saved size is wrong");
      signal.throwIfAborted();
      const path = join(folder, this.name);
      await rename(partial, path);
      this.received = { path, size: this.size, sha256 };
      this.markLanded();
      this.end();
      return Response.json({ ok: true, size_bytes: this.size });
    } catch (err) {
      await file?.close().catch(() => {});
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      log(`upload stopped, nothing kept: ${err instanceof Error ? err.message : err}`);
      return refuse(400, "incomplete_upload");
    }
  }

  /** Also stops a running upload. Once this resolves, `received` is final. */
  override async close(): Promise<void> {
    await super.close();
    this.stop.abort();
    await this.running?.catch(() => {});
  }
}

export function openReceiveLink(opts: {
  name: string;
  size: number;
  allowsAddress?: (address: string | undefined) => boolean;
}): ReceiveLink {
  return new ReceiveLink(
    cleanReceivedFileName(opts.name),
    opts.size,
    opts.allowsAddress ?? (() => true),
  );
}

async function writeBody(
  body: ReadableStream<Uint8Array>,
  file: FileHandle,
  size: number,
  signal: AbortSignal,
): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  const reader = body.getReader();
  const stopped = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error("the connection or the call ended"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  stopped.catch(() => {});
  let total = 0;
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), stopped]);
      if (done) break;
      if (total + value.byteLength > size) throw new Error("more data than announced");
      for (let at = 0; at < value.byteLength; ) {
        at += (await file.write(value, at, value.byteLength - at)).bytesWritten;
      }
      total += value.byteLength;
      hash.update(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  if (total !== size) throw new Error(`got ${total} of ${size} bytes`);
  return hash.digest("hex");
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

export function fileInboxDir(): string {
  return join(getChannelHome(), "inbox");
}

/** Make a name from the phone safe as a single file name on this computer. */
export function cleanReceivedFileName(raw: string): string {
  const base = sanitizeAttachmentFileName(raw, "file")
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/[. ]+$/, "");
  const ext = extname(base).slice(0, 20);
  let stem = base.slice(0, base.length - extname(base).length);
  while (Buffer.byteLength(stem + ext) > 200) stem = Array.from(stem).slice(0, -1).join("");
  return stem + ext || "file";
}

/** A new folder per file, so nothing can replace an existing one. */
async function newTransferFolder(prefix = kTransferFolderPrefix): Promise<string> {
  const inbox = fileInboxDir();
  assertTestStatePath(inbox);
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  if (!(await lstat(inbox)).isDirectory()) {
    throw new Error("the inbox is a link or a file, not a folder");
  }
  await chmod(inbox, 0o700);
  return mkdtemp(join(inbox, prefix));
}

/**
 * Save a screenshot that is already here. The file is there under its name only
 * once it is whole. Call `tidyFileInbox` afterwards to keep to `pictureLimits`.
 */
export async function savePicture(name: string, bytes: Uint8Array): Promise<string> {
  const folder = await newTransferFolder(kPictureFolderPrefix);
  try {
    const partial = join(folder, kPartialName);
    await writeFile(partial, bytes, { flag: "wx", mode: 0o600 });
    const path = join(folder, cleanReceivedFileName(name));
    await rename(partial, path);
    return path;
  } catch (err) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Remove finished transfers after `kInboxKeepDays` and partial ones left by a
 * crash after an hour. Several channels share the inbox, so age is the only
 * safe sign that a folder is no longer in use. Of the finished screenshots,
 * keep the newest that fit in `pictureLimits`.
 */
export async function tidyFileInbox(now = Date.now()): Promise<void> {
  const inbox = fileInboxDir();
  assertTestStatePath(inbox);
  const info = await lstat(inbox).catch(() => null);
  if (!info?.isDirectory()) return;
  const pictures: Array<{ folder: string; savedAt: number; bytes: number }> = [];
  for (const entry of await readdir(inbox, { withFileTypes: true })) {
    const isPicture = entry.name.startsWith(kPictureFolderPrefix);
    if (!entry.isDirectory() || !(isPicture || entry.name.startsWith(kTransferFolderPrefix))) continue;
    const folder = join(inbox, entry.name);
    try {
      const savedAt = (await stat(folder)).mtimeMs;
      const names = await readdir(folder);
      const partial = names.every((name) => name === kPartialName);
      if (now - savedAt > (partial ? kPartialKeepMs : kInboxKeepDays * 24 * 60 * 60_000)) {
        await rm(folder, { recursive: true, force: true });
      } else if (isPicture && !partial) {
        const sizes = await Promise.all(names.map(async (name) => (await lstat(join(folder, name))).size));
        pictures.push({ folder, savedAt, bytes: sizes.reduce((a, b) => a + b, 0) });
      }
    } catch {
      // Another channel may have removed it first.
    }
  }
  pictures.sort((a, b) => b.savedAt - a.savedAt);
  let total = 0;
  const firstToGo = pictures.findIndex(
    ({ bytes }, i) => i >= pictureLimits.count || (total += bytes) > pictureLimits.bytes,
  );
  if (firstToGo < 0) return;
  for (const { folder } of pictures.slice(firstToGo)) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

function log(message: string): void {
  process.stderr.write(`[hitl-channel] file transfer: ${message}\n`);
}
