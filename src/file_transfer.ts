/**
 * Moving real files (video, audio, anything) between this computer and the
 * phone. Files travel over a one-time link (`file_links.ts`) that the app
 * fetches from or sends to with two tools it already has: `download_file` and
 * `http_request` with `body_file`. The app needs no change, and it still asks
 * the user before either tool runs.
 */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, posix, relative, sep } from "node:path";
import { appendAudit, sha256Hex, stableStringify, type AuditEvent } from "./audit.js";
import { getChannelHome } from "./channel_home.js";
import {
  fileInboxDir,
  kInboxKeepDays,
  kMaxTransferBytes,
  openReceiveLink,
  openSendLink,
  tidyFileInbox,
  type FileLinkProblem,
} from "./file_links.js";
import { clients, correlator, getMostRecentlyActiveClient, unicastCorrelatedFrame } from "./http_bridge.js";
import { getIdentity, isDisallowedPeerHostname } from "./identity.js";
import { explainSilence, phoneFacts } from "./phone_status.js";
import type { HitlWebSocket, ToolCallResultFrame } from "./types.js";

/** Changed only by tests. */
export const transferLimits = {
  /**
   * One transfer, grace included: 10 minutes for the file and nearly one for the
   * user's tap. Today's app ends its side after 5 minutes; a later one will use
   * all of it.
   */
  callMs: 660_000,
  listMs: 30_000,
  /**
   * How much longer than the phone this side waits, so the phone's own answer
   * arrives first. Also how long to wait for that answer once a file is here.
   */
  replyGraceMs: 3_000,
};
/** Asked of the app for one upload. An app with a lower maximum (2 minutes today) uses that. */
const kUploadTimeoutMs = 600_000;
const kMaxMb = kMaxTransferBytes / (1024 * 1024);

export const PUSH_FILE_TOOL = {
  name: "push_file",
  description:
    "Send a file from this computer to the phone's app storage: text, audio, video, images or any other file, " +
    `up to ${kMaxMb} MB. The user approves it on the phone. ` +
    "Text files up to 5 MB replace an existing file at `dest`. For every other file, an existing one is kept unless `overwrite` is true. " +
    "Files under skills/ must be text, up to 5 MB. Folders and files that hold keys or secrets are refused.",
  inputSchema: {
    type: "object",
    properties: {
      local_path: {
        type: "string",
        description: "Absolute or relative path to the local file on the console.",
      },
      dest: {
        type: "string",
        description:
          "Rooted relative path on the phone's storage (e.g. 'music/track.mp3', 'documents/notes.txt', 'skills/my-skill/scripts/board.html'). " +
          "Must be relative/rooted (no arbitrary absolute paths).",
      },
      media_type: {
        type: "string",
        description: "Not used: the file is sent as it is. Kept for older callers.",
      },
      overwrite: {
        type: "boolean",
        description:
          "Replace the file on the phone if it already exists (default: false). Text files up to 5 MB always replace it.",
      },
      device: {
        type: "string",
        description: "Optional device token hash or device ID to target a specific connected phone.",
      },
    },
    required: ["local_path", "dest"],
  },
};

export const PULL_FILE_TOOL = {
  name: "pull_file",
  description:
    `Bring a file from the phone's app storage to this computer, such as a rendered video, up to ${kMaxMb} MB. ` +
    "Returns the local `path` only once the whole file has arrived. " +
    `It lands in a private inbox and is deleted after ${kInboxKeepDays} days, so copy what you want to keep. ` +
    "The user approves on the phone with one or two cards; if they ask, the right choices are 'Approve' and 'Allow once'. " +
    "For now, do not rely on or suggest 'Always approve' or 'Always for this host' for pulls, because they open far more than this file: " +
    "this computer could make any web request from the phone and send any stored file anywhere, and every agent on the phone could reach any port on this computer, without asking.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path of the file in the phone's app storage (e.g. 'image_studio/clip.mp4'). An agent-file:/// link works too. Use call_phone_tool('list_files') to look around.",
      },
      device: {
        type: "string",
        description: "Optional device token hash or device ID to target a specific connected phone.",
      },
    },
    required: ["path"],
  },
};

export interface FileToolContext {
  targetDevice?: string;
  auditFields: Pick<AuditEvent, "acp_session_id">;
  /** Fires when the caller gives up on the tool call. */
  signal?: AbortSignal;
}

function succeed(result: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...result }, null, 2) }] };
}

