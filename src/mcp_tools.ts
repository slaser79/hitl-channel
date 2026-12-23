import { readFile, stat, realpath } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { realpathSync } from "node:fs";
import { basename, delimiter, extname, resolve as resolvePath, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  broadcastReply,
  deliverChoicesFrame,
  unicastFrame,
  unicastCorrelatedFrame,
  getMostRecentlyActiveClient,
  correlator,
  clients,
} from "./http_bridge.js";
import { getIdentity } from "./identity.js";
import {
  appendAudit,
  sha256Hex,
  stableStringify,
  summariseAttachments,
} from "./audit.js";
import { fileInboxDir, kInboxKeepDays, kMaxTransferBytes, openChecked, pictureLimits, savePicture, tidyFileInbox } from "./file_links.js";
import {
  isSecretPath,
  isSkillsPath,
  mayLeaveThisComputer,
  PULL_FILE_TOOL,
  pullFile,
  PUSH_FILE_TOOL,
  pushByLink,
  transferLimits,
} from "./file_transfer.js";
import { explainNoAnswer, explainSilence, kMaxPhoneSeconds, phoneFacts, refusalFields } from "./phone_status.js";
import type {
  HitlAttachment,
  ListToolsResultFrame,
  ToolCallOrigin,
  ToolCallResultFrame,
  WorkerSessionContext,
} from "./types.js";
import {
  PRESENT_QUESTIONS_TOOL_DEFINITION,
  presentQuestionsToHitl,
  validateQuestionsArgs,
} from "./questions_batch.js";
import {
  P2pHttpError,
  P2pStoreUnavailableError,
  type P2pThreadOwner,
} from "./p2p_thread_owner.js";

const OFFLINE_CHANNEL_TOOL_NAMES = new Set([
  "post_channel_message",
  "get_team_channel",
  "stop_channel_thread",
  "list_team_channels",
]);

const CHANNEL_ADMIN_TOOL_NAMES = new Set([
  "create_team_channel",
  "update_team_channel",
  "delete_team_channel",
]);

const OFFLINE_P2P_CHANNEL_TOOLS = [
  {
    name: "post_channel_message",
    description:
      "Post a message or handoff directly to a P2P-enabled Team Channel Thread Owner (works offline over LAN/Tailscale).",
    tier: "free",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Target P2P Team Channel ID." },
        content: { type: "string", description: "Message content (may include @mentions)." },
        thread_id: { type: "string", description: "Optional thread ID to reply within." },
        thread_title: { type: "string", description: "Optional thread title for new threads." },
      },
      required: ["channel_id", "content"],
    },
  },
  {
    name: "get_team_channel",
    description:
      "Fetch live Team Channel configuration, active thread runs, thread_seq cursors, and pending approval count from the P2P Thread Owner.",
    tier: "free",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Target P2P Team Channel ID." },
      },
      required: ["channel_id"],
    },
  },
  {
    name: "stop_channel_thread",
    description:
      "Stop an active thread (or all threads in a P2P Team Channel) atomically on the Thread Owner, bumping stop_generation.",
    tier: "free",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Target P2P Team Channel ID." },
        thread_id: { type: "string", description: "Optional thread ID (omitting stops all threads)." },
        reason: { type: "string", description: "Optional stop reason." },
      },
      required: ["channel_id"],
    },
  },
  {
    name: "list_team_channels",
    description:
      "List locally cached P2P Team Channel manifests available for offline collaboration.",
    tier: "free",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
] as const;

function failPhoneOffline(
  error: "phone_offline_for_device_tool" | "phone_offline_for_channel_admin",
  tool: string,
  message: string,
) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: false,
            error,
            retryable: true,
            tool,
            message,
          },
          null,
          2,
        ),
      },
    ],
  };
}

function failP2pChannelTool(tool: string, err: unknown) {
  const errorCode =
    err instanceof P2pStoreUnavailableError
      ? "p2p_store_unavailable"
      : err instanceof P2pHttpError
        ? err.code
        : "p2p_channel_tool_failed";
  const retryable =
    err instanceof P2pStoreUnavailableError ||
    (err instanceof P2pHttpError && (err.status === 503 || err.status === 429 || err.status >= 500));
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: false,
            error: errorCode,
            retryable,
            tool,
            message: err instanceof Error ? err.message : String(err),
          },
          null,
          2,
        ),
      },
    ],
  };
}

export type HitlToolsMode = "channel" | "daemon";

export interface RegisterHitlToolsOptions {
  mode: HitlToolsMode;
  requestAcpSessionId?: string | null;
  getFallbackAcpSessionId?: () => string | null;
  getFallbackTurnId?: () => string | null;
  getSessionDeviceId?: (acpSessionId?: string | null) => string | undefined;
  getWorkerContext?: (acpSessionId: string) => WorkerSessionContext | null;
  onWorkerReply?: (
    acpSessionId: string,
    text: string,
    attachments?: HitlAttachment[],
  ) => boolean;
  onWorkerChoices?: (
    acpSessionId: string,
    prompt: string,
    choices: string[],
    multiSelect: boolean,
  ) => { handled: boolean; frameId?: string };
  onWorkerQuestions?: (
    acpSessionId: string,
    args: Record<string, unknown>,
  ) => { handled: boolean; requestId?: string; error?: string };
  onChoicesPresented?: (choiceId: string, acpSessionId?: string | null) => void;
  onReplySent?: (acpSessionId?: string | null) => void;
  getP2pOwner?: () => P2pThreadOwner | null;
}

export type HitlToolsOptions = RegisterHitlToolsOptions;

function resolveUnicastTargetDevice(
  explicitDevice: unknown,
  acpSessionId: string | null | undefined,
  options: RegisterHitlToolsOptions,
): string | undefined {
  const explicit =
    typeof explicitDevice === "string" && explicitDevice.trim().length > 0
      ? explicitDevice.trim()
      : undefined;
  if (explicit) return explicit;
  if (options.mode === "daemon") {
    const sessionDeviceId = options.getSessionDeviceId?.(acpSessionId);
    if (sessionDeviceId && getMostRecentlyActiveClient(sessionDeviceId)) {
      return sessionDeviceId;
    }
  }
  return undefined;
}

function resolveDaemonAcpSessionId(
  rawConvId: unknown,
  options: RegisterHitlToolsOptions,
): string | null {
  if (typeof rawConvId === "string" && rawConvId.length > 0) {
    return rawConvId;
  }
  if (
    typeof options.requestAcpSessionId === "string" &&
    options.requestAcpSessionId.length > 0
  ) {
    return options.requestAcpSessionId;
  }
  const fallback = options.getFallbackAcpSessionId?.();
  if (typeof fallback === "string" && fallback.length > 0) {
    return fallback;
  }
  return null;
}

const kSeePhones = "list_devices shows which phones are connected.";

interface Picture {
  type: "image";
  data: string;
  mimeType: string;
}

function picturesIn(attachments: unknown): Picture[] {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((a) => a?.type === "image" && typeof a.data === "string" && typeof a.media_type === "string")
    .map((a) => ({ type: "image", data: a.data, mimeType: a.media_type }));
}

const kScreenshotTool = "capture_app_screen";

/**
 * Save a screenshot of the app as a file too. Only that tool's picture: others,
 * such as a web page, a photo or a stored file, stay in the reply alone. The
 * reply goes out even if saving fails.
 */
async function saveScreenshot(tool: string, pictures: Picture[]): Promise<Record<string, unknown>> {
  if (tool !== kScreenshotTool || pictures.length === 0) return {};
  const saved: Array<{ path: string; media_type: string; size_bytes: number }> = [];
  try {
    // The app sends one. More than the inbox keeps would push each other out.
    for (const { data, mimeType } of pictures.slice(0, pictureLimits.count)) {
      const bytes = Buffer.from(data, "base64");
      const kind = /^image\/([a-z0-9]+)/i.exec(mimeType)?.[1]?.toLowerCase() ?? "img";
      const path = await savePicture(`${tool}.${kind === "jpeg" ? "jpg" : kind}`, bytes);
      saved.push({ path, media_type: mimeType, size_bytes: bytes.length });
    }
    return {
      saved_files: saved,
      saved_files_note:
        `Deleted after ${kInboxKeepDays} days, or sooner once there are more than ${pictureLimits.count} screenshots ` +
        `or ${pictureLimits.bytes / (1024 * 1024)} MB of them. Copy what you want to keep.`,
    };
  } catch (err) {
    process.stderr.write(
      `[hitl-channel] could not save a picture: ${err instanceof Error ? err.message : err}\n`,
    );
    return {
      saved_files: saved,
      saved_files_note:
        `Not every picture could be saved as a file in ${fileInboxDir()}. ` +
        "Check that it is a normal folder and the disk is not full. The pictures are still in this reply.",
    };
  } finally {
    await tidyFileInbox().catch(() => {});
  }
}

function generateRequestId(): string {
  return globalThis.crypto.randomUUID();
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  json: "application/json",
  csv: "text/csv",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

// Per-attachment file-read cap. Matches the spec's 5 MB per-attachment
// limit (SPEC-HITL-CC-001 AC#35) and bounds memory pressure if a caller
// supplies an absurdly large file path. Bigger files are rejected at
// stat time, before any base64 encoding.
export const kMaxFileReadBytes = 5 * 1024 * 1024;

// SPEC-HITL-APP-10841 Phase 2 — strict 1 MB UTF-8 ceiling on `publish_report`
// markdown payloads (checked BEFORE base64 encoding or queueing; fails closed).
export const kMaxReportMarkdownBytes = 1_048_576;

export interface ReportStatInput {
  label: string;
  value: string;
}

export interface ReportActionInput {
  label: string;
  reply_text?: string;
}

export function generateReportId(): string {
  const rand = globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `rpt_${Date.now()}_${rand}`;
}

export function escapeDslString(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/```/g, "``\\`");
}

export function resolveReportFilename(
  title: string,
  explicitFilename?: string,
): string {
  const raw =
    typeof explicitFilename === "string" && explicitFilename.trim().length > 0
      ? basename(explicitFilename.trim().replace(/\\/g, "/"))
      : "";
  if (raw.length > 0) {
    const cleaned = raw
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 80);
    if (cleaned.length > 0) {
      return cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`;
    }
  }
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${slug || "report"}.md`;
}

export function buildPublishReportPayload(params: {
  reportId: string;
  title: string;
  summary: string;
  stats?: ReportStatInput[];
  actions?: ReportActionInput[];
}): string {
  const safeTitle = escapeDslString(params.title);
  const safeSummary = escapeDslString(params.summary);
  const stats = params.stats ?? [];
  const actions = params.actions ?? [];

  const cardChildren = ["heading", "summary_text"];
  const statLines: string[] = [];
  for (let i = 0; i < stats.length; i++) {
    const id = `stat_${i}`;
    const stat = stats[i]!;
    cardChildren.push(id);
    statLines.push(
      `${id} = Embed(widget="widget-stat", data={label: "${escapeDslString(stat.label)}", value: "${escapeDslString(stat.value)}"})`,
    );
  }

  // Vertical layout: "Open report" stays the first (primary) row; follow-up
  // actions render as a `widget-choices` embed, i.e. the app's existing
  // choice-button list (full-width stacked options, same look as
  // present_choices / ```choices). A choice tap sends its label as the user's
  // reply, so the label IS the reply text (`reply_text` when provided).
  const actionChildren = ["open_report"];
  const actionLines: string[] = [
    `open_report = Button(label="Open report", variant="primary", onTap=openUrl("hitl-report://${params.reportId}"))`,
  ];
  if (actions.length > 0) {
    const choiceItems = actions.map((action, i) => {
      const replyText = action.reply_text ?? action.label;
      return `{id: "action_${i}", label: "${escapeDslString(replyText)}"}`;
    });
    actionChildren.push("picks");
    actionLines.push(`picks = Embed(widget="widget-choices", data={choices: [${choiceItems.join(", ")}]})`);
  }

  const uiLines = [
    `@title "${safeTitle}"`,
    "root = Column(children=[card, divider, actions])",
    `card = Card(children=[${cardChildren.join(", ")}])`,
    `heading = Text(text="${safeTitle}", variant="h3")`,
    `summary_text = Text(text="${safeSummary}", variant="body")`,
    ...statLines,
    "divider = Divider()",
    `actions = Column(children=[${actionChildren.join(", ")}])`,
    ...actionLines,
  ];

  // Neutralize any triple-backtick fences in the leading plain-text summary so
  // an unclosed or competing fenced block cannot swallow the ```ui report card.
  const safeLeadIn = params.summary.replace(/```/g, "\\`\\`\\`");
  return `${safeLeadIn}\n\n\`\`\`ui\n${uiLines.join("\n")}\n\`\`\``;
}

// Allowlist of directory prefixes a `path` attachment may resolve under.
// Defaults to the user's home directory + tmpdir; an operator can widen
// or narrow via HITL_CHANNEL_ATTACHMENT_ROOTS (path.delimiter-separated
// absolute paths: `:` on POSIX, `;` on Windows). The check uses `path.resolve`
// to normalise away `..` segments before the prefix match so a caller can't
// escape via `~/../etc/passwd`.
export function attachmentRoots(): string[] {
  const env = process.env.HITL_CHANNEL_ATTACHMENT_ROOTS;
  let rawRoots: string[];
  if (env && env.trim().length > 0) {
    rawRoots = env
      .split(delimiter)
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .map((p) => resolvePath(p));
  } else {
    rawRoots = [resolvePath(homedir()), resolvePath(tmpdir()), resolvePath("/tmp")];
  }

  const roots: string[] = [];
  for (const r of rawRoots) {
    roots.push(r);
    try {
      const resolved = realpathSync(r);
      if (resolved !== r) {
        roots.push(resolved);
      }
    } catch {
      // ignore
    }
  }
  return roots;
}

export function isPathAllowed(absolute: string, roots: string[]): boolean {
  const isWin = process.platform === "win32";
  const normAbs = isWin ? absolute.toLowerCase() : absolute;
  for (const root of roots) {
    const normRoot = isWin ? root.toLowerCase() : root;
    if (normAbs === normRoot) return true;
    // Append a separator to the root so /home/foo doesn't match /home/foobar.
    const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
    if (normAbs.startsWith(prefix)) return true;
  }
  return false;
}

export async function resolveAttachments(raw: unknown): Promise<{
  attachments: HitlAttachment[];
  warnings: string[];
}> {
  if (!Array.isArray(raw)) return { attachments: [], warnings: [] };
  const roots = attachmentRoots();
  const out: HitlAttachment[] = [];
  const warnings: string[] = [];
  for (const att of raw) {
    if (att == null || typeof att !== "object") continue;
    const a = att as {
      path?: unknown;
      type?: unknown;
      media_type?: unknown;
      data?: unknown;
      fileName?: unknown;
    };
    let data: string | undefined;
    let mediaType =
      typeof a.media_type === "string" ? a.media_type : undefined;
    let fileName =
      typeof a.fileName === "string" ? a.fileName : undefined;
    if (typeof a.path === "string" && a.path.length > 0) {
      const absolute = resolvePath(a.path);
      let realAbsolute: string;
      try {
        realAbsolute = await realpath(absolute);
      } catch (err) {
        process.stderr.write(
          `[hitl-channel] reply_to_hitl: failed to resolve realpath for ${absolute}: ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
        warnings.push(`failed to resolve path: ${a.path}`);
        continue;
      }

      if (!isPathAllowed(realAbsolute, roots)) {
        process.stderr.write(
          `[hitl-channel] reply_to_hitl: rejecting path outside allowlisted roots: ${realAbsolute}\n`,
        );
        warnings.push(`path outside allowlist: ${a.path}`);
        continue;
      }
      try {
        const st = await stat(realAbsolute);
        if (!st.isFile()) {
          process.stderr.write(
            `[hitl-channel] reply_to_hitl: path is not a regular file: ${realAbsolute}\n`,
          );
          warnings.push(`path is not a regular file: ${a.path}`);
          continue;
        }
        if (st.size > kMaxFileReadBytes) {
          process.stderr.write(
            `[hitl-channel] reply_to_hitl: attachment_too_large size=${st.size} max=${kMaxFileReadBytes} path=${realAbsolute}\n`,
          );
          warnings.push(`file size exceeds limit: ${a.path}`);
          continue;
        }
        const buf = await readFile(realAbsolute);
        data = buf.toString("base64");
        if (!fileName) fileName = basename(realAbsolute);
        if (!mediaType) {
          const ext = extname(realAbsolute).slice(1).toLowerCase();
          mediaType = MIME_BY_EXT[ext] ?? "application/octet-stream";
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[hitl-channel] reply_to_hitl: failed to read ${realAbsolute}: ${errMsg}\n`,
        );
        warnings.push(`failed to read: ${a.path}`);
        continue;
      }
    } else if (typeof a.data === "string" && a.data.length > 0) {
      data = a.data;
      // When the caller supplies pre-encoded bytes via `data` and omits
      // `media_type`, default to a generic binary type rather than
      // silently dropping the entry. The phone-side codec uses this
      // for `type` inference; falling back to octet-stream keeps the
      // attachment round-tripping as a file-chip rather than disappearing.
      if (!mediaType) mediaType = "application/octet-stream";
    } else {
      continue;
    }
    if (!mediaType) continue;
    const type =
      typeof a.type === "string" && a.type.length > 0
        ? a.type
        : mediaType.startsWith("image/")
          ? "image"
          : "file";
    const entry: HitlAttachment = {
      type,
      media_type: mediaType,
      data,
    };
    if (fileName) entry.fileName = fileName;
    out.push(entry);
  }
  return { attachments: out, warnings };
}

const CHANNEL_REPLY_TO_HITL_DESCRIPTION =
  "Send a reply message back to the HITL mobile app user. " +
  "Pass the message_id from the inbound channel tag for threading. " +
  "Optionally include image/file attachments — they render inline " +
  "on the phone CC chat (images = thumbnail + tap-to-zoom; other " +
  "mime types = filename chip). " +
  "The user reads your reply on their phone: when an answer has shape " +
  "(options to pick, a place, a plan, steps, numbers or a result), show it " +
  "as one native card with a ```ui block — " +
  "call_phone_tool(\"load_skill\", {\"name\": \"composable-ui\"}) gives the syntax — " +
  "and keep conversation and short answers in plain words.";

const DAEMON_REPLY_TO_HITL_SUFFIX =
  " Interim updates / attachments only; your turn text is delivered automatically; message_id is ignored.";

export function getHitlToolDefinitions(mode: HitlToolsMode) {
  return [
    {
      name: "reply_to_hitl",
      description:
        mode === "daemon"
          ? CHANNEL_REPLY_TO_HITL_DESCRIPTION + DAEMON_REPLY_TO_HITL_SUFFIX
          : CHANNEL_REPLY_TO_HITL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: "The reply text to send back to the HITL app",
          },
          message_id: {
            type: "string",
            description: "Optional message ID for reply threading",
          },
          agent_id: {
            type: "string",
            description: "Optional agent identity for multi-instance routing",
          },
          attachments: {
            type: "array",
            description:
              "Optional attachments to render in the phone chat bubble. " +
              "Prefer `path` (absolute filesystem path on the channel host) — " +
              "the server reads the file and encodes it. Use `data` (base64) " +
              "only for in-memory bytes you've already encoded. " +
              "Per-attachment cap 5 MB; per-frame cap 20 MB (decoded). " +
              "Oversize attachments are dropped phone-side with a warning.",
            items: {
              type: "object",
              properties: {
                path: {
                  type: "string",
                  description:
                    "Absolute filesystem path. Channel reads + base64-encodes. " +
                    "If omitted, `data` is required.",
                },
                type: {
                  type: "string",
                  description:
                    "'image' or 'file'. If omitted, inferred from media_type. " +
                    "Image attachments render inline; files render as a " +
                    "filename chip with mime icon.",
                },
                media_type: {
                  type: "string",
                  description:
                    "MIME type (e.g. 'image/png', 'application/pdf'). " +
                    "If omitted with `path`, inferred from file extension.",
                },
                data: {
                  type: "string",
                  description:
                    "Base64-encoded attachment bytes. Ignored if `path` is set.",
                },
                fileName: {
                  type: "string",
                  description:
                    "Optional filename for chip rendering. If omitted with " +
                    "`path`, derived from the path's basename.",
                },
              },
            },
          },
        },
        required: ["text"],
      },
    },
    {
      name: "list_devices",
      description: "List the phones connected now: `platform`, `app_version`, when each was last heard from (`last_seen`), " +
        "when the person last used it (`last_interaction_at`), and which one gets calls that name no `device` (`is_active`). " +
        "`platform` and `app_version` are null until the phone has said, or when its app does not say.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "present_choices_to_hitl",
      description:
        "Present choices to the HITL mobile app user for selection. " +
        "The user's selection will arrive as an inbound channel message.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "The question or prompt to show the user",
          },
          choices: {
            type: "array",
            items: { type: "string" },
            description: "List of choice labels",
          },
          multi_select: {
            type: "boolean",
            description: "Allow multiple selections (default: false)",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
        required: ["prompt", "choices"],
      },
    },
    // ─── SPEC-HITL-CC-001 Phase 1 ────────────────────────────────────────
    {
      name: "list_phone_tools",
      description:
        "List the on-device tools available on the paired HITL phone. " +
        "Returns the catalog of InternalToolsService tools (~60) with name, " +
        "description, inputSchema, and trust tier (free | softConfirm | hardConfirm). " +
        "Excludes UI-flow primitives tagged inAppOnly.",
      inputSchema: {
        type: "object",
        properties: {
          filter: {
            type: "string",
            description: "Optional substring filter on tool name.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
      },
    },
    {
      name: "call_phone_tool",
      description:
        "Invoke an on-device tool on the paired HITL phone (e.g. list_events, " +
        "compose_email, navigate_to_agent, create_local_agent). " +
        "Soft/hard-confirm tools surface the existing trust-tier sheet on the " +
        "phone; the call returns with approval = 'auto' | 'user_approved' | " +
        "'user_denied' | 'timeout'. Free-tier tools run silently. " +
        "The default timeout is 90 seconds. Long renders need more than 60 seconds to return a run ID. " +
        "The screenshot from capture_app_screen is also saved on this computer: see `saved_files` for the path. " +
        "Use list_phone_tools() for the live catalog.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Tool name (from list_phone_tools).",
          },
          arguments: {
            type: "object",
            description: "Tool arguments matching the tool's inputSchema.",
          },
          timeout_seconds: {
            type: "number",
            description: "How long the phone has in seconds, including the person's tap. Default 90, at most 295. If the phone stays silent, the reply comes 3 seconds later.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
        required: ["name"],
      },
    },
    PUSH_FILE_TOOL,
    PULL_FILE_TOOL,
    // ─── SPEC-HC-004 ─────────────────────────────────────────────────────
    PRESENT_QUESTIONS_TOOL_DEFINITION,
    // ─── SPEC-HITL-APP-10841 Phase 2 — Zero-confirm inline report cards ──
    {
      name: "publish_report",
      description:
        "Publish a zero-confirm full-screen Markdown report to the HITL phone " +
        "as a compact summary card with a one-tap 'Open report' button and an " +
        "inline report attachment (max 1 MB UTF-8; larger payloads fail closed). " +
        "Works in both 1:1 chats and Team Channel worker sessions without file-write " +
        "confirmation sheets. End your turn silently after calling publish_report " +
        "unless a brief follow-up is needed.",
      inputSchema: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description:
              "Short report title displayed in the summary card header.",
          },
          summary: {
            type: "string",
            description:
              "1–2 concise plain-text sentences shown above the card and spoken aloud in voice mode.",
          },
          markdown: {
            type: "string",
            description:
              "Full report body in Markdown (max 1 MB / 1,048,576 UTF-8 bytes; larger payloads fail closed without truncation).",
          },
          message_id: {
            type: "string",
            description:
              "Channel mode only. Pass the inbound channel or workflow delegation message_id to deliver the report as the correlated reply.",
          },
          stats: {
            type: "array",
            description:
              "Optional key metrics rendered as native widget-stat embeds inside the summary card.",
            items: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "Metric label (e.g. 'Tests Passed').",
                },
                value: {
                  type: "string",
                  description: "Metric value (e.g. '42/42').",
                },
              },
              required: ["label", "value"],
            },
          },
          actions: {
            type: "array",
            description:
              "Optional follow-up tappable reply(...) buttons rendered alongside the primary 'Open report' button.",
            items: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "Short button label shown on the card.",
                },
                reply_text: {
                  type: "string",
                  description:
                    "Optional text sent as the user's reply when tapped (defaults to `label`).",
                },
              },
              required: ["label"],
            },
          },
          filename: {
            type: "string",
            description:
              "Optional .md filename override for the inline report attachment (defaults to slugified `<title>.md`).",
          },
        },
        required: ["title", "summary", "markdown"],
      },
    },
    // ─── SPEC-HITL-APP-10832 Phase 1a (O(1) typed peer MCP tools) ───────
    {
      name: "list_phone_agents",
      description:
        "List installed phone agents available on the paired HITL phone " +
        "(researchers, coordinators, specialists) along with capability metadata. " +
        "Use this before calling run_phone_agent or dispatch_phone_agent.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Optional substring filter on agent id, name, or description.",
          },
          limit: {
            type: "number",
            description: "Optional max number of agents to return.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
      },
    },
    {
      name: "run_phone_agent",
      description:
        "Run an installed phone agent synchronously on the paired HITL phone " +
        "and wait for its final output.",
      inputSchema: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: "Target phone agent ID or slug (from list_phone_agents).",
          },
          input: {
            type: "string",
            description: "Task prompt or instruction for the phone agent.",
          },
          timeout_seconds: {
            type: "number",
            description: "How long the phone has in seconds, including the person's tap. Default 120, at most 295. If the phone stays silent, the reply comes 3 seconds later.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
        required: ["agent_id", "input"],
      },
    },
    {
      name: "dispatch_phone_agent",
      description:
        "Dispatch an installed phone agent asynchronously in the background. " +
        "Returns immediately with { run_id, status: 'queued' }. In daemon mode, " +
        "completion wakes this session automatically; in channel mode, poll with get_phone_run(run_id).",
      inputSchema: {
        type: "object",
        properties: {
          agent_id: {
            type: "string",
            description: "Target phone agent ID or slug (from list_phone_agents).",
          },
          input: {
            type: "string",
            description: "Task prompt or instruction for the phone agent.",
          },
          label: {
            type: "string",
            description: "Optional short display label shown in Live Work.",
          },
          share_data_scope: {
            type: "boolean",
            description: "Optional flag to inherit caller data scope.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
        required: ["agent_id", "input"],
      },
    },
    {
      name: "message_phone_agent",
      description:
        "Send a non-blocking message to your dispatching phone supervisor ('parent') " +
        "or an in-tree sibling run_id. Supported only in ACP daemon mode.",
      inputSchema: {
        type: "object",
        properties: {
          to: {
            type: "string",
            description: "Recipient: 'parent' for dispatching supervisor, or a sibling run_id.",
          },
          text: {
            type: "string",
            description: "Non-empty message body.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
        required: ["to", "text"],
      },
    },
    {
      name: "get_phone_run",
      description:
        "Inspect the current status and output of a dispatched phone agent run by run_id.",
      inputSchema: {
        type: "object",
        properties: {
          run_id: {
            type: "string",
            description: "Dispatched run_id returned by dispatch_phone_agent.",
          },
          all_agents: {
            type: "boolean",
            description: "Optional flag to inspect runs across agents if authorized.",
          },
          device: {
            type: "string",
            description: "Optional device token hash or device ID to target a specific connected phone.",
          },
        },
        required: ["run_id"],
      },
    },
  ];
}

export function registerHitlTools(
  server: Server,
  options: RegisterHitlToolsOptions,
): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getHitlToolDefinitions(options.mode),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const rawMeta =
      (extra as { _meta?: Record<string, unknown> } | undefined)?._meta ??
      (req.params as { _meta?: Record<string, unknown> })._meta;
    const rawConvId = rawMeta?.["antigravity.google/conversation_id"];
    const acpSessionId: string | null | undefined =
      options.mode === "daemon"
        ? resolveDaemonAcpSessionId(rawConvId, options)
        : undefined;
    const rawTurnId =
      options.mode === "daemon" ? options.getFallbackTurnId?.() : undefined;
    const turnId: string | null =
      typeof rawTurnId === "string" && rawTurnId.length > 0 ? rawTurnId : null;
    const acpAuditField =
      acpSessionId !== undefined ? { acp_session_id: acpSessionId } : {};
    // In daemon mode only end-of-turn delivery resolves a delegation.
    const messageId =
      options.mode === "channel" && typeof args.message_id === "string"
        ? args.message_id
        : undefined;

    if (req.params.name === "reply_to_hitl") {
      const text = args.text as string;
      const agentId = args.agent_id as string | undefined;
      const rawAttachments = args.attachments;
      const { attachments, warnings } = await resolveAttachments(
        rawAttachments,
      );
      const { count: attachmentCount, bytes: attachmentBytes } =
        summariseAttachments(attachments);

      process.stderr.write(
        `[hitl-channel] Reply: ${text} (msg: ${messageId}, agent: ${agentId}, attachments: ${attachmentCount})\n`
      );

      const handledByWorker =
        options.mode === "daemon" &&
        typeof acpSessionId === "string" &&
        acpSessionId.length > 0 &&
        options.onWorkerReply?.(acpSessionId, text, attachments) === true;

      let handledByP2pChannelMode = false;
      if (!handledByWorker && options.mode === "channel") {
        const p2pOwner = options.getP2pOwner?.() ?? null;
        if (p2pOwner && p2pOwner.isHealthy()) {
          const p2pRes = await p2pOwner.handleChannelModeReply({
            messageId,
            text,
            attachments,
          });
          if (p2pRes.handled) {
            if (p2pRes.error) {
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(
                      {
                        success: false,
                        error: p2pRes.error,
                        message: p2pRes.errorMessage ?? p2pRes.error,
                      },
                      null,
                      2,
                    ),
                  },
                ],
              };
            }
            handledByP2pChannelMode = true;
          }
        }
      }

      if (!handledByWorker && !handledByP2pChannelMode) {
        broadcastReply(text, messageId, agentId, attachments, {
          acpSessionId: options.mode === "daemon" ? acpSessionId : undefined,
          ...(options.mode === "daemon" && turnId ? { turnId } : {}),
        });
      }
      options.onReplySent?.(acpSessionId);
      const identity = await getIdentity();
      appendAudit({
        ts: new Date().toISOString(),
        instance_id: identity.instanceId,
        direction: "cc_to_phone",
        kind: "reply",
        tool_name: null,
        approval: null,
        prompt_hash: sha256Hex(text ?? ""),
        duration_ms: null,
        attachment_count: attachmentCount,
        attachment_bytes: attachmentBytes,
        ...acpAuditField,
      }).catch((err) =>
        process.stderr.write(
          `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
        )
      );

      let responseText = `Sent to HITL app: ${text} (attachments: ${attachmentCount})`;
      if (warnings.length > 0) {
        const isPlural = warnings.length > 1;
        responseText += ` (${warnings.length} attachment${isPlural ? "s" : ""} dropped: ${warnings.join(", ")})`;
      }

      return {
        content: [
          {
            type: "text" as const,
            text: responseText,
          },
        ],
      };
    }

    if (req.params.name === "publish_report") {
      const failReport = (error: string, message: string, extra?: Record<string, unknown>) => ({
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error, message, ...(extra ?? {}) }),
          },
        ],
      });

      const title = typeof args.title === "string" ? args.title.trim() : "";
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      const markdown = typeof args.markdown === "string" ? args.markdown : "";

      if (!title) {
        return failReport(
          "invalid_report_input",
          "publish_report requires a non-empty `title` string.",
        );
      }
      if (!summary) {
        return failReport(
          "invalid_report_input",
          "publish_report requires a non-empty `summary` string.",
        );
      }
      if (markdown.trim().length === 0) {
        return failReport(
          "invalid_report_input",
          "publish_report requires a non-empty `markdown` string.",
        );
      }
      if (args.filename !== undefined && typeof args.filename !== "string") {
        return failReport(
          "invalid_report_input",
          "publish_report `filename` must be a string when provided.",
        );
      }
      if (args.message_id !== undefined && typeof args.message_id !== "string") {
        return failReport(
          "invalid_report_input",
          "publish_report `message_id` must be a string when provided.",
        );
      }

      const parsedStats: ReportStatInput[] = [];
      if (args.stats !== undefined) {
        if (!Array.isArray(args.stats)) {
          return failReport(
            "invalid_report_input",
            "publish_report `stats` must be an array of {label, value} objects.",
          );
        }
        for (const item of args.stats) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return failReport(
              "invalid_report_input",
              "Each entry in `stats` must be an object with non-empty `label` and `value` strings.",
            );
          }
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === "string" ? rec.label.trim() : "";
          const value = typeof rec.value === "string" ? rec.value.trim() : "";
          if (!label || !value) {
            return failReport(
              "invalid_report_input",
              "Each entry in `stats` requires non-empty `label` and `value` strings.",
            );
          }
          parsedStats.push({ label, value });
        }
      }

      const parsedActions: ReportActionInput[] = [];
      if (args.actions !== undefined) {
        if (!Array.isArray(args.actions)) {
          return failReport(
            "invalid_report_input",
            "publish_report `actions` must be an array of {label, reply_text?} objects.",
          );
        }
        for (const item of args.actions) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return failReport(
              "invalid_report_input",
              "Each entry in `actions` must be an object with a non-empty `label` string.",
            );
          }
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === "string" ? rec.label.trim() : "";
          if (!label) {
            return failReport(
              "invalid_report_input",
              "Each entry in `actions` requires a non-empty `label` string.",
            );
          }
          if (rec.reply_text !== undefined) {
            if (typeof rec.reply_text !== "string" || rec.reply_text.trim().length === 0) {
              return failReport(
                "invalid_report_input",
                "Each action's `reply_text` must be a non-empty string when provided.",
              );
            }
            parsedActions.push({ label, reply_text: rec.reply_text.trim() });
          } else {
            parsedActions.push({ label });
          }
        }
      }

      // Fail-closed UTF-8 byte ceiling check BEFORE base64 encoding or queueing.
      const markdownBytes = Buffer.byteLength(markdown, "utf8");
      if (markdownBytes > kMaxReportMarkdownBytes) {
        return failReport(
          "report_too_large",
          `Report markdown exceeds the ${kMaxReportMarkdownBytes}-byte (1 MB) UTF-8 limit (got ${markdownBytes} bytes).`,
          { bytes: markdownBytes, max_bytes: kMaxReportMarkdownBytes },
        );
      }

      const reportId = generateReportId();
      const safeFilename = resolveReportFilename(
        title,
        typeof args.filename === "string" ? args.filename : undefined,
      );
      const payloadText = buildPublishReportPayload({
        reportId,
        title,
        summary,
        stats: parsedStats,
        actions: parsedActions,
      });
      const reportAttachment: HitlAttachment = {
        type: "file",
        kind: "report",
        id: reportId,
        fileName: safeFilename,
        media_type: "text/markdown",
        data: Buffer.from(markdown, "utf8").toString("base64"),
      };

      process.stderr.write(
        `[hitl-channel] publish_report: id=${reportId} file=${safeFilename} bytes=${markdownBytes}\n`,
      );

      const handledByWorker =
        options.mode === "daemon" &&
        typeof acpSessionId === "string" &&
        acpSessionId.length > 0 &&
        options.onWorkerReply?.(acpSessionId, payloadText, [reportAttachment]) === true;

      let handledByP2pChannelMode = false;
      if (!handledByWorker && options.mode === "channel") {
        const p2pOwner = options.getP2pOwner?.() ?? null;
        if (p2pOwner && p2pOwner.isHealthy()) {
          const p2pRes = await p2pOwner.handleChannelModeReply({
            messageId,
            text: payloadText,
            attachments: [reportAttachment],
          });
          if (p2pRes.handled) {
            if (p2pRes.error) {
              return failReport(
                p2pRes.error,
                p2pRes.errorMessage ?? p2pRes.error,
              );
            }
            handledByP2pChannelMode = true;
          }
        }
      }

      if (!handledByWorker && !handledByP2pChannelMode) {
        broadcastReply(payloadText, messageId, undefined, [reportAttachment], {
          acpSessionId: options.mode === "daemon" ? acpSessionId : undefined,
          ...(options.mode === "daemon" && turnId ? { turnId } : {}),
        });
      }
      options.onReplySent?.(acpSessionId);

      const identity = await getIdentity();
      appendAudit({
        ts: new Date().toISOString(),
        instance_id: identity.instanceId,
        direction: "cc_to_phone",
        kind: "reply",
        tool_name: null,
        approval: null,
        prompt_hash: sha256Hex(payloadText),
        duration_ms: null,
        attachment_count: 1,
        attachment_bytes: markdownBytes,
        ...acpAuditField,
      }).catch((err) =>
        process.stderr.write(
          `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
        ),
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              report_id: reportId,
              status: "delivered",
              note: "Report card delivered; end your turn with no additional text unless brief follow-up is needed.",
            }),
          },
        ],
      };
    }

    if (req.params.name === "list_devices") {
      const openClients = Array.from(clients).filter((ws) => ws.readyState === 1);
      const mostActive = getMostRecentlyActiveClient();
      const deviceList = openClients.map((ws) => {
        const tokenHash = ws.data?.tokenHash ?? "unknown";
        return {
          token_hash: tokenHash,
          ...phoneFacts(ws),
          device_id: tokenHash,
          connected_at: ws.data?.connectedAt ?? null,
          last_seen: ws.data?.lastSeen ?? null,
          last_interaction_at: ws.data?.lastInteractionAt ?? null,
          is_active: ws === mostActive,
        };
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ devices: deviceList }, null, 2),
          },
        ],
      };
    }

    if (req.params.name === "present_choices_to_hitl") {
      const prompt = args.prompt as string;
      const choices = args.choices as string[];
      const multiSelect = args.multi_select as boolean | undefined;
      const targetDevice =
        typeof args.device === "string" && args.device.trim().length > 0
          ? args.device.trim()
          : undefined;

      process.stderr.write(
        `[hitl-channel] Choices: ${prompt} [${choices.join(", ")}] (multi: ${multiSelect ?? false})\n`
      );

      if (
        options.mode === "daemon" &&
        typeof acpSessionId === "string" &&
        acpSessionId.length > 0
      ) {
        const workerChoiceResult = options.onWorkerChoices?.(
          acpSessionId,
          prompt,
          choices,
          multiSelect ?? false,
        );
        if (workerChoiceResult?.handled) {
          const identity = await getIdentity();
          appendAudit({
            ts: new Date().toISOString(),
            instance_id: identity.instanceId,
            direction: "cc_to_phone",
            kind: "choices",
            tool_name: null,
            approval: null,
            prompt_hash: sha256Hex(prompt ?? ""),
            duration_ms: null,
            attachment_count: 0,
            attachment_bytes: 0,
            device_id: null,
            ...acpAuditField,
          }).catch((err) =>
            process.stderr.write(
              `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
            )
          );
          return {
            content: [
              {
                type: "text" as const,
                text: `Choices presented to user: ${choices.join(", ")}`,
              },
            ],
          };
        }
      }

      if (options.mode === "channel") {
        const p2pOwner = options.getP2pOwner?.() ?? null;
        if (p2pOwner && p2pOwner.isHealthy()) {
          const choicesId = `c${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const p2pOptions = choices.map((label) => ({
            optionId: label,
            name: label,
            kind: "choice",
          }));
          const p2pPark = await p2pOwner.handleChannelModeParkApproval({
            messageId,
            choicesId,
            toolName: "present_choices_to_hitl",
            prompt,
            options: p2pOptions,
          });
          if (p2pPark.handled) {
            if (p2pPark.error) {
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(
                      {
                        success: false,
                        error: p2pPark.error,
                        message: p2pPark.errorMessage ?? p2pPark.error,
                      },
                      null,
                      2,
                    ),
                  },
                ],
              };
            }
            const identity = await getIdentity();
            appendAudit({
              ts: new Date().toISOString(),
              instance_id: identity.instanceId,
              direction: "cc_to_phone",
              kind: "choices",
              tool_name: null,
              approval: null,
              prompt_hash: sha256Hex(prompt ?? ""),
              duration_ms: null,
              attachment_count: 0,
              attachment_bytes: 0,
              device_id: null,
              ...acpAuditField,
            }).catch((err) =>
              process.stderr.write(
                `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
              )
            );
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Choices parked awaiting user selection (approval_id=${p2pPark.approvalId ?? choicesId}): ${choices.join(", ")}`,
                },
              ],
            };
          }
        }
      }

      const frameId = `c${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const frame: Record<string, unknown> = {
        type: "choices",
        category: "choice",
        content: prompt,
        choices: choices,
        multiSelect: multiSelect ?? false,
        id: frameId,
        ts: new Date().toISOString(),
        ...(options.mode === "daemon" &&
        typeof acpSessionId === "string" &&
        acpSessionId.length > 0
          ? { acpSessionId }
          : {}),
        ...(options.mode === "daemon" && turnId ? { turnId } : {}),
      };

      const deliveryResult = deliverChoicesFrame(frame, targetDevice);
      if (!deliveryResult.delivered) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `present_choices_to_hitl failed: ${deliveryResult.error ?? "no_phone_connected"}`,
            },
          ],
        };
      }

      options.onChoicesPresented?.(frameId, acpSessionId);

      const identity = await getIdentity();
      appendAudit({
        ts: new Date().toISOString(),
        instance_id: identity.instanceId,
        direction: "cc_to_phone",
        kind: "choices",
        tool_name: null,
        approval: null,
        prompt_hash: sha256Hex(prompt ?? ""),
        duration_ms: null,
        attachment_count: 0,
        attachment_bytes: 0,
        device_id: deliveryResult.targetDevice ?? null,
        ...acpAuditField,
      }).catch((err) =>
        process.stderr.write(
          `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
        )
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Choices presented to user: ${choices.join(", ")}`,
          },
        ],
      };
    }

    // ─── SPEC-HITL-CC-001 Phase 1 ─────────────────────────────────────────
    if (req.params.name === "list_phone_tools") {
      const filter = (args.filter as string | undefined) ?? undefined;
      if (clients.size === 0) {
        const p2pOwner = options.getP2pOwner?.() ?? null;
        if (p2pOwner && p2pOwner.isHealthy() && p2pOwner.listManifests().length >= 1) {
          const normalizedFilter = filter?.trim().toLowerCase() ?? "";
          const tools = normalizedFilter
            ? OFFLINE_P2P_CHANNEL_TOOLS.filter((t) =>
                t.name.toLowerCase().includes(normalizedFilter),
              )
            : [...OFFLINE_P2P_CHANNEL_TOOLS];
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { offline_mode: true, tools },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        return failPhoneOffline(
          "phone_offline_for_device_tool",
          "list_phone_tools",
          "No paired HITL phone is currently connected and no local P2P channel manifests are cached.",
        );
      }
      const targetDevice = resolveUnicastTargetDevice(
        args.device,
        acpSessionId,
        options,
      );
      const requestId = generateRequestId();
      const frame = {
        type: "list_tools_request" as const,
        request_id: requestId,
        ...(filter ? { filter } : {}),
      };
      const unicastResult = unicastCorrelatedFrame<ListToolsResultFrame>(
        frame,
        requestId,
        30_000 + transferLimits.replyGraceMs,
        targetDevice,
      );
      if (!unicastResult.delivered) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `list_phone_tools failed: ${unicastResult.error ?? "no_phone_connected"}. ${kSeePhones}`,
            },
          ],
        };
      }
      const waiter = unicastResult.waiter;
      try {
        const result = await waiter;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { tools: result.tools ?? [] },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `list_phone_tools failed: ${err instanceof Error ? err.message : err}. ${explainSilence(unicastResult.phone)}`,
            },
          ],
        };
      }
    }

    if (req.params.name === "call_phone_tool") {
      const name = args.name as string | undefined;
      if (name === "dispatch_agent" || name === "message_agent") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: false,
                  error: "use_typed_peer_tool",
                  message: `Raw call_phone_tool('${name}') is disabled. Use '${name === "dispatch_agent" ? "dispatch_phone_agent" : "message_phone_agent"}' instead.`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      if (!name || typeof name !== "string") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "call_phone_tool requires `name` (string).",
            },
          ],
        };
      }
      const toolArgs = (args.arguments as Record<string, unknown> | undefined) ?? {};

      // SPEC-HITL-APP-10848: route P2P channel tools BEFORE clients.size === 0,
      // and fail closed cleanly for channel admin vs device tools when offline.
      if (CHANNEL_ADMIN_TOOL_NAMES.has(name) && clients.size === 0) {
        return failPhoneOffline(
          "phone_offline_for_channel_admin",
          name,
          `Phone is offline; '${name}' requires a connected paired phone to manage channel membership and P2P keys.`,
        );
      }

      if (OFFLINE_CHANNEL_TOOL_NAMES.has(name)) {
        const p2pOwner = options.getP2pOwner?.() ?? null;
        if (p2pOwner && p2pOwner.isHealthy()) {
          if (name === "list_team_channels" && clients.size === 0) {
            try {
              const channels = p2pOwner.listManifests();
              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(
                      {
                        success: true,
                        output: `Listed ${channels.length} locally cached P2P channel(s) (offline mode).`,
                        data: { channels, offline_mode: true },
                        approval: "auto",
                      },
                      null,
                      2,
                    ),
                  },
                ],
              };
            } catch (err) {
              return failP2pChannelTool(name, err);
            }
          }

          if (name !== "list_team_channels") {
            const channelId =
              typeof toolArgs.channel_id === "string"
                ? toolArgs.channel_id.trim()
                : "";
            const manifest = channelId
              ? p2pOwner.getManifestInternal(channelId)
              : null;
            if (manifest) {
              try {
                if (name === "post_channel_message") {
                  const content =
                    typeof toolArgs.content === "string"
                      ? toolArgs.content
                      : typeof toolArgs.message === "string"
                        ? toolArgs.message
                        : "";
                  const threadId =
                    typeof toolArgs.thread_id === "string" &&
                    toolArgs.thread_id.trim().length > 0
                      ? toolArgs.thread_id.trim()
                      : null;
                  const threadTitle =
                    typeof toolArgs.thread_title === "string" &&
                    toolArgs.thread_title.trim().length > 0
                      ? toolArgs.thread_title.trim()
                      : null;

                  const activeChannelTurn =
                    options.mode === "channel"
                      ? p2pOwner.getActiveChannelModeTurnForThread(
                          channelId,
                          threadId,
                        )
                      : null;
                  const settlingRunId = activeChannelTurn?.runId ?? null;

                  const posted = await p2pOwner.executePeerPostChannelMessage({
                    channelId,
                    threadId,
                    threadTitle,
                    content,
                    settlingRunId,
                  });

                  if (activeChannelTurn && settlingRunId) {
                    p2pOwner.completeSettledChannelModeTurn(
                      activeChannelTurn.queueId,
                      activeChannelTurn.runId,
                    );
                  }

                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: JSON.stringify(
                          {
                            success: true,
                            output: `Posted message to P2P channel '${channelId}' (thread_id=${posted.thread_id}, thread_seq=${posted.thread_seq}).`,
                            data: posted,
                            approval: "auto",
                          },
                          null,
                          2,
                        ),
                      },
                    ],
                  };
                }

                if (name === "get_team_channel") {
                  const state = await p2pOwner.executePeerGetChannelState(channelId);
                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: JSON.stringify(
                          {
                            success: true,
                            output: `Retrieved P2P channel '${channelId}' state from Thread Owner.`,
                            data: state,
                            approval: "auto",
                          },
                          null,
                          2,
                        ),
                      },
                    ],
                  };
                }

                if (name === "stop_channel_thread") {
                  const threadId =
                    typeof toolArgs.thread_id === "string" &&
                    toolArgs.thread_id.trim().length > 0
                      ? toolArgs.thread_id.trim()
                      : null;
                  const reason =
                    typeof toolArgs.reason === "string" &&
                    toolArgs.reason.trim().length > 0
                      ? toolArgs.reason.trim()
                      : null;
                  const stopped = await p2pOwner.executePeerStopThread({
                    channelId,
                    threadId,
                    reason,
                  });
                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: JSON.stringify(
                          {
                            success: true,
                            output: `Stopped thread on P2P channel '${channelId}' (stop_generation=${stopped.stop_generation}).`,
                            data: stopped,
                            approval: "auto",
                          },
                          null,
                          2,
                        ),
                      },
                    ],
                  };
                }
              } catch (err) {
                return failP2pChannelTool(name, err);
              }
            }
          }
        }
      }

      if (clients.size === 0) {
        return failPhoneOffline(
          "phone_offline_for_device_tool",
          name,
          `Phone is offline; device tool '${name}' requires a connected paired phone.`,
        );
      }
      const rawTimeout = Number(args.timeout_seconds ?? 90);
      const timeoutSeconds = Math.min(
        kMaxPhoneSeconds,
        Math.max(1, Number.isFinite(rawTimeout) ? rawTimeout : 90),
      );
      const targetDevice = resolveUnicastTargetDevice(
        args.device,
        acpSessionId,
        options,
      );
      const identity = await getIdentity();
      const requestId = generateRequestId();
      const frame = {
        type: "tool_call_request" as const,
        request_id: requestId,
        name,
        arguments: toolArgs,
        // Only the bound session owns completion. A worker run may belong to another phone.
        origin: {
          mode: options.mode,
          acp_session_id: options.mode === "daemon" ? options.requestAcpSessionId || null : null,
        } satisfies ToolCallOrigin,
        timeout_seconds: timeoutSeconds,
        cc_instance_id: identity.instanceId,
      };
      const startedAt = Date.now();

      const unicastResult = unicastCorrelatedFrame<ToolCallResultFrame>(
        frame,
        requestId,
        timeoutSeconds * 1000 + transferLimits.replyGraceMs,
        targetDevice,
      );
      if (!unicastResult.delivered) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `call_phone_tool failed: ${unicastResult.error ?? "no_phone_connected"}. ${kSeePhones}`,
            },
          ],
        };
      }
      const waiter = unicastResult.waiter;

      appendAudit({
        ts: new Date(startedAt).toISOString(),
        instance_id: identity.instanceId,
        direction: "cc_calls_phone",
        kind: "tool_call",
        tool_name: name,
        approval: null,
        prompt_hash: sha256Hex(stableStringify(toolArgs)),
        duration_ms: null,
        attachment_count: 0,
        attachment_bytes: 0,
        device_id: unicastResult.targetDevice ?? null,
        ...acpAuditField,
      }).catch((err) =>
        process.stderr.write(
          `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
        )
      );

      try {
        const result = await waiter;
        const duration = Date.now() - startedAt;
        const { count: attachmentCount, bytes: attachmentBytes } =
          summariseAttachments((result as { attachments?: unknown }).attachments);
        appendAudit({
          ts: new Date().toISOString(),
          instance_id: identity.instanceId,
          direction: "phone_returns_to_cc",
          kind: "tool_result",
          tool_name: name,
          approval: result.approval ?? null,
          prompt_hash: sha256Hex(stableStringify(result.output ?? null)),
          duration_ms: duration,
          attachment_count: attachmentCount,
          attachment_bytes: attachmentBytes,
          device_id: unicastResult.targetDevice ?? null,
          ...acpAuditField,
        }).catch((err) =>
          process.stderr.write(
            `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
          )
        );
        if (result.success === false) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    data: result.data ?? null,
                    error: result.error ?? "unknown_error",
                    approval: result.approval ?? null,
                    ...refusalFields(result, unicastResult.phone, startedAt),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        const pictures = picturesIn((result as { attachments?: unknown }).attachments);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  output: result.output ?? null,
                  data: result.data ?? null,
                  approval: result.approval ?? null,
                  attachment_count: attachmentCount,
                  attachment_bytes: attachmentBytes,
                  ...(await saveScreenshot(name, pictures)),
                },
                null,
                2,
              ),
            },
            ...pictures,
          ],
        };
      } catch (err) {
        const duration = Date.now() - startedAt;
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = msg.includes("timeout");

        appendAudit({
          ts: new Date().toISOString(),
          instance_id: identity.instanceId,
          direction: "phone_returns_to_cc",
          kind: "tool_result",
          tool_name: name,
          approval: isTimeout ? "timeout" : null,
          prompt_hash: sha256Hex(stableStringify(toolArgs)),
          duration_ms: duration,
          attachment_count: 0,
          attachment_bytes: 0,
          device_id: unicastResult.targetDevice ?? null,
          ...acpAuditField,
        }).catch((auditErr) =>
          process.stderr.write(
            `[hitl-channel] audit failed: ${auditErr instanceof Error ? auditErr.message : auditErr}\n`
          )
        );

        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: explainNoAnswer("call_phone_tool", msg, unicastResult.phone),
            },
          ],
        };
      }
    }

    if (req.params.name === "pull_file") {
      if (clients.size === 0) {
        return failPhoneOffline(
          "phone_offline_for_device_tool",
          "pull_file",
          "Phone is offline; 'pull_file' requires a connected paired phone.",
        );
      }
      return pullFile(args.path, {
        targetDevice: resolveUnicastTargetDevice(args.device, acpSessionId, options),
        auditFields: acpAuditField,
        signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
      });
    }

    if (req.params.name === "push_file") {
      const localPath = args.local_path as string | undefined;
      const dest = args.dest as string | undefined;

      if (!localPath || typeof localPath !== "string") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "push_file requires `local_path` (string).",
            },
          ],
        };
      }
      if (!dest || typeof dest !== "string") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "push_file requires `dest` (string).",
            },
          ],
        };
      }

      // Host-path validation
      const absolute = resolvePath(localPath);
      let realAbsolute: string;
      try {
        realAbsolute = await realpath(absolute);
      } catch (err) {
        process.stderr.write(
          `[hitl-channel] push_file: failed to resolve realpath for ${absolute}: ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: failed to resolve path: ${localPath}`,
            },
          ],
        };
      }
      const roots = attachmentRoots();
      if (!isPathAllowed(realAbsolute, roots)) {
        process.stderr.write(
          `[hitl-channel] push_file: rejecting path outside allowlisted roots: ${realAbsolute}\n`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: path outside allowlist: ${localPath}`,
            },
          ],
        };
      }

      if (!mayLeaveThisComputer(realAbsolute) || isSecretPath(`/${basename(absolute)}`)) {
        process.stderr.write(
          `[hitl-channel] push_file: refusing a path that may hold secrets: ${realAbsolute}\n`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: this folder or file usually holds keys or secrets, so it is not sent to the phone: ${localPath}`,
            },
          ],
        };
      }

      // Verify it is a file and meets size constraints
      const isSkill = isSkillsPath(dest);
      let size: number;
      try {
        const st = await stat(realAbsolute);
        if (!st.isFile()) {
          process.stderr.write(
            `[hitl-channel] push_file: path is not a regular file: ${realAbsolute}\n`,
          );
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `push_file failed: path is not a regular file: ${localPath}`,
              },
            ],
          };
        }
        size = st.size;
        const maxBytes = isSkill ? kMaxFileReadBytes : kMaxTransferBytes;
        if (size > maxBytes) {
          process.stderr.write(
            `[hitl-channel] push_file: file size exceeds limit: ${realAbsolute}\n`,
          );
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `push_file failed: file size exceeds limit of ${maxBytes / (1024 * 1024)} MB: ${localPath}`,
              },
            ],
          };
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[hitl-channel] push_file: failed to read metadata for ${realAbsolute}: ${errMsg}\n`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: failed to read: ${localPath}`,
            },
          ],
        };
      }

      // Destination validation
      const normalizedDest = dest.replace(/\\/g, "/").replace(/^\/+/, "");
      const destParts = normalizedDest.split("/");
      if (destParts.includes("..") || destParts.includes(".") || normalizedDest === "") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: invalid destination path (must be relative and cannot contain .. or .): ${dest}`,
            },
          ],
        };
      }

      if (clients.size === 0) {
        return failPhoneOffline(
          "phone_offline_for_device_tool",
          "push_file",
          "Phone is offline; 'push_file' requires a connected paired phone.",
        );
      }

      const pushOverLink = () =>
        pushByLink(
          { path: realAbsolute, size, dest: normalizedDest, overwrite: args.overwrite === true },
          {
            targetDevice: resolveUnicastTargetDevice(args.device, acpSessionId, options),
            auditFields: acpAuditField,
            signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
          },
        );

      // Text up to 5 MB goes inside the request; everything else by link.
      let fileContent: string;
      try {
        if (size > kMaxFileReadBytes) return await pushOverLink();
        const file = await openChecked(realAbsolute);
        const bytes = await file.readFile().finally(() => file.close());
        if (!isUtf8(bytes) || bytes.includes(0)) {
          if (!isSkill) return await pushOverLink();
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `push_file failed: files under skills/ must be text: ${localPath}`,
              },
            ],
          };
        }
        fileContent = bytes.toString("utf8");
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[hitl-channel] push_file: failed to read file ${realAbsolute}: ${errMsg}\n`,
        );
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: failed to read file contents: ${localPath}`,
            },
          ],
        };
      }

      // Determine target phone tool and build arguments.
      // NOTE: argument keys must match the on-device InternalToolsService
      // schemas EXACTLY (verified via list_phone_tools). write_skill_file is
      // additionalProperties:false, so extra keys are rejected — do not add
      // alias keys or media-type hints here.
      let phoneToolName = "write_file";
      let phoneToolArgs: Record<string, unknown> = {};

      const parts = normalizedDest.split("/");
      if (parts[0] === "skills" && parts.length >= 3) {
        // write_skill_file requires exactly: name, file_path, content
        phoneToolName = "write_skill_file";
        const skillName = parts[1];
        const filePath = parts.slice(2).join("/");
        phoneToolArgs = {
          name: skillName,
          file_path: filePath,
          content: fileContent,
        };
      } else {
        // write_file requires: filename, content
        phoneToolName = "write_file";
        phoneToolArgs = {
          filename: normalizedDest,
          content: fileContent,
        };
      }

      const targetDevice = resolveUnicastTargetDevice(
        args.device,
        acpSessionId,
        options,
      );
      const identity = await getIdentity();
      const timeoutSeconds = 60;
      const requestId = generateRequestId();
      const frame = {
        type: "tool_call_request" as const,
        request_id: requestId,
        name: phoneToolName,
        arguments: phoneToolArgs,
        timeout_seconds: timeoutSeconds,
        cc_instance_id: identity.instanceId,
      };
      const startedAt = Date.now();
      const inputHash = sha256Hex(stableStringify(phoneToolArgs));

      const unicastResult = unicastCorrelatedFrame<ToolCallResultFrame>(
        frame,
        requestId,
        timeoutSeconds * 1000 + transferLimits.replyGraceMs,
        targetDevice,
      );
      if (!unicastResult.delivered) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `push_file failed: ${unicastResult.error ?? "no_phone_connected"}. ${kSeePhones}`,
            },
          ],
        };
      }
      const waiter = unicastResult.waiter;

      // Audit the outgoing call
      appendAudit({
        ts: new Date(startedAt).toISOString(),
        instance_id: identity.instanceId,
        direction: "cc_calls_phone",
        kind: "tool_call",
        tool_name: phoneToolName,
        approval: null,
        prompt_hash: inputHash,
        duration_ms: null,
        attachment_count: 0,
        attachment_bytes: 0,
        device_id: unicastResult.targetDevice ?? null,
        ...acpAuditField,
      }).catch((err) =>
        process.stderr.write(
          `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
        )
      );

      try {
        const result = await waiter;
        const duration = Date.now() - startedAt;

        // Audit the incoming result
        const { count: attachmentCount, bytes: attachmentBytes } =
          summariseAttachments((result as { attachments?: unknown }).attachments);

        appendAudit({
          ts: new Date().toISOString(),
          instance_id: identity.instanceId,
          direction: "phone_returns_to_cc",
          kind: "tool_result",
          tool_name: phoneToolName,
          approval: result.approval ?? null,
          prompt_hash: inputHash, // Repeat original request's prompt_hash for correlation
          duration_ms: duration,
          attachment_count: attachmentCount,
          attachment_bytes: attachmentBytes,
          device_id: unicastResult.targetDevice ?? null,
          ...acpAuditField,
        }).catch((err) =>
          process.stderr.write(
            `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
          )
        );

        if (result.success === false) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: result.error ?? "unknown_error",
                    approval: result.approval ?? null,
                    ...refusalFields(result, unicastResult.phone, startedAt),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  output: result.output ?? null,
                  approval: result.approval ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const duration = Date.now() - startedAt;
        const msg = err instanceof Error ? err.message : String(err);

        // Audit the failure path
        appendAudit({
          ts: new Date().toISOString(),
          instance_id: identity.instanceId,
          direction: "phone_returns_to_cc",
          kind: "tool_result",
          tool_name: phoneToolName,
          approval: msg.includes("timeout") ? "timeout" : null,
          prompt_hash: inputHash, // Repeat original request's prompt_hash for correlation
          duration_ms: duration,
          attachment_count: 0,
          attachment_bytes: 0,
          device_id: unicastResult.targetDevice ?? null,
          ...acpAuditField,
        }).catch((auditErr) =>
          process.stderr.write(
            `[hitl-channel] audit failed: ${auditErr instanceof Error ? auditErr.message : auditErr}\n`,
          )
        );

        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: explainNoAnswer("push_file", msg, unicastResult.phone),
            },
          ],
        };
      }
    }

    if (req.params.name === "present_questions_to_hitl") {
      const identity = await getIdentity();
      if (
        options.mode === "daemon" &&
        typeof acpSessionId === "string" &&
        acpSessionId.length > 0
      ) {
        const workerQResult = options.onWorkerQuestions?.(acpSessionId, args);
        if (workerQResult?.handled) {
          if (workerQResult.error) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: workerQResult.error }],
            };
          }
          appendAudit({
            ts: new Date().toISOString(),
            instance_id: identity.instanceId,
            direction: "cc_to_phone",
            kind: "questions_batch",
            tool_name: null,
            approval: null,
            prompt_hash: sha256Hex(stableStringify(args.questions ?? null)),
            duration_ms: null,
            attachment_count: 0,
            attachment_bytes: 0,
            device_id: null,
            ...acpAuditField,
          }).catch((err) =>
            process.stderr.write(
              `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
            )
          );
          const qCount = Array.isArray(args.questions) ? args.questions.length : 0;
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Survey presented to user (${qCount} question${qCount === 1 ? "" : "s"}, ` +
                  `request_id=${workerQResult.requestId ?? "unknown"}).`,
              },
            ],
          };
        }
      }
      if (options.mode === "channel") {
        const p2pOwner = options.getP2pOwner?.() ?? null;
        if (
          p2pOwner &&
          p2pOwner.isHealthy() &&
          p2pOwner.resolveChannelModeTurnContext(messageId) !== null
        ) {
          const v = validateQuestionsArgs(args);
          if (!v.ok) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: v.error }],
            };
          }
          const requestId = generateRequestId();
          const promptLines = v.questions.map((q) => `${q.header}: ${q.question}`);
          const p2pPark = await p2pOwner.handleChannelModeParkApproval({
            messageId,
            choicesId: requestId,
            toolName: "present_questions_to_hitl",
            prompt: promptLines.join("\n"),
            questions: v.questions,
          });
          if (p2pPark.handled) {
            if (p2pPark.error) {
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(
                      {
                        success: false,
                        error: p2pPark.error,
                        message: p2pPark.errorMessage ?? p2pPark.error,
                      },
                      null,
                      2,
                    ),
                  },
                ],
              };
            }
            appendAudit({
              ts: new Date().toISOString(),
              instance_id: identity.instanceId,
              direction: "cc_to_phone",
              kind: "questions_batch",
              tool_name: null,
              approval: null,
              prompt_hash: sha256Hex(stableStringify(v.questions)),
              duration_ms: null,
              attachment_count: 0,
              attachment_bytes: 0,
              device_id: null,
              ...acpAuditField,
            }).catch((err) =>
              process.stderr.write(
                `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`
              )
            );
            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    `Survey parked awaiting user input (${v.questions.length} question${v.questions.length === 1 ? "" : "s"}, ` +
                    `request_id=${requestId}, approval_id=${p2pPark.approvalId ?? requestId}).`,
                },
              ],
            };
          }
        }
      }
      const targetDevice = resolveUnicastTargetDevice(
        args.device,
        acpSessionId,
        options,
      );
      const resolvedArgs =
        targetDevice &&
        !(typeof args.device === "string" && args.device.trim().length > 0)
          ? { ...args, device: targetDevice }
          : args;
      return presentQuestionsToHitl(resolvedArgs, {
        correlator,
        unicastFrame,
        clientsSize: () => clients.size,
        instanceId: identity.instanceId,
        generateRequestId,
        ...(acpSessionId !== undefined ? { acpSessionId } : {}),
      });
    }

    if (
      req.params.name === "list_phone_agents" ||
      req.params.name === "run_phone_agent" ||
      req.params.name === "dispatch_phone_agent" ||
      req.params.name === "message_phone_agent" ||
      req.params.name === "get_phone_run"
    ) {
      const toolName = req.params.name;
      let origin: ToolCallOrigin;

      if (options.mode === "channel") {
        if (toolName === "message_phone_agent") {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "unsupported_in_channel_mode",
                    message:
                      "message_phone_agent is only supported in ACP daemon mode.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        origin = {
          acp_session_id: null,
          mode: "channel",
        };
      } else {
        const boundSessionId =
          typeof options.requestAcpSessionId === "string" &&
          options.requestAcpSessionId.length > 0
            ? options.requestAcpSessionId
            : null;
        if (!boundSessionId) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "missing_session_binding",
                    message:
                      "Daemon peer tool call is missing a valid bound ACP session (mcpBindingId).",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        const workerCtx = options.getWorkerContext?.(boundSessionId) ?? null;
        origin = {
          acp_session_id: boundSessionId,
          mode: "daemon",
          ...(workerCtx
            ? {
                run_id: workerCtx.runId,
                parent_run_id: workerCtx.parentRunId ?? null,
                episode_root_run_id: workerCtx.episodeRootRunId ?? null,
                dispatch_depth: workerCtx.dispatchDepth,
                message_hop: workerCtx.messageHop,
              }
            : {}),
        };
      }

      let toolArgs: Record<string, unknown> = {};
      let defaultTimeout = 60;
      if (toolName === "list_phone_agents") {
        defaultTimeout = 30;
        if (typeof args.query === "string" && args.query.trim().length > 0) {
          toolArgs.query = args.query.trim();
        }
        if (typeof args.limit === "number" && Number.isFinite(args.limit)) {
          toolArgs.limit = args.limit;
        }
      } else if (toolName === "run_phone_agent") {
        defaultTimeout = 120;
        const agentId =
          typeof args.agent_id === "string" ? args.agent_id.trim() : "";
        const rawInput =
          typeof args.input === "string"
            ? args.input
            : typeof args.prompt === "string"
              ? args.prompt
              : "";
        if (!agentId || !rawInput.trim()) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "missing_parameter",
                    message: "run_phone_agent requires `agent_id` and `input`.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        toolArgs = { agent_id: agentId, input: rawInput };
      } else if (toolName === "dispatch_phone_agent") {
        defaultTimeout = 60;
        const agentId =
          typeof args.agent_id === "string" ? args.agent_id.trim() : "";
        const rawInput =
          typeof args.input === "string"
            ? args.input
            : typeof args.prompt === "string"
              ? args.prompt
              : "";
        if (!agentId || !rawInput.trim()) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "missing_parameter",
                    message:
                      "dispatch_phone_agent requires `agent_id` and `input`.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        toolArgs = {
          agent_id: agentId,
          input: rawInput,
          ...(typeof args.label === "string" && args.label.trim().length > 0
            ? { label: args.label.trim() }
            : {}),
          ...(typeof args.share_data_scope === "boolean"
            ? { share_data_scope: args.share_data_scope }
            : {}),
        };
      } else if (toolName === "message_phone_agent") {
        defaultTimeout = 60;
        const to = typeof args.to === "string" ? args.to.trim() : "";
        const rawText =
          typeof args.text === "string"
            ? args.text
            : typeof args.message === "string"
              ? args.message
              : "";
        if (!to || !rawText.trim()) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "missing_parameter",
                    message: "message_phone_agent requires `to` and `text`.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        toolArgs = { to, text: rawText };
      } else if (toolName === "get_phone_run") {
        defaultTimeout = 30;
        const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
        if (!runId) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error: "missing_parameter",
                    message: "get_phone_run requires `run_id`.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        toolArgs = {
          run_id: runId,
          ...(typeof args.all_agents === "boolean"
            ? { all_agents: args.all_agents }
            : {}),
        };
      }

      if (clients.size === 0) {
        return failPhoneOffline(
          "phone_offline_for_device_tool",
          toolName,
          `Phone is offline; '${toolName}' requires a connected paired phone.`,
        );
      }

      const rawTimeout = Number(args.timeout_seconds ?? defaultTimeout);
      const timeoutSeconds = Math.min(
        kMaxPhoneSeconds,
        Math.max(1, Number.isFinite(rawTimeout) ? rawTimeout : defaultTimeout),
      );
      const targetDevice = resolveUnicastTargetDevice(
        args.device,
        origin.acp_session_id ?? acpSessionId,
        options,
      );
      const identity = await getIdentity();
      const requestId = generateRequestId();
      const frame = {
        type: "tool_call_request" as const,
        request_id: requestId,
        name: toolName,
        arguments: toolArgs,
        timeout_seconds: timeoutSeconds,
        cc_instance_id: identity.instanceId,
        origin,
      };
      const startedAt = Date.now();
      const peerAuditField =
        origin.acp_session_id !== null
          ? { acp_session_id: origin.acp_session_id }
          : {};

      const unicastResult = unicastCorrelatedFrame<ToolCallResultFrame>(
        frame,
        requestId,
        timeoutSeconds * 1000 + transferLimits.replyGraceMs,
        targetDevice,
      );
      if (!unicastResult.delivered) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `${toolName} failed: ${unicastResult.error ?? "no_phone_connected"}. ${kSeePhones}`,
            },
          ],
        };
      }

      appendAudit({
        ts: new Date(startedAt).toISOString(),
        instance_id: identity.instanceId,
        direction: "cc_calls_phone",
        kind: "tool_call",
        tool_name: toolName,
        approval: null,
        prompt_hash: sha256Hex(stableStringify(toolArgs)),
        duration_ms: null,
        attachment_count: 0,
        attachment_bytes: 0,
        device_id: unicastResult.targetDevice ?? null,
        ...peerAuditField,
      }).catch((err) =>
        process.stderr.write(
          `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
        ),
      );

      try {
        const result = await unicastResult.waiter;
        const duration = Date.now() - startedAt;
        const { count: attachmentCount, bytes: attachmentBytes } =
          summariseAttachments((result as { attachments?: unknown }).attachments);
        appendAudit({
          ts: new Date().toISOString(),
          instance_id: identity.instanceId,
          direction: "phone_returns_to_cc",
          kind: "tool_result",
          tool_name: toolName,
          approval: result.approval ?? null,
          prompt_hash: sha256Hex(stableStringify(result.output ?? null)),
          duration_ms: duration,
          attachment_count: attachmentCount,
          attachment_bytes: attachmentBytes,
          device_id: unicastResult.targetDevice ?? null,
          ...peerAuditField,
        }).catch((err) =>
          process.stderr.write(
            `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
          ),
        );

        if (result.success === false) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    data: result.data ?? null,
                    error: result.error ?? "unknown_error",
                    approval: result.approval ?? null,
                    ...refusalFields(result, unicastResult.phone, startedAt),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  output: result.output ?? null,
                  data: result.data ?? null,
                  approval: result.approval ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const duration = Date.now() - startedAt;
        const msg = err instanceof Error ? err.message : String(err);
        appendAudit({
          ts: new Date().toISOString(),
          instance_id: identity.instanceId,
          direction: "phone_returns_to_cc",
          kind: "tool_result",
          tool_name: toolName,
          approval: msg.includes("timeout") ? "timeout" : null,
          prompt_hash: sha256Hex(stableStringify(toolArgs)),
          duration_ms: duration,
          attachment_count: 0,
          attachment_bytes: 0,
          device_id: unicastResult.targetDevice ?? null,
          ...peerAuditField,
        }).catch((auditErr) =>
          process.stderr.write(
            `[hitl-channel] audit failed: ${auditErr instanceof Error ? auditErr.message : auditErr}\n`,
          ),
        );

        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: explainNoAnswer(toolName, msg, unicastResult.phone),
            },
          ],
        };
      }
    }

    throw new Error(`Unknown tool: ${req.params.name}`);
  });
}