function fail(error: string, message: string, extra: Record<string, unknown> = {}) {
  return {
    isError: true,
    content: [
      { type: "text" as const, text: JSON.stringify({ success: false, error, message, ...extra }, null, 2) },
    ],
  };
}

// ─── Keys and secrets ───────────────────────────────────────────────────────

const kSecretFolders = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".gcloud", ".password-store", ".hitl", ".mozilla",
  ".config/gcloud", ".config/gh", ".config/op", ".config/google-chrome", ".config/chromium",
  ".local/share/keyrings",
  "library/keychains", "library/cookies",
  "library/application support/google/chrome", "library/application support/firefox",
  "appdata/roaming/microsoft/credentials", "appdata/roaming/microsoft/protect",
];
const kSecretFiles = [
  ".docker/config.json", ".codex/auth.json", ".gemini/oauth_creds.json", ".claude/.credentials.json",
  ".cargo/credentials", ".cargo/credentials.toml", ".android/adbkey",
];
const kSecretNames =
  /^(\.env(\..+)?|.+\.env|\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|p8|p12|pfx|jks|keystore|kdbx))$/;
const kTemplateNames = /^\.env\.(example|sample|template|dist)$/;

/** Whether a path is in a folder, or has a name, that usually holds keys or secrets. */
export function isSecretPath(path: string): boolean {
  const lower = path.replace(/\\/g, "/").toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  return (
    kSecretFolders.some((folder) => lower.includes(`/${folder}/`)) ||
    kSecretFiles.some((file) => lower.endsWith(`/${file}`)) ||
    (kSecretNames.test(name) && !kTemplateNames.test(name))
  );
}

function pathInside(folder: string, path: string): string | null {
  try {
    const inner = relative(realpathSync(folder), path);
    return inner === "" || inner === ".." || inner.startsWith(`..${sep}`) || isAbsolute(inner) ? null : inner;
  } catch {
    return null; // The folder does not exist.
  }
}

/**
 * Whether `push_file` may send this file. `path` must have its links resolved.
 * This channel's own state holds keys, but files pulled from the phone may go back.
 */
export function mayLeaveThisComputer(path: string): boolean {
  // An inbox that is itself a link could point at a folder of keys.
  const pulled = lstatSync(fileInboxDir(), { throwIfNoEntry: false })?.isDirectory() && pathInside(fileInboxDir(), path);
  if (pulled) return !isSecretPath(`/${pulled}`);
  return pathInside(getChannelHome(), path) === null && !isSecretPath(path);
}

// ─── Talking to the phone ───────────────────────────────────────────────────

interface PhoneOutcome {
  result?: ToolCallResultFrame;
  /** Set when there is no result. */
  failure?: "not_delivered" | "no_answer" | "cancelled";
  minutes: number;
  /** The connection the call went out on, if it did. */
  phone?: HitlWebSocket;
}

async function callPhone(
  name: string,
  args: Record<string, unknown>,
  /** For this side. The phone is told to finish `replyGraceMs` earlier. */
  timeoutMs: number,
  device: string | undefined,
  context: FileToolContext,
  /** Resolves when the answer no longer matters. */
  enough?: Promise<unknown>,
): Promise<PhoneOutcome> {
  if (context.signal?.aborted) return { failure: "cancelled", minutes: 0 };
  const { instanceId } = await getIdentity();
  if (context.signal?.aborted) return { failure: "cancelled", minutes: 0 };
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const sent = unicastCorrelatedFrame<ToolCallResultFrame>(
    {
      type: "tool_call_request",
      request_id: requestId,
      name,
      arguments: args,
      timeout_seconds: Math.max(1, Math.round((timeoutMs - transferLimits.replyGraceMs) / 1000)),
      cc_instance_id: instanceId,
    },
    requestId,
    timeoutMs,
    device,
  );
  if (!sent.delivered) return { failure: "not_delivered", minutes: 0 };

  const audit = (event: Partial<AuditEvent>) =>
    appendAudit({
      ts: new Date().toISOString(),
      instance_id: instanceId,
      direction: "cc_calls_phone",
      kind: "tool_call",
      tool_name: name,
      approval: null,
      prompt_hash: sha256Hex(stableStringify(args)),
      duration_ms: null,
      attachment_count: 0,
      attachment_bytes: 0,
      device_id: sent.targetDevice ?? null,
      ...context.auditFields,
      ...event,
    }).catch((err) =>
      process.stderr.write(`[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`),
    );
  void audit({ ts: new Date(startedAt).toISOString() });

  const cancel = () => correlator.reject(requestId, new Error("cancelled"));
  context.signal?.addEventListener("abort", cancel, { once: true });
  void enough?.then(() => correlator.reject(requestId, new Error("not needed")));
  const minutes = () => Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
  let outcome: PhoneOutcome;
  let approval: AuditEvent["approval"] = null;
  try {
    outcome = { result: await sent.waiter, minutes: minutes(), phone: sent.phone };
    approval = outcome.result?.approval ?? null;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("timeout")) approval = "timeout";
    outcome = { failure: context.signal?.aborted ? "cancelled" : "no_answer", minutes: minutes(), phone: sent.phone };
  } finally {
    context.signal?.removeEventListener("abort", cancel);
  }
  void audit({
    direction: "phone_returns_to_cc",
    kind: "tool_result",
    approval,
    duration_ms: Date.now() - startedAt,
  });
  return outcome;
}

interface PhoneRoute {
  device?: string;
  baseUrl: string;
  allowsAddress: (address: string | undefined) => boolean;
}

/**
 * The address to put in a link: the one the phone itself connected to, since
 * that is known to work. A loopback connection (USB forwarding) says nothing
 * about the network, so it falls back to the address this computer advertises.
 */
function routeTo(ws: HitlWebSocket): PhoneRoute | null {
  const device = ws.data?.tokenHash;
  try {
    const own = new URL(`http://${ws.data?.connectedVia ?? ""}`);
    if (!isDisallowedPeerHostname(own.hostname)) {
      const address = ws.data?.remoteAddress;
      return {
        device,
        baseUrl: own.origin,
        // Also the phone's newer sockets, in case it reconnected meanwhile.
        allowsAddress: (from) =>
          address === undefined ||
          from === address ||
          (device !== undefined &&
            [...clients].some((c) => c.data?.tokenHash === device && c.data?.remoteAddress === from)),
      };
    }
  } catch {
    // No usable Host header.
  }
  const advertised = ws.data?.advertisedUrl?.();
  return advertised
    ? { device, baseUrl: advertised.replace(/\/+$/, ""), allowsAddress: () => true }
    : null;
}

function findRoute(targetDevice: string | undefined): PhoneRoute | ReturnType<typeof fail> {
  const ws = getMostRecentlyActiveClient(targetDevice);
  if (!ws) {
    return fail(
      "phone_unreachable",
      targetDevice ? `The phone '${targetDevice}' is not connected.` : "No phone is connected.",
    );
  }
  return (
    routeTo(ws) ??
    fail(
      "no_reachable_address",
      "This computer has no network address the phone can use. Connect both to the same Wi-Fi or to Tailscale, or set HITL_CHANNEL_PEER_URL, then try again.",
    )
  );
}

// ─── Plain errors ───────────────────────────────────────────────────────────

interface FailedTransfer {
  outcome: PhoneOutcome;
  link: { urlPath: string; started: boolean; problem?: FileLinkProblem };
  baseUrl: string;
  direction: "push" | "pull";
}

function explainFailure({ outcome, link, baseUrl, direction }: FailedTransfer) {
  const { result, failure } = outcome;
  const pull = direction === "pull";
  const silence = failure === "no_answer" && outcome.phone ? ` ${explainSilence(outcome.phone)}` : "";
  const nothingKept = pull ? "Nothing was kept. " : "";
  const code = String(result?.error ?? "");
  const detail = [code, typeof result?.output === "string" ? result.output : ""]
    .filter(Boolean)
    .join(": ")
    .replaceAll(link.urlPath, "/files/[link]")
    .slice(0, 300);
  const because = (error: string, message: string) =>
    fail(error, message, {
      approval: result?.approval ?? null,
      ...(detail ? { phone_error: detail } : {}),
      ...(outcome.phone ? { phone: phoneFacts(outcome.phone) } : {}),
    });

  if (failure === "cancelled") return because("cancelled", "The call was cancelled, so its link no longer works.");
  if (failure === "not_delivered") return because("phone_unreachable", "The phone disconnected before it could be asked.");
  if (code === "approval_denied" || result?.approval === "user_denied") {
    return because("approval_denied", "The user declined this on the phone.");
  }
  if (link.problem === "other_address") {
    return because(
      "other_address",
      "The transfer came from a different network address than the phone's connection, so it was refused. Try again once the phone has settled on one network.",
    );
  }
  if (link.problem === "inbox_unavailable") {
    return because("inbox_unavailable", `This computer could not write to its file inbox (${fileInboxDir()}). Check that it is a normal folder and the disk is not full.`);
  }
  if (link.problem === "size_mismatch") {
    return because("file_changed", "The file changed while it was being sent. Wait until it is finished, then try again.");
  }
  if (link.problem === "empty_upload" || code === "ssrf_blocked" || code === "unknown_tool") {
    return because("app_too_old", "The HITL app on this phone is too old to do this. Update the HITL app, then try again.");
  }
  switch (code) {
    case "private_network_approval_required":
      return because("app_in_background", "The phone could not ask for permission to reach this computer. Open the HITL app on the phone, then try again.");
    case "timeout_in_approval_queue":
      return because("phone_busy", "The phone was still busy with an earlier approval. Finish that one, then try again.");
    case "file_exists":
      return because("file_exists", "The phone already has a file there, and it was kept. Pass overwrite: true to replace it, or choose another dest.");
    case "file_too_large":
      return because("file_too_large", `The app accepts files up to ${kMaxMb} MB.`);
    case "file_not_found":
      return because("file_not_found", "The phone no longer has this file.");
    case "cancelled":
      return because("cancelled", "The user stopped it on the phone.");
    case "timeout":
      if (link.started) {
        return because("too_slow", `The connection is too slow: the app stopped waiting for the upload. ${nothingKept}Try a faster connection or a smaller file.`);
      }
  }
  if (failure === "no_answer" || code === "execution_timeout") {
    const wait = `${outcome.minutes} minute${outcome.minutes === 1 ? "" : "s"}`;
    if (!link.started) {
      return because("no_answer", `The transfer did not start within ${wait}.${silence ? "" : " The user may not have approved it yet. Ask before trying again."}${silence}`);
    }
    return because(
      "transfer_cut_off",
      pull
        ? `Time ran out after ${wait} with only part of the file here. ${nothingKept}Try again on a faster connection.${silence}`
        : `The phone did not confirm within ${wait}. It may still have saved the file: check with call_phone_tool('list_files') before sending it again.${silence}`,
    );
  }
  if (/FileSystemException|storage_dir_error|invalid_path/.test(code)) {
    return because("phone_storage_error", "The phone could not read or save the file. See phone_error.");
  }
  if (result?.success) {
    return because("transfer_incomplete", `The phone reported success, but the whole file did not arrive. ${nothingKept}Try again.`);
  }
  if (link.started) {
    return because("transfer_cut_off", `The transfer was cut off part-way. ${nothingKept}Try again.`);
  }
  return because(
    "computer_unreachable",
    `The phone could not reach this computer at ${baseUrl}. Both need to be on the same Wi-Fi or on Tailscale.`,
  );
}

// ─── The two transfers ──────────────────────────────────────────────────────

/** Send a checked file of `size` bytes with the app's `download_file`. */
export async function pushByLink(
  file: { path: string; size: number; dest: string; overwrite: boolean },
  context: FileToolContext,
) {
  const route = findRoute(context.targetDevice);
  if ("content" in route) return route;
  const link = await openSendLink({ path: file.path, size: file.size, allowsAddress: route.allowsAddress });
  try {
    const outcome = await callPhone(
      "download_file",
      { url: route.baseUrl + link.urlPath, filename: file.dest, overwrite: file.overwrite },
      transferLimits.callMs,
      route.device ?? context.targetDevice,
      context,
    );
    const saved = (outcome.result?.data as { size_bytes?: unknown } | undefined)?.size_bytes;
    if (outcome.result?.success && saved === file.size) {
      return succeed({ dest: file.dest, size_bytes: file.size, approval: outcome.result.approval ?? null });
    }
    if (outcome.result?.success) {
      return fail(
        "size_mismatch",
        `The phone saved ${saved ?? "an unknown number of"} bytes instead of ${file.size}. The copy at ${file.dest} is not complete: send it again with overwrite: true.`,
        { approval: outcome.result.approval ?? null },
      );
    }
    return explainFailure({ outcome, link, baseUrl: route.baseUrl, direction: "push" });
  } finally {
    await link.close();
  }
}

function readPhonePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let path = raw.trim();
  const link = /^agent-file:\/{2,3}/i.exec(path);
  if (link) {
    path = path.slice(link[0].length);
    try {
      path = decodeURIComponent(path);
    } catch {
      // Not percent-encoded.
    }
  }
  path = path.replace(/\\/g, "/");
  if (!path || path.endsWith("/") || path.includes("\0") || path.split("/").includes("..")) return null;
  return posix.normalize(path);
}

/** Whether a phone path is under `skills/`, however it is written. */
export function isSkillsPath(path: string): boolean {
  return /^\/*skills\//i.test(posix.normalize(path.replace(/\\/g, "/")));
}

/** Bring one file back with the app's `http_request` and `body_file`. */
export async function pullFile(rawPath: unknown, context: FileToolContext) {
  const path = readPhonePath(rawPath);
  if (!path) {
    return fail("invalid_path", "pull_file needs `path`: one file in the phone's app storage, such as 'image_studio/clip.mp4', without '..'.");
  }
  if (/^\/*linked:/i.test(path) || isSkillsPath(path)) {
    return fail("invalid_path", "pull_file reads the phone's own app storage only, not linked folders or skills. Use call_phone_tool('read_file') for those.");
  }
  const route = findRoute(context.targetDevice);
  if ("content" in route) return route;
  const device = route.device ?? context.targetDevice;

  // `list_files` shows no card, so a file that cannot be sent never bothers the user.
  const listed = await callPhone("list_files", { path: posix.dirname(path) === "." ? "/" : posix.dirname(path) }, transferLimits.listMs, device, context);
  if (listed.failure === "cancelled") return fail("cancelled", "The call was cancelled.");
  if (!listed.result) {
    return fail(
      "phone_unreachable",
      listed.phone ? explainSilence(listed.phone) : "The phone did not answer. Check that it is connected and the HITL app is open.",
      listed.phone ? { phone: phoneFacts(listed.phone) } : {},
    );
  }
  const { files, path: folder } = (listed.result.data ?? {}) as { files?: unknown; path?: unknown };
  if (!listed.result.success || !Array.isArray(files)) {
    return fail("phone_storage_error", "The phone could not list that folder.", { phone_error: String(listed.result.error ?? "").slice(0, 300) });
  }
  const wanted = posix.basename(path).normalize("NFC");
  const entry = files.find((f) => typeof f?.name === "string" && f.name.normalize("NFC") === wanted) as
    | { name: string; type?: unknown; size_bytes?: unknown }
    | undefined;
  if (!entry) return fail("file_not_found", `The phone has no file at '${path}'.`);
  if (entry.type !== "file") return fail("not_a_file", `'${path}' is a folder. pull_file brings one file at a time.`);
  const size = entry.size_bytes;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    return fail("phone_storage_error", "The phone did not say how big the file is.");
  }
  if (size === 0) return fail("file_empty", `'${path}' is empty. If it is still being made, wait until it is finished.`);
  if (size > kMaxTransferBytes) {
    return fail("file_too_large", `'${path}' is ${(size / (1024 * 1024)).toFixed(1)} MB. pull_file brings back files up to ${kMaxMb} MB.`);
  }

  await tidyFileInbox().catch(() => {});
  // The phone's own form of the folder, which `http_request` accepts as it is.
  const phoneFolder = typeof folder === "string" ? folder.replace(/^\/+|\/+$/g, "") : posix.dirname(path).replace(/^[./]+/, "");
  const link = openReceiveLink({ name: entry.name, size, allowsAddress: route.allowsAddress });
  let outcome: PhoneOutcome;
  try {
    outcome = await callPhone(
      "http_request",
      {
        method: "PUT",
        url: route.baseUrl + link.urlPath,
        body_file: phoneFolder ? `${phoneFolder}/${entry.name}` : entry.name,
        timeout_ms: kUploadTimeoutMs,
      },
      transferLimits.callMs,
      device,
      context,
      // The file being here is what counts; the phone's reply may be lost.
      link.landed.then(() => Bun.sleep(transferLimits.replyGraceMs)),
    );
  } finally {
    await link.close();
  }
  if (link.received) {
    return succeed({
      path: link.received.path,
      size_bytes: link.received.size,
      sha256: link.received.sha256,
      approval: outcome.result?.approval ?? null,
      note: `Deleted after ${kInboxKeepDays} days. Copy it elsewhere to keep it.`,
    });
  }
  return explainFailure({ outcome, link, baseUrl: route.baseUrl, direction: "pull" });
}
