import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AcpClient,
  AcpRpcError,
  spawnAcpTransport,
  type AcpAgentCapabilities,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpContentBlock,
  type AcpMcpServer,
  type AcpPermissionOption,
  type AcpPermissionRequestParams,
  type AcpPermissionToolCall,
  type AcpSessionInfo,
  type AcpSessionModels,
  type AcpSessionUpdateParams,
  type AcpSystemPrompt,
  type AcpTransport,
} from "./acp_client.js";
import { appendAudit, sha256Hex, stableStringify } from "./audit.js";
import {
  broadcastReply,
  broadcastToCapable,
  clearVoiceModeForDevice,
  deliverChoicesFrame,
  getClientDeviceKey,
  getVoiceModeEpoch,
  isVoiceModeActive,
  processAttachments,
  replyBuffer,
  sendControlToClient,
  unicastFrame,
  wsSendAccepted,
  type BroadcastReplyOptions,
  type InboundHandlers,
  type InboundMessage,
} from "./http_bridge.js";
import { DAEMON_INSTRUCTIONS } from "./mcp_instructions.js";
import { prependVoiceModePrefix } from "./notification.js";
import type {
  P2pRunEventKind,
  P2pThreadOwner,
  P2pVerifiedRequest,
} from "./p2p_thread_owner.js";
import { WorkerOutbox } from "./reply_buffer.js";
import type {
  ChannelModelInfo,
  ChannelSlashCommand,
  ChoicesSettledFrame,
  CommandsListFrame,
  HitlAttachment,
  HitlWebSocket,
  HostRunAckFrame,
  HostRunCancelFrame,
  HostRunEventFrame,
  HostRunMessageFrame,
  HostRunStartFrame,
  ModelsStateFrame,
  P2pRunContext,
  P2pToolProgressPayload,
  PhoneRunWakeFrame,
  QuestionAnswer,
  QuestionSpec,
  RecentTurnSummary,
  SessionErrorFrame,
  SessionListEntry,
  SessionListFrame,
  SessionSwitchedFrame,
  StreamDeltaFrame,
  ToolProgressFrame,
  ToolStepStatus,
  ToolStepSummary,
  TurnStateFrame,
  TurnStateValue,
  WorkerSessionContext,
} from "./types.js";

export type McpTransportMode = "auto" | "http" | "stdio";
export type SystemPromptStrategy =
  | "agy_meta"
  | "acp_system_prompt"
  | "first_prompt_prefix";
export type MidTurnSteerStrategy = "concurrent_prompt" | "queue_only";

export interface HarnessDefinition {
  name: string;
  command: string;
  args: string[];
  skipPermissionsArgs?: string[];
  fallbackCommand?: string;
  fallbackArgs?: string[];
  commandEnvVar?: string;
  defaultPort: number;
  defaultMcpTransport: "http" | "stdio";
  mcpServerName: string;
  autoAllowPrefixes: string[];
  matchBareTitlePrefix: boolean;
  concurrentSessions: boolean;
  midTurnSteerStrategy: MidTurnSteerStrategy;
  systemPromptStrategy: SystemPromptStrategy;
  buildSystemPromptMeta?: (instructions: string) => Record<string, unknown>;
}

export const HARNESS_REGISTRY: Record<string, HarnessDefinition> = {
  agy: {
    name: "agy",
    command: "agy",
    args: ["acp"],
    skipPermissionsArgs: ["--dangerously-skip-permissions"],
    commandEnvVar: "HITL_AGY_BIN",
    defaultPort: 8790,
    defaultMcpTransport: "http",
    mcpServerName: "hitl-channel",
    autoAllowPrefixes: ["mcp_hitl-channel_"],
    matchBareTitlePrefix: false,
    concurrentSessions: true,
    midTurnSteerStrategy: "concurrent_prompt",
    systemPromptStrategy: "agy_meta",
    buildSystemPromptMeta(instructions: string) {
      return {
        antigravity: {
          systemPrompt: {
            append: instructions,
          },
        },
      };
    },
  },
  codex: {
    name: "codex",
    command: "codex-acp",
    args: [],
    fallbackCommand: "npx",
    fallbackArgs: ["-y", "@agentclientprotocol/codex-acp"],
    commandEnvVar: "HITL_CODEX_ACP_BIN",
    defaultPort: 8791,
    defaultMcpTransport: "http",
    mcpServerName: "hitl-channel",
    autoAllowPrefixes: ["mcp.hitl-channel."],
    matchBareTitlePrefix: true,
    concurrentSessions: true,
    midTurnSteerStrategy: "queue_only",
    systemPromptStrategy: "acp_system_prompt",
  },
  hermes: {
    name: "hermes",
    command: "hermes",
    args: ["acp"],
    commandEnvVar: "HITL_HERMES_BIN",
    defaultPort: 8792,
    defaultMcpTransport: "http",
    mcpServerName: "hitl-channel",
    autoAllowPrefixes: ["mcp__hitl_channel__"],
    matchBareTitlePrefix: true,
    concurrentSessions: false,
    midTurnSteerStrategy: "queue_only",
    systemPromptStrategy: "first_prompt_prefix",
  },
};

export function resolveHarnessLaunch(
  def: HarnessDefinition,
  env: NodeJS.ProcessEnv = process.env,
  whichFn: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
  opts?: { dangerouslySkipPermissions?: boolean },
): { command: string; args: string[] } {
  const extraArgs =
    opts?.dangerouslySkipPermissions && def.skipPermissionsArgs?.length
      ? def.skipPermissionsArgs
      : [];
  if (def.commandEnvVar) {
    const override = env[def.commandEnvVar]?.trim();
    if (override) {
      return { command: override, args: [...def.args, ...extraArgs] };
    }
  }
  if (!def.fallbackCommand || whichFn(def.command)) {
    return { command: def.command, args: [...def.args, ...extraArgs] };
  }
  return {
    command: def.fallbackCommand,
    args: [...(def.fallbackArgs ?? def.args), ...extraArgs],
  };
}

const SHELL_COMMAND_KEYS = ["command", "CommandLine", "cmd", "script"] as const;
const PERMISSION_SUMMARY_KEYS = ["toolSummary", "summary", "description"] as const;
const PERMISSION_NOISE_KEYS = new Set([
  "waitmsbeforeasync",
  "safetoautorun",
  "blocking",
  "timeout",
  "timeoutms",
  "timeout_ms",
  "timeout_seconds",
]);
const MAX_PERMISSION_FALLBACK_KEYS = 4;
const MAX_PERMISSION_PROMPT_CHARS = 300;

function isCommandFieldValue(value: unknown): boolean {
  if (typeof value === "string") return true;
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string")
  );
}

function hasCommandField(rawInput: unknown): boolean {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return false;
  }
  const obj = rawInput as Record<string, unknown>;
  return SHELL_COMMAND_KEYS.some((key) => isCommandFieldValue(obj[key]));
}

function evaluateOwnHitlCandidate(
  candidate: AcpPermissionToolCall,
  autoAllowPrefixes: string[],
  matchBareTitlePrefix: boolean,
  extraRawInput?: unknown,
): { decided: boolean; allowed: boolean } {
  const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  const isShellCommand =
    hasCommandField(candidate.rawInput) || hasCommandField(extraRawInput);

  if (name.length > 0) {
    return {
      decided: true,
      allowed:
        autoAllowPrefixes.some((prefix) => name.startsWith(prefix)) &&
        !isShellCommand,
    };
  }
  if (title.length > 0) {
    const matchesRunPrefix = autoAllowPrefixes.some((prefix) =>
      title.startsWith(`Run ${prefix}`),
    );
    const matchesBarePrefix =
      matchBareTitlePrefix &&
      autoAllowPrefixes.some((prefix) => title.startsWith(prefix));
    return {
      decided: true,
      allowed: (matchesRunPrefix || matchesBarePrefix) && !isShellCommand,
    };
  }
  return { decided: false, allowed: false };
}

/**
 * Fail-closed check for whether a `session/request_permission` belongs to the
 * daemon's own injected HITL MCP tools (which the phone already gates with its
 * trust-tier sheets).
 */
export function isOwnHitlTool(
  toolCall: AcpPermissionToolCall,
  autoAllowPrefixes: string[],
  opts?: {
    matchBareTitlePrefix?: boolean;
    correlatedToolCall?: AcpPermissionToolCall;
  },
): boolean {
  const matchBare = opts?.matchBareTitlePrefix ?? false;
  const direct = evaluateOwnHitlCandidate(
    toolCall,
    autoAllowPrefixes,
    matchBare,
    opts?.correlatedToolCall?.rawInput,
  );
  if (direct.decided) {
    return direct.allowed;
  }
  if (opts?.correlatedToolCall) {
    const correlated = evaluateOwnHitlCandidate(
      opts.correlatedToolCall,
      autoAllowPrefixes,
      matchBare,
      toolCall.rawInput,
    );
    if (correlated.decided) {
      return correlated.allowed;
    }
  }
  return false;
}

export function extractWorkflowDelegationMessageId(text: string): string | null {
  const match = text.match(
    /<workflow_delegation\b[^>]*\bmessage_id\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i,
  );
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

/**
 * Resolves the fallback reply text for an ACP prompt turn that finished with
 * no text chunks (`collected.length === 0`) and was not cancelled by command.
 * Returns `null` when no standalone reply should be emitted (interactive
 * permission denial or empty `end_turn`, where `choices_settled` and
 * `turn_state(idle)` settle the chat cleanly without exposing raw `stopReason`).
 */
export function resolveEmptyTurnFallbackText(opts: {
  isDelegation: boolean;
  permissionDenied: boolean;
  stopReason: string;
  replyToolCalled?: boolean;
}): string | null {
  if (opts.isDelegation) {
    if (opts.permissionDenied) return "Permission denied.";
    if (opts.stopReason === "cancelled") return "Cancelled.";
    return "Completed without text output.";
  }
  if (
    opts.replyToolCalled ||
    opts.permissionDenied ||
    opts.stopReason === "end_turn"
  ) {
    return null;
  }
  if (opts.stopReason === "cancelled") {
    return "⏹ cancelled";
  }
  return "Stopped.";
}

/**
 * Returns true when an ACP RPC error definitively indicates a missing session or
 * trajectory (as opposed to an unsupported RPC/method error that should fall
 * back to `session/resume`).
 */
export function isSessionNotFoundError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("method not found")) {
    return false;
  }
  return (
    msg.includes("not_found") ||
    msg.includes("not found") ||
    msg.includes("does not exist") ||
    msg.includes("enoent")
  );
}

function deriveToolName(
  toolCall: AcpPermissionToolCall,
  correlated?: AcpPermissionToolCall,
): string {
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  if (name.length > 0) return name;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (title.length > 0) {
    return title.startsWith("Run ") ? title.slice(4).trim() : title;
  }
  if (correlated) {
    const corrName = typeof correlated.name === "string" ? correlated.name.trim() : "";
    if (corrName.length > 0) return corrName;
    const corrTitle =
      typeof correlated.title === "string" ? correlated.title.trim() : "";
    if (corrTitle.length > 0) {
      return corrTitle.startsWith("Run ") ? corrTitle.slice(4).trim() : corrTitle;
    }
  }
  if (typeof toolCall.kind === "string" && toolCall.kind.trim().length > 0) {
    return toolCall.kind.trim();
  }
  return "unknown_tool";
}

function oneLineSummary(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  try {
    return JSON.stringify(value).replace(/\s+/g, " ").trim();
  } catch {
    return String(value).replace(/\s+/g, " ").trim();
  }
}

function collapseOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function formatScalarValue(value: unknown): string | null {
  if (typeof value === "string") {
    const cleaned = collapseOneLine(value);
    return cleaned.length > 0 ? cleaned : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function extractCommandText(obj: Record<string, unknown>): string {
  for (const key of SHELL_COMMAND_KEYS) {
    const val = obj[key];
    if (typeof val === "string") {
      const cleaned = collapseOneLine(val);
      if (cleaned.length > 0) return cleaned;
    } else if (
      Array.isArray(val) &&
      val.length > 0 &&
      val.every((item) => typeof item === "string")
    ) {
      const cleaned = collapseOneLine(val.join(" "));
      if (cleaned.length > 0) return cleaned;
    }
  }
  return "";
}

function extractSummaryText(obj: Record<string, unknown>): string {
  for (const key of PERMISSION_SUMMARY_KEYS) {
    const val = obj[key];
    if (typeof val === "string") {
      const cleaned = collapseOneLine(val);
      if (cleaned.length > 0) return cleaned;
    }
  }
  return "";
}

function formatPermissionInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return "";
  if (typeof rawInput === "string") {
    return collapseOneLine(rawInput);
  }
  if (typeof rawInput === "number" || typeof rawInput === "boolean") {
    return formatScalarValue(rawInput) ?? "";
  }
  if (Array.isArray(rawInput)) {
    const items: string[] = [];
    for (const item of rawInput) {
      const scalar = formatScalarValue(item);
      if (scalar !== null) {
        items.push(scalar);
        if (items.length >= MAX_PERMISSION_FALLBACK_KEYS) break;
      }
    }
    return items.join(", ");
  }
  if (typeof rawInput !== "object") {
    return "";
  }

  const obj = rawInput as Record<string, unknown>;
  const command = extractCommandText(obj);
  const summary = extractSummaryText(obj);

  if (command.length > 0) {
    if (summary.length > 0 && summary !== command) {
      return `${command} — ${summary}`;
    }
    return command;
  }

  const excludedKeys = new Set<string>([
    ...SHELL_COMMAND_KEYS,
    ...PERMISSION_SUMMARY_KEYS,
  ]);
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (excludedKeys.has(key) || PERMISSION_NOISE_KEYS.has(key.toLowerCase())) {
      continue;
    }
    const scalar = formatScalarValue(value);
    if (scalar !== null) {
      pairs.push(`${key}: ${scalar}`);
      if (pairs.length >= MAX_PERMISSION_FALLBACK_KEYS) break;
    }
  }

  if (pairs.length > 0 && summary.length > 0) {
    return `${pairs.join(", ")} — ${summary}`;
  }
  if (summary.length > 0) {
    return summary;
  }
  return pairs.join(", ");
}

/**
 * Format an ACP `session/request_permission` prompt into a concise human-readable
 * body capped at 300 characters without emitting raw JSON objects.
 */
export function formatPermissionPrompt(
  toolCall: AcpPermissionToolCall,
  correlated?: AcpPermissionToolCall,
): string {
  const ownTitle =
    typeof toolCall.title === "string" ? collapseOneLine(toolCall.title) : "";
  const corrTitle =
    correlated && typeof correlated.title === "string"
      ? collapseOneLine(correlated.title)
      : "";
  const title =
    ownTitle || corrTitle || collapseOneLine(deriveToolName(toolCall, correlated));
  const rawInput =
    toolCall.rawInput !== undefined ? toolCall.rawInput : correlated?.rawInput;
  const inputSummary = formatPermissionInput(rawInput);

  let raw: string;
  if (!inputSummary) {
    raw = title;
  } else if (
    inputSummary === title ||
    inputSummary.startsWith(`${title} — `)
  ) {
    raw = inputSummary;
  } else {
    raw = `${title}: ${inputSummary}`;
  }

  return raw.length > MAX_PERMISSION_PROMPT_CHARS
    ? `${raw.slice(0, MAX_PERMISSION_PROMPT_CHARS - 3)}...`
    : raw;
}

function formatRelativeTime(isoOrDate: string | undefined, nowMs: number): string {
  if (!isoOrDate) return "unknown";
  const ts = Date.parse(isoOrDate);
  if (!Number.isFinite(ts)) return "unknown";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

function expandHomeAndResolve(rawPath: string, baseDir: string): string {
  const home = process.env.HOME?.trim() || homedir();
  if (rawPath === "~") {
    return home;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return resolvePath(join(home, rawPath.slice(2)));
  }
  return resolvePath(baseDir, rawPath);
}

const MAX_RECENT_TURNS = 6;
const MAX_RECENT_TURN_CHARS = 1200;
const MAX_RECENT_TURNS_BYTES = 8 * 1024;
const MAX_SESSION_LIST_SIZE = 50;
const MAX_RECENT_CWDS = 8;
const DEFAULT_SESSION_LOAD_TIMEOUT_MS = 10_000;
const DEFAULT_STREAM_COALESCE_MS = 75;
const DEFAULT_REACTIVE_SEGMENT_QUIET_MS = 8_000;
const MAX_STREAM_DELTA_FRAME_BYTES = 16 * 1024;
const MAX_TURN_DELTA_BYTES = 256 * 1024;
const MAX_RECONNECT_SNAPSHOT_BYTES = 128 * 1024;
const MAX_TOOL_STEPS = 32;
const MAX_EPHEMERAL_TOOL_SUMMARY_CHARS = 512;
const MAX_DURABLE_TOOL_SUMMARY_CHARS = 256;
const MAX_MODELS_COUNT = 100;
const MAX_MODEL_ID_CHARS = 128;
const MAX_MODEL_NAME_CHARS = 128;
const MAX_MODEL_DESC_CHARS = 200;
const MAX_COMMANDS_COUNT = 200;
const MAX_CMD_NAME_CHARS = 64;
const MAX_CMD_DESC_CHARS = 200;
const MAX_CMD_HINT_CHARS = 80;

const DAEMON_SLASH_COMMANDS: ReadonlyArray<ChannelSlashCommand> = [
  {
    name: "help",
    description: "Show available daemon commands",
    source: "daemon",
  },
  {
    name: "new",
    description: "Start a new session",
    inputHint: "[harness] [cwd]",
    source: "daemon",
  },
  {
    name: "sessions",
    description: "List recent sessions",
    source: "daemon",
  },
  {
    name: "resume",
    description: "Switch to and resume a session",
    inputHint: "<n|id>",
    source: "daemon",
  },
  {
    name: "cancel",
    description: "Cancel pending approvals and stop the running turn",
    source: "daemon",
  },
  {
    name: "status",
    description: "Show harness, active session, turn, queue, and approvals",
    source: "daemon",
  },
];

const RESERVED_DAEMON_COMMAND_NAMES = new Set(
  DAEMON_SLASH_COMMANDS.map((cmd) => cmd.name),
);

type ModelSelectionMethod = "set_model" | "set_config_option";

interface SessionModelState {
  selectionMethod: ModelSelectionMethod;
  configOptionId?: string;
  currentModelId: string | null;
  allAvailableModels: ChannelModelInfo[];
  availableModels: ChannelModelInfo[];
  knownModelIds: Set<string>;
}

interface ReplayCaptureBuffer {
  turns: RecentTurnSummary[];
  title?: string;
  detached: boolean;
}

function hasUnclosedCodeFence(text: string): boolean {
  return ((text.match(/```/g)?.length ?? 0) % 2) !== 0;
}

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end--;
  }
  return text.slice(0, end);
}

function normalizeModelId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_ID_CHARS) return null;
  return trimmed;
}

function normalizeModelEntries(
  rawList: unknown,
  extract: (entry: Record<string, unknown>) => {
    rawId: unknown;
    rawName: unknown;
    rawDesc: unknown;
  },
): ChannelModelInfo[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: ChannelModelInfo[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const { rawId, rawName, rawDesc } = extract(item as Record<string, unknown>);
    if (typeof rawId !== "string") continue;
    const trimmedId = rawId.trim();
    if (!trimmedId) continue;
    // Preserve exact ACP modelId for session_set_model matching; skip over-limit IDs
    // rather than truncating into an unselectable identifier.
    if (trimmedId.length > MAX_MODEL_ID_CHARS) continue;
    const modelId = trimmedId;
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    const nameStr =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim()
        : modelId;
    const name = truncateChars(nameStr, MAX_MODEL_NAME_CHARS);
    const description =
      typeof rawDesc === "string" && rawDesc.trim().length > 0
        ? truncateChars(rawDesc.trim(), MAX_MODEL_DESC_CHARS)
        : undefined;
    out.push({
      modelId,
      name,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return out;
}

function normalizeChannelModels(rawList: unknown[]): ChannelModelInfo[] {
  return normalizeModelEntries(rawList, (entry) => ({
    rawId: entry.modelId,
    rawName: entry.name,
    rawDesc: entry.description,
  }));
}

function normalizeConfigOptionModels(
  options: AcpConfigOption["options"],
): ChannelModelInfo[] {
  return normalizeModelEntries(options, (entry) => ({
    rawId: entry.value,
    rawName: entry.name,
    rawDesc: entry.description,
  }));
}

function capAvailableModels(
  allModels: ChannelModelInfo[],
  currentModelId: string | null,
): ChannelModelInfo[] {
  const capped = allModels.slice(0, MAX_MODELS_COUNT);
  if (
    currentModelId &&
    capped.length === MAX_MODELS_COUNT &&
    !capped.some((m) => m.modelId === currentModelId)
  ) {
    const currentEntry = allModels.find((m) => m.modelId === currentModelId);
    if (currentEntry) {
      capped[MAX_MODELS_COUNT - 1] = currentEntry;
    }
  }
  return capped;
}

function findModelConfigOption(
  configOptions: AcpConfigOption[],
): AcpConfigOption | undefined {
  return (
    configOptions.find(
      (opt) => opt && typeof opt === "object" && opt.category === "model",
    ) ??
    configOptions.find(
      (opt) => opt && typeof opt === "object" && opt.id === "model",
    )
  );
}

function findTierConfigOption(
  configOptions: AcpConfigOption[],
): AcpConfigOption | undefined {
  return (
    configOptions.find(
      (opt) =>
        opt &&
        typeof opt === "object" &&
        (opt.category === "thought_level" ||
          opt.category === "reasoning_effort"),
    ) ??
    configOptions.find(
      (opt) =>
        opt &&
        typeof opt === "object" &&
        (opt.id === "thought_level" || opt.id === "reasoning_effort"),
    )
  );
}

function normalizeHostCommands(rawCommands: unknown): ChannelSlashCommand[] {
  if (!Array.isArray(rawCommands)) return [];
  const seen = new Set<string>();
  const out: ChannelSlashCommand[] = [];
  for (const item of rawCommands) {
    if (!item || typeof item !== "object") continue;
    const raw = item as AcpAvailableCommand;
    if (typeof raw.name !== "string") continue;
    if (raw.name.trim().length === 0 || /\s/.test(raw.name)) continue;
    const stripped = raw.name.replace(/^\/+/, "");
    if (stripped.length === 0) continue;
    const name = truncateChars(stripped, MAX_CMD_NAME_CHARS);
    if (RESERVED_DAEMON_COMMAND_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    const description =
      typeof raw.description === "string" && raw.description.trim().length > 0
        ? truncateChars(raw.description.trim(), MAX_CMD_DESC_CHARS)
        : undefined;
    const hintRaw =
      raw.input && typeof raw.input === "object" && typeof raw.input.hint === "string"
        ? raw.input.hint.trim()
        : "";
    const inputHint =
      hintRaw.length > 0 ? truncateChars(hintRaw, MAX_CMD_HINT_CHARS) : undefined;
    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputHint !== undefined ? { inputHint } : {}),
      source: "host",
    });
  }
  return out;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = truncateChars(text, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return truncateChars(text, low);
}

function splitUtf8ByBytes(text: string, maxBytes: number): string[] {
  if (text.length === 0 || maxBytes <= 0) return [];
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const window = text.slice(offset, offset + maxBytes + 1);
    const piece = truncateUtf8Bytes(window, maxBytes);
    if (piece.length === 0) {
      break;
    }
    parts.push(piece);
    offset += piece.length;
  }
  return parts;
}

function mapToolStepStatus(
  rawStatus: unknown,
  sessionUpdate: string,
  existingStatus?: ToolStepStatus,
): ToolStepStatus {
  if (typeof rawStatus === "string") {
    const normalized = rawStatus.trim().toLowerCase();
    if (normalized === "pending" || normalized === "queued") {
      return "pending";
    }
    if (
      normalized === "in_progress" ||
      normalized === "in-progress" ||
      normalized === "running" ||
      normalized === "executing" ||
      normalized === "started"
    ) {
      return "in_progress";
    }
    if (
      normalized === "completed" ||
      normalized === "complete" ||
      normalized === "done" ||
      normalized === "success" ||
      normalized === "succeeded" ||
      normalized === "finished"
    ) {
      return "completed";
    }
    if (
      normalized === "failed" ||
      normalized === "error" ||
      normalized === "errored" ||
      normalized === "cancelled" ||
      normalized === "canceled" ||
      normalized === "denied" ||
      normalized === "rejected"
    ) {
      return "failed";
    }
  }
  if (existingStatus) {
    return existingStatus;
  }
  return sessionUpdate === "tool_call" ? "pending" : "in_progress";
}

function extractToolUpdateSummary(
  update: AcpSessionUpdateParams["update"],
): string | undefined {
  const candidates: unknown[] = [];
  if (update.summary !== undefined) candidates.push(update.summary);
  if (update.rawOutput !== undefined) candidates.push(update.rawOutput);
  if (update.error !== undefined) candidates.push(update.error);
  if (update.content !== undefined) {
    if (Array.isArray(update.content)) {
      const parts: string[] = [];
      for (const item of update.content) {
        if (typeof item === "string") {
          parts.push(item);
        } else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          if (typeof obj.text === "string") {
            parts.push(obj.text);
          } else if (
            obj.content &&
            typeof obj.content === "object" &&
            typeof (obj.content as Record<string, unknown>).text === "string"
          ) {
            parts.push(String((obj.content as Record<string, unknown>).text));
          }
        }
      }
      if (parts.length > 0) candidates.push(parts.join(" "));
    } else if (
      typeof update.content === "object" &&
      update.content !== null &&
      typeof update.content.text === "string"
    ) {
      candidates.push(update.content.text);
    } else {
      candidates.push(update.content);
    }
  }
  if (update.rawInput !== undefined) candidates.push(update.rawInput);

  for (const candidate of candidates) {
    const text = oneLineSummary(candidate);
    if (text.length > 0) return text;
  }
  return undefined;
}

function appendCapturedTurnChunk(
  capture: ReplayCaptureBuffer,
  role: "user" | "assistant",
  chunkText: string,
): void {
  if (capture.detached || chunkText.length === 0) return;
  const turns = capture.turns;
  const last = turns[turns.length - 1];
  if (last && last.role === role) {
    if (last.text.length < MAX_RECENT_TURN_CHARS) {
      last.text = truncateChars(last.text + chunkText, MAX_RECENT_TURN_CHARS);
    }
  } else {
    turns.push({
      role,
      text: truncateChars(chunkText, MAX_RECENT_TURN_CHARS),
    });
  }
  while (turns.length > MAX_RECENT_TURNS) {
    turns.shift();
  }
  while (
    turns.length > 1 &&
    Buffer.byteLength(JSON.stringify(turns), "utf8") > MAX_RECENT_TURNS_BYTES
  ) {
    turns.shift();
  }
  if (
    turns.length === 1 &&
    Buffer.byteLength(JSON.stringify(turns), "utf8") > MAX_RECENT_TURNS_BYTES
  ) {
    const overhead = Buffer.byteLength(
      JSON.stringify([{ role: turns[0]!.role, text: "" }]),
      "utf8",
    );
    turns[0]!.text = truncateUtf8Bytes(
      turns[0]!.text,
      Math.max(0, MAX_RECENT_TURNS_BYTES - overhead),
    );
  }
}

interface PendingPermission {
  rpcId: string | number;
  client: AcpClient;
  sessionId: string;
  acpSessionId: string | null;
  toolName: string;
  promptHash: string;
  frame: Record<string, unknown>;
  options: AcpPermissionOption[];
  resolved: boolean;
  isWorker: boolean;
  workerRunId?: string;
  choicesId?: string;
}

interface PendingWorkerMcpChoice {
  choicesId: string;
  runId: string;
  acpSessionId: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  questions?: QuestionSpec[];
  toolName?: string;
}

interface QueuedTurn {
  input: InboundMessage;
  isChoiceResponse: boolean;
  prebuiltPromptBlocks?: AcpContentBlock[];
}

interface QueuedSessionTurn {
  prompt: string;
  runId?: string;
  isFollowUp?: boolean;
  deviceKey?: string;
}

interface WorkerRunState {
  runId: string;
  acpSessionId: string;
  parentRunId: string | null;
  episodeRootRunId: string | null;
  dispatchDepth: number;
  messageHop: number;
  externalSessionKey?: string;
  cwd: string;
  streamDeltas?: boolean;
  cancelled: boolean;
  closeAfterCancel?: boolean;
  cancelReason?: string;
  terminalEmitted: boolean;
  ws?: HitlWebSocket;
  lastDeltaSeq: number;
  flushedSegmentCount: number;
  accumulatedReplyTexts: string[];
  accumulatedAttachments: HitlAttachment[];
  p2pContext?: P2pRunContext;
}

interface WorkerSessionEntry {
  sessionId: string;
  client: AcpClient;
  capabilities: AcpAgentCapabilities;
  cwd: string;
  externalSessionKey?: string;
  createdAt: number;
  lastActiveAt: number;
  activeRunId: string | null;
  closeAfterTurn?: boolean;
}

interface WorkerProcessEntry {
  id: string;
  client: AcpClient;
  capabilities: AcpAgentCapabilities;
  busySessionIds: Set<string>;
  sessionIds: Set<string>;
  lastUsedAt: number;
}

const DEFAULT_MAX_WORKER_SESSIONS = 8;
const DEFAULT_WORKER_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_WORKER_PROCESSES = 2;

function isConcurrencyBusyError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("cancelled") || msg.includes("canceled")) return false;
  return (
    msg.includes("turn_busy") ||
    msg.includes("busy") ||
    msg.includes("concurrent") ||
    msg.includes("already running") ||
    msg.includes("already active") ||
    msg.includes("in progress") ||
    msg.includes("single turn")
  );
}

interface RunningTurn {
  turnId: string;
  sessionId: string;
  isWorker?: boolean;
  workerRunId?: string;
  streamDeltas?: boolean;
  chunks: string[];
  delegationMessageId: string | null;
  clientMessageId: string | null;
  replyToolCalled: boolean;
  cancelledByCommand: boolean;
  permissionDenied: boolean;
  deltaSeq: number;
  pendingDeltaText: string;
  deltaTimer: ReturnType<typeof setTimeout> | null;
  segmentTimer: ReturnType<typeof setTimeout> | null;
  lastChunkAtMs: number | null;
  flushedSegmentCount: number;
  segmentRunningEmitted: boolean;
  lastFlushedReplyId: string | null;
  emittedDeltaBytes: number;
  deltaTruncated: boolean;
  toolSteps: Map<string, ToolStepSummary>;
  supersededByTurnId: string | null;
  workerSteeredWithinRun?: boolean;
  settled: boolean;
}

export type BroadcastReplyFn = (
  text: string,
  messageId?: string,
  agentId?: string,
  attachments?: HitlAttachment[],
  opts?: BroadcastReplyOptions,
) => string | number | void;

export interface AcpSessionManagerOptions {
  harness?: string;
  defaultCwd?: string;
  mcpUrl: string;
  mcpToken: string;
  mcpTransport?: McpTransportMode;
  cliScriptPath?: string;
  instanceId: string;
  onPairingCode?: (code: string) => void | Promise<void>;
  transportFactory?: (
    command: string,
    args: string[],
    opts?: { cwd?: string },
  ) => AcpTransport;
  broadcastReplyFn?: BroadcastReplyFn;
  broadcastToCapableFn?: typeof broadcastToCapable;
  sendControlToClientFn?: typeof sendControlToClient;
  unicastFrameFn?: typeof unicastFrame;
  deliverChoicesFrameFn?: typeof deliverChoicesFrame;
  commitReplyByIdFn?: (id: string) => boolean;
  auditFn?: typeof appendAudit;
  processAttachmentsFn?: typeof processAttachments;
  outOfTurnQuietMs?: number;
  crashWindowMs?: number;
  sessionLoadTimeoutMs?: number;
  streamCoalesceMs?: number;
  reactiveSegmentQuietMs?: number;
  nowMs?: () => number;
  agyConversationsDir?: string | null;
  concurrentSessions?: boolean;
  maxWorkerSessions?: number;
  workerIdleTtlMs?: number;
  maxWorkerProcesses?: number;
  workerOutboxPath?: string;
  workerGcIntervalMs?: number;
  dangerouslySkipPermissions?: boolean;
  p2pOwner?: P2pThreadOwner | null;
}

export class AcpSessionManager {
  readonly harness: HarnessDefinition;
  readonly defaultCwd: string;
  private readonly mcpUrl: string;
  private readonly mcpToken: string;
  private readonly mcpTransport: McpTransportMode;
  private readonly cliScriptPath: string;
  private readonly instanceId: string;
  private readonly onPairingCodeCb: (code: string) => void | Promise<void>;
  private readonly transportFactory: (
    command: string,
    args: string[],
    opts?: { cwd?: string },
  ) => AcpTransport;
  private readonly broadcastReplyFn: BroadcastReplyFn;
  private readonly broadcastToCapableFn: typeof broadcastToCapable;
  private readonly sendControlToClientFn: typeof sendControlToClient;
  private readonly unicastFrameFn: typeof unicastFrame;
  private readonly deliverChoicesFrameFn: typeof deliverChoicesFrame;
  private readonly commitReplyByIdFn: (id: string) => boolean;
  private readonly auditFn: typeof appendAudit;
  private readonly processAttachmentsFn: typeof processAttachments;
  private readonly outOfTurnQuietMs: number;
  private readonly crashWindowMs: number;
  private readonly sessionLoadTimeoutMs: number;
  private readonly streamCoalesceMs: number;
  private readonly reactiveSegmentQuietMs: number;
  private readonly nowMs: () => number;
  private readonly agyConversationsDir: string | null;
  private readonly concurrentSessions: boolean;
  private readonly maxWorkerSessions: number;
  private readonly workerIdleTtlMs: number;
  private readonly maxWorkerProcesses: number;
  private readonly dangerouslySkipPermissions: boolean;
  private p2pOwner: P2pThreadOwner | null = null;

  private client: AcpClient | null = null;
  private pendingClient: AcpClient | null = null;
  private startPromise: Promise<AcpClient> | null = null;
  private agentCapabilities: AcpAgentCapabilities = {};

  private activeSessionId: string | null = null;
  private activeSessionCwd: string | null = null;
  private activeSessionTitle: string | null = null;

  private turnBusy = false;
  private sessionOpInFlight = false;
  private steerPrepInFlight = false;
  private runningTurn: RunningTurn | null = null;
  private readonly runningTurns = new Map<string, RunningTurn>();
  private cancelRequestedBeforeTurn = false;
  private readonly queue: QueuedTurn[] = [];
  private readonly sessionQueues = new Map<string, QueuedSessionTurn[]>();
  private readonly pendingPermissions: PendingPermission[] = [];
  private readonly pendingPermissionsBySession = new Map<string, PendingPermission[]>();
  private readonly pendingWorkerMcpChoices = new Map<string, PendingWorkerMcpChoice>();
  private readonly openUserChoiceIds = new Set<string>();
  private readonly openUserChoiceSessionById = new Map<string, string | null>();
  private readonly lastDeviceBySession = new Map<string, string>();
  private legacyChoiceSeq = 0;
  private permSeq = 0;
  private turnSeq = 0;
  private segmentSeq = 0;
  private workerProcessSeq = 0;

  private readonly workerOutbox: WorkerOutbox;
  private readonly mcpBindings = new Map<string, string>();
  private readonly workerContextBySessionId = new Map<string, WorkerSessionContext>();
  private readonly workerSessions = new Map<string, WorkerSessionEntry>();
  private readonly workerRunsById = new Map<string, WorkerRunState>();
  private readonly workerCreatedSessionIds = new Set<string>();
  private readonly evictedWorkerSessionIds = new Set<string>();
  private readonly workerProcesses: WorkerProcessEntry[] = [];
  private readonly workerProcessWaiters: Array<() => void> = [];
  private readonly processedInboundEventIds = new Set<string>();
  private primarySerializesTurns = false;
  private workerGcTimer: ReturnType<typeof setInterval> | null = null;

  private outOfTurnChunks: string[] = [];
  private outOfTurnSessionId: string | null = null;
  private outOfTurnTimer: ReturnType<typeof setTimeout> | null = null;

  private lastListing: AcpSessionInfo[] = [];
  private sessionCatalog: AcpSessionInfo[] = [];
  private catalogMutationSeq = 0;
  private recentCwds: string[];
  private readonly loadingSessionIds = new Set<string>();
  private readonly inFlightSessionLoads = new Map<string, Promise<void>>();
  private readonly replayCaptureBuffers = new Map<string, ReplayCaptureBuffer>();
  private readonly instructionsDeliveredSessions = new Set<string>();
  private readonly createdSessionIds = new Set<string>();
  private readonly seenToolCalls = new Map<string, AcpPermissionToolCall>();
  private readonly sessionModelsMap = new Map<string, SessionModelState>();
  private readonly sessionCommandsMap = new Map<string, ChannelSlashCommand[]>();
  private static readonly MAX_SEEN_TOOL_CALLS = 500;
  private static readonly MAX_PROCESSED_INBOUND_EVENTS = 1000;

  private crashTimestamps: number[] = [];
  private restartStopped = false;
  private shuttingDown = false;

  constructor(opts: AcpSessionManagerOptions) {
    const harnessName = opts.harness ?? "agy";
    const def = HARNESS_REGISTRY[harnessName];
    if (!def) {
      throw new Error(`Unsupported harness '${harnessName}'`);
    }
    this.harness = def;
    this.defaultCwd = resolvePath(opts.defaultCwd ?? process.cwd());
    this.recentCwds = [this.defaultCwd];
    this.mcpUrl = opts.mcpUrl;
    this.mcpToken = opts.mcpToken;
    this.mcpTransport = opts.mcpTransport ?? "auto";
    this.cliScriptPath =
      opts.cliScriptPath ?? fileURLToPath(new URL("./cli.ts", import.meta.url));
    this.instanceId = opts.instanceId;
    this.onPairingCodeCb = opts.onPairingCode ?? (() => {});
    this.transportFactory = opts.transportFactory ?? spawnAcpTransport;
    this.broadcastReplyFn = opts.broadcastReplyFn ?? broadcastReply;
    this.broadcastToCapableFn = opts.broadcastToCapableFn ?? broadcastToCapable;
    this.sendControlToClientFn = opts.sendControlToClientFn ?? sendControlToClient;
    this.unicastFrameFn = opts.unicastFrameFn ?? unicastFrame;
    this.deliverChoicesFrameFn =
      opts.deliverChoicesFrameFn ??
      (opts.unicastFrameFn
        ? (frame, targetDevice) => {
            const res = opts.unicastFrameFn!(frame, targetDevice);
            return {
              delivered: res.delivered,
              deliveredCount: res.delivered ? 1 : 0,
              ...(res.targetDevice ? { targetDevice: res.targetDevice } : {}),
              targetDevices:
                res.delivered && res.targetDevice ? [res.targetDevice] : [],
              ...(res.error ? { error: res.error } : {}),
            };
          }
        : deliverChoicesFrame);
    this.commitReplyByIdFn =
      opts.commitReplyByIdFn ?? ((id) => replyBuffer.commitById(id));
    this.auditFn = opts.auditFn ?? appendAudit;
    this.processAttachmentsFn = opts.processAttachmentsFn ?? processAttachments;
    this.outOfTurnQuietMs = opts.outOfTurnQuietMs ?? 3000;
    this.crashWindowMs = opts.crashWindowMs ?? 60_000;
    this.sessionLoadTimeoutMs =
      opts.sessionLoadTimeoutMs ?? DEFAULT_SESSION_LOAD_TIMEOUT_MS;
    this.streamCoalesceMs =
      opts.streamCoalesceMs !== undefined && Number.isFinite(opts.streamCoalesceMs)
        ? Math.max(0, opts.streamCoalesceMs)
        : DEFAULT_STREAM_COALESCE_MS;
    this.reactiveSegmentQuietMs =
      opts.reactiveSegmentQuietMs !== undefined &&
      Number.isFinite(opts.reactiveSegmentQuietMs)
        ? Math.max(0, opts.reactiveSegmentQuietMs)
        : DEFAULT_REACTIVE_SEGMENT_QUIET_MS;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.concurrentSessions = opts.concurrentSessions ?? def.concurrentSessions;
    this.maxWorkerSessions = opts.maxWorkerSessions ?? DEFAULT_MAX_WORKER_SESSIONS;
    this.workerIdleTtlMs = opts.workerIdleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS;
    this.maxWorkerProcesses = opts.maxWorkerProcesses ?? DEFAULT_MAX_WORKER_PROCESSES;
    this.dangerouslySkipPermissions = opts.dangerouslySkipPermissions === true;
    this.p2pOwner = opts.p2pOwner ?? null;
    this.workerOutbox = new WorkerOutbox({
      instanceId: this.instanceId,
      filePath: opts.workerOutboxPath,
      now: this.nowMs,
    });
    if (this.workerIdleTtlMs > 0) {
      const intervalMs =
        opts.workerGcIntervalMs ??
        Math.min(60_000, Math.max(100, Math.floor(this.workerIdleTtlMs / 2)));
      this.workerGcTimer = setInterval(() => {
        void this.runWorkerGc();
      }, intervalMs);
      this.workerGcTimer.unref?.();
    }
    if (this.harness.name !== "agy") {
      this.agyConversationsDir = null;
    } else if (opts.agyConversationsDir !== undefined) {
      this.agyConversationsDir = opts.agyConversationsDir || null;
    } else if (opts.transportFactory) {
      this.agyConversationsDir = null;
    } else {
      this.agyConversationsDir = join(
        process.env.HOME?.trim() || homedir(),
        ".gemini",
        "antigravity-cli",
        "conversations",
      );
    }
  }

  getInboundHandlers(): InboundHandlers {
    return {
      onInbound: (input) => this.handleInbound(input),
      onPairingCode: (code) => this.onPairingCodeCb(code),
      onClientOpen: (send) => this.handleClientOpen(send),
      onClientHello: (ws) => this.handleClientHello(ws),
      onControlFrame: (ws, frame) => this.handleControlFrame(ws, frame),
    };
  }

  getAttributionSessionId(): string | null {
    return this.runningTurn?.sessionId ?? this.activeSessionId;
  }

  getActiveTurnId(): string | null {
    return this.runningTurn?.turnId ?? null;
  }

  private recordSessionDevice(
    sessionId: string | null | undefined,
    deviceId: string | undefined,
  ): void {
    if (
      typeof sessionId === "string" &&
      sessionId.length > 0 &&
      typeof deviceId === "string" &&
      deviceId.length > 0
    ) {
      this.lastDeviceBySession.set(sessionId, deviceId);
    }
  }

  getSessionDeviceId(acpSessionId?: string | null): string | undefined {
    const sid =
      typeof acpSessionId === "string" && acpSessionId.length > 0
        ? acpSessionId
        : this.getAttributionSessionId();
    if (!sid) return undefined;
    return this.lastDeviceBySession.get(sid);
  }

  effectiveMcpTransport(): "http" | "stdio" {
    if (this.mcpTransport === "http" || this.mcpTransport === "stdio") {
      return this.mcpTransport;
    }
    if (this.agentCapabilities.mcpCapabilities?.http === false) {
      return "stdio";
    }
    return this.harness.defaultMcpTransport;
  }

  onChoicesPresented(choiceId?: string, acpSessionId?: string | null): void {
    const id =
      typeof choiceId === "string" && choiceId.trim().length > 0
        ? choiceId.trim()
        : `__legacy_choice_${++this.legacyChoiceSeq}`;
    this.openUserChoiceIds.add(id);
    this.openUserChoiceSessionById.set(
      id,
      acpSessionId ?? this.activeSessionId ?? null,
    );
  }

  private clearOpenUserChoices(): void {
    for (const id of this.openUserChoiceIds) {
      this.commitReplyByIdFn(id);
    }
    this.openUserChoiceIds.clear();
    this.openUserChoiceSessionById.clear();
  }

  onReplySent(acpSessionId?: string | null): void {
    if (
      this.runningTurn &&
      (!acpSessionId || acpSessionId === this.runningTurn.sessionId)
    ) {
      this.runningTurn.replyToolCalled = true;
    }
    if (acpSessionId) {
      const turn = this.runningTurns.get(acpSessionId);
      if (turn) {
        turn.replyToolCalled = true;
      }
    }
  }

  getStateSnapshot() {
    return {
      activeSessionId: this.activeSessionId,
      activeSessionCwd: this.activeSessionCwd,
      activeSessionTitle: this.activeSessionTitle,
      turnBusy: this.turnBusy,
      queueDepth: this.queue.length,
      pendingPermissionCount: this.pendingPermissions.length,
      openUserChoices: this.openUserChoiceIds.size,
      outOfTurnBufferedLength: this.outOfTurnChunks.join("").length,
      lastListingCount: this.lastListing.length,
      restartStopped: this.restartStopped,
      workerSessionCount: this.workerSessions.size,
      workerOutboxSize: this.workerOutbox.size(),
      workerProcessCount: this.workerProcesses.length,
    };
  }

  private preMintMcpBindingId(): string {
    return globalThis.crypto.randomUUID();
  }

  private bindMcpSession(mcpBindingId: string, actualAcpSessionId: string): void {
    if (!mcpBindingId || !actualAcpSessionId) return;
    this.mcpBindings.set(mcpBindingId, actualAcpSessionId);
  }

  resolveBoundAcpSessionId(bindingId: string): string | null {
    return this.mcpBindings.get(bindingId) ?? null;
  }

  getWorkerContext(acpSessionId: string): WorkerSessionContext | null {
    return this.workerContextBySessionId.get(acpSessionId) ?? null;
  }

  getWorkerOutbox(): WorkerOutbox {
    return this.workerOutbox;
  }

  setP2pOwner(owner: P2pThreadOwner | null): void {
    this.p2pOwner = owner;
  }

  private isP2pWorkerTurn(turn: RunningTurn): boolean {
    return Boolean(
      turn.isWorker &&
        turn.workerRunId &&
        this.workerRunsById.get(turn.workerRunId)?.p2pContext,
    );
  }

  private isWorkerSession(sessionId: string): boolean {
    return (
      this.workerContextBySessionId.has(sessionId) ||
      this.workerSessions.has(sessionId) ||
      this.workerCreatedSessionIds.has(sessionId)
    );
  }

  private emitWorkerEvent(frame: HostRunEventFrame): HostRunEventFrame {
    const runState = this.workerRunsById.get(frame.run_id);
    if (runState?.p2pContext) {
      this.routeWorkerEventToP2pOwner(runState.p2pContext, frame);
      return frame;
    }
    const stored = this.workerOutbox.push(frame);
    this.broadcastToCapableFn(
      "peer_orchestration",
      stored as unknown as Record<string, unknown>,
    );
    return stored;
  }

  private routeWorkerEventToP2pOwner(
    p2pCtx: P2pRunContext,
    frame: HostRunEventFrame,
  ): void {
    if (!this.p2pOwner || !this.p2pOwner.isHealthy()) return;
    if (frame.kind === "outbox_compacted") return;
    const p2pKind = frame.kind as P2pRunEventKind;
    this.p2pOwner.dispatchRunEventToOwner(p2pCtx, {
      channelId: p2pCtx.channelId,
      runId: p2pCtx.runId,
      eventId: frame.event_id,
      kind: p2pKind,
      stopGeneration: p2pCtx.stopGeneration,
      acpSessionId: frame.acp_session_id || null,
      text: frame.text,
      output: frame.output,
      attachments: frame.attachments,
      error: frame.error,
      reason: frame.reason,
      choicesId: frame.choices_id ?? null,
      toolName: frame.tool_name ?? null,
      prompt: frame.prompt,
      options: frame.options,
      questions: frame.questions,
      segmentFinal: frame.segment_final,
      segmentId: frame.segment_id ?? null,
      turnId: frame.turn_id ?? null,
      segmentsFlushed: frame.segments_flushed,
    });
  }

  private drainWorkerOutboxToClient(ws: HitlWebSocket): number {
    if (!ws.data?.features?.has("peer_orchestration")) return 0;
    const entries = this.workerOutbox.peek();
    let sent = 0;
    for (const entry of entries) {
      if (ws.readyState !== 1) break;
      if (!wsSendAccepted(ws, entry.raw)) break;
      sent++;
    }
    return sent;
  }

  handleWorkerReplyTool(
    acpSessionId: string,
    text: string,
    attachments?: HitlAttachment[],
  ): boolean {
    const ctx = this.workerContextBySessionId.get(acpSessionId);
    if (!ctx) return false;
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    const hasReportAttachment =
      hasAttachments && attachments.some((a) => a.kind === "report");
    const runState = this.workerRunsById.get(ctx.runId);

    if (hasReportAttachment) {
      if (runState && !runState.terminalEmitted) {
        if (text.trim().length > 0) {
          runState.accumulatedReplyTexts.push(text);
        }
        runState.accumulatedAttachments.push(...attachments);
        return true;
      }
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: ctx.runId,
        acp_session_id: acpSessionId,
        kind: "agent_message",
        pinned: false,
        text,
        attachments: [...attachments],
        ts: new Date(this.nowMs()).toISOString(),
      });
      return true;
    }

    const attSuffix = hasAttachments
      ? ` (${attachments.length} attachment${attachments.length === 1 ? "" : "s"}: ${attachments.map((a) => a.fileName ?? a.type).join(", ")})`
      : "";
    this.emitWorkerEvent({
      type: "host_run_event",
      event_id: globalThis.crypto.randomUUID(),
      run_id: ctx.runId,
      acp_session_id: acpSessionId,
      kind: "agent_message",
      pinned: false,
      text: `${text}${attSuffix}`,
      ...(hasAttachments ? { attachments: [...attachments] } : {}),
      ts: new Date(this.nowMs()).toISOString(),
    });
    return true;
  }

  handleWorkerChoicesTool(
    acpSessionId: string,
    prompt: string,
    choices: string[],
    multiSelect: boolean,
  ): { handled: boolean; frameId?: string } {
    const ctx = this.workerContextBySessionId.get(acpSessionId);
    if (!ctx) return { handled: false };
    void multiSelect;
    const choicesId = `perm-${Date.now()}-${++this.permSeq}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const options = choices.map((label) => ({
      optionId: label,
      name: label,
      kind: "choice",
    }));
    this.pendingWorkerMcpChoices.set(choicesId, {
      choicesId,
      runId: ctx.runId,
      acpSessionId,
      options,
      toolName: "present_choices_to_hitl",
    });
    this.emitWorkerEvent({
      type: "host_run_event",
      event_id: globalThis.crypto.randomUUID(),
      run_id: ctx.runId,
      acp_session_id: acpSessionId,
      kind: "permission_request",
      pinned: true,
      choices_id: choicesId,
      tool_name: "present_choices_to_hitl",
      prompt,
      options,
      ts: new Date(this.nowMs()).toISOString(),
    });
    return { handled: true, frameId: choicesId };
  }

  handleWorkerQuestionsTool(
    acpSessionId: string,
    args: Record<string, unknown>,
  ): { handled: boolean; requestId?: string; error?: string } {
    const ctx = this.workerContextBySessionId.get(acpSessionId);
    if (!ctx) return { handled: false };
    const rawQuestions = args.questions;
    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
      return {
        handled: true,
        error: "`questions` must be a non-empty array",
      };
    }
    const questions: QuestionSpec[] = [];
    const promptLines: string[] = [];
    for (let i = 0; i < rawQuestions.length; i++) {
      const q = rawQuestions[i];
      if (!q || typeof q !== "object") {
        return {
          handled: true,
          error: `questions[${i}] must be an object`,
        };
      }
      const obj = q as Record<string, unknown>;
      const hdr =
        typeof obj.header === "string" && obj.header.trim().length > 0
          ? obj.header
          : `Q${i + 1}`;
      const text = typeof obj.question === "string" ? obj.question : "";
      const choices = Array.isArray(obj.choices)
        ? obj.choices.filter((c): c is string => typeof c === "string")
        : [];
      const spec: QuestionSpec = {
        header: hdr,
        question: text,
        choices,
        ...(typeof obj.multi_select === "boolean"
          ? { multi_select: obj.multi_select }
          : {}),
        ...(typeof obj.allow_other === "boolean"
          ? { allow_other: obj.allow_other }
          : {}),
      };
      questions.push(spec);
      promptLines.push(`${hdr}: ${text}`);
    }
    const requestId = globalThis.crypto.randomUUID();
    const firstChoices = questions[0]?.choices ?? [];
    const options = (firstChoices.length > 0 ? firstChoices : ["Approve", "Reject"]).map(
      (label) => ({
        optionId: label,
        name: label,
        kind: "choice",
      }),
    );
    this.pendingWorkerMcpChoices.set(requestId, {
      choicesId: requestId,
      runId: ctx.runId,
      acpSessionId,
      options,
      questions,
      toolName: "present_questions_to_hitl",
    });
    this.emitWorkerEvent({
      type: "host_run_event",
      event_id: globalThis.crypto.randomUUID(),
      run_id: ctx.runId,
      acp_session_id: acpSessionId,
      kind: "permission_request",
      pinned: true,
      choices_id: requestId,
      tool_name: "present_questions_to_hitl",
      prompt: promptLines.join("\n"),
      options,
      questions,
      ts: new Date(this.nowMs()).toISOString(),
    });
    return { handled: true, requestId };
  }

  private buildMcpServer(sessionIdHint?: string): AcpMcpServer {
    if (this.effectiveMcpTransport() === "stdio") {
      const env = [{ name: "HITL_MCP_SHIM_TOKEN", value: this.mcpToken }];
      if (sessionIdHint) {
        env.push({ name: "HITL_MCP_SHIM_SESSION_ID", value: sessionIdHint });
      }
      return {
        name: this.harness.mcpServerName,
        command: process.execPath,
        args: ["run", this.cliScriptPath, "mcp-shim", "--url", this.mcpUrl],
        env,
      };
    }

    const headers = [
      { name: "Authorization", value: `Bearer ${this.mcpToken}` },
    ];
    if (sessionIdHint) {
      headers.push({ name: "X-Hitl-Acp-Session-Id", value: sessionIdHint });
    }
    return {
      type: "http",
      name: this.harness.mcpServerName,
      url: this.mcpUrl,
      headers,
    };
  }

  private buildSessionInitExtensions(): {
    systemPrompt?: AcpSystemPrompt;
    _meta?: Record<string, unknown>;
  } {
    const out: {
      systemPrompt?: AcpSystemPrompt;
      _meta?: Record<string, unknown>;
    } = {};

    if (
      this.harness.systemPromptStrategy === "agy_meta" &&
      this.harness.buildSystemPromptMeta
    ) {
      out._meta = this.harness.buildSystemPromptMeta(DAEMON_INSTRUCTIONS);
    }

    if (
      this.harness.systemPromptStrategy === "acp_system_prompt" ||
      this.agentCapabilities.sessionCapabilities?.systemPrompt
    ) {
      out.systemPrompt = {
        mode: "append",
        content: [{ type: "text", text: DAEMON_INSTRUCTIONS }],
      };
    }

    return out;
  }

  private needsFirstPromptInstructions(sessionId: string): boolean {
    return (
      this.harness.systemPromptStrategy === "first_prompt_prefix" &&
      !this.agentCapabilities.sessionCapabilities?.systemPrompt &&
      !this.instructionsDeliveredSessions.has(sessionId)
    );
  }

  async start(): Promise<AcpClient> {
    return this.ensureClient();
  }

  private async ensureClient(): Promise<AcpClient> {
    if (this.client && !this.client.isClosed) {
      return this.client;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.shuttingDown) {
      throw new Error("Daemon is shutting down");
    }
    if (this.restartStopped) {
      throw new Error(
        `Harness ${this.harness.name} automatic restart stopped after repeated crashes`,
      );
    }

    this.startPromise = (async () => {
      const launch = resolveHarnessLaunch(this.harness, process.env, undefined, {
        dangerouslySkipPermissions: this.dangerouslySkipPermissions,
      });
      const transport = this.transportFactory(
        launch.command,
        launch.args,
        { cwd: this.defaultCwd },
      );
      const client = new AcpClient(transport);
      this.pendingClient = client;
      client.onSessionUpdate((params) => this.handleSessionUpdate(params));
      client.onPermissionRequest((id, params) =>
        this.handlePermissionRequest(client, id, params),
      );
      client.onExit((code, signal) => this.handleHarnessExit(client, code, signal));

      try {
        const initRes = await client.initialize();
        if (this.shuttingDown) {
          await client.close().catch(() => {});
          throw new Error("Daemon shut down during harness initialization");
        }
        this.agentCapabilities = initRes.agentCapabilities ?? {};
        this.client = client;
        this.pendingClient = null;
        return client;
      } catch (err) {
        this.pendingClient = null;
        await client.close().catch(() => {});
        throw err;
      }
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private emitReplyAudit(text: string, acpSessionId: string | null): void {
    this.auditFn({
      ts: new Date(this.nowMs()).toISOString(),
      instance_id: this.instanceId,
      direction: "cc_to_phone",
      kind: "reply",
      tool_name: null,
      approval: null,
      prompt_hash: sha256Hex(text),
      duration_ms: null,
      attachment_count: 0,
      attachment_bytes: 0,
      acp_session_id: acpSessionId,
    }).catch((err) =>
      process.stderr.write(
        `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
      ),
    );
  }

  private emitPermissionAudit(
    toolName: string,
    approval: "auto" | "user_approved" | "user_denied" | "cancelled",
    promptHash: string,
    acpSessionId: string | null,
  ): void {
    this.auditFn({
      ts: new Date(this.nowMs()).toISOString(),
      instance_id: this.instanceId,
      direction: "harness_to_phone",
      kind: "permission",
      tool_name: toolName,
      approval,
      prompt_hash: promptHash,
      duration_ms: null,
      attachment_count: 0,
      attachment_bytes: 0,
      acp_session_id: acpSessionId,
    }).catch((err) =>
      process.stderr.write(
        `[hitl-channel] audit failed: ${err instanceof Error ? err.message : err}\n`,
      ),
    );
  }

  private sendStandaloneReply(
    text: string,
    acpSessionId: string | null,
    messageId?: string,
    opts?: Omit<BroadcastReplyOptions, "acpSessionId">,
  ): string | null {
    const mergedOpts: BroadcastReplyOptions = {
      ...(acpSessionId ? { acpSessionId } : {}),
      ...(opts ?? {}),
    };
    const rawId = this.broadcastReplyFn(
      text,
      messageId,
      undefined,
      undefined,
      Object.keys(mergedOpts).length > 0 ? mergedOpts : undefined,
    );
    this.emitReplyAudit(text, acpSessionId);
    if (typeof rawId === "string" && rawId.length > 0) return rawId;
    if (typeof rawId === "number") return String(rawId);
    return null;
  }

  private computeTurnStateValue(): TurnStateValue {
    if (this.pendingPermissions.some((p) => !p.resolved)) {
      return "waiting_approval";
    }
    if (this.runningTurn !== null) {
      return "running";
    }
    return "idle";
  }

  private buildTurnStateFrame(opts?: {
    sessionId?: string | null;
    turnId?: string;
    state?: TurnStateValue;
    finalReplyId?: string | null;
  }): TurnStateFrame {
    const state = opts?.state ?? this.computeTurnStateValue();
    const sessionId =
      opts?.sessionId !== undefined
        ? opts.sessionId
        : (this.runningTurn?.sessionId ?? this.activeSessionId ?? null);
    const turnId = opts?.turnId ?? this.runningTurn?.turnId;
    return {
      type: "turn_state",
      sessionId,
      ...(turnId ? { turnId } : {}),
      state,
      queueDepth: this.queue.length,
      ...(opts?.finalReplyId !== undefined
        ? { finalReplyId: opts.finalReplyId }
        : {}),
    };
  }

  private emitTurnState(opts?: {
    sessionId?: string | null;
    turnId?: string;
    state?: TurnStateValue;
    finalReplyId?: string | null;
  }): void {
    const frame = this.buildTurnStateFrame(opts);
    this.broadcastToCapableFn(
      "streaming",
      frame as unknown as Record<string, unknown>,
    );
  }

  private clearTurnDeltaTimer(turn: RunningTurn): void {
    if (turn.deltaTimer) {
      clearTimeout(turn.deltaTimer);
      turn.deltaTimer = null;
    }
  }

  private clearTurnSegmentTimer(turn: RunningTurn): void {
    if (turn.segmentTimer) {
      clearTimeout(turn.segmentTimer);
      turn.segmentTimer = null;
    }
  }

  private hasPendingSessionApproval(sessionId: string): boolean {
    const sessPerms = this.pendingPermissionsBySession.get(sessionId);
    if (sessPerms && sessPerms.some((p) => !p.resolved)) return true;
    for (const choice of this.pendingWorkerMcpChoices.values()) {
      if (choice.acpSessionId === sessionId) return true;
    }
    return false;
  }

  private resetReactiveSegmentTimer(turn: RunningTurn): void {
    this.clearTurnSegmentTimer(turn);
    if (
      this.reactiveSegmentQuietMs <= 0 ||
      this.shuttingDown ||
      turn.settled ||
      turn.supersededByTurnId !== null ||
      turn.cancelledByCommand ||
      turn.chunks.length === 0
    ) {
      return;
    }
    turn.segmentTimer = setTimeout(() => {
      turn.segmentTimer = null;
      this.maybeFlushReactiveSegment(turn);
    }, this.reactiveSegmentQuietMs);
  }

  private ensure1on1SegmentRunningEmitted(turn: RunningTurn): void {
    if (turn.isWorker || turn.segmentRunningEmitted) return;
    turn.segmentRunningEmitted = true;
    this.emitTurnState({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      state: "running",
    });
    if (turn.toolSteps.size > 0) {
      this.emitToolProgressSnapshot(turn);
    }
  }

  private emitWorkerSegmentFinal(
    runState: WorkerRunState,
    turn: RunningTurn,
    text: string,
  ): void {
    const segmentId = `seg-${this.nowMs()}-${++this.segmentSeq}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
    runState.flushedSegmentCount++;
    this.emitWorkerEvent({
      type: "host_run_event",
      event_id: globalThis.crypto.randomUUID(),
      run_id: runState.runId,
      acp_session_id: turn.sessionId,
      kind: "agent_message",
      pinned: false,
      segment_final: true,
      segment_id: segmentId,
      turn_id: turn.turnId,
      text,
      ts: new Date(this.nowMs()).toISOString(),
    });
  }

  private maybeFlushReactiveSegment(turn: RunningTurn): boolean {
    this.clearTurnSegmentTimer(turn);
    if (
      this.shuttingDown ||
      turn.settled ||
      turn.supersededByTurnId !== null ||
      turn.cancelledByCommand ||
      turn.chunks.length === 0
    ) {
      return false;
    }
    if (this.runningTurns.get(turn.sessionId) !== turn) {
      return false;
    }
    if (!turn.isWorker && this.runningTurn !== turn) {
      return false;
    }
    if (this.hasPendingSessionApproval(turn.sessionId)) {
      return false;
    }

    const collected = turn.chunks.join("");
    if (collected.trim().length === 0 || hasUnclosedCodeFence(collected)) {
      return false;
    }

    this.flushPendingTurnDelta(turn);

    const completedToolSteps: ToolStepSummary[] = [];
    const carriedToolSteps = new Map<string, ToolStepSummary>();
    for (const [toolCallId, step] of turn.toolSteps.entries()) {
      if (step.status === "completed" || step.status === "failed") {
        completedToolSteps.push({ ...step });
      } else {
        carriedToolSteps.set(toolCallId, { ...step });
      }
    }

    if (turn.isWorker) {
      const runState = turn.workerRunId
        ? this.workerRunsById.get(turn.workerRunId)
        : undefined;
      if (!runState || runState.cancelled || runState.terminalEmitted) {
        return false;
      }
      this.emitWorkerSegmentFinal(runState, turn, collected);
      turn.chunks.length = 0;
      turn.lastChunkAtMs = null;
      turn.flushedSegmentCount++;
      turn.toolSteps = carriedToolSteps;
      turn.turnId = `wturn-${this.nowMs()}-${++this.turnSeq}`;
      turn.deltaSeq = Math.max(turn.deltaSeq, runState.lastDeltaSeq);
      turn.emittedDeltaBytes = 0;
      turn.deltaTruncated = false;
      turn.pendingDeltaText = "";
      if (carriedToolSteps.size > 0 && this.isP2pWorkerTurn(turn)) {
        this.emitToolProgressSnapshot(turn);
      }
      return true;
    }

    const prevTurnId = turn.turnId;
    const targetMsgId =
      turn.delegationMessageId ?? turn.clientMessageId ?? undefined;
    const flushedReplyId = this.sendStandaloneReply(
      collected,
      turn.sessionId,
      targetMsgId,
      {
        turnId: prevTurnId,
        isTurnFinal: true,
        ...(completedToolSteps.length > 0
          ? { toolSteps: completedToolSteps }
          : {}),
      },
    );
    turn.chunks.length = 0;
    turn.lastChunkAtMs = null;
    turn.flushedSegmentCount++;
    turn.lastFlushedReplyId = flushedReplyId;
    turn.toolSteps = carriedToolSteps;
    turn.turnId = `turn-${this.nowMs()}-${++this.turnSeq}`;
    turn.deltaSeq = 0;
    turn.emittedDeltaBytes = 0;
    turn.deltaTruncated = false;
    turn.pendingDeltaText = "";
    turn.segmentRunningEmitted = false;

    if (carriedToolSteps.size === 0) {
      this.emitTurnState({
        sessionId: turn.sessionId,
        turnId: prevTurnId,
        state: "idle",
        finalReplyId: flushedReplyId,
      });
    }
    return true;
  }

  private emitStreamDeltaFrame(
    turn: RunningTurn,
    delta: string,
    opts?: { truncated?: boolean },
  ): void {
    if (this.isP2pWorkerTurn(turn)) return;
    const seq = ++turn.deltaSeq;
    if (turn.isWorker && turn.workerRunId) {
      const runState = this.workerRunsById.get(turn.workerRunId);
      if (runState && seq > runState.lastDeltaSeq) {
        runState.lastDeltaSeq = seq;
      }
    }
    const frame: StreamDeltaFrame = {
      type: "stream_delta",
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      ...(turn.workerRunId ? { runId: turn.workerRunId } : {}),
      seq,
      delta,
      ...(opts?.truncated ? { truncated: true } : {}),
    };
    this.broadcastToCapableFn(
      "streaming",
      frame as unknown as Record<string, unknown>,
    );
  }

  private flushPendingTurnDelta(turn: RunningTurn): void {
    this.clearTurnDeltaTimer(turn);
    const pending = turn.pendingDeltaText;
    turn.pendingDeltaText = "";
    if (pending.length === 0 || turn.deltaTruncated) return;

    const remainingBytes = Math.max(
      0,
      MAX_TURN_DELTA_BYTES - turn.emittedDeltaBytes,
    );
    const pendingBytes = Buffer.byteLength(pending, "utf8");

    if (pendingBytes <= remainingBytes) {
      const slices = splitUtf8ByBytes(pending, MAX_STREAM_DELTA_FRAME_BYTES);
      for (const slice of slices) {
        turn.emittedDeltaBytes += Buffer.byteLength(slice, "utf8");
        this.emitStreamDeltaFrame(turn, slice);
      }
      return;
    }

    const allowed = truncateUtf8Bytes(pending, remainingBytes);
    const slices = splitUtf8ByBytes(allowed, MAX_STREAM_DELTA_FRAME_BYTES);
    turn.deltaTruncated = true;
    if (slices.length === 0) {
      this.emitStreamDeltaFrame(turn, "", { truncated: true });
      return;
    }
    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i]!;
      const isLast = i === slices.length - 1;
      turn.emittedDeltaBytes += Buffer.byteLength(slice, "utf8");
      this.emitStreamDeltaFrame(
        turn,
        slice,
        isLast ? { truncated: true } : undefined,
      );
    }
  }

  private queueStreamDelta(turn: RunningTurn, chunkText: string): void {
    if (chunkText.length === 0 || turn.deltaTruncated) return;
    turn.pendingDeltaText += chunkText;
    const totalBytes =
      turn.emittedDeltaBytes + Buffer.byteLength(turn.pendingDeltaText, "utf8");
    if (this.streamCoalesceMs <= 0 || totalBytes > MAX_TURN_DELTA_BYTES) {
      this.flushPendingTurnDelta(turn);
      return;
    }
    if (!turn.deltaTimer) {
      turn.deltaTimer = setTimeout(() => {
        turn.deltaTimer = null;
        if (this.runningTurns.get(turn.sessionId) === turn) {
          this.flushPendingTurnDelta(turn);
        }
      }, this.streamCoalesceMs);
    }
  }

  private handleRunningTurnToolUpdate(
    turn: RunningTurn,
    update: AcpSessionUpdateParams["update"],
  ): void {
    const toolCallId =
      typeof update.toolCallId === "string" ? update.toolCallId.trim() : "";
    if (!toolCallId) return;

    const existing = turn.toolSteps.get(toolCallId);
    const seen = this.seenToolCalls.get(`${turn.sessionId}:${toolCallId}`);

    const rawName =
      typeof update.name === "string" && update.name.trim().length > 0
        ? update.name.trim()
        : existing?.name;
    const name = rawName || deriveToolName(update, seen);

    const rawTitle =
      typeof update.title === "string" && update.title.trim().length > 0
        ? update.title.trim()
        : existing?.title;
    const title = rawTitle || name;

    const kind =
      typeof update.kind === "string" && update.kind.trim().length > 0
        ? update.kind.trim()
        : existing?.kind;

    const status = mapToolStepStatus(
      update.status,
      update.sessionUpdate,
      existing?.status,
    );

    const extractedSummary = extractToolUpdateSummary(update);
    const rawSummary = extractedSummary ?? existing?.summary;
    const ephemeralSummary = rawSummary
      ? truncateChars(rawSummary, MAX_EPHEMERAL_TOOL_SUMMARY_CHARS)
      : undefined;
    const durableSummary = rawSummary
      ? truncateChars(rawSummary, MAX_DURABLE_TOOL_SUMMARY_CHARS)
      : undefined;

    const durableStep: ToolStepSummary = {
      toolCallId,
      name,
      title,
      ...(kind ? { kind } : {}),
      status,
      ...(durableSummary ? { summary: durableSummary } : {}),
    };

    if (!turn.toolSteps.has(toolCallId) && turn.toolSteps.size >= MAX_TOOL_STEPS) {
      const oldestKey = turn.toolSteps.keys().next().value;
      if (oldestKey !== undefined) {
        turn.toolSteps.delete(oldestKey);
      }
    }
    turn.toolSteps.set(toolCallId, durableStep);

    this.emitToolProgress(turn, durableStep, ephemeralSummary);
  }

  private emitToolProgress(
    turn: RunningTurn,
    step: ToolStepSummary,
    summaryOverride?: string,
  ): void {
    const frame = this.buildToolProgressFrame(turn, step, summaryOverride);
    if (!this.isP2pWorkerTurn(turn)) {
      this.broadcastToCapableFn(
        "streaming",
        frame as unknown as Record<string, unknown>,
      );
      return;
    }

    const runState = turn.workerRunId
      ? this.workerRunsById.get(turn.workerRunId)
      : undefined;
    const p2pCtx = runState?.p2pContext;
    if (
      !p2pCtx ||
      !this.p2pOwner ||
      !this.p2pOwner.isHealthy() ||
      runState.cancelled ||
      runState.terminalEmitted
    ) {
      return;
    }

    const toolProgress: P2pToolProgressPayload = {
      toolCallId: frame.toolCallId,
      name: frame.name,
      title: frame.title,
      ...(frame.kind ? { kind: frame.kind } : {}),
      status: frame.status,
      ...(frame.summary ? { summary: frame.summary } : {}),
    };
    this.p2pOwner.dispatchRunEventToOwner(p2pCtx, {
      channelId: p2pCtx.channelId,
      runId: p2pCtx.runId,
      eventId: `ephemeral-tool-${globalThis.crypto.randomUUID()}`,
      kind: "tool_progress",
      stopGeneration: p2pCtx.stopGeneration,
      acpSessionId: turn.sessionId,
      toolProgress,
    });
  }

  private buildToolProgressFrame(
    turn: RunningTurn,
    step: ToolStepSummary,
    summaryOverride?: string,
  ): ToolProgressFrame {
    const summary =
      summaryOverride !== undefined ? summaryOverride : step.summary;
    return {
      type: "tool_progress",
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      ...(turn.workerRunId ? { runId: turn.workerRunId } : {}),
      toolCallId: step.toolCallId,
      name: step.name,
      title: step.title,
      ...(step.kind ? { kind: step.kind } : {}),
      status: step.status,
      ...(summary ? { summary } : {}),
    };
  }

  private emitToolProgressSnapshot(turn: RunningTurn): void {
    for (const step of turn.toolSteps.values()) {
      this.emitToolProgress(turn, step);
    }
  }

  private createRunningTurn(params: {
    turnId: string;
    sessionId: string;
    isWorker?: boolean;
    workerRunId?: string;
    streamDeltas?: boolean;
    delegationMessageId?: string | null;
    clientMessageId?: string | null;
    cancelledByCommand?: boolean;
    deltaSeq?: number;
    toolSteps?: Map<string, ToolStepSummary>;
  }): RunningTurn {
    return {
      turnId: params.turnId,
      sessionId: params.sessionId,
      ...(params.isWorker !== undefined ? { isWorker: params.isWorker } : {}),
      ...(params.workerRunId !== undefined
        ? { workerRunId: params.workerRunId }
        : {}),
      ...(params.streamDeltas !== undefined
        ? { streamDeltas: params.streamDeltas }
        : {}),
      chunks: [],
      delegationMessageId: params.delegationMessageId ?? null,
      clientMessageId: params.clientMessageId ?? null,
      replyToolCalled: false,
      cancelledByCommand: params.cancelledByCommand ?? false,
      permissionDenied: false,
      deltaSeq: params.deltaSeq ?? 0,
      pendingDeltaText: "",
      deltaTimer: null,
      segmentTimer: null,
      lastChunkAtMs: null,
      flushedSegmentCount: 0,
      segmentRunningEmitted: true,
      lastFlushedReplyId: null,
      emittedDeltaBytes: 0,
      deltaTruncated: false,
      toolSteps: params.toolSteps ?? new Map(),
      supersededByTurnId: null,
      settled: false,
    };
  }

  private finalizeToolSteps(
    turn: RunningTurn,
    cancelled: boolean,
  ): ToolStepSummary[] {
    const out: ToolStepSummary[] = [];
    for (const step of turn.toolSteps.values()) {
      if (step.status === "pending" || step.status === "in_progress") {
        out.push({
          ...step,
          status: "failed",
          summary: cancelled ? "Cancelled" : "Interrupted",
        });
      } else {
        out.push({ ...step });
      }
    }
    return out;
  }

  private emitChoicesSettled(params: {
    frameIds: string[];
    acpSessionId: string | null;
    reason: "cancelled" | "answered";
    selectedLabel?: string;
  }): void {
    if (params.frameIds.length === 0) return;
    for (const frameId of params.frameIds) {
      this.commitReplyByIdFn(frameId);
    }
    const frame: ChoicesSettledFrame = {
      type: "choices_settled",
      frameIds: params.frameIds,
      acpSessionId: params.acpSessionId,
      reason: params.reason,
      ...(params.selectedLabel ? { selectedLabel: params.selectedLabel } : {}),
    };
    this.broadcastToCapableFn(
      "choices_settled",
      frame as unknown as Record<string, unknown>,
    );
  }

  private touchRecentCwd(cwd: string): void {
    const trimmed = cwd.trim();
    if (!trimmed) return;
    const resolved = resolvePath(trimmed);
    this.recentCwds = [
      resolved,
      ...this.recentCwds.filter((d) => d !== resolved),
    ].slice(0, MAX_RECENT_CWDS);
  }

  private mergeListedCwds(sorted: AcpSessionInfo[]): void {
    for (const entry of sorted) {
      if (this.recentCwds.length >= MAX_RECENT_CWDS) break;
      if (typeof entry.cwd === "string" && entry.cwd.trim().length > 0) {
        const resolved = resolvePath(entry.cwd.trim());
        if (!this.recentCwds.includes(resolved)) {
          this.recentCwds.push(resolved);
        }
      }
    }
  }

  private sortSessionsDesc(sessions: AcpSessionInfo[]): AcpSessionInfo[] {
    return [...sessions].sort((a, b) => {
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });
  }

  private async readLocalAgySessionIds(): Promise<Set<string> | null> {
    if (!this.agyConversationsDir) {
      return null;
    }
    try {
      const entries = await readdir(this.agyConversationsDir);
      const ids = new Set<string>();
      for (const entry of entries) {
        if (entry.endsWith(".db") || entry.endsWith(".pb")) {
          const id = entry.slice(0, -3);
          if (id.length > 0) {
            ids.add(id);
          }
        }
      }
      return ids;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return null;
      }
      process.stderr.write(
        `[hitl-channel] failed to read agy conversations dir '${this.agyConversationsDir}': ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
      return null;
    }
  }

  private isKnownLocalSession(
    sessionId: string,
    localIds: Set<string>,
  ): boolean {
    return (
      localIds.has(sessionId) ||
      sessionId === this.activeSessionId ||
      this.createdSessionIds.has(sessionId)
    );
  }

  private async filterResumableSessions(
    sessions: AcpSessionInfo[],
  ): Promise<AcpSessionInfo[]> {
    const nonWorker = sessions.filter((s) => !this.isWorkerSession(s.sessionId));
    const localIds = await this.readLocalAgySessionIds();
    if (localIds === null) {
      return nonWorker;
    }
    return nonWorker.filter((s) => this.isKnownLocalSession(s.sessionId, localIds));
  }

  private async isLocallyResumableAgySession(
    sessionId: string,
  ): Promise<boolean> {
    const localIds = await this.readLocalAgySessionIds();
    if (localIds === null) {
      return true;
    }
    return this.isKnownLocalSession(sessionId, localIds);
  }

  private updateCatalogFromList(sessions: AcpSessionInfo[]): AcpSessionInfo[] {
    const sorted = this.sortSessionsDesc(sessions);
    this.sessionCatalog = sorted;
    this.catalogMutationSeq++;
    this.mergeListedCwds(sorted);
    return sorted;
  }

  private upsertCatalogSession(entry: AcpSessionInfo): void {
    const rest = this.sessionCatalog.filter(
      (s) => s.sessionId !== entry.sessionId,
    );
    this.sessionCatalog = this.sortSessionsDesc([entry, ...rest]);
    this.catalogMutationSeq++;
  }

  private buildSessionListFrame(requestId?: string): SessionListFrame {
    const sorted = this.sortSessionsDesc(
      this.sessionCatalog.filter((s) => !this.isWorkerSession(s.sessionId)),
    );
    let capped = sorted.slice(0, MAX_SESSION_LIST_SIZE);
    if (
      this.activeSessionId &&
      !capped.some((s) => s.sessionId === this.activeSessionId)
    ) {
      const activeEntry: AcpSessionInfo = sorted.find(
        (s) => s.sessionId === this.activeSessionId,
      ) ?? {
        sessionId: this.activeSessionId,
        ...(this.activeSessionTitle ? { title: this.activeSessionTitle } : {}),
        cwd: this.activeSessionCwd ?? this.defaultCwd,
      };
      if (capped.length >= MAX_SESSION_LIST_SIZE) {
        capped = [
          ...capped.slice(0, MAX_SESSION_LIST_SIZE - 1),
          activeEntry,
        ];
      } else {
        capped.push(activeEntry);
      }
    }

    const sessions: SessionListEntry[] = capped.map((s) => ({
      sessionId: s.sessionId,
      ...(typeof s.title === "string" && s.title.length > 0
        ? { title: s.title }
        : {}),
      ...(typeof s.cwd === "string" && s.cwd.length > 0 ? { cwd: s.cwd } : {}),
      ...(typeof s.updatedAt === "string" && s.updatedAt.length > 0
        ? { updatedAt: s.updatedAt }
        : {}),
    }));

    return {
      type: "session_list",
      sessions,
      activeSessionId: this.activeSessionId,
      defaultCwd: this.defaultCwd,
      recentCwds: [...this.recentCwds],
      ...(requestId ? { requestId } : {}),
    };
  }

  private buildModelsStateFrame(
    sessionId: string | null,
    requestId?: string,
  ): ModelsStateFrame {
    const state = sessionId ? this.sessionModelsMap.get(sessionId) : undefined;
    return {
      type: "models_state",
      sessionId,
      currentModelId: state?.currentModelId ?? null,
      availableModels: state ? [...state.availableModels] : [],
      ...(requestId ? { requestId } : {}),
    };
  }

  private buildCommandsListFrame(sessionId: string | null): CommandsListFrame {
    const hostCommands = sessionId
      ? (this.sessionCommandsMap.get(sessionId) ?? [])
      : [];
    const maxHost = Math.max(0, MAX_COMMANDS_COUNT - DAEMON_SLASH_COMMANDS.length);
    return {
      type: "commands_list",
      sessionId,
      commands: [...hostCommands.slice(0, maxHost), ...DAEMON_SLASH_COMMANDS],
    };
  }

  private broadcastModelsState(sessionId: string | null, requestId?: string): void {
    this.broadcastToCapableFn(
      "models",
      this.buildModelsStateFrame(sessionId, requestId) as unknown as Record<
        string,
        unknown
      >,
    );
  }

  private broadcastCommandsList(sessionId: string | null): void {
    this.broadcastToCapableFn(
      "commands",
      this.buildCommandsListFrame(sessionId) as unknown as Record<string, unknown>,
    );
  }

  private recordSessionMetadata(sessionId: string, res: unknown): void {
    if (!sessionId || !res || typeof res !== "object") return;
    const obj = res as {
      models?: AcpSessionModels;
      configOptions?: AcpConfigOption[];
    };

    const rawModels =
      obj.models && typeof obj.models === "object" ? obj.models : undefined;
    const normalizedFromModels = Array.isArray(rawModels?.availableModels)
      ? normalizeChannelModels(rawModels.availableModels)
      : [];

    if (normalizedFromModels.length > 0) {
      const currentModelId = normalizeModelId(rawModels?.currentModelId);
      this.sessionModelsMap.set(sessionId, {
        selectionMethod: "set_model",
        currentModelId,
        allAvailableModels: normalizedFromModels,
        availableModels: capAvailableModels(normalizedFromModels, currentModelId),
        knownModelIds: new Set(normalizedFromModels.map((m) => m.modelId)),
      });
      return;
    }

    const configOptions = Array.isArray(obj.configOptions)
      ? obj.configOptions
      : undefined;
    if (configOptions) {
      const modelOpt = findModelConfigOption(configOptions);
      if (modelOpt && Array.isArray(modelOpt.options)) {
        const normalizedFromConfig = normalizeConfigOptionModels(modelOpt.options);
        if (normalizedFromConfig.length > 0) {
          const currentModelId = normalizeModelId(modelOpt.currentValue);
          const configOptionId =
            typeof modelOpt.id === "string" && modelOpt.id.trim().length > 0
              ? modelOpt.id.trim()
              : "model";
          this.sessionModelsMap.set(sessionId, {
            selectionMethod: "set_config_option",
            configOptionId,
            currentModelId,
            allAvailableModels: normalizedFromConfig,
            availableModels: capAvailableModels(
              normalizedFromConfig,
              currentModelId,
            ),
            knownModelIds: new Set(normalizedFromConfig.map((m) => m.modelId)),
          });
        }
      }
    }
  }

  private broadcastSessionChange(opts?: {
    recentTurns?: RecentTurnSummary[];
    requestId?: string;
  }): void {
    const switchedFrame: SessionSwitchedFrame = {
      type: "session_switched",
      sessionId: this.activeSessionId,
      title: this.activeSessionTitle,
      cwd: this.activeSessionCwd,
      ...(opts?.recentTurns !== undefined
        ? { recentTurns: opts.recentTurns }
        : {}),
      ...(opts?.requestId ? { requestId: opts.requestId } : {}),
    };
    this.broadcastToCapableFn(
      "sessions",
      switchedFrame as unknown as Record<string, unknown>,
    );
    this.broadcastToCapableFn(
      "sessions",
      this.buildSessionListFrame() as unknown as Record<string, unknown>,
    );
    this.broadcastModelsState(this.activeSessionId);
    this.broadcastCommandsList(this.activeSessionId);
  }

  private commitActiveSessionSwitch(params: {
    sessionId: string;
    cwd: string;
    title: string | null;
    recentTurns?: RecentTurnSummary[];
    requestId?: string;
    senderDeviceId?: string;
  }): void {
    this.flushOutOfTurnBuffer();
    this.activeSessionId = params.sessionId;
    this.activeSessionCwd = params.cwd;
    this.activeSessionTitle = params.title;
    this.clearOpenUserChoices();
    this.recordSessionDevice(params.sessionId, params.senderDeviceId);
    this.touchRecentCwd(params.cwd);
    this.upsertCatalogSession({
      sessionId: params.sessionId,
      cwd: params.cwd,
      ...(params.title ? { title: params.title } : {}),
      updatedAt: new Date(this.nowMs()).toISOString(),
    });
    this.broadcastSessionChange({
      ...(params.recentTurns !== undefined
        ? { recentTurns: params.recentTurns }
        : {}),
      ...(params.requestId ? { requestId: params.requestId } : {}),
    });
  }

  private sendSessionError(
    ws: HitlWebSocket,
    err: Omit<SessionErrorFrame, "type">,
  ): void {
    const frame: SessionErrorFrame = {
      type: "session_error",
      action: err.action,
      code: err.code,
      message: err.message,
      ...(err.requestId ? { requestId: err.requestId } : {}),
    };
    const requiredFeature =
      err.action === "session_set_model" ? "models" : "sessions";
    this.sendControlToClientFn(
      ws,
      frame as unknown as Record<string, unknown>,
      requiredFeature,
    );
  }

  private handleClientHello(ws: HitlWebSocket): void {
    if (ws.data?.features?.has("sessions")) {
      this.sendControlToClientFn(
        ws,
        this.buildSessionListFrame() as unknown as Record<string, unknown>,
        "sessions",
      );
    }
    if (
      ws.data?.features?.has("models") &&
      this.activeSessionId &&
      this.sessionModelsMap.has(this.activeSessionId)
    ) {
      this.sendControlToClientFn(
        ws,
        this.buildModelsStateFrame(this.activeSessionId) as unknown as Record<
          string,
          unknown
        >,
        "models",
      );
    }
    if (ws.data?.features?.has("commands")) {
      this.sendControlToClientFn(
        ws,
        this.buildCommandsListFrame(this.activeSessionId) as unknown as Record<
          string,
          unknown
        >,
        "commands",
      );
    }
    if (ws.data?.features?.has("streaming")) {
      const turn = this.runningTurn;
      if (turn) {
        // Flush buffered deltas to already-connected clients before reading
        // deltaSeq, without sending a duplicate non-reset delta to this ws.
        const features = ws.data.features;
        features.delete("streaming");
        try {
          this.flushPendingTurnDelta(turn);
        } finally {
          features.add("streaming");
        }
      }

      const isQuietBetweenSegments =
        turn !== null &&
        !turn.segmentRunningEmitted &&
        turn.chunks.length === 0 &&
        turn.toolSteps.size === 0 &&
        !this.pendingPermissions.some((p) => !p.resolved);

      this.sendControlToClientFn(
        ws,
        (isQuietBetweenSegments
          ? this.buildTurnStateFrame({
              sessionId: turn.sessionId,
              state: "idle",
              finalReplyId: null,
            })
          : this.buildTurnStateFrame()) as unknown as Record<string, unknown>,
        "streaming",
      );

      if (turn && !isQuietBetweenSegments) {
        const accumulated = turn.chunks.join("");
        const totalBytes = Buffer.byteLength(accumulated, "utf8");
        const truncated = totalBytes > MAX_RECONNECT_SNAPSHOT_BYTES;
        const snapshot = truncated
          ? truncateUtf8Bytes(accumulated, MAX_RECONNECT_SNAPSHOT_BYTES)
          : accumulated;
        const snapshotFrame: StreamDeltaFrame = {
          type: "stream_delta",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          seq: turn.deltaSeq,
          delta: snapshot,
          reset: true,
          ...(truncated ? { truncated: true } : {}),
        };
        this.sendControlToClientFn(
          ws,
          snapshotFrame as unknown as Record<string, unknown>,
          "streaming",
        );

        for (const step of turn.toolSteps.values()) {
          const progressFrame = this.buildToolProgressFrame(turn, step);
          this.sendControlToClientFn(
            ws,
            progressFrame as unknown as Record<string, unknown>,
            "streaming",
          );
        }
      }

      for (const workerTurn of this.runningTurns.values()) {
        if (
          !workerTurn.isWorker ||
          !workerTurn.streamDeltas ||
          workerTurn.settled ||
          workerTurn === turn
        ) {
          continue;
        }
        const features = ws.data.features;
        const hadStreaming = features.delete("streaming");
        try {
          this.flushPendingTurnDelta(workerTurn);
        } finally {
          if (hadStreaming) {
            features.add("streaming");
          }
        }

        const accumulated = workerTurn.chunks.join("");
        if (accumulated.length > 0) {
          const totalBytes = Buffer.byteLength(accumulated, "utf8");
          const truncated = totalBytes > MAX_RECONNECT_SNAPSHOT_BYTES;
          const snapshot = truncated
            ? truncateUtf8Bytes(accumulated, MAX_RECONNECT_SNAPSHOT_BYTES)
            : accumulated;
          const snapshotFrame: StreamDeltaFrame = {
            type: "stream_delta",
            sessionId: workerTurn.sessionId,
            turnId: workerTurn.turnId,
            ...(workerTurn.workerRunId
              ? { runId: workerTurn.workerRunId }
              : {}),
            seq: workerTurn.deltaSeq,
            delta: snapshot,
            reset: true,
            ...(truncated ? { truncated: true } : {}),
          };
          this.sendControlToClientFn(
            ws,
            snapshotFrame as unknown as Record<string, unknown>,
            "streaming",
          );
        }

        for (const step of workerTurn.toolSteps.values()) {
          const progressFrame = this.buildToolProgressFrame(workerTurn, step);
          this.sendControlToClientFn(
            ws,
            progressFrame as unknown as Record<string, unknown>,
            "streaming",
          );
        }
      }
    }
    if (ws.data?.features?.has("peer_orchestration")) {
      this.drainWorkerOutboxToClient(ws);
    }
  }

  private async handleControlFrame(
    ws: HitlWebSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const frameType = typeof frame.type === "string" ? frame.type : undefined;
    const requestId =
      typeof frame.requestId === "string" && frame.requestId.trim().length > 0
        ? frame.requestId.trim()
        : undefined;

    if (frameType === "session_list_request") {
      if (!this.turnBusy && !this.sessionOpInFlight) {
        const seqBefore = this.catalogMutationSeq;
        try {
          const client = await this.ensureClient();
          try {
            const res = await client.sessionList({});
            const filtered = await this.filterResumableSessions(
              res.sessions ?? [],
            );
            // Skip overwriting if a concurrent session_new/session_resume
            // updated the catalog while session/list was in flight.
            if (
              this.catalogMutationSeq === seqBefore &&
              !this.turnBusy &&
              !this.sessionOpInFlight
            ) {
              this.updateCatalogFromList(filtered);
            }
          } catch {
            // Gracefully reuse cached listing when session/list is unsupported or fails
          }
        } catch (err) {
          if (this.sessionCatalog.length === 0 && !this.activeSessionId) {
            this.sendSessionError(ws, {
              action: "session_list_request",
              code: "load_failed",
              message: err instanceof Error ? err.message : String(err),
              requestId,
            });
            return;
          }
        }
      }
      this.sendControlToClientFn(
        ws,
        this.buildSessionListFrame(requestId) as unknown as Record<string, unknown>,
        "sessions",
      );
      return;
    }

    if (frameType === "session_new") {
      await this.handleWsSessionNew(ws, frame, requestId);
      return;
    }

    if (frameType === "session_resume") {
      await this.handleWsSessionResume(ws, frame, requestId);
      return;
    }

    if (frameType === "cancel_turn") {
      const requestedSessionId =
        typeof frame.sessionId === "string" && frame.sessionId.trim().length > 0
          ? frame.sessionId.trim()
          : undefined;
      this.cancelActiveTurn({
        notifyWhenIdle: false,
        sessionIdFilter: requestedSessionId,
        senderDeviceId: ws.data?.tokenHash,
      });
      return;
    }

    if (frameType === "session_set_model") {
      await this.handleWsSessionSetModel(ws, frame, requestId);
      return;
    }

    if (frameType === "host_run_start") {
      await this.handleHostRunStart(ws, frame as unknown as HostRunStartFrame);
      return;
    }

    if (frameType === "host_run_message") {
      await this.handleHostRunMessage(ws, frame as unknown as HostRunMessageFrame);
      return;
    }

    if (frameType === "host_run_cancel") {
      await this.handleHostRunCancel(ws, frame as unknown as HostRunCancelFrame);
      return;
    }

    if (frameType === "host_run_ack") {
      this.handleHostRunAck(frame as unknown as HostRunAckFrame);
      return;
    }

    if (frameType === "phone_run_wake") {
      await this.handlePhoneRunWake(ws, frame as unknown as PhoneRunWakeFrame);
      return;
    }
  }

  private async handleWsSessionSetModel(
    ws: HitlWebSocket,
    frame: Record<string, unknown>,
    requestId?: string,
  ): Promise<void> {
    if (this.turnBusy || this.sessionOpInFlight) {
      this.sendSessionError(ws, {
        action: "session_set_model",
        code: "turn_busy",
        message: this.turnBusy
          ? "Cannot switch models while a turn is running."
          : "Another session operation is currently in progress.",
        requestId,
      });
      return;
    }

    const rawModelId =
      typeof frame.modelId === "string" ? frame.modelId.trim() : "";
    if (!rawModelId || rawModelId.length > MAX_MODEL_ID_CHARS) {
      this.sendSessionError(ws, {
        action: "session_set_model",
        code: "invalid_model",
        message: !rawModelId
          ? "modelId is required."
          : `modelId exceeds ${MAX_MODEL_ID_CHARS} characters.`,
        requestId,
      });
      return;
    }

    const requestedSessionId =
      typeof frame.sessionId === "string" && frame.sessionId.trim().length > 0
        ? frame.sessionId.trim()
        : undefined;
    if (!this.activeSessionId) {
      this.sendSessionError(ws, {
        action: "session_set_model",
        code: "load_failed",
        message: "No active session to switch model on.",
        requestId,
      });
      return;
    }
    if (requestedSessionId && requestedSessionId !== this.activeSessionId) {
      this.sendSessionError(ws, {
        action: "session_set_model",
        code: "load_failed",
        message: `Session mismatch: active session is '${this.activeSessionId}', requested '${requestedSessionId}'.`,
        requestId,
      });
      return;
    }

    const targetSessionId = this.activeSessionId;
    const state = this.sessionModelsMap.get(targetSessionId);
    if (
      state &&
      state.availableModels.length > 0 &&
      !state.knownModelIds.has(rawModelId)
    ) {
      this.sendSessionError(ws, {
        action: "session_set_model",
        code: "invalid_model",
        message: `Unknown model '${rawModelId}' for active session '${targetSessionId}'.`,
        requestId,
      });
      return;
    }

    this.sessionOpInFlight = true;
    try {
      const client = await this.ensureClient();
      if (state?.selectionMethod === "set_config_option" && state.configOptionId) {
        await client.sessionSetConfigOption({
          sessionId: targetSessionId,
          configId: state.configOptionId,
          value: rawModelId,
        });
      } else {
        await client.sessionSetModel({
          sessionId: targetSessionId,
          modelId: rawModelId,
        });
      }

      const confirmedModelId = rawModelId;
      if (state) {
        state.currentModelId = confirmedModelId;
        state.availableModels = capAvailableModels(
          state.allAvailableModels,
          confirmedModelId,
        );
      } else {
        this.sessionModelsMap.set(targetSessionId, {
          selectionMethod: "set_model",
          currentModelId: confirmedModelId,
          allAvailableModels: [],
          availableModels: [],
          knownModelIds: new Set([confirmedModelId]),
        });
      }
      this.recordSessionDevice(targetSessionId, ws.data?.tokenHash);
      this.broadcastModelsState(targetSessionId, requestId);
    } catch (err) {
      const isInvalidModel =
        err instanceof AcpRpcError && (err.code === -32601 || err.code === -32602);
      this.sendSessionError(ws, {
        action: "session_set_model",
        code: isInvalidModel ? "invalid_model" : "load_failed",
        message: `Failed to switch model to '${rawModelId}': ${
          err instanceof Error ? err.message : String(err)
        }`,
        requestId,
      });
    } finally {
      this.sessionOpInFlight = false;
      void this.drainQueue();
    }
  }

  private async handleWsSessionNew(
    ws: HitlWebSocket,
    frame: Record<string, unknown>,
    requestId?: string,
  ): Promise<void> {
    if (this.turnBusy || this.sessionOpInFlight) {
      this.sendSessionError(ws, {
        action: "session_new",
        code: "turn_busy",
        message: this.turnBusy
          ? "Cannot create a new session while a turn is running."
          : "Another session operation is currently in progress.",
        requestId,
      });
      return;
    }

    const rawCwd =
      typeof frame.cwd === "string" && frame.cwd.trim().length > 0
        ? frame.cwd.trim()
        : this.defaultCwd;
    const absCwd = expandHomeAndResolve(rawCwd, this.defaultCwd);

    this.sessionOpInFlight = true;
    try {
      try {
        const st = await stat(absCwd);
        if (!st.isDirectory()) {
          this.sendSessionError(ws, {
            action: "session_new",
            code: "invalid_cwd",
            message: `Not a directory: ${absCwd}`,
            requestId,
          });
          return;
        }
        await access(absCwd, constants.R_OK | constants.X_OK);
      } catch (err) {
        this.sendSessionError(ws, {
          action: "session_new",
          code: "invalid_cwd",
          message: `Directory is not accessible (${absCwd}): ${
            err instanceof Error ? err.message : String(err)
          }`,
          requestId,
        });
        return;
      }

      const client = await this.ensureClient();
      this.flushOutOfTurnBuffer();
      const mcpBindingId = this.preMintMcpBindingId();
      const res = await client.sessionNew({
        cwd: absCwd,
        mcpServers: [this.buildMcpServer(mcpBindingId)],
        ...this.buildSessionInitExtensions(),
      });
      this.bindMcpSession(mcpBindingId, res.sessionId);
      this.createdSessionIds.add(res.sessionId);
      this.activeSessionId = res.sessionId;
      this.activeSessionCwd = absCwd;
      this.activeSessionTitle = null;
      this.clearOpenUserChoices();
      this.recordSessionDevice(res.sessionId, ws.data?.tokenHash);
      this.touchRecentCwd(absCwd);
      this.upsertCatalogSession({
        sessionId: res.sessionId,
        cwd: absCwd,
        updatedAt: new Date(this.nowMs()).toISOString(),
      });
      this.recordSessionMetadata(res.sessionId, res);
      this.broadcastSessionChange({ requestId });
    } catch (err) {
      this.sendSessionError(ws, {
        action: "session_new",
        code: "load_failed",
        message: `Failed to create session: ${
          err instanceof Error ? err.message : String(err)
        }`,
        requestId,
      });
    } finally {
      this.sessionOpInFlight = false;
      void this.drainQueue();
    }
  }

  private async performSessionLoadWithTimeout(
    ws: HitlWebSocket,
    client: AcpClient,
    sessionId: string,
    resumeParams: {
      sessionId: string;
      cwd: string;
      mcpServers: AcpMcpServer[];
      [key: string]: unknown;
    },
    requestId: string | undefined,
    capture?: ReplayCaptureBuffer,
  ): Promise<
    | { ok: true; result: Record<string, unknown> }
    | { ok: false; timedOut: boolean; error: unknown }
  > {
    if (capture) {
      this.replayCaptureBuffers.set(sessionId, capture);
    }
    this.loadingSessionIds.add(sessionId);

    const loadPromise = client.sessionLoad(resumeParams);
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const trackedPromise = loadPromise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        settled = true;
        if (this.inFlightSessionLoads.get(sessionId) === trackedPromise) {
          this.inFlightSessionLoads.delete(sessionId);
          this.loadingSessionIds.delete(sessionId);
        }
        if (capture && this.replayCaptureBuffers.get(sessionId) === capture) {
          this.replayCaptureBuffers.delete(sessionId);
        }
      });
    this.inFlightSessionLoads.set(sessionId, trackedPromise);

    try {
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(
            new Error(
              `session/load timed out after ${this.sessionLoadTimeoutMs}ms`,
            ),
          );
        }, this.sessionLoadTimeoutMs);
        loadPromise.then(
          (res) => {
            if (timer) clearTimeout(timer);
            resolve(res ?? {});
          },
          (err) => {
            if (timer) clearTimeout(timer);
            reject(err);
          },
        );
      });
      if (!settled) {
        await trackedPromise;
      }
      return { ok: true, result };
    } catch (err) {
      if (timedOut) {
        if (capture) {
          capture.detached = true;
          if (this.replayCaptureBuffers.get(sessionId) === capture) {
            this.replayCaptureBuffers.delete(sessionId);
          }
        }
        this.sendSessionError(ws, {
          action: "session_resume",
          code: "load_timeout",
          message: `Timed out loading session '${sessionId}' after ${this.sessionLoadTimeoutMs}ms`,
          requestId,
        });
        return { ok: false, timedOut: true, error: err };
      }

      if (!settled) {
        await trackedPromise;
      }
      if (capture) {
        capture.detached = true;
        this.replayCaptureBuffers.delete(sessionId);
      }
      return { ok: false, timedOut: false, error: err };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async handleWsSessionResume(
    ws: HitlWebSocket,
    frame: Record<string, unknown>,
    requestId?: string,
  ): Promise<void> {
    const sessionId =
      typeof frame.sessionId === "string" ? frame.sessionId.trim() : "";
    if (!sessionId) {
      this.sendSessionError(ws, {
        action: "session_resume",
        code: "load_failed",
        message: "sessionId is required.",
        requestId,
      });
      return;
    }

    if (this.turnBusy || this.sessionOpInFlight) {
      this.sendSessionError(ws, {
        action: "session_resume",
        code: "turn_busy",
        message: this.turnBusy
          ? "Cannot switch sessions while a turn is running."
          : "Another session operation is currently in progress.",
        requestId,
      });
      return;
    }

    if (this.inFlightSessionLoads.has(sessionId)) {
      this.sendSessionError(ws, {
        action: "session_resume",
        code: "load_timeout",
        message: `Session '${sessionId}' still has a load in flight.`,
        requestId,
      });
      return;
    }

    const includeRecentTurns = frame.includeRecentTurns === true;
    const catalogEntry =
      this.sessionCatalog.find((s) => s.sessionId === sessionId) ??
      this.lastListing.find((s) => s.sessionId === sessionId);
    const cwd =
      typeof frame.cwd === "string" && frame.cwd.trim().length > 0
        ? expandHomeAndResolve(frame.cwd.trim(), this.defaultCwd)
        : catalogEntry?.cwd || this.defaultCwd;

    this.sessionOpInFlight = true;
    try {
      if (!(await this.isLocallyResumableAgySession(sessionId))) {
        this.sendSessionError(ws, {
          action: "session_resume",
          code: "load_failed",
          message: `Cannot resume session '${sessionId}': it is not in agy CLI's local trajectory store and may belong to Antigravity IDE.`,
          requestId,
        });
        return;
      }

      const client = await this.ensureClient();
      const supportsResume = Boolean(
        this.agentCapabilities.sessionCapabilities?.resume,
      );
      const supportsLoad = Boolean(this.agentCapabilities.loadSession);
      const isHermes = this.harness.name === "hermes";

      const mcpBindingId = this.preMintMcpBindingId();
      this.bindMcpSession(mcpBindingId, sessionId);
      const resumeParams = {
        sessionId,
        cwd,
        mcpServers: [this.buildMcpServer(mcpBindingId)],
        ...this.buildSessionInitExtensions(),
      };

      if (!isHermes && includeRecentTurns && supportsLoad) {
        const capture: ReplayCaptureBuffer = {
          turns: [],
          detached: false,
        };
        const outcome = await this.performSessionLoadWithTimeout(
          ws,
          client,
          sessionId,
          resumeParams,
          requestId,
          capture,
        );
        if (outcome.ok) {
          this.recordSessionMetadata(sessionId, outcome.result);
          this.commitActiveSessionSwitch({
            sessionId,
            cwd,
            title: capture.title ?? catalogEntry?.title ?? null,
            recentTurns: capture.turns,
            requestId,
            senderDeviceId: ws.data?.tokenHash,
          });
          return;
        }
        if (outcome.timedOut) {
          return;
        }

        if (!supportsResume || isSessionNotFoundError(outcome.error)) {
          this.sendSessionError(ws, {
            action: "session_resume",
            code: "load_failed",
            message: `Failed to load session '${sessionId}': ${
              outcome.error instanceof Error
                ? outcome.error.message
                : String(outcome.error)
            }`,
            requestId,
          });
          return;
        }

        this.loadingSessionIds.add(sessionId);
        let fallbackResumeRes: Record<string, unknown>;
        try {
          fallbackResumeRes = await client.sessionResume(resumeParams);
        } catch (resumeErr) {
          this.sendSessionError(ws, {
            action: "session_resume",
            code: "load_failed",
            message: `Failed to resume session '${sessionId}': ${
              resumeErr instanceof Error
                ? resumeErr.message
                : String(resumeErr)
            }`,
            requestId,
          });
          return;
        } finally {
          this.loadingSessionIds.delete(sessionId);
        }

        this.recordSessionMetadata(sessionId, fallbackResumeRes);
        this.commitActiveSessionSwitch({
          sessionId,
          cwd,
          title: capture.title ?? catalogEntry?.title ?? null,
          recentTurns: [],
          requestId,
          senderDeviceId: ws.data?.tokenHash,
        });
        return;
      }

      const capture: ReplayCaptureBuffer | undefined = includeRecentTurns
        ? { turns: [], detached: false }
        : undefined;
      if (supportsResume) {
        if (capture) {
          this.replayCaptureBuffers.set(sessionId, capture);
        }
        this.loadingSessionIds.add(sessionId);
        let resumeRes: Record<string, unknown>;
        try {
          resumeRes = await client.sessionResume(resumeParams);
        } finally {
          if (capture) capture.detached = true;
          this.replayCaptureBuffers.delete(sessionId);
          this.loadingSessionIds.delete(sessionId);
        }
        this.recordSessionMetadata(sessionId, resumeRes);
      } else if (supportsLoad) {
        const outcome = await this.performSessionLoadWithTimeout(
          ws,
          client,
          sessionId,
          resumeParams,
          requestId,
          capture,
        );
        if (!outcome.ok) {
          if (!outcome.timedOut) {
            this.sendSessionError(ws, {
              action: "session_resume",
              code: "load_failed",
              message: `Failed to load session '${sessionId}': ${
                outcome.error instanceof Error
                  ? outcome.error.message
                  : String(outcome.error)
              }`,
              requestId,
            });
          }
          return;
        }
        this.recordSessionMetadata(sessionId, outcome.result);
      } else {
        throw new Error(
          "Harness does not support session/resume or session/load",
        );
      }

      this.commitActiveSessionSwitch({
        sessionId,
        cwd,
        title: capture?.title ?? catalogEntry?.title ?? null,
        ...(includeRecentTurns ? { recentTurns: capture?.turns ?? [] } : {}),
        requestId,
        senderDeviceId: ws.data?.tokenHash,
      });
    } catch (err) {
      this.sendSessionError(ws, {
        action: "session_resume",
        code: "load_failed",
        message: `Failed to resume session '${sessionId}': ${
          err instanceof Error ? err.message : String(err)
        }`,
        requestId,
      });
    } finally {
      this.sessionOpInFlight = false;
      void this.drainQueue();
    }
  }

  private handleClientOpen(
    send: (frame: Record<string, unknown>) => boolean,
  ): void {
    for (const perm of this.pendingPermissions) {
      if (!perm.resolved) {
        send(perm.frame);
      }
    }
  }

  private recordSeenToolCall(
    sessionId: string,
    toolCallId: string,
    update: AcpSessionUpdateParams["update"],
  ): void {
    const key = `${sessionId}:${toolCallId}`;
    const existing = this.seenToolCalls.get(key) ?? { toolCallId };
    const merged: AcpPermissionToolCall = {
      ...existing,
      toolCallId,
      ...(typeof update.name === "string" && update.name.trim().length > 0
        ? { name: update.name }
        : {}),
      ...(typeof update.title === "string" && update.title.trim().length > 0
        ? { title: update.title }
        : {}),
      ...(typeof update.kind === "string" && update.kind.trim().length > 0
        ? { kind: update.kind }
        : {}),
      ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
    };
    if (this.seenToolCalls.has(key)) {
      this.seenToolCalls.delete(key);
    } else if (this.seenToolCalls.size >= AcpSessionManager.MAX_SEEN_TOOL_CALLS) {
      const oldestKey = this.seenToolCalls.keys().next().value;
      if (oldestKey !== undefined) {
        this.seenToolCalls.delete(oldestKey);
      }
    }
    this.seenToolCalls.set(key, merged);
  }

  private handleAvailableCommandsUpdate(
    sessionId: string,
    rawCommands: unknown,
  ): void {
    if (!sessionId) return;
    const normalized = normalizeHostCommands(rawCommands);
    this.sessionCommandsMap.set(sessionId, normalized);
    if (sessionId === this.activeSessionId) {
      this.broadcastCommandsList(sessionId);
    }
  }

  private handleConfigOptionUpdate(
    sessionId: string,
    rawConfigOptions: unknown,
  ): void {
    if (!sessionId || !Array.isArray(rawConfigOptions)) return;
    const configOptions = rawConfigOptions as AcpConfigOption[];
    const modelOpt = findModelConfigOption(configOptions);
    const tierOpt = findTierConfigOption(configOptions);
    const state = this.sessionModelsMap.get(sessionId);

    if (state && state.selectionMethod === "set_model") {
      const baseVal =
        typeof modelOpt?.currentValue === "string"
          ? modelOpt.currentValue.trim()
          : "";
      if (!baseVal) return;
      const tierVal =
        typeof tierOpt?.currentValue === "string"
          ? tierOpt.currentValue.trim()
          : "";
      const candidates = tierVal
        ? [`${baseVal}-${tierVal}`, `${baseVal}[${tierVal}]`, baseVal]
        : [baseVal];
      const matched = candidates
        .map((cand) =>
          state.allAvailableModels.find((m) => m.modelId === cand),
        )
        .find((m): m is ChannelModelInfo => m !== undefined);

      if (!matched) {
        process.stderr.write(
          `[hitl-channel] WARN config_option_update model '${baseVal}' (tier='${tierVal}') did not match any cached availableModels for session ${sessionId}; keeping '${state.currentModelId ?? "null"}'\n`,
        );
        return;
      }

      state.currentModelId = matched.modelId;
      state.availableModels = capAvailableModels(
        state.allAvailableModels,
        matched.modelId,
      );
      if (sessionId === this.activeSessionId) {
        this.broadcastModelsState(sessionId);
      }
      return;
    }

    if (state && state.selectionMethod === "set_config_option") {
      if (!modelOpt) return;
      let candidateModels = state.allAvailableModels;
      let candidateKnownIds = state.knownModelIds;
      if (Array.isArray(modelOpt.options) && modelOpt.options.length > 0) {
        const normalized = normalizeConfigOptionModels(modelOpt.options);
        if (normalized.length > 0) {
          candidateModels = normalized;
          candidateKnownIds = new Set(normalized.map((m) => m.modelId));
        }
      }
      const nextRaw =
        typeof modelOpt.currentValue === "string"
          ? modelOpt.currentValue.trim()
          : "";
      if (nextRaw) {
        if (nextRaw.length > MAX_MODEL_ID_CHARS) {
          process.stderr.write(
            `[hitl-channel] WARN config_option_update model id exceeds max length (${nextRaw.length}) for session ${sessionId}; keeping '${state.currentModelId ?? "null"}'\n`,
          );
          return;
        }
        if (
          candidateModels.length > 0 &&
          !candidateKnownIds.has(nextRaw)
        ) {
          process.stderr.write(
            `[hitl-channel] WARN config_option_update model '${nextRaw}' not in configOptions.options for session ${sessionId}; keeping '${state.currentModelId ?? "null"}'\n`,
          );
          return;
        }
        state.currentModelId = nextRaw;
      }
      state.allAvailableModels = candidateModels;
      state.knownModelIds = candidateKnownIds;
      if (typeof modelOpt.id === "string" && modelOpt.id.trim().length > 0) {
        state.configOptionId = modelOpt.id.trim();
      }
      state.availableModels = capAvailableModels(
        state.allAvailableModels,
        state.currentModelId,
      );
      if (sessionId === this.activeSessionId) {
        this.broadcastModelsState(sessionId);
      }
      return;
    }

    if (!state && modelOpt && Array.isArray(modelOpt.options)) {
      this.recordSessionMetadata(sessionId, { configOptions });
      if (
        sessionId === this.activeSessionId &&
        this.sessionModelsMap.has(sessionId)
      ) {
        this.broadcastModelsState(sessionId);
      }
    }
  }

  private handleSessionUpdate(params: AcpSessionUpdateParams): void {
    const update = params.update;
    if (!update || typeof update !== "object") return;

    if (this.isWorkerSession(params.sessionId)) {
      if (this.loadingSessionIds.has(params.sessionId)) {
        return;
      }
      if (
        (update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update") &&
        typeof update.toolCallId === "string" &&
        update.toolCallId.length > 0
      ) {
        this.recordSeenToolCall(params.sessionId, update.toolCallId, update);
        const workerTurn = this.runningTurns.get(params.sessionId);
        if (workerTurn && workerTurn.isWorker) {
          if (workerTurn.streamDeltas || this.isP2pWorkerTurn(workerTurn)) {
            this.handleRunningTurnToolUpdate(workerTurn, update);
          }
          if (workerTurn.chunks.length > 0) {
            this.resetReactiveSegmentTimer(workerTurn);
          }
        }
        return;
      }
      if (update.sessionUpdate === "agent_message_chunk") {
        const chunkText =
          typeof update.content?.text === "string" ? update.content.text : "";
        if (!chunkText) return;
        const workerTurn = this.runningTurns.get(params.sessionId);
        if (workerTurn && workerTurn.isWorker) {
          if (
            workerTurn.chunks.length > 0 &&
            workerTurn.lastChunkAtMs !== null &&
            this.reactiveSegmentQuietMs > 0 &&
            this.nowMs() - workerTurn.lastChunkAtMs >= this.reactiveSegmentQuietMs
          ) {
            this.maybeFlushReactiveSegment(workerTurn);
          }
          workerTurn.chunks.push(chunkText);
          workerTurn.lastChunkAtMs = this.nowMs();
          if (workerTurn.streamDeltas) {
            this.queueStreamDelta(workerTurn, chunkText);
          }
          this.resetReactiveSegmentTimer(workerTurn);
        }
      }
      return;
    }

    if (update.sessionUpdate === "available_commands_update") {
      this.handleAvailableCommandsUpdate(
        params.sessionId,
        update.availableCommands,
      );
      return;
    }

    if (update.sessionUpdate === "config_option_update") {
      this.handleConfigOptionUpdate(params.sessionId, update.configOptions);
      return;
    }

    if (this.loadingSessionIds.has(params.sessionId)) {
      const capture = this.replayCaptureBuffers.get(params.sessionId);
      if (capture && !capture.detached) {
        if (update.sessionUpdate === "user_message_chunk") {
          const chunkText =
            typeof update.content?.text === "string" ? update.content.text : "";
          appendCapturedTurnChunk(capture, "user", chunkText);
        } else if (update.sessionUpdate === "agent_message_chunk") {
          const chunkText =
            typeof update.content?.text === "string" ? update.content.text : "";
          appendCapturedTurnChunk(capture, "assistant", chunkText);
        } else if (
          update.sessionUpdate === "session_info_update" &&
          typeof update.title === "string"
        ) {
          capture.title = update.title;
        }
      }
      return;
    }

    if (
      (update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update") &&
      typeof update.toolCallId === "string" &&
      update.toolCallId.length > 0
    ) {
      this.recordSeenToolCall(params.sessionId, update.toolCallId, update);
      if (
        this.runningTurn &&
        this.runningTurn.sessionId === params.sessionId
      ) {
        this.ensure1on1SegmentRunningEmitted(this.runningTurn);
        this.handleRunningTurnToolUpdate(this.runningTurn, update);
        if (this.runningTurn.chunks.length > 0) {
          this.resetReactiveSegmentTimer(this.runningTurn);
        }
      }
      return;
    }

    if (
      update.sessionUpdate === "session_info_update" &&
      params.sessionId === this.activeSessionId &&
      typeof update.title === "string"
    ) {
      this.activeSessionTitle = update.title;
      const catEntry = this.sessionCatalog.find(
        (s) => s.sessionId === params.sessionId,
      );
      if (catEntry) {
        catEntry.title = update.title;
      }
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      const chunkText =
        typeof update.content?.text === "string" ? update.content.text : "";
      if (!chunkText) return;

      if (
        this.runningTurn &&
        this.runningTurn.sessionId === params.sessionId
      ) {
        if (
          this.runningTurn.chunks.length > 0 &&
          this.runningTurn.lastChunkAtMs !== null &&
          this.reactiveSegmentQuietMs > 0 &&
          this.nowMs() - this.runningTurn.lastChunkAtMs >=
            this.reactiveSegmentQuietMs
        ) {
          this.maybeFlushReactiveSegment(this.runningTurn);
        }
        this.ensure1on1SegmentRunningEmitted(this.runningTurn);
        this.runningTurn.chunks.push(chunkText);
        this.runningTurn.lastChunkAtMs = this.nowMs();
        this.queueStreamDelta(this.runningTurn, chunkText);
        this.resetReactiveSegmentTimer(this.runningTurn);
      } else {
        if (
          this.outOfTurnSessionId &&
          this.outOfTurnSessionId !== params.sessionId &&
          this.outOfTurnChunks.length > 0
        ) {
          this.flushOutOfTurnBuffer();
        }
        this.outOfTurnSessionId = params.sessionId;
        this.outOfTurnChunks.push(chunkText);
        this.resetOutOfTurnTimer();
      }
    }
  }

  private resetOutOfTurnTimer(): void {
    if (this.outOfTurnTimer) {
      clearTimeout(this.outOfTurnTimer);
    }
    this.outOfTurnTimer = setTimeout(() => {
      this.outOfTurnTimer = null;
      this.flushOutOfTurnBuffer();
    }, this.outOfTurnQuietMs);
  }

  flushOutOfTurnBuffer(): void {
    if (this.outOfTurnTimer) {
      clearTimeout(this.outOfTurnTimer);
      this.outOfTurnTimer = null;
    }
    if (this.outOfTurnChunks.length === 0) {
      this.outOfTurnSessionId = null;
      return;
    }
    const text = this.outOfTurnChunks.join("");
    const sessionId = this.outOfTurnSessionId ?? this.activeSessionId;
    this.outOfTurnChunks = [];
    this.outOfTurnSessionId = null;
    if (text.length > 0) {
      this.sendStandaloneReply(text, sessionId);
    }
  }

  private handlePermissionRequest(
    client: AcpClient,
    rpcId: string | number,
    params: AcpPermissionRequestParams,
  ): void {
    const toolCall = params.toolCall ?? {};
    const options = Array.isArray(params.options) ? params.options : [];
    const sessionId = params.sessionId ?? this.activeSessionId ?? "";
    const toolCallId =
      typeof toolCall.toolCallId === "string" && toolCall.toolCallId.length > 0
        ? toolCall.toolCallId
        : undefined;
    const correlated =
      toolCallId && sessionId
        ? this.seenToolCalls.get(`${sessionId}:${toolCallId}`)
        : undefined;
    const toolName = deriveToolName(toolCall, correlated);
    const rawInputForHash =
      toolCall.rawInput !== undefined
        ? toolCall.rawInput
        : correlated?.rawInput ?? null;
    const promptHash = sha256Hex(stableStringify(rawInputForHash));

    if (
      this.dangerouslySkipPermissions ||
      isOwnHitlTool(toolCall, this.harness.autoAllowPrefixes, {
        matchBareTitlePrefix: this.harness.matchBareTitlePrefix,
        correlatedToolCall: correlated,
      })
    ) {
      const allowOpt =
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind?.startsWith("allow")) ??
        options.find((o) => o.optionId === "allow");
      if (allowOpt) {
        client.respond(rpcId, {
          outcome: { outcome: "selected", optionId: allowOpt.optionId },
        });
        this.emitPermissionAudit(toolName, "auto", promptHash, sessionId || null);
        return;
      }
      // Fail closed: if no explicit allow option exists, fall through to phone prompt.
    }

    const prompt = formatPermissionPrompt(toolCall, correlated);
    const frameId = `perm-${Date.now()}-${++this.permSeq}-${Math.random().toString(36).slice(2, 6)}`;

    if (sessionId && this.isWorkerSession(sessionId)) {
      const workerCtx = this.workerContextBySessionId.get(sessionId);
      const pending: PendingPermission = {
        rpcId,
        client,
        sessionId,
        acpSessionId: sessionId,
        toolName,
        promptHash,
        frame: { id: frameId },
        options,
        resolved: false,
        isWorker: true,
        workerRunId: workerCtx?.runId,
        choicesId: frameId,
      };
      const list = this.pendingPermissionsBySession.get(sessionId) ?? [];
      list.push(pending);
      this.pendingPermissionsBySession.set(sessionId, list);

      if (workerCtx) {
        this.emitWorkerEvent({
          type: "host_run_event",
          event_id: globalThis.crypto.randomUUID(),
          run_id: workerCtx.runId,
          acp_session_id: sessionId,
          kind: "permission_request",
          pinned: true,
          choices_id: frameId,
          tool_name: toolName,
          prompt,
          options: options.map((o) => ({
            optionId: o.optionId,
            name: o.name,
            kind: o.kind,
          })),
          ts: new Date(this.nowMs()).toISOString(),
        });
      }
      return;
    }

    const choices = options.map((o) => o.name || o.optionId);
    const acpSessionId = sessionId || this.activeSessionId || null;
    const activeTurnId =
      this.runningTurn &&
      (!sessionId || this.runningTurn.sessionId === sessionId)
        ? this.runningTurn.turnId
        : null;
    const frame: Record<string, unknown> = {
      type: "choices",
      category: "permission",
      toolName,
      ...(acpSessionId ? { acpSessionId } : {}),
      ...(activeTurnId ? { turnId: activeTurnId } : {}),
      options: options.map((o) => ({
        optionId: o.optionId,
        name: o.name,
        kind: o.kind,
      })),
      content: prompt,
      choices,
      multiSelect: false,
      id: frameId,
      ts: new Date(this.nowMs()).toISOString(),
    };

    const pending: PendingPermission = {
      rpcId,
      client,
      sessionId,
      acpSessionId,
      toolName,
      promptHash,
      frame,
      options,
      resolved: false,
      isWorker: false,
    };
    this.pendingPermissions.push(pending);
    if (sessionId) {
      const list = this.pendingPermissionsBySession.get(sessionId) ?? [];
      list.push(pending);
      this.pendingPermissionsBySession.set(sessionId, list);
    }
    this.deliverChoicesFrameFn(frame);
    this.emitTurnState({
      sessionId: acpSessionId,
      ...(activeTurnId ? { turnId: activeTurnId } : {}),
      state: "waiting_approval",
    });
  }

  private cancelWorkerPendingPermissions(
    sessionId: string,
    respondToClient: boolean,
  ): void {
    const list = this.pendingPermissionsBySession.get(sessionId);
    if (!list || list.length === 0) return;
    while (list.length > 0) {
      const perm = list.shift()!;
      if (perm.resolved) continue;
      perm.resolved = true;
      if (respondToClient && !perm.client.isClosed) {
        perm.client.respond(perm.rpcId, { outcome: { outcome: "cancelled" } });
      }
      if (perm.choicesId) {
        this.workerOutbox.unpinByChoicesId(perm.choicesId);
        this.pendingWorkerMcpChoices.delete(perm.choicesId);
      }
      this.emitPermissionAudit(
        perm.toolName,
        "cancelled",
        perm.promptHash,
        sessionId,
      );
    }
    this.pendingPermissionsBySession.delete(sessionId);
  }

  private cancelAllPendingPermissions(respondToClient: boolean): number {
    let count = 0;
    const cancelledBySession = new Map<string, string[]>();
    while (this.pendingPermissions.length > 0) {
      const perm = this.pendingPermissions.shift()!;
      if (perm.resolved) continue;
      perm.resolved = true;
      count++;
      if (respondToClient && this.client && !this.client.isClosed) {
        this.client.respond(perm.rpcId, { outcome: { outcome: "cancelled" } });
      }
      const resolvedSession =
        perm.acpSessionId ?? (perm.sessionId || this.activeSessionId || null);
      this.emitPermissionAudit(
        perm.toolName,
        "cancelled",
        perm.promptHash,
        resolvedSession,
      );
      const frameId = typeof perm.frame.id === "string" ? perm.frame.id : "";
      if (frameId) {
        const key = resolvedSession ?? "";
        let list = cancelledBySession.get(key);
        if (!list) {
          list = [];
          cancelledBySession.set(key, list);
        }
        list.push(frameId);
      }
      if (perm.sessionId) {
        const sessPerms = this.pendingPermissionsBySession.get(perm.sessionId);
        if (sessPerms) {
          const idx = sessPerms.indexOf(perm);
          if (idx !== -1) sessPerms.splice(idx, 1);
          if (sessPerms.length === 0) {
            this.pendingPermissionsBySession.delete(perm.sessionId);
          }
        }
      }
    }
    for (const [sessionKey, frameIds] of cancelledBySession.entries()) {
      this.emitChoicesSettled({
        frameIds,
        acpSessionId: sessionKey || null,
        reason: "cancelled",
      });
    }
    return count;
  }

  private settleWorkersForExitedClient(
    exitedClient: AcpClient,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const exitDetail =
      signal !== null
        ? `code=${code ?? "null"}, signal=${signal}`
        : `code=${code ?? "null"}`;
    const hostedSessionIds: string[] = [];
    for (const [sid, entry] of this.workerSessions.entries()) {
      if (entry.client === exitedClient) {
        hostedSessionIds.push(sid);
      }
    }

    for (const sid of hostedSessionIds) {
      this.cancelWorkerPendingPermissions(sid, false);
      const turn = this.runningTurns.get(sid);
      if (turn) {
        this.clearTurnDeltaTimer(turn);
        this.clearTurnSegmentTimer(turn);
        this.runningTurns.delete(sid);
      }
      this.sessionQueues.delete(sid);
      for (const runState of this.workerRunsById.values()) {
        if (runState.acpSessionId !== sid || runState.terminalEmitted) continue;
        runState.terminalEmitted = true;
        this.emitWorkerEvent({
          type: "host_run_event",
          event_id: globalThis.crypto.randomUUID(),
          run_id: runState.runId,
          acp_session_id: sid,
          kind: "failed",
          pinned: true,
          reason: "harness_exited",
          error: `Harness ${this.harness.name} exited unexpectedly (${exitDetail})`,
          ts: new Date(this.nowMs()).toISOString(),
        });
      }
      const entry = this.workerSessions.get(sid);
      if (entry) {
        entry.activeRunId = null;
      }
      this.workerSessions.delete(sid);
      this.workerContextBySessionId.delete(sid);
      this.evictedWorkerSessionIds.add(sid);
    }
  }

  private handleHarnessExit(
    exitedClient: AcpClient,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const workerProcIdx = this.workerProcesses.findIndex(
      (p) => p.client === exitedClient,
    );
    if (workerProcIdx !== -1) {
      this.workerProcesses.splice(workerProcIdx, 1);
      while (this.workerProcessWaiters.length > 0) {
        this.workerProcessWaiters.shift()?.();
      }
      if (!this.shuttingDown) {
        this.settleWorkersForExitedClient(exitedClient, code, signal);
      }
      return;
    }

    if (this.client === exitedClient) {
      this.client = null;
    }
    if (this.shuttingDown) return;

    this.settleWorkersForExitedClient(exitedClient, code, signal);

    const abortedTurn = this.runningTurn;
    if (abortedTurn) {
      this.flushPendingTurnDelta(abortedTurn);
      this.clearTurnDeltaTimer(abortedTurn);
      this.clearTurnSegmentTimer(abortedTurn);
      this.runningTurns.delete(abortedTurn.sessionId);
    }
    for (const activeTurn of this.runningTurns.values()) {
      this.clearTurnDeltaTimer(activeTurn);
      this.clearTurnSegmentTimer(activeTurn);
    }

    this.cancelAllPendingPermissions(false);
    this.flushOutOfTurnBuffer();

    const prevSessionId = this.activeSessionId;
    this.runningTurn = null;
    this.turnBusy = false;
    this.activeSessionId = null;
    this.activeSessionCwd = null;
    this.activeSessionTitle = null;
    this.catalogMutationSeq++;
    this.clearOpenUserChoices();
    this.replayCaptureBuffers.clear();
    this.inFlightSessionLoads.clear();
    this.loadingSessionIds.clear();
    this.seenToolCalls.clear();
    this.instructionsDeliveredSessions.clear();
    this.sessionModelsMap.clear();
    this.sessionCommandsMap.clear();

    if (prevSessionId !== null) {
      this.broadcastSessionChange();
    }

    const now = this.nowMs();
    this.crashTimestamps = this.crashTimestamps.filter(
      (ts) => now - ts < this.crashWindowMs,
    );
    this.crashTimestamps.push(now);

    const exitDetail =
      signal !== null ? `code=${code ?? "null"}, signal=${signal}` : `code=${code ?? "null"}`;

    if (this.crashTimestamps.length >= 2) {
      this.restartStopped = true;
      this.queue.length = 0;
      this.sendStandaloneReply(
        `⚠ Harness ${this.harness.name} crashed repeatedly (${exitDetail}) within 60s; automatic restart stopped.`,
        prevSessionId,
      );
      this.emitTurnState({
        sessionId: this.activeSessionId,
        ...(abortedTurn ? { turnId: abortedTurn.turnId } : {}),
        state: "idle",
        finalReplyId: null,
      });
      return;
    }

    this.sendStandaloneReply(
      `⚠ Harness ${this.harness.name} exited unexpectedly (${exitDetail}). Restarting automatically — use /sessions and /resume to continue.`,
      prevSessionId,
    );
    this.emitTurnState({
      sessionId: this.activeSessionId,
      ...(abortedTurn ? { turnId: abortedTurn.turnId } : {}),
      state: "idle",
      finalReplyId: null,
    });

    void this.ensureClient()
      .then(() => {
        if (this.queue.length > 0 && !this.turnBusy) {
          void this.drainQueue();
        }
      })
      .catch((err) => {
        process.stderr.write(
          `[hitl-channel] automatic harness restart failed: ${
            err instanceof Error ? err.message : err
          }\n`,
        );
      });
  }

  private parseRecognisedSlashCommand(
    text: string,
  ): { name: string; argsText: string } | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) return null;
    const match = trimmed.match(/^(\/[a-zA-Z]+)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const cmd = match[1]!;
    const known = ["/help", "/new", "/sessions", "/resume", "/cancel", "/status"];
    if (!known.includes(cmd)) return null;
    return { name: cmd, argsText: (match[2] ?? "").trim() };
  }

  private matchPermissionOption(
    perm: PendingPermission,
    input: InboundMessage,
  ): AcpPermissionOption | null {
    const rawOptionId =
      typeof input.meta.option_id === "string"
        ? input.meta.option_id.trim()
        : "";
    if (rawOptionId.length > 0) {
      const exact = perm.options.find((opt) => opt.optionId === rawOptionId);
      if (exact) return exact;
      const ci = perm.options.find(
        (opt) => opt.optionId.toLowerCase() === rawOptionId.toLowerCase(),
      );
      if (ci) return ci;
    }

    const candidates: string[] = [];
    const trimmed = input.text.trim();
    if (trimmed) candidates.push(trimmed.toLowerCase());
    if (Array.isArray(input.meta.selections)) {
      for (const s of input.meta.selections) {
        if (typeof s === "string" && s.trim()) {
          candidates.push(s.trim().toLowerCase());
        }
      }
    }
    for (const candidate of candidates) {
      const hit = perm.options.find(
        (opt) =>
          opt.name.toLowerCase() === candidate ||
          opt.optionId.toLowerCase() === candidate,
      );
      if (hit) return hit;
    }
    return null;
  }

  private extractChoiceSelectedLabel(input: InboundMessage): string | undefined {
    if (Array.isArray(input.meta.selections)) {
      const labels = input.meta.selections
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim());
      if (labels.length > 0) {
        return labels.join(", ");
      }
    }
    const trimmed = input.text.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private markRunningTurnPermissionDenied(
    sessionId: string | null | undefined,
  ): void {
    const activeTurn = sessionId ? this.runningTurns.get(sessionId) : undefined;
    if (activeTurn) {
      activeTurn.permissionDenied = true;
      return;
    }
    if (
      this.runningTurn &&
      (!sessionId || this.runningTurn.sessionId === sessionId)
    ) {
      this.runningTurn.permissionDenied = true;
    }
  }

  private resolvePendingPermission(
    index: number,
    perm: PendingPermission,
    matchedOpt: AcpPermissionOption,
    senderDeviceId?: string,
  ): string | null {
    this.pendingPermissions.splice(index, 1);
    if (perm.sessionId) {
      const sessPerms = this.pendingPermissionsBySession.get(perm.sessionId);
      if (sessPerms) {
        const idx = sessPerms.indexOf(perm);
        if (idx !== -1) sessPerms.splice(idx, 1);
        if (sessPerms.length === 0) {
          this.pendingPermissionsBySession.delete(perm.sessionId);
        }
      }
    }
    perm.resolved = true;
    if (this.client && !this.client.isClosed) {
      this.client.respond(perm.rpcId, {
        outcome: { outcome: "selected", optionId: matchedOpt.optionId },
      });
    }
    const approval = matchedOpt.kind.startsWith("reject")
      ? "user_denied"
      : "user_approved";
    const permSessionId =
      perm.acpSessionId ?? (perm.sessionId || this.activeSessionId);
    if (approval === "user_denied") {
      this.markRunningTurnPermissionDenied(perm.sessionId || permSessionId);
    }
    this.recordSessionDevice(permSessionId, senderDeviceId);
    this.emitPermissionAudit(
      perm.toolName,
      approval,
      perm.promptHash,
      permSessionId,
    );
    this.emitChoicesSettled({
      frameIds: [String(perm.frame.id)],
      acpSessionId: permSessionId,
      reason: "answered",
      selectedLabel: matchedOpt.name || matchedOpt.optionId,
    });
    if (this.pendingPermissions.length === 0) {
      if (this.runningTurn && !this.runningTurn.cancelledByCommand) {
        this.emitTurnState({
          sessionId: this.runningTurn.sessionId,
          turnId: this.runningTurn.turnId,
          state: "running",
        });
      } else if (!this.runningTurn && !this.turnBusy && !this.sessionOpInFlight) {
        this.emitTurnState({
          sessionId: permSessionId ?? this.activeSessionId,
          state: "idle",
          finalReplyId: null,
        });
      }
    }
    if (
      !this.turnBusy &&
      !this.sessionOpInFlight &&
      this.pendingPermissions.length === 0
    ) {
      void this.drainQueue();
    }
    return permSessionId;
  }

  /**
   * Normative inbound routing order (SPEC-HC-005 §4.1 + SPEC-HITL-APP-10827 AV7):
   * 1. Pairing is handled outside via `onPairingCode`.
   * 2. Recognised slash command.
   * 3. Pending permission (exact `choices_id` when present, else FIFO `[0]`).
   * 4. `choice_response` matching `openUserChoiceIds` (exact or oldest fallback).
   * 5. Turn running / session op / pending permission -> FIFO queue.
   * 6. Dispatch as `session/prompt` (auto-creating a session if none exists).
   */
  async handleInbound(
    rawInput: InboundMessage,
  ): Promise<{ acpSessionId?: string | null }> {
    const arrivalDeviceKey =
      rawInput.senderDeviceKey ?? rawInput.senderDeviceId;
    const input: InboundMessage =
      rawInput.voiceModeEpoch === undefined && arrivalDeviceKey
        ? {
            ...rawInput,
            voiceModeEpoch: getVoiceModeEpoch(arrivalDeviceKey),
          }
        : rawInput;
    const metaType =
      typeof input.meta.type === "string" ? input.meta.type : undefined;
    const isChoiceResponse = metaType === "choice_response";
    const isQuestionsBatchResponse = metaType === "questions_batch_response";
    const choicesId =
      typeof input.meta.choices_id === "string" &&
      input.meta.choices_id.trim().length > 0
        ? input.meta.choices_id.trim()
        : undefined;

    // Step 2: Slash commands (plain text only)
    if (!isChoiceResponse && !isQuestionsBatchResponse) {
      const cmd = this.parseRecognisedSlashCommand(input.text);
      if (cmd) {
        return this.handleSlashCommand(cmd.name, cmd.argsText, input.senderDeviceId);
      }
    }

    // Step 3a: Exact choices_id correlation when supplied on choice_response
    if (isChoiceResponse && choicesId !== undefined) {
      const permIdx = this.pendingPermissions.findIndex(
        (p) => !p.resolved && p.frame.id === choicesId,
      );
      if (permIdx !== -1) {
        const perm = this.pendingPermissions[permIdx]!;
        const matchedOpt = this.matchPermissionOption(perm, input);
        if (matchedOpt) {
          return {
            acpSessionId: this.resolvePendingPermission(
              permIdx,
              perm,
              matchedOpt,
              input.senderDeviceId,
            ),
          };
        }

        const validLabels = perm.options.map((o) => o.name).join(", ");
        const permSessionId =
          perm.acpSessionId ?? (perm.sessionId || this.activeSessionId);
        this.sendStandaloneReply(
          `no matching approval option (expected: ${validLabels})`,
          permSessionId,
        );
        return { acpSessionId: permSessionId };
      }

      if (this.openUserChoiceIds.has(choicesId)) {
        const choiceSessionId =
          this.openUserChoiceSessionById.get(choicesId) ?? this.activeSessionId;
        this.openUserChoiceIds.delete(choicesId);
        this.openUserChoiceSessionById.delete(choicesId);
        const selectedLabel = this.extractChoiceSelectedLabel(input);
        this.emitChoicesSettled({
          frameIds: [choicesId],
          acpSessionId: choiceSessionId,
          reason: "answered",
          ...(selectedLabel ? { selectedLabel } : {}),
        });
        // Fall through past Step 3 to Steps 5/6
      } else {
        this.commitReplyByIdFn(choicesId);
        this.sendStandaloneReply(
          "approval expired or already resolved",
          this.activeSessionId,
        );
        return { acpSessionId: this.activeSessionId };
      }
    } else {
      // Step 3b: Pending permission on active session (legacy omit-choices_id FIFO)
      if (this.pendingPermissions.length > 0) {
        const oldest = this.pendingPermissions[0]!;
        const matchedOpt = this.matchPermissionOption(oldest, input);
        if (matchedOpt && !oldest.resolved) {
          return {
            acpSessionId: this.resolvePendingPermission(
              0,
              oldest,
              matchedOpt,
              input.senderDeviceId,
            ),
          };
        }

        if (isChoiceResponse) {
          const validLabels = oldest.options.map((o) => o.name).join(", ");
          this.sendStandaloneReply(
            `no matching approval option (expected: ${validLabels})`,
            this.activeSessionId,
          );
          return { acpSessionId: this.activeSessionId };
        }

        this.queue.push({ input, isChoiceResponse: false });
        this.sendStandaloneReply(
          "⚠ waiting for your approval above (queued)",
          this.activeSessionId,
        );
        this.emitTurnState();
        return { acpSessionId: this.activeSessionId };
      }

      // Step 4: `choice_response` with no pending permission (legacy fallback)
      if (isChoiceResponse) {
        if (this.openUserChoiceIds.size > 0) {
          const oldestChoiceId = this.openUserChoiceIds.values().next().value;
          if (oldestChoiceId !== undefined) {
            const choiceSessionId =
              this.openUserChoiceSessionById.get(oldestChoiceId) ??
              this.activeSessionId;
            this.openUserChoiceIds.delete(oldestChoiceId);
            this.openUserChoiceSessionById.delete(oldestChoiceId);
            const selectedLabel = this.extractChoiceSelectedLabel(input);
            this.emitChoicesSettled({
              frameIds: [oldestChoiceId],
              acpSessionId: choiceSessionId,
              reason: "answered",
              ...(selectedLabel ? { selectedLabel } : {}),
            });
          }
        } else {
          this.sendStandaloneReply("no pending approval", this.activeSessionId);
          return { acpSessionId: this.activeSessionId };
        }
      }
    }

    // Step 5: Turn running, session switch in flight, or pending permission?
    // Steer mid-turn when eligible for this harness; otherwise queue FIFO.
    if (
      this.turnBusy ||
      this.sessionOpInFlight ||
      this.pendingPermissions.length > 0
    ) {
      if (this.isTurnSteerable(this.runningTurn, input, isChoiceResponse)) {
        return this.steerActiveTurn(input, isChoiceResponse);
      }
      return this.enqueueInbound(input, isChoiceResponse);
    }

    // Step 6: Start prompt turn
    return this.startTurn({ input, isChoiceResponse });
  }

  /** Reject `/new` or `/resume` with a distinct reply when a turn or session switch is active. */
  private rejectIfBusyForSessionSwitch(): boolean {
    if (this.turnBusy) {
      this.sendStandaloneReply(
        "⚠ A turn is currently running — send /cancel first",
        this.activeSessionId,
      );
      return true;
    }
    if (this.sessionOpInFlight) {
      this.sendStandaloneReply(
        "⚠ A session switch is currently in progress — please wait",
        this.activeSessionId,
      );
      return true;
    }
    return false;
  }

  private cancelActiveTurn(opts: {
    notifyWhenIdle: boolean;
    sessionIdFilter?: string;
    senderDeviceId?: string;
  }): { acpSessionId: string | null } {
    const currentSessionId =
      this.runningTurn?.sessionId ?? this.activeSessionId;
    if (
      opts.sessionIdFilter &&
      opts.sessionIdFilter !== currentSessionId
    ) {
      return { acpSessionId: this.activeSessionId };
    }
    this.recordSessionDevice(currentSessionId, opts.senderDeviceId);

    if (this.runningTurn && this.client && !this.client.isClosed) {
      this.runningTurn.cancelledByCommand = true;
      this.cancelAllPendingPermissions(true);
      this.client.sessionCancel(this.runningTurn.sessionId);
      return { acpSessionId: this.runningTurn.sessionId };
    }

    const cancelledPerms = this.cancelAllPendingPermissions(true);
    if (this.turnBusy) {
      this.cancelRequestedBeforeTurn = true;
      return { acpSessionId: this.activeSessionId };
    }

    if (cancelledPerms > 0) {
      this.sendStandaloneReply("⏹ cancelled", this.activeSessionId);
      this.emitTurnState({
        sessionId: this.activeSessionId,
        state: "idle",
        finalReplyId: null,
      });
    } else if (opts.notifyWhenIdle) {
      this.sendStandaloneReply("nothing running", this.activeSessionId);
    }
    return { acpSessionId: this.activeSessionId };
  }

  private async handleSlashCommand(
    cmd: string,
    argsText: string,
    senderDeviceId?: string,
  ): Promise<{ acpSessionId?: string | null }> {
    if (cmd === "/help") {
      this.recordSessionDevice(this.activeSessionId, senderDeviceId);
      const helpText = [
        "Available commands:",
        "- /help — show this command list",
        `- /new [harness] [cwd] — start a new session (this daemon runs harness: ${this.harness.name})`,
        "- /sessions — list recent sessions",
        "- /resume <n|id> — switch to and resume a session",
        "- /cancel — cancel pending approvals and stop the running turn",
        "- /status — show harness, active session, turn, queue, and approvals",
      ].join("\n");
      this.sendStandaloneReply(helpText, this.activeSessionId);
      return { acpSessionId: this.activeSessionId };
    }

    if (cmd === "/status") {
      this.recordSessionDevice(this.activeSessionId, senderDeviceId);
      const sessionSummary = this.activeSessionId
        ? `${this.activeSessionTitle ?? "(untitled)"} (${this.activeSessionId}) · ${this.activeSessionCwd ?? this.defaultCwd}`
        : "(none)";
      const statusText = [
        `Harness: ${this.harness.name}`,
        `Session: ${sessionSummary}`,
        `Turn running: ${this.turnBusy ? "yes" : "no"}`,
        `Queue depth: ${this.queue.length}`,
        `Pending approvals: ${this.pendingPermissions.length}`,
      ].join("\n");
      this.sendStandaloneReply(statusText, this.activeSessionId);
      return { acpSessionId: this.activeSessionId };
    }

    if (cmd === "/cancel") {
      return this.cancelActiveTurn({ notifyWhenIdle: true, senderDeviceId });
    }

    if (cmd === "/new") {
      if (this.rejectIfBusyForSessionSwitch()) {
        return { acpSessionId: this.activeSessionId };
      }
      const tokens = argsText ? argsText.split(/\s+/) : [];
      let targetHarness = this.harness.name;
      let rawCwd = this.defaultCwd;

      if (tokens.length === 1) {
        const tok = tokens[0]!;
        if (
          isAbsolute(tok) ||
          tok.startsWith("/") ||
          tok.startsWith("~") ||
          tok.startsWith(".") ||
          /^[A-Za-z]:[\\/]/.test(tok) ||
          tok.startsWith("\\\\")
        ) {
          rawCwd = tok;
        } else {
          targetHarness = tok;
        }
      } else if (tokens.length >= 2) {
        targetHarness = tokens[0]!;
        rawCwd = tokens.slice(1).join(" ");
      }

      if (targetHarness !== this.harness.name) {
        this.sendStandaloneReply(
          `Unsupported harness '${targetHarness}' on this '${this.harness.name}' daemon. Run a separate daemon with --harness ${targetHarness}.`,
          this.activeSessionId,
        );
        return { acpSessionId: this.activeSessionId };
      }

      const absCwd = expandHomeAndResolve(rawCwd, this.defaultCwd);
      this.sessionOpInFlight = true;
      try {
        try {
          const st = await stat(absCwd);
          if (!st.isDirectory()) {
            this.sendStandaloneReply(
              `Not a directory: ${absCwd}`,
              this.activeSessionId,
            );
            return { acpSessionId: this.activeSessionId };
          }
        } catch {
          this.sendStandaloneReply(
            `Directory does not exist: ${absCwd}`,
            this.activeSessionId,
          );
          return { acpSessionId: this.activeSessionId };
        }

        const client = await this.ensureClient();
        this.flushOutOfTurnBuffer();
        const mcpBindingId = this.preMintMcpBindingId();
        const res = await client.sessionNew({
          cwd: absCwd,
          mcpServers: [this.buildMcpServer(mcpBindingId)],
          ...this.buildSessionInitExtensions(),
        });
        this.bindMcpSession(mcpBindingId, res.sessionId);
        this.createdSessionIds.add(res.sessionId);
        this.activeSessionId = res.sessionId;
        this.activeSessionCwd = absCwd;
        this.activeSessionTitle = null;
        this.clearOpenUserChoices();
        this.recordSessionDevice(res.sessionId, senderDeviceId);
        this.touchRecentCwd(absCwd);
        this.upsertCatalogSession({
          sessionId: res.sessionId,
          cwd: absCwd,
          updatedAt: new Date(this.nowMs()).toISOString(),
        });
        this.recordSessionMetadata(res.sessionId, res);
        this.broadcastSessionChange();
        this.sendStandaloneReply(
          `▶ New ${this.harness.name} session in \`${absCwd}\` (id ${res.sessionId})`,
          res.sessionId,
        );
        return { acpSessionId: res.sessionId };
      } catch (err) {
        this.sendStandaloneReply(
          `Failed to create session: ${err instanceof Error ? err.message : err}`,
          this.activeSessionId,
        );
        return { acpSessionId: this.activeSessionId };
      } finally {
        this.sessionOpInFlight = false;
        void this.drainQueue();
      }
    }

    if (cmd === "/sessions") {
      this.recordSessionDevice(this.activeSessionId, senderDeviceId);
      try {
        const client = await this.ensureClient();
        const res = await client.sessionList({});
        const filtered = await this.filterResumableSessions(res.sessions ?? []);
        const sorted = this.updateCatalogFromList(filtered);

        const top = sorted.slice(0, 10);
        if (
          this.activeSessionId &&
          !top.some((s) => s.sessionId === this.activeSessionId)
        ) {
          const activeEntry = sorted.find(
            (s) => s.sessionId === this.activeSessionId,
          ) ?? {
            sessionId: this.activeSessionId,
            title: this.activeSessionTitle ?? "(active)",
            cwd: this.activeSessionCwd ?? this.defaultCwd,
          };
          top.push(activeEntry);
        }

        this.lastListing = top;
        if (top.length === 0) {
          this.sendStandaloneReply("No sessions found.", this.activeSessionId);
          return { acpSessionId: this.activeSessionId };
        }

        const now = this.nowMs();
        const lines = top.map((s, idx) => {
          const num = idx + 1;
          const title = s.title?.trim() || "(untitled)";
          const cwd = s.cwd || "?";
          const rel = formatRelativeTime(s.updatedAt, now);
          const activeMark = s.sessionId === this.activeSessionId ? " [active]" : "";
          return `${num}. ${title} · ${cwd} · ${rel}${activeMark}`;
        });
        this.sendStandaloneReply(lines.join("\n"), this.activeSessionId);
        return { acpSessionId: this.activeSessionId };
      } catch (err) {
        this.sendStandaloneReply(
          `Failed to list sessions: ${err instanceof Error ? err.message : err}`,
          this.activeSessionId,
        );
        return { acpSessionId: this.activeSessionId };
      }
    }

    if (cmd === "/resume") {
      if (this.rejectIfBusyForSessionSwitch()) {
        return { acpSessionId: this.activeSessionId };
      }
      const target = argsText.split(/\s+/)[0]?.trim();
      if (!target) {
        this.sendStandaloneReply(
          "Usage: /resume <number|session-id>",
          this.activeSessionId,
        );
        return { acpSessionId: this.activeSessionId };
      }

      let resolved: AcpSessionInfo | undefined;
      if (/^\d+$/.test(target)) {
        const index = Number(target) - 1;
        if (index < 0 || index >= this.lastListing.length) {
          this.sendStandaloneReply(
            `Session #${target} not found in last /sessions listing.`,
            this.activeSessionId,
          );
          return { acpSessionId: this.activeSessionId };
        }
        resolved = this.lastListing[index]!;
      } else {
        resolved = this.lastListing.find((s) => s.sessionId === target);
      }

      this.sessionOpInFlight = true;
      try {
        const client = await this.ensureClient();
        if (!resolved) {
          const listRes = await client.sessionList({});
          const filtered = await this.filterResumableSessions(
            listRes.sessions ?? [],
          );
          resolved = filtered.find((s) => s.sessionId === target);
        }

        const sessionId = resolved?.sessionId ?? target;
        if (!(await this.isLocallyResumableAgySession(sessionId))) {
          this.sendStandaloneReply(
            `Failed to resume session: '${sessionId}' is not in agy CLI's local store (it may belong to Antigravity IDE).`,
            this.activeSessionId,
          );
          return { acpSessionId: this.activeSessionId };
        }
        if (this.inFlightSessionLoads.has(sessionId)) {
          this.sendStandaloneReply(
            `Failed to resume session: '${sessionId}' still has a load in flight.`,
            this.activeSessionId,
          );
          return { acpSessionId: this.activeSessionId };
        }
        const cwd = resolved?.cwd || this.defaultCwd;
        const title = resolved?.title?.trim() || sessionId;

        this.flushOutOfTurnBuffer();
        const supportsResume = Boolean(
          this.agentCapabilities.sessionCapabilities?.resume,
        );
        const mcpBindingId = this.preMintMcpBindingId();
        this.bindMcpSession(mcpBindingId, sessionId);
        const resumeParams = {
          sessionId,
          cwd,
          mcpServers: [this.buildMcpServer(mcpBindingId)],
          ...this.buildSessionInitExtensions(),
        };
        // Suppress history replay notifications emitted synchronously during both
        // session/load and session/resume (Hermes streams replay inside resume_session).
        this.loadingSessionIds.add(sessionId);
        let resumeOrLoadRes: Record<string, unknown>;
        try {
          if (supportsResume) {
            resumeOrLoadRes = await client.sessionResume(resumeParams);
          } else {
            resumeOrLoadRes = await client.sessionLoad(resumeParams);
          }
        } finally {
          this.loadingSessionIds.delete(sessionId);
        }

        this.activeSessionId = sessionId;
        this.activeSessionCwd = cwd;
        this.activeSessionTitle = resolved?.title ?? null;
        this.clearOpenUserChoices();
        this.recordSessionDevice(sessionId, senderDeviceId);
        this.touchRecentCwd(cwd);
        this.upsertCatalogSession({
          sessionId,
          cwd,
          ...(resolved?.title ? { title: resolved.title } : {}),
          updatedAt: new Date(this.nowMs()).toISOString(),
        });
        this.recordSessionMetadata(sessionId, resumeOrLoadRes);
        this.broadcastSessionChange();
        this.sendStandaloneReply(`▶ Resumed \`${title}\``, sessionId);
        return { acpSessionId: sessionId };
      } catch (err) {
        this.sendStandaloneReply(
          `Failed to resume session: ${err instanceof Error ? err.message : err}`,
          this.activeSessionId,
        );
        return { acpSessionId: this.activeSessionId };
      } finally {
        this.sessionOpInFlight = false;
        void this.drainQueue();
      }
    }

    return { acpSessionId: this.activeSessionId };
  }

  private extractClientMessageId(input: InboundMessage): string | null {
    return typeof input.meta.client_message_id === "string" &&
      input.meta.client_message_id.length > 0
      ? input.meta.client_message_id
      : null;
  }

  private isTurnSteerable(
    turn: RunningTurn | null,
    input: InboundMessage,
    isChoiceResponse: boolean,
  ): turn is RunningTurn {
    if (isChoiceResponse) return false;
    if (this.harness.midTurnSteerStrategy !== "concurrent_prompt") return false;
    if (this.steerPrepInFlight) return false;
    if (!turn || turn.isWorker) return false;
    if (!this.client || this.client.isClosed || this.shuttingDown) return false;
    if (turn.cancelledByCommand || this.cancelRequestedBeforeTurn) return false;
    if (this.sessionOpInFlight) return false;
    if (this.pendingPermissions.length > 0) return false;
    if (this.queue.length > 0) return false;
    if (turn.delegationMessageId !== null) return false;
    if (extractWorkflowDelegationMessageId(input.text) !== null) return false;
    return true;
  }

  private enqueueInbound(
    input: InboundMessage,
    isChoiceResponse: boolean,
    prebuiltPromptBlocks?: AcpContentBlock[],
  ): { acpSessionId: string | null } {
    this.queue.push({
      input,
      isChoiceResponse,
      ...(prebuiltPromptBlocks ? { prebuiltPromptBlocks } : {}),
    });
    if (this.pendingPermissions.length > 0) {
      this.sendStandaloneReply(
        "⚠ waiting for your approval above (queued)",
        this.activeSessionId,
      );
    } else {
      this.sendStandaloneReply(
        `⏳ queued (${this.queue.length} ahead)`,
        this.activeSessionId,
        undefined,
        { excludeFeature: "streaming" },
      );
    }
    this.emitTurnState();
    return { acpSessionId: this.activeSessionId };
  }

  private async steerActiveTurn(
    input: InboundMessage,
    isChoiceResponse: boolean,
  ): Promise<{ acpSessionId?: string | null }> {
    const initialTurn = this.runningTurn;
    if (initialTurn) {
      this.recordSessionDevice(initialTurn.sessionId, input.senderDeviceId);
    }

    const { images, nonImages } = this.partitionAttachments(input.attachments);
    const steerSessionId = initialTurn?.sessionId ?? this.activeSessionId;
    let promptBlocks: AcpContentBlock[];
    if (nonImages.length === 0) {
      const promptText = this.applyInteractiveVoiceMode(
        input.text,
        input,
        steerSessionId,
      );
      promptBlocks = this.composePromptBlocks(promptText, images);
    } else {
      this.steerPrepInFlight = true;
      try {
        const rawPromptText = await this.processAttachmentsFn(
          input.text,
          nonImages,
        );
        const promptText = this.applyInteractiveVoiceMode(
          rawPromptText,
          input,
          steerSessionId,
        );
        promptBlocks = this.composePromptBlocks(promptText, images);
      } catch (err) {
        this.sendStandaloneReply(
          `Failed to prepare prompt for ${this.harness.name}: ${
            err instanceof Error ? err.message : err
          }`,
          this.runningTurn?.sessionId ?? this.activeSessionId,
        );
        return {
          acpSessionId: this.runningTurn?.sessionId ?? this.activeSessionId,
        };
      } finally {
        this.steerPrepInFlight = false;
      }

      if (this.shuttingDown) {
        return { acpSessionId: this.activeSessionId };
      }
      if (!this.client || this.client.isClosed) {
        return this.enqueueInbound(input, isChoiceResponse, promptBlocks);
      }
      if (
        !this.turnBusy &&
        !this.sessionOpInFlight &&
        this.pendingPermissions.length === 0 &&
        this.runningTurn === null &&
        this.queue.length === 0
      ) {
        return this.startTurn({
          input,
          isChoiceResponse,
          prebuiltPromptBlocks: promptBlocks,
        });
      }
    }

    const prevTurn = this.runningTurn;
    if (!this.isTurnSteerable(prevTurn, input, isChoiceResponse)) {
      return this.enqueueInbound(input, isChoiceResponse, promptBlocks);
    }

    const client = this.client!;
    this.recordSessionDevice(prevTurn.sessionId, input.senderDeviceId);
    this.clearTurnSegmentTimer(prevTurn);
    this.flushPendingTurnDelta(prevTurn);

    const prevText = prevTurn.chunks.join("");
    const carriedToolSteps = new Map<string, ToolStepSummary>();

    if (prevText.length > 0) {
      const completedToolSteps: ToolStepSummary[] = [];
      for (const [toolCallId, step] of prevTurn.toolSteps.entries()) {
        if (step.status === "completed" || step.status === "failed") {
          completedToolSteps.push({ ...step });
        } else {
          carriedToolSteps.set(toolCallId, { ...step });
        }
      }
      const prevTargetMsgId =
        prevTurn.delegationMessageId ?? prevTurn.clientMessageId ?? undefined;
      this.sendStandaloneReply(prevText, prevTurn.sessionId, prevTargetMsgId, {
        turnId: prevTurn.turnId,
        isTurnFinal: true,
        ...(completedToolSteps.length > 0
          ? { toolSteps: completedToolSteps }
          : {}),
      });
      // Reset already-emitted text & completed tools on prevTurn so an eventual
      // AcpRpcError rollback of nextTurn cannot emit duplicates later.
      prevTurn.chunks.length = 0;
      prevTurn.toolSteps = new Map(
        Array.from(carriedToolSteps.entries()).map(([k, v]) => [k, { ...v }]),
      );
    } else {
      for (const [toolCallId, step] of prevTurn.toolSteps.entries()) {
        carriedToolSteps.set(toolCallId, { ...step });
      }
    }

    const nextTurn = this.createRunningTurn({
      turnId: `turn-${this.nowMs()}-${++this.turnSeq}`,
      sessionId: prevTurn.sessionId,
      delegationMessageId: null,
      clientMessageId: this.extractClientMessageId(input),
      toolSteps: carriedToolSteps,
    });

    prevTurn.supersededByTurnId = nextTurn.turnId;
    this.runningTurn = nextTurn;
    this.runningTurns.set(nextTurn.sessionId, nextTurn);

    this.emitTurnState({
      sessionId: nextTurn.sessionId,
      turnId: nextTurn.turnId,
      state: "running",
    });
    this.emitToolProgressSnapshot(nextTurn);

    void this.executeTurn(client, nextTurn, promptBlocks, {
      input,
      isChoiceResponse,
      steeredFromTurn: prevTurn,
    });
    return { acpSessionId: nextTurn.sessionId };
  }

  private rollbackSteeredTurn(
    prevTurn: RunningTurn,
    failedTurn: RunningTurn,
    requeueItem: QueuedTurn,
  ): void {
    this.clearTurnSegmentTimer(failedTurn);
    if (failedTurn.pendingDeltaText.length > 0) {
      prevTurn.pendingDeltaText += failedTurn.pendingDeltaText;
      failedTurn.pendingDeltaText = "";
    }
    if (failedTurn.chunks.length > 0) {
      prevTurn.chunks.push(...failedTurn.chunks);
      prevTurn.lastChunkAtMs = this.nowMs();
    }
    for (const [toolCallId, step] of failedTurn.toolSteps.entries()) {
      if (
        !prevTurn.toolSteps.has(toolCallId) &&
        prevTurn.toolSteps.size >= MAX_TOOL_STEPS
      ) {
        const oldestKey = prevTurn.toolSteps.keys().next().value;
        if (oldestKey !== undefined) {
          prevTurn.toolSteps.delete(oldestKey);
        }
      }
      prevTurn.toolSteps.set(toolCallId, { ...step });
    }
    if (failedTurn.replyToolCalled) {
      prevTurn.replyToolCalled = true;
    }
    if (failedTurn.permissionDenied) {
      prevTurn.permissionDenied = true;
    }

    prevTurn.supersededByTurnId = null;
    this.runningTurn = prevTurn;
    this.runningTurns.set(prevTurn.sessionId, prevTurn);
    this.turnBusy = true;

    this.queue.unshift(requeueItem);
    this.emitTurnState({
      sessionId: prevTurn.sessionId,
      turnId: prevTurn.turnId,
      state: this.computeTurnStateValue(),
    });
    this.emitToolProgressSnapshot(prevTurn);
    if (prevTurn.pendingDeltaText.length > 0) {
      this.flushPendingTurnDelta(prevTurn);
    }
    if (prevTurn.chunks.length > 0) {
      this.resetReactiveSegmentTimer(prevTurn);
    }
  }

  private async startTurn(item: QueuedTurn): Promise<{ acpSessionId?: string | null }> {
    this.turnBusy = true;
    this.cancelRequestedBeforeTurn = false;
    if (!item.isChoiceResponse) {
      this.clearOpenUserChoices();
    }
    let client: AcpClient;
    let sessionId: string;

    try {
      client = await this.ensureClient();
      if (!this.activeSessionId) {
        const mcpBindingId = this.preMintMcpBindingId();
        const res = await client.sessionNew({
          cwd: this.defaultCwd,
          mcpServers: [this.buildMcpServer(mcpBindingId)],
          ...this.buildSessionInitExtensions(),
        });
        this.bindMcpSession(mcpBindingId, res.sessionId);
        this.createdSessionIds.add(res.sessionId);
        this.activeSessionId = res.sessionId;
        this.activeSessionCwd = this.defaultCwd;
        this.activeSessionTitle = null;
        this.clearOpenUserChoices();
        this.touchRecentCwd(this.defaultCwd);
        this.upsertCatalogSession({
          sessionId: res.sessionId,
          cwd: this.defaultCwd,
          updatedAt: new Date(this.nowMs()).toISOString(),
        });
        this.recordSessionMetadata(res.sessionId, res);
        this.broadcastSessionChange();
        this.sendStandaloneReply(
          `▶ Auto-created ${this.harness.name} session in \`${this.defaultCwd}\` (id ${res.sessionId})`,
          res.sessionId,
        );
      }
      sessionId = this.activeSessionId;
      this.recordSessionDevice(sessionId, item.input.senderDeviceId);
      const pendingLoad = this.inFlightSessionLoads.get(sessionId);
      if (pendingLoad) {
        await pendingLoad.catch(() => {});
        if (this.shuttingDown || client.isClosed || this.activeSessionId !== sessionId) {
          this.turnBusy = false;
          this.cancelRequestedBeforeTurn = false;
          if (!this.shuttingDown && !client.isClosed) {
            this.emitTurnState({
              sessionId: this.activeSessionId,
              state: "idle",
              finalReplyId: null,
            });
          }
          return { acpSessionId: this.activeSessionId };
        }
      }
    } catch (err) {
      this.turnBusy = false;
      this.cancelRequestedBeforeTurn = false;
      this.sendStandaloneReply(
        `Failed to start ${this.harness.name} session: ${
          err instanceof Error ? err.message : err
        }`,
        this.activeSessionId,
      );
      this.emitTurnState({
        sessionId: this.activeSessionId,
        state: "idle",
        finalReplyId: null,
      });
      void this.drainQueue();
      return { acpSessionId: this.activeSessionId };
    }

    let promptBlocks: AcpContentBlock[];
    try {
      promptBlocks =
        item.prebuiltPromptBlocks ??
        (await this.buildPromptBlocks(item.input, sessionId));
    } catch (err) {
      this.turnBusy = false;
      this.cancelRequestedBeforeTurn = false;
      this.sendStandaloneReply(
        `Failed to prepare prompt for ${this.harness.name}: ${
          err instanceof Error ? err.message : err
        }`,
        sessionId,
      );
      this.emitTurnState({
        sessionId,
        state: "idle",
        finalReplyId: null,
      });
      void this.drainQueue();
      return { acpSessionId: sessionId };
    }

    if (
      this.shuttingDown ||
      client.isClosed ||
      this.activeSessionId !== sessionId
    ) {
      const cancelledWhilePreparing = this.cancelRequestedBeforeTurn;
      this.turnBusy = false;
      this.cancelRequestedBeforeTurn = false;
      if (this.shuttingDown) {
        return { acpSessionId: this.activeSessionId };
      }
      if (cancelledWhilePreparing) {
        const targetMsgId =
          extractWorkflowDelegationMessageId(item.input.text) ??
          this.extractClientMessageId(item.input) ??
          undefined;
        const cancelReplyId = this.sendStandaloneReply(
          "⏹ cancelled",
          this.activeSessionId ?? sessionId,
          targetMsgId,
        );
        this.emitTurnState({
          sessionId: this.activeSessionId,
          state: "idle",
          finalReplyId: cancelReplyId,
        });
        if (this.client && !this.client.isClosed) {
          void this.drainQueue();
        }
        return { acpSessionId: this.activeSessionId };
      }
      if (!client.isClosed && this.activeSessionId !== sessionId) {
        // Active session changed while preparing prompt blocks; preserve the
        // prepared payload and re-queue for the new active session cleanly.
        this.queue.unshift({
          ...item,
          prebuiltPromptBlocks: promptBlocks,
        });
        if (!this.sessionOpInFlight && this.pendingPermissions.length === 0) {
          void this.drainQueue();
        } else {
          this.emitTurnState({
            sessionId: this.activeSessionId,
            state: this.computeTurnStateValue(),
            finalReplyId: null,
          });
        }
        return { acpSessionId: this.activeSessionId };
      }
      if (!this.restartStopped) {
        this.queue.unshift({
          ...item,
          prebuiltPromptBlocks: promptBlocks,
        });
        if (
          this.client &&
          !this.client.isClosed &&
          !this.sessionOpInFlight &&
          this.pendingPermissions.length === 0
        ) {
          void this.drainQueue();
        }
      } else {
        this.sendStandaloneReply(
          `Failed to prepare prompt for ${this.harness.name}: harness closed.`,
          sessionId,
          this.extractClientMessageId(item.input) ?? undefined,
        );
        this.emitTurnState({
          sessionId: this.activeSessionId,
          state: "idle",
          finalReplyId: null,
        });
      }
      return { acpSessionId: this.activeSessionId };
    }

    this.flushOutOfTurnBuffer();

    const delegationMessageId = extractWorkflowDelegationMessageId(item.input.text);
    const clientMessageId = this.extractClientMessageId(item.input);

    const turn = this.createRunningTurn({
      turnId: `turn-${this.nowMs()}-${++this.turnSeq}`,
      sessionId,
      delegationMessageId,
      clientMessageId,
      cancelledByCommand: this.cancelRequestedBeforeTurn,
    });
    this.cancelRequestedBeforeTurn = false;
    this.runningTurn = turn;
    this.runningTurns.set(sessionId, turn);

    if (turn.cancelledByCommand) {
      turn.settled = true;
      this.runningTurn = null;
      this.runningTurns.delete(sessionId);
      this.turnBusy = false;
      const targetMsgId = turn.delegationMessageId ?? turn.clientMessageId ?? undefined;
      const finalReplyId = this.sendStandaloneReply(
        "⏹ cancelled",
        sessionId,
        targetMsgId,
        { turnId: turn.turnId, isTurnFinal: true },
      );
      this.emitTurnState({
        sessionId,
        turnId: turn.turnId,
        state: "idle",
        finalReplyId,
      });
      void this.drainQueue();
      return { acpSessionId: sessionId };
    }

    this.emitTurnState({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      state: "running",
    });
    void this.executeTurn(client, turn, promptBlocks);
    return { acpSessionId: sessionId };
  }

  private async executeTurn(
    client: AcpClient,
    turn: RunningTurn,
    promptBlocks: AcpContentBlock[],
    opts?: {
      input?: InboundMessage;
      isChoiceResponse?: boolean;
      steeredFromTurn?: RunningTurn;
    },
  ): Promise<void> {
    let finalReplyId: string | null = null;
    let rolledBack = false;
    try {
      if (client.isClosed || this.shuttingDown || this.runningTurn !== turn) {
        turn.settled = true;
        return;
      }
      if (turn.cancelledByCommand) {
        turn.settled = true;
        this.flushPendingTurnDelta(turn);
        const finalizedToolSteps = this.finalizeToolSteps(turn, true);
        const targetMsgId =
          turn.delegationMessageId ?? turn.clientMessageId ?? undefined;
        finalReplyId = this.sendStandaloneReply(
          "⏹ cancelled",
          turn.sessionId,
          targetMsgId,
          {
            turnId: turn.turnId,
            isTurnFinal: true,
            ...(finalizedToolSteps.length > 0
              ? { toolSteps: finalizedToolSteps }
              : {}),
          },
        );
        return;
      }

      const promptToSend = this.needsFirstPromptInstructions(turn.sessionId)
        ? [
            {
              type: "text" as const,
              text: `<system_instructions>\n${DAEMON_INSTRUCTIONS}\n</system_instructions>`,
            },
            ...promptBlocks,
          ]
        : promptBlocks;

      const result = await client.sessionPrompt({
        sessionId: turn.sessionId,
        prompt: promptToSend,
      });
      turn.settled = true;
      this.instructionsDeliveredSessions.add(turn.sessionId);

      // Superseded turns must settle silently so they never emit duplicate
      // replies, flicker turn_state to idle, or drain queued turns early.
      if (turn.supersededByTurnId !== null) {
        return;
      }

      // Flush any coalesced deltas BEFORE emitting terminal reply or turn_state(idle).
      this.clearTurnSegmentTimer(turn);
      this.flushPendingTurnDelta(turn);

      const targetMsgId =
        turn.delegationMessageId ?? turn.clientMessageId ?? undefined;
      const collected = turn.chunks.join("");
      const isCancelled =
        turn.cancelledByCommand || result.stopReason === "cancelled";
      const finalizedToolSteps = this.finalizeToolSteps(turn, isCancelled);
      const finalReplyOpts = {
        turnId: turn.turnId,
        isTurnFinal: true as const,
        ...(finalizedToolSteps.length > 0
          ? { toolSteps: finalizedToolSteps }
          : {}),
      };

      if (turn.cancelledByCommand) {
        this.cancelAllPendingPermissions(true);
        finalReplyId = this.sendStandaloneReply(
          "⏹ cancelled",
          turn.sessionId,
          targetMsgId,
          finalReplyOpts,
        );
      } else if (
        collected.trim().length > 0 ||
        (collected.length > 0 && turn.flushedSegmentCount === 0)
      ) {
        finalReplyId = this.sendStandaloneReply(
          collected,
          turn.sessionId,
          targetMsgId,
          finalReplyOpts,
        );
      } else if (turn.flushedSegmentCount > 0) {
        // Segments already flushed & finalized; settle cleanly without emitting
        // a duplicate or empty reply.
        finalReplyId = null;
      } else {
        const fallbackText = resolveEmptyTurnFallbackText({
          isDelegation: turn.delegationMessageId !== null,
          permissionDenied: turn.permissionDenied,
          stopReason: result.stopReason,
          replyToolCalled: turn.replyToolCalled,
        });
        if (fallbackText !== null) {
          finalReplyId = this.sendStandaloneReply(
            fallbackText,
            turn.sessionId,
            targetMsgId,
            finalReplyOpts,
          );
        }
      }
    } catch (err) {
      turn.settled = true;
      if (turn.supersededByTurnId !== null) {
        if (!client.isClosed && !this.shuttingDown) {
          process.stderr.write(
            `[hitl-channel] superseded turn ${turn.turnId} settled with error: ${
              err instanceof Error ? err.message : String(err)
            }\n`,
          );
        }
        return;
      }

      const prevTurn = opts?.steeredFromTurn;
      if (
        prevTurn &&
        err instanceof AcpRpcError &&
        !prevTurn.settled &&
        !client.isClosed &&
        !this.shuttingDown &&
        this.runningTurn === turn &&
        !turn.cancelledByCommand &&
        !prevTurn.cancelledByCommand &&
        opts?.input
      ) {
        rolledBack = true;
        this.clearTurnDeltaTimer(turn);
        this.clearTurnSegmentTimer(turn);
        this.rollbackSteeredTurn(prevTurn, turn, {
          input: opts.input,
          isChoiceResponse: Boolean(opts.isChoiceResponse),
          prebuiltPromptBlocks: promptBlocks,
        });
        return;
      }

      this.flushPendingTurnDelta(turn);
      // If client closed due to crash/shutdown, handleHarnessExit / shutdown already notified cleanly.
      if (!client.isClosed && !this.shuttingDown) {
        const targetMsgId =
          turn.delegationMessageId ?? turn.clientMessageId ?? undefined;
        const msg = err instanceof Error ? err.message : String(err);
        const finalizedToolSteps = this.finalizeToolSteps(
          turn,
          turn.cancelledByCommand,
        );
        finalReplyId = this.sendStandaloneReply(
          `⚠ Turn error: ${msg}`,
          turn.sessionId,
          targetMsgId,
          {
            turnId: turn.turnId,
            isTurnFinal: true,
            ...(finalizedToolSteps.length > 0
              ? { toolSteps: finalizedToolSteps }
              : {}),
          },
        );
      }
    } finally {
      this.clearTurnDeltaTimer(turn);
      this.clearTurnSegmentTimer(turn);
      if (rolledBack || turn.supersededByTurnId !== null) {
        return;
      }
      if (this.runningTurns.get(turn.sessionId) === turn) {
        this.runningTurns.delete(turn.sessionId);
      }
      if (this.runningTurn === turn) {
        this.runningTurn = null;
        this.turnBusy = false;
      }
      if (!client.isClosed && !this.shuttingDown) {
        this.emitTurnState({
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          state: this.pendingPermissions.some((p) => !p.resolved)
            ? "waiting_approval"
            : "idle",
          finalReplyId,
        });
      }
      if (!this.shuttingDown && this.client && !this.client.isClosed) {
        void this.drainQueue();
      }
    }
  }

  private partitionAttachments(attachments?: HitlAttachment[]): {
    images: HitlAttachment[];
    nonImages: HitlAttachment[];
  } {
    const images: HitlAttachment[] = [];
    const nonImages: HitlAttachment[] = [];

    for (const att of attachments ?? []) {
      if (!att || typeof att !== "object") continue;
      const isImage =
        att.type === "image" ||
        (typeof att.media_type === "string" &&
          att.media_type.startsWith("image/"));
      if (isImage) {
        images.push(att);
      } else {
        nonImages.push(att);
      }
    }
    return { images, nonImages };
  }

  private composePromptBlocks(
    promptText: string,
    images: HitlAttachment[],
  ): AcpContentBlock[] {
    const blocks: AcpContentBlock[] = [];
    if (promptText.length > 0 || images.length === 0) {
      blocks.push({ type: "text", text: promptText });
    }
    for (const img of images) {
      if (!img.data || typeof img.data !== "string") {
        process.stderr.write(
          `[hitl-channel] Skipping image attachment (missing data): fileName=${img.fileName ?? "(none)"}\n`,
        );
        continue;
      }
      blocks.push({
        type: "image",
        data: img.data,
        mimeType: img.media_type || "image/png",
      });
    }
    return blocks;
  }

  private applyInteractiveVoiceMode(
    promptText: string,
    input: InboundMessage,
    acpSessionId?: string | null,
  ): string {
    const effectiveSessionId = acpSessionId ?? this.activeSessionId ?? undefined;
    if (effectiveSessionId && this.isWorkerSession(effectiveSessionId)) {
      return promptText;
    }
    const deviceKey = input.senderDeviceKey ?? input.senderDeviceId;
    const rawMode =
      typeof input.meta.interaction_mode === "string"
        ? input.meta.interaction_mode.trim().toLowerCase()
        : undefined;
    const epochUnchanged =
      input.voiceModeEpoch === undefined ||
      getVoiceModeEpoch(deviceKey) === input.voiceModeEpoch;
    if (rawMode === "text" && deviceKey && epochUnchanged) {
      clearVoiceModeForDevice(deviceKey, effectiveSessionId);
    }
    const isPhoneWake = input.meta.type === "phone_run_wake";
    const voiceActive =
      rawMode === "voice" ||
      (rawMode !== "text" &&
        (deviceKey
          ? isVoiceModeActive(effectiveSessionId, deviceKey)
          : isPhoneWake && isVoiceModeActive(effectiveSessionId)));
    return voiceActive ? prependVoiceModePrefix(promptText) : promptText;
  }

  private async buildPromptBlocks(
    input: InboundMessage,
    acpSessionId?: string | null,
  ): Promise<AcpContentBlock[]> {
    const { images, nonImages } = this.partitionAttachments(input.attachments);
    const rawPromptText =
      nonImages.length > 0
        ? await this.processAttachmentsFn(input.text, nonImages)
        : input.text;
    const promptText = this.applyInteractiveVoiceMode(
      rawPromptText,
      input,
      acpSessionId,
    );
    return this.composePromptBlocks(promptText, images);
  }

  private async drainQueue(): Promise<void> {
    if (
      this.turnBusy ||
      this.sessionOpInFlight ||
      this.pendingPermissions.length > 0 ||
      this.shuttingDown
    ) {
      return;
    }
    const next = this.queue.shift();
    if (!next) return;
    await this.startTurn(next);
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    if (this.workerGcTimer) {
      clearInterval(this.workerGcTimer);
      this.workerGcTimer = null;
    }

    if (this.outOfTurnTimer) {
      clearTimeout(this.outOfTurnTimer);
      this.outOfTurnTimer = null;
    }

    const abortedTurn = this.runningTurn;
    const hadActiveWork =
      abortedTurn !== null ||
      this.pendingPermissions.length > 0 ||
      this.queue.length > 0;
    if (abortedTurn) {
      this.flushPendingTurnDelta(abortedTurn);
      this.clearTurnDeltaTimer(abortedTurn);
      this.clearTurnSegmentTimer(abortedTurn);
    }
    for (const activeTurn of this.runningTurns.values()) {
      this.clearTurnDeltaTimer(activeTurn);
      this.clearTurnSegmentTimer(activeTurn);
    }
    this.runningTurn = null;
    this.runningTurns.clear();
    this.turnBusy = false;

    this.cancelAllPendingPermissions(true);
    for (const sid of Array.from(this.pendingPermissionsBySession.keys())) {
      this.cancelWorkerPendingPermissions(sid, true);
    }
    this.sessionQueues.clear();
    this.pendingWorkerMcpChoices.clear();
    while (this.workerProcessWaiters.length > 0) {
      this.workerProcessWaiters.shift()?.();
    }
    this.queue.length = 0;
    this.openUserChoiceIds.clear();
    this.replayCaptureBuffers.clear();
    this.inFlightSessionLoads.clear();
    this.loadingSessionIds.clear();
    this.seenToolCalls.clear();
    this.instructionsDeliveredSessions.clear();
    this.sessionModelsMap.clear();
    this.sessionCommandsMap.clear();

    if (hadActiveWork) {
      this.emitTurnState({
        sessionId: abortedTurn?.sessionId ?? this.activeSessionId,
        ...(abortedTurn ? { turnId: abortedTurn.turnId } : {}),
        state: "idle",
        finalReplyId: null,
      });
    }

    const toClose = this.client ?? this.pendingClient;
    if (toClose) {
      await toClose.close();
      this.client = null;
      this.pendingClient = null;
    }
    const secondaryProcs = [...this.workerProcesses];
    this.workerProcesses.length = 0;
    for (const proc of secondaryProcs) {
      await proc.client.close().catch(() => {});
    }
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
  }

  // ─── SPEC-HITL-APP-10832 Phase 1a — Worker Pool & Peer Orchestration ────

  private recordInboundEventId(eventId: string): boolean {
    if (this.processedInboundEventIds.has(eventId)) return false;
    if (
      this.processedInboundEventIds.size >=
      AcpSessionManager.MAX_PROCESSED_INBOUND_EVENTS
    ) {
      const oldest = this.processedInboundEventIds.values().next().value;
      if (oldest !== undefined) {
        this.processedInboundEventIds.delete(oldest);
      }
    }
    this.processedInboundEventIds.add(eventId);
    return true;
  }

  private getWorkerProcessForClient(
    client: AcpClient,
  ): WorkerProcessEntry | undefined {
    return this.workerProcesses.find((p) => p.client === client);
  }

  private releaseWorkerProcessTurn(client: AcpClient, sessionId: string): void {
    const proc = this.getWorkerProcessForClient(client);
    if (!proc) return;
    proc.busySessionIds.delete(sessionId);
    proc.lastUsedAt = this.nowMs();
    while (this.workerProcessWaiters.length > 0) {
      this.workerProcessWaiters.shift()?.();
    }
  }

  private async acquireSecondaryWorkerProcess(
    preferredSessionId?: string,
  ): Promise<WorkerProcessEntry> {
    while (!this.shuttingDown) {
      if (preferredSessionId) {
        const owner = this.workerProcesses.find(
          (p) => !p.client.isClosed && p.sessionIds.has(preferredSessionId),
        );
        if (owner) {
          if (owner.busySessionIds.size === 0) {
            return owner;
          }
          await new Promise<void>((resolve) =>
            this.workerProcessWaiters.push(resolve),
          );
          continue;
        }
      }

      const idle = this.workerProcesses.find(
        (p) => !p.client.isClosed && p.busySessionIds.size === 0,
      );
      if (idle) {
        return idle;
      }

      if (this.workerProcesses.length < this.maxWorkerProcesses) {
        const launch = resolveHarnessLaunch(this.harness, process.env, undefined, {
        dangerouslySkipPermissions: this.dangerouslySkipPermissions,
      });
        const transport = this.transportFactory(launch.command, launch.args, {
          cwd: this.defaultCwd,
        });
        const client = new AcpClient(transport);
        client.onSessionUpdate((params) => this.handleSessionUpdate(params));
        client.onPermissionRequest((id, params) =>
          this.handlePermissionRequest(client, id, params),
        );
        client.onExit((code, signal) =>
          this.handleHarnessExit(client, code, signal),
        );
        try {
          const initRes = await client.initialize();
          if (this.shuttingDown) {
            await client.close().catch(() => {});
            throw new Error("Daemon shut down during worker subprocess init");
          }
          const entry: WorkerProcessEntry = {
            id: `worker-proc-${++this.workerProcessSeq}`,
            client,
            capabilities: initRes.agentCapabilities ?? {},
            busySessionIds: new Set(),
            sessionIds: new Set(),
            lastUsedAt: this.nowMs(),
          };
          this.workerProcesses.push(entry);
          return entry;
        } catch (err) {
          await client.close().catch(() => {});
          throw err;
        }
      }

      await new Promise<void>((resolve) =>
        this.workerProcessWaiters.push(resolve),
      );
    }
    throw new Error("Daemon is shutting down");
  }

  private isWorkerSessionIdle(sessionId: string): boolean {
    const entry = this.workerSessions.get(sessionId);
    if (!entry) return false;
    if (entry.activeRunId !== null) return false;
    if (this.runningTurns.has(sessionId)) return false;
    if ((this.sessionQueues.get(sessionId)?.length ?? 0) > 0) return false;
    if ((this.pendingPermissionsBySession.get(sessionId)?.length ?? 0) > 0) {
      return false;
    }
    return true;
  }

  private async evictWorkerSession(sessionId: string): Promise<boolean> {
    const entry = this.workerSessions.get(sessionId);
    if (!entry) return false;

    this.workerSessions.delete(sessionId);
    this.workerContextBySessionId.delete(sessionId);
    this.sessionQueues.delete(sessionId);
    this.pendingPermissionsBySession.delete(sessionId);
    this.instructionsDeliveredSessions.delete(sessionId);
    this.sessionModelsMap.delete(sessionId);
    this.sessionCommandsMap.delete(sessionId);
    this.evictedWorkerSessionIds.add(sessionId);

    for (const [bindingId, sid] of Array.from(this.mcpBindings.entries())) {
      if (sid === sessionId) {
        this.mcpBindings.delete(bindingId);
      }
    }
    for (const key of Array.from(this.seenToolCalls.keys())) {
      if (key.startsWith(`${sessionId}:`)) {
        this.seenToolCalls.delete(key);
      }
    }

    const supportsClose = Boolean(entry.capabilities.sessionCapabilities?.close);
    if (supportsClose && !entry.client.isClosed) {
      await entry.client.closeSession(sessionId).catch((err) => {
        process.stderr.write(
          `[hitl-channel] session/close failed for worker ${sessionId}: ${
            err instanceof Error ? err.message : err
          }\n`,
        );
      });
    }

    const proc = this.getWorkerProcessForClient(entry.client);
    if (proc) {
      proc.sessionIds.delete(sessionId);
      if (!supportsClose && proc.sessionIds.size === 0 && proc.busySessionIds.size === 0) {
        const idx = this.workerProcesses.indexOf(proc);
        if (idx !== -1) {
          this.workerProcesses.splice(idx, 1);
          await proc.client.close().catch(() => {});
        }
      }
    }

    return true;
  }

  async runWorkerGc(): Promise<number> {
    if (this.shuttingDown) return 0;
    let evicted = 0;
    if (this.workerIdleTtlMs > 0) {
      const cutoff = this.nowMs() - this.workerIdleTtlMs;
      const expiredIds: string[] = [];
      for (const [sid, entry] of this.workerSessions.entries()) {
        if (entry.lastActiveAt <= cutoff && this.isWorkerSessionIdle(sid)) {
          expiredIds.push(sid);
        }
      }
      for (const sid of expiredIds) {
        if (await this.evictWorkerSession(sid)) {
          evicted++;
        }
      }
    }
    return evicted;
  }

  private async ensureWorkerPoolCapacity(): Promise<void> {
    await this.runWorkerGc();
    while (this.workerSessions.size >= this.maxWorkerSessions) {
      let oldestIdle: WorkerSessionEntry | undefined;
      for (const entry of this.workerSessions.values()) {
        if (!this.isWorkerSessionIdle(entry.sessionId)) continue;
        if (!oldestIdle || entry.lastActiveAt < oldestIdle.lastActiveAt) {
          oldestIdle = entry;
        }
      }
      if (!oldestIdle) {
        throw new Error("worker_pool_full");
      }
      await this.evictWorkerSession(oldestIdle.sessionId);
    }
  }

  private sendHostRunAck(
    ws: HitlWebSocket | undefined,
    payload: { event_id?: string; run_id?: string; acp_session_id?: string },
  ): void {
    if (payload.run_id && this.workerRunsById.get(payload.run_id)?.p2pContext) {
      return;
    }
    const frame: HostRunAckFrame = {
      type: "host_run_ack",
      ...(payload.event_id ? { event_id: payload.event_id } : {}),
      ...(payload.run_id ? { run_id: payload.run_id } : {}),
      ...(payload.acp_session_id ? { acp_session_id: payload.acp_session_id } : {}),
    };
    if (ws && ws.readyState === 1 && ws.data?.features?.has("peer_orchestration")) {
      if (
        this.sendControlToClientFn(
          ws,
          frame as unknown as Record<string, unknown>,
          "peer_orchestration",
        )
      ) {
        return;
      }
    }
    this.broadcastToCapableFn(
      "peer_orchestration",
      frame as unknown as Record<string, unknown>,
    );
  }

  private async allocateWorkerSession(
    frame: HostRunStartFrame,
  ): Promise<{ client: AcpClient; capabilities: AcpAgentCapabilities; sessionId: string; cwd: string }> {
    const absCwd = frame.cwd
      ? expandHomeAndResolve(frame.cwd, this.defaultCwd)
      : this.defaultCwd;
    const requestedSessionId =
      typeof frame.acp_session_id === "string" && frame.acp_session_id.trim().length > 0
        ? frame.acp_session_id.trim()
        : undefined;
    const externalKey =
      typeof frame.external_session_key === "string" &&
      frame.external_session_key.trim().length > 0
        ? frame.external_session_key.trim()
        : undefined;

    if (requestedSessionId) {
      if (this.evictedWorkerSessionIds.has(requestedSessionId)) {
        throw new Error(`host_session_expired: session '${requestedSessionId}' was closed`);
      }
      const existing = this.workerSessions.get(requestedSessionId);
      if (existing && !existing.client.isClosed) {
        const proc = this.getWorkerProcessForClient(existing.client);
        if (proc?.busySessionIds.size && !proc.busySessionIds.has(requestedSessionId)) {
          await this.acquireSecondaryWorkerProcess(requestedSessionId);
        }
        if (externalKey && !existing.externalSessionKey) {
          existing.externalSessionKey = externalKey;
        }
        existing.lastActiveAt = this.nowMs();
        return {
          client: existing.client,
          capabilities: existing.capabilities,
          sessionId: existing.sessionId,
          cwd: existing.cwd,
        };
      }
    }

    if (!requestedSessionId && externalKey) {
      for (const existing of this.workerSessions.values()) {
        if (
          existing.externalSessionKey === externalKey &&
          !existing.client.isClosed
        ) {
          const proc = this.getWorkerProcessForClient(existing.client);
          if (proc?.busySessionIds.size && !proc.busySessionIds.has(existing.sessionId)) {
            await this.acquireSecondaryWorkerProcess(existing.sessionId);
          }
          existing.lastActiveAt = this.nowMs();
          return {
            client: existing.client,
            capabilities: existing.capabilities,
            sessionId: existing.sessionId,
            cwd: existing.cwd,
          };
        }
      }
    }

    await this.ensureWorkerPoolCapacity();

    const usePrimary = this.concurrentSessions && !this.primarySerializesTurns;
    let client: AcpClient;
    let capabilities: AcpAgentCapabilities;
    let procEntry: WorkerProcessEntry | undefined;

    if (usePrimary) {
      client = await this.ensureClient();
      capabilities = this.agentCapabilities;
    } else {
      procEntry = await this.acquireSecondaryWorkerProcess(requestedSessionId);
      client = procEntry.client;
      capabilities = procEntry.capabilities;
    }

    const switchToSecondaryOnBusy = async (): Promise<void> => {
      this.primarySerializesTurns = true;
      procEntry = await this.acquireSecondaryWorkerProcess(requestedSessionId);
      client = procEntry.client;
      capabilities = procEntry.capabilities;
    };

    if (requestedSessionId) {
      const mcpBindingId = this.preMintMcpBindingId();
      this.bindMcpSession(mcpBindingId, requestedSessionId);
      const loadWithClient = async (targetClient: AcpClient, caps: AcpAgentCapabilities) => {
        const params = {
          sessionId: requestedSessionId,
          cwd: absCwd,
          mcpServers: [this.buildMcpServer(mcpBindingId)],
          ...this.buildSessionInitExtensions(),
        };
        if (caps.loadSession) {
          await targetClient.sessionLoad(params);
        } else if (caps.sessionCapabilities?.resume) {
          await targetClient.sessionResume(params);
        } else {
          throw new Error(
            `host_session_expired: harness does not support resuming '${requestedSessionId}'`,
          );
        }
      };
      this.loadingSessionIds.add(requestedSessionId);
      try {
        try {
          await loadWithClient(client, capabilities);
        } catch (err) {
          if (client === this.client && isConcurrencyBusyError(err)) {
            await switchToSecondaryOnBusy();
            await loadWithClient(client, capabilities);
          } else {
            throw err;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("host_session_expired")) throw err;
        throw new Error(`host_session_expired: ${msg}`);
      } finally {
        this.loadingSessionIds.delete(requestedSessionId);
      }

      this.workerCreatedSessionIds.add(requestedSessionId);
      procEntry?.sessionIds.add(requestedSessionId);
      const entry: WorkerSessionEntry = {
        sessionId: requestedSessionId,
        client,
        capabilities,
        cwd: absCwd,
        ...(externalKey ? { externalSessionKey: externalKey } : {}),
        createdAt: this.nowMs(),
        lastActiveAt: this.nowMs(),
        activeRunId: null,
      };
      this.workerSessions.set(requestedSessionId, entry);
      return { client, capabilities, sessionId: requestedSessionId, cwd: absCwd };
    }

    const mcpBindingId = this.preMintMcpBindingId();
    let res: { sessionId: string };
    try {
      res = await client.sessionNew({
        cwd: absCwd,
        mcpServers: [this.buildMcpServer(mcpBindingId)],
        ...this.buildSessionInitExtensions(),
      });
    } catch (err) {
      if (client === this.client && isConcurrencyBusyError(err)) {
        await switchToSecondaryOnBusy();
        res = await client.sessionNew({
          cwd: absCwd,
          mcpServers: [this.buildMcpServer(mcpBindingId)],
          ...this.buildSessionInitExtensions(),
        });
      } else {
        throw err;
      }
    }
    this.bindMcpSession(mcpBindingId, res.sessionId);
    this.workerCreatedSessionIds.add(res.sessionId);
    procEntry?.sessionIds.add(res.sessionId);
    const entry: WorkerSessionEntry = {
      sessionId: res.sessionId,
      client,
      capabilities,
      cwd: absCwd,
      ...(externalKey ? { externalSessionKey: externalKey } : {}),
      createdAt: this.nowMs(),
      lastActiveAt: this.nowMs(),
      activeRunId: null,
    };
    this.workerSessions.set(res.sessionId, entry);
    return { client, capabilities, sessionId: res.sessionId, cwd: absCwd };
  }

  private bindWorkerRun(entry: WorkerSessionEntry, runState: WorkerRunState): void {
    entry.activeRunId = runState.runId;
    entry.lastActiveAt = this.nowMs();
    this.workerContextBySessionId.set(entry.sessionId, {
      runId: runState.runId,
      acpSessionId: entry.sessionId,
      parentRunId: runState.parentRunId,
      episodeRootRunId: runState.episodeRootRunId,
      dispatchDepth: runState.dispatchDepth,
      messageHop: runState.messageHop,
      ...(runState.externalSessionKey
        ? { externalSessionKey: runState.externalSessionKey }
        : {}),
      cwd: runState.cwd,
    });
  }

  private async spillWorkerTurnToSecondary(
    oldEntry: WorkerSessionEntry,
    runState: WorkerRunState,
  ): Promise<WorkerSessionEntry> {
    this.primarySerializesTurns = true;
    const proc = await this.acquireSecondaryWorkerProcess();
    const mcpBindingId = this.preMintMcpBindingId();
    const res = await proc.client.sessionNew({
      cwd: runState.cwd,
      mcpServers: [this.buildMcpServer(mcpBindingId)],
      ...this.buildSessionInitExtensions(),
    });
    const newSid = res.sessionId;
    this.bindMcpSession(mcpBindingId, newSid);
    this.workerCreatedSessionIds.add(newSid);
    proc.sessionIds.add(newSid);

    const oldSid = oldEntry.sessionId;
    this.workerSessions.delete(oldSid);
    this.workerContextBySessionId.delete(oldSid);
    this.runningTurns.delete(oldSid);
    this.releaseWorkerProcessTurn(oldEntry.client, oldSid);
    const queued = this.sessionQueues.get(oldSid);
    if (queued) {
      this.sessionQueues.delete(oldSid);
      this.sessionQueues.set(newSid, queued);
      for (const item of queued) {
        const queuedRun = item.runId ? this.workerRunsById.get(item.runId) : undefined;
        if (queuedRun && queuedRun.acpSessionId === oldSid) {
          queuedRun.acpSessionId = newSid;
          this.sendHostRunAck(queuedRun.ws, { run_id: queuedRun.runId, acp_session_id: newSid });
        }
      }
    }

    runState.acpSessionId = newSid;
    const entry: WorkerSessionEntry = {
      sessionId: newSid,
      client: proc.client,
      capabilities: proc.capabilities,
      cwd: oldEntry.cwd,
      externalSessionKey: oldEntry.externalSessionKey,
      createdAt: oldEntry.createdAt,
      lastActiveAt: this.nowMs(),
      activeRunId: null,
      closeAfterTurn: oldEntry.closeAfterTurn,
    };
    this.workerSessions.set(newSid, entry);
    this.sendHostRunAck(runState.ws, {
      run_id: runState.runId,
      acp_session_id: newSid,
    });
    return entry;
  }

  async handleP2pRunStart(
    payload: Record<string, unknown>,
    _verified?: P2pVerifiedRequest,
  ): Promise<{ accepted: boolean; run_id: string; acp_session_id?: string }> {
    const runId = typeof payload.run_id === "string" ? payload.run_id.trim() : "";
    const channelId =
      typeof payload.channel_id === "string" ? payload.channel_id.trim() : "";
    const threadId =
      typeof payload.thread_id === "string" ? payload.thread_id.trim() : "";
    if (!runId || !channelId || !threadId) {
      return { accepted: false, run_id: runId };
    }

    const existing = this.workerRunsById.get(runId);
    if (existing) {
      return {
        accepted: true,
        run_id: runId,
        ...(existing.acpSessionId ? { acp_session_id: existing.acpSessionId } : {}),
      };
    }

    const rawPrompt = typeof payload.prompt === "string" ? payload.prompt : "";
    const systemPrompt =
      typeof payload.system_prompt === "string" && payload.system_prompt.trim().length > 0
        ? payload.system_prompt.trim()
        : "";
    const effectivePrompt = systemPrompt
      ? `<team_channel_context>\n${systemPrompt}\n</team_channel_context>\n\n${rawPrompt}`
      : rawPrompt;

    const externalKey =
      typeof payload.external_session_key === "string" &&
      payload.external_session_key.trim().length > 0
        ? payload.external_session_key.trim()
        : `thread:${threadId}:${typeof payload.agent_id === "string" ? payload.agent_id : this.instanceId}`;

    const stopGeneration =
      typeof payload.stop_generation === "number" &&
      Number.isFinite(payload.stop_generation)
        ? Math.floor(payload.stop_generation)
        : 0;
    const manifestVersion =
      typeof payload.manifest_version === "number" &&
      Number.isFinite(payload.manifest_version)
        ? Math.floor(payload.manifest_version)
        : 1;
    const agentId =
      typeof payload.agent_id === "string" && payload.agent_id.trim().length > 0
        ? payload.agent_id.trim()
        : this.instanceId;
    const ownerAgentId =
      typeof payload.owner_agent_id === "string" &&
      payload.owner_agent_id.trim().length > 0
        ? payload.owner_agent_id.trim()
        : agentId;
    const ownerUrl =
      typeof payload.owner_url === "string" && payload.owner_url.trim().length > 0
        ? payload.owner_url.trim()
        : (this.p2pOwner?.resolveOwnerUrl(channelId) ?? null);
    const isSelfOwned = this.p2pOwner
      ? this.p2pOwner.isChannelSelfOwned(channelId)
      : false;

    const p2pContext: P2pRunContext = {
      channelId,
      threadId,
      runId,
      agentId,
      stopGeneration,
      ownerAgentId,
      ownerUrl,
      isSelfOwned,
      manifestVersion,
    };

    const cwdRaw = typeof payload.cwd === "string" ? payload.cwd : undefined;
    const absCwd = cwdRaw
      ? expandHomeAndResolve(cwdRaw, this.defaultCwd)
      : this.defaultCwd;
    const requestedSessionId =
      typeof payload.acp_session_id === "string" &&
      payload.acp_session_id.trim().length > 0
        ? payload.acp_session_id.trim()
        : undefined;

    // SPEC-HITL-APP-10848: ALWAYS force dispatchDepth = 0 for P2P channel turns
    // so channel turn_depth_limit > 3 (including default 4) never trips the
    // vertical sub-agent dispatchDepth > 3 (max_dispatch_depth_exceeded) guard.
    const runState: WorkerRunState = {
      runId,
      acpSessionId: requestedSessionId ?? "",
      parentRunId: null,
      episodeRootRunId: null,
      dispatchDepth: 0,
      messageHop: 0,
      externalSessionKey: externalKey,
      cwd: absCwd,
      streamDeltas: false,
      cancelled: false,
      terminalEmitted: false,
      lastDeltaSeq: 0,
      flushedSegmentCount: 0,
      accumulatedReplyTexts: [],
      accumulatedAttachments: [],
      p2pContext,
    };
    this.workerRunsById.set(runId, runState);

    const syntheticFrame: HostRunStartFrame = {
      type: "host_run_start",
      run_id: runId,
      prompt: effectivePrompt,
      ...(cwdRaw ? { cwd: cwdRaw } : {}),
      ...(requestedSessionId ? { acp_session_id: requestedSessionId } : {}),
      external_session_key: externalKey,
      dispatch_depth: 0,
      message_hop: 0,
      stream_deltas: false,
    };

    try {
      const { sessionId } = await this.allocateWorkerSession(syntheticFrame);
      runState.acpSessionId = sessionId;
      if (runState.cancelled) {
        if (!runState.terminalEmitted) {
          runState.terminalEmitted = true;
          this.emitWorkerEvent({
            type: "host_run_event",
            event_id: globalThis.crypto.randomUUID(),
            run_id: runId,
            acp_session_id: sessionId,
            kind: "cancelled",
            pinned: true,
            reason: runState.cancelReason ?? "cancelled",
            ts: new Date(this.nowMs()).toISOString(),
          });
        }
        if (runState.closeAfterCancel) {
          const entry = this.workerSessions.get(sessionId);
          if (entry && !this.isWorkerSessionIdle(sessionId)) {
            entry.closeAfterTurn = true;
          } else {
            await this.evictWorkerSession(sessionId);
          }
        }
        return { accepted: true, run_id: runId, acp_session_id: sessionId };
      }

      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runId,
        acp_session_id: sessionId,
        kind: "started",
        pinned: false,
        ts: new Date(this.nowMs()).toISOString(),
      });

      void this.queueTurnForSession(sessionId, effectivePrompt, {
        runId,
        allowSteer: true,
      });
      return { accepted: true, run_id: runId, acp_session_id: sessionId };
    } catch (err) {
      if (!runState.terminalEmitted) {
        runState.terminalEmitted = true;
        const msg = err instanceof Error ? err.message : String(err);
        const reason = msg.includes("host_session_expired")
          ? "host_session_expired"
          : msg.includes("worker_pool_full")
            ? "worker_pool_full"
            : "session_start_failed";
        this.emitWorkerEvent({
          type: "host_run_event",
          event_id: globalThis.crypto.randomUUID(),
          run_id: runId,
          acp_session_id: runState.acpSessionId,
          kind: "failed",
          pinned: true,
          reason,
          error: msg,
          ts: new Date(this.nowMs()).toISOString(),
        });
      }
      return { accepted: false, run_id: runId };
    }
  }

  async handleP2pRunMessage(
    payload: Record<string, unknown>,
    _verified?: P2pVerifiedRequest,
  ): Promise<{ accepted: boolean; duplicate?: boolean; reason?: string }> {
    const runId = typeof payload.run_id === "string" ? payload.run_id.trim() : "";
    const eventId =
      typeof payload.event_id === "string" && payload.event_id.trim().length > 0
        ? payload.event_id.trim()
        : globalThis.crypto.randomUUID();
    const kind =
      payload.kind === "permission_response"
        ? "permission_response"
        : "agent_message";
    const frame: HostRunMessageFrame = {
      type: "host_run_message",
      run_id: runId,
      event_id: eventId,
      kind,
      ...(typeof payload.acp_session_id === "string"
        ? { acp_session_id: payload.acp_session_id }
        : {}),
      ...(typeof payload.text === "string" ? { text: payload.text } : {}),
      ...(typeof payload.sender_agent_id === "string"
        ? { sender_agent_id: payload.sender_agent_id }
        : {}),
      ...(typeof payload.sender_name === "string"
        ? { sender_name: payload.sender_name }
        : {}),
      ...(typeof payload.message_hop === "number"
        ? { message_hop: payload.message_hop }
        : {}),
      ...(typeof payload.choices_id === "string"
        ? { choices_id: payload.choices_id }
        : {}),
      ...(typeof payload.option_id === "string"
        ? { option_id: payload.option_id }
        : {}),
      ...(Array.isArray(payload.answers)
        ? { answers: payload.answers as QuestionAnswer[] }
        : {}),
      ...(typeof payload.cancelled === "boolean"
        ? { cancelled: payload.cancelled }
        : {}),
    };
    return this.handleHostRunMessage(undefined, frame);
  }

  async handleP2pRunCancel(
    payload: Record<string, unknown>,
    _verified?: P2pVerifiedRequest,
  ): Promise<{ accepted: boolean }> {
    const frame: HostRunCancelFrame = {
      type: "host_run_cancel",
      ...(typeof payload.event_id === "string"
        ? { event_id: payload.event_id }
        : {}),
      ...(typeof payload.run_id === "string" ? { run_id: payload.run_id } : {}),
      ...(typeof payload.acp_session_id === "string"
        ? { acp_session_id: payload.acp_session_id }
        : {}),
      ...(typeof payload.external_session_key === "string"
        ? { external_session_key: payload.external_session_key }
        : {}),
      close_session: payload.close_session === true,
      ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
    };
    await this.handleHostRunCancel(undefined, frame);
    return { accepted: true };
  }

  private async handleHostRunStart(
    ws: HitlWebSocket,
    frame: HostRunStartFrame,
  ): Promise<void> {
    const runId = typeof frame.run_id === "string" ? frame.run_id.trim() : "";
    const prompt = typeof frame.prompt === "string" ? frame.prompt : "";
    const eventId =
      typeof frame.event_id === "string" ? frame.event_id.trim() : "";
    if (!runId) return;

    const existing = this.workerRunsById.get(runId);
    if (existing) {
      if (existing.acpSessionId || eventId) {
        this.sendHostRunAck(ws, {
          ...(eventId ? { event_id: eventId } : {}),
          run_id: runId,
          ...(existing.acpSessionId
            ? { acp_session_id: existing.acpSessionId }
            : {}),
        });
      }
      return;
    }

    const absCwd = frame.cwd
      ? expandHomeAndResolve(frame.cwd, this.defaultCwd)
      : this.defaultCwd;
    const externalKey =
      typeof frame.external_session_key === "string" &&
      frame.external_session_key.trim().length > 0
        ? frame.external_session_key.trim()
        : undefined;
    const runState: WorkerRunState = {
      runId,
      acpSessionId: frame.acp_session_id ?? "",
      parentRunId: frame.parent_run_id ?? null,
      episodeRootRunId: frame.episode_root_run_id ?? null,
      dispatchDepth:
        typeof frame.dispatch_depth === "number" ? frame.dispatch_depth : 0,
      messageHop: typeof frame.message_hop === "number" ? frame.message_hop : 0,
      ...(externalKey ? { externalSessionKey: externalKey } : {}),
      cwd: absCwd,
      streamDeltas: frame.stream_deltas === true,
      cancelled: false,
      terminalEmitted: false,
      ws,
      lastDeltaSeq: 0,
      flushedSegmentCount: 0,
      accumulatedReplyTexts: [],
      accumulatedAttachments: [],
    };
    this.workerRunsById.set(runId, runState);

    if (runState.dispatchDepth > 3) {
      runState.terminalEmitted = true;
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runId,
        acp_session_id: runState.acpSessionId,
        kind: "failed",
        pinned: true,
        reason: "max_dispatch_depth_exceeded",
        error: "max_dispatch_depth_exceeded",
        ts: new Date(this.nowMs()).toISOString(),
      });
      return;
    }

    try {
      const { sessionId } = await this.allocateWorkerSession(frame);
      runState.acpSessionId = sessionId;
      this.recordSessionDevice(sessionId, ws.data?.tokenHash);
      if (runState.cancelled) {
        if (!runState.terminalEmitted) {
          runState.terminalEmitted = true;
          this.emitWorkerEvent({
            type: "host_run_event",
            event_id: globalThis.crypto.randomUUID(),
            run_id: runId,
            acp_session_id: sessionId,
            kind: "cancelled",
            pinned: true,
            reason: runState.cancelReason ?? "cancelled",
            ts: new Date(this.nowMs()).toISOString(),
          });
        }
        if (runState.closeAfterCancel) {
          const entry = this.workerSessions.get(sessionId);
          if (entry && !this.isWorkerSessionIdle(sessionId)) {
            entry.closeAfterTurn = true;
          } else {
            await this.evictWorkerSession(sessionId);
          }
        }
        return;
      }

      this.sendHostRunAck(ws, {
        ...(eventId ? { event_id: eventId } : {}),
        run_id: runId,
        acp_session_id: sessionId,
      });
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runId,
        acp_session_id: sessionId,
        kind: "started",
        pinned: false,
        ts: new Date(this.nowMs()).toISOString(),
      });

      const promptWithFiles = await this.processAttachmentsFn(
        prompt,
        frame.attachments,
      );
      void this.queueTurnForSession(sessionId, promptWithFiles, {
        runId,
        allowSteer: true,
      });
    } catch (err) {
      if (!runState.terminalEmitted) {
        runState.terminalEmitted = true;
        const msg = err instanceof Error ? err.message : String(err);
        const reason = msg.includes("host_session_expired")
          ? "host_session_expired"
          : msg.includes("worker_pool_full")
            ? "worker_pool_full"
            : "session_start_failed";
        this.emitWorkerEvent({
          type: "host_run_event",
          event_id: globalThis.crypto.randomUUID(),
          run_id: runId,
          acp_session_id: runState.acpSessionId,
          kind: "failed",
          pinned: true,
          reason,
          error: msg,
          ts: new Date(this.nowMs()).toISOString(),
        });
      }
    }
  }

  private async handleHostRunMessage(
    ws: HitlWebSocket | undefined,
    frame: HostRunMessageFrame,
  ): Promise<{ accepted: boolean; duplicate?: boolean; reason?: string }> {
    const eventId = typeof frame.event_id === "string" ? frame.event_id.trim() : "";
    const runState =
      typeof frame.run_id === "string"
        ? this.workerRunsById.get(frame.run_id)
        : undefined;
    const acpSessionId =
      (typeof frame.acp_session_id === "string" && frame.acp_session_id.trim()) ||
      runState?.acpSessionId ||
      "";
    const sendAck = (): void => {
      if (!ws) return;
      this.sendHostRunAck(ws, {
        ...(eventId ? { event_id: eventId } : {}),
        ...(typeof frame.run_id === "string" && frame.run_id.trim().length > 0
          ? { run_id: frame.run_id.trim() }
          : {}),
        ...(acpSessionId ? { acp_session_id: acpSessionId } : {}),
      });
    };

    if (eventId && this.processedInboundEventIds.has(eventId)) {
      sendAck();
      return { accepted: true, duplicate: true };
    }

    if (
      !acpSessionId ||
      (!this.workerSessions.has(acpSessionId) &&
        !this.pendingPermissionsBySession.has(acpSessionId))
    ) {
      return { accepted: false, reason: "unknown_run_or_session" };
    }
    if (ws?.data?.tokenHash) {
      this.recordSessionDevice(acpSessionId, ws.data.tokenHash);
    }

    const ctx = this.workerContextBySessionId.get(acpSessionId);
    if (ctx && (!runState || ctx.runId === runState.runId) && typeof frame.message_hop === "number") {
      ctx.messageHop = Math.max(ctx.messageHop, frame.message_hop);
    }
    if (runState && typeof frame.message_hop === "number") {
      runState.messageHop = Math.max(runState.messageHop, frame.message_hop);
    }

    if (frame.kind === "permission_response") {
      let choicesId =
        typeof frame.choices_id === "string" ? frame.choices_id.trim() : "";
      const optionId =
        typeof frame.option_id === "string" ? frame.option_id.trim() : "";
      const cancelled = frame.cancelled === true;
      const answers = Array.isArray(frame.answers) ? frame.answers : undefined;

      let pendingChoice = choicesId
        ? this.pendingWorkerMcpChoices.get(choicesId)
        : undefined;
      // Only fall back to scanning by runId when choicesId was omitted;
      // an explicit choicesId that misses pendingWorkerMcpChoices must fall
      // through to pendingPermissionsBySession (never hijack an unrelated choice).
      if (!pendingChoice && !choicesId && runState) {
        for (const candidate of this.pendingWorkerMcpChoices.values()) {
          if (candidate.runId === runState.runId) {
            pendingChoice = candidate;
            choicesId = candidate.choicesId;
            break;
          }
        }
      }

      if (pendingChoice) {
        const reqRunId =
          typeof frame.run_id === "string" ? frame.run_id.trim() : "";
        const reqSessionId =
          typeof frame.acp_session_id === "string"
            ? frame.acp_session_id.trim()
            : "";
        if (
          (reqRunId && pendingChoice.runId !== reqRunId) ||
          (reqSessionId && pendingChoice.acpSessionId !== reqSessionId)
        ) {
          return { accepted: false, reason: "choice_run_mismatch" };
        }
        if (eventId) this.recordInboundEventId(eventId);
        this.pendingWorkerMcpChoices.delete(pendingChoice.choicesId);
        this.workerOutbox.unpinByChoicesId(pendingChoice.choicesId);

        if (
          answers !== undefined ||
          pendingChoice.toolName === "present_questions_to_hitl"
        ) {
          const payload = {
            answers: answers ?? [],
            cancelled,
            ...(optionId ? { option_id: optionId } : {}),
          };
          await this.queueTurnForSession(
            pendingChoice.acpSessionId,
            `<hitl_system_event type="questions_batch_response" choices_id="${pendingChoice.choicesId}" cancelled="${cancelled ? "true" : "false"}">${JSON.stringify(payload)}</hitl_system_event>`,
            { runId: pendingChoice.runId, isFollowUp: true },
          );
          sendAck();
          return { accepted: true };
        }

        if (cancelled && !optionId) {
          await this.queueTurnForSession(
            pendingChoice.acpSessionId,
            `<hitl_system_event type="choice_response" choices_id="${pendingChoice.choicesId}" cancelled="true">cancelled</hitl_system_event>`,
            { runId: pendingChoice.runId, isFollowUp: true },
          );
          sendAck();
          return { accepted: true };
        }

        const matched =
          pendingChoice.options.find((o) => o.optionId === optionId) ??
          pendingChoice.options.find(
            (o) => o.name.toLowerCase() === optionId.toLowerCase(),
          );
        const answerText = matched?.name ?? optionId;
        await this.queueTurnForSession(
          pendingChoice.acpSessionId,
          `<hitl_system_event type="choice_response" choices_id="${pendingChoice.choicesId}">${answerText}</hitl_system_event>`,
          { runId: pendingChoice.runId, isFollowUp: true },
        );
        sendAck();
        return { accepted: true };
      }

      const sessPerms = this.pendingPermissionsBySession.get(acpSessionId);
      if (!sessPerms || sessPerms.length === 0) {
        sendAck();
        return { accepted: false, reason: "permission_not_found" };
      }
      const permIdx = choicesId
        ? sessPerms.findIndex((p) => !p.resolved && p.choicesId === choicesId)
        : sessPerms.findIndex((p) => !p.resolved);
      if (permIdx === -1) {
        sendAck();
        return { accepted: false, reason: "permission_not_found" };
      }
      const perm = sessPerms[permIdx]!;
      if (cancelled && !optionId) {
        if (eventId) this.recordInboundEventId(eventId);
        sessPerms.splice(permIdx, 1);
        if (sessPerms.length === 0) {
          this.pendingPermissionsBySession.delete(acpSessionId);
        }
        perm.resolved = true;
        if (perm.choicesId) {
          this.workerOutbox.unpinByChoicesId(perm.choicesId);
        }
        if (!perm.client.isClosed) {
          perm.client.respond(perm.rpcId, {
            outcome: { outcome: "cancelled" },
          });
        }
        this.markRunningTurnPermissionDenied(acpSessionId);
        this.emitPermissionAudit(
          perm.toolName,
          "cancelled",
          perm.promptHash,
          acpSessionId,
        );
        sendAck();
        return { accepted: true };
      }
      const matchedOpt =
        perm.options.find((o) => o.optionId === optionId) ??
        perm.options.find(
          (o) =>
            o.optionId.toLowerCase() === optionId.toLowerCase() ||
            o.name.toLowerCase() === optionId.toLowerCase(),
        );
      if (!matchedOpt) return { accepted: false, reason: "invalid_option" };

      if (eventId) this.recordInboundEventId(eventId);
      sessPerms.splice(permIdx, 1);
      if (sessPerms.length === 0) {
        this.pendingPermissionsBySession.delete(acpSessionId);
      }
      perm.resolved = true;
      if (perm.choicesId) {
        this.workerOutbox.unpinByChoicesId(perm.choicesId);
      }
      if (!perm.client.isClosed) {
        perm.client.respond(perm.rpcId, {
          outcome: { outcome: "selected", optionId: matchedOpt.optionId },
        });
      }
      const approval = matchedOpt.kind.startsWith("reject")
        ? "user_denied"
        : "user_approved";
      if (approval === "user_denied") {
        this.markRunningTurnPermissionDenied(acpSessionId);
      }
      this.emitPermissionAudit(
        perm.toolName,
        approval,
        perm.promptHash,
        acpSessionId,
      );
      sendAck();
      return { accepted: true };
    }

    if (frame.kind === "agent_message") {
      const rawText = typeof frame.text === "string" ? frame.text : "";
      if (!rawText.trim() && !frame.attachments?.length) {
        return { accepted: false, reason: "empty_message" };
      }
      if (!this.workerSessions.has(acpSessionId)) {
        return { accepted: false, reason: "unknown_run_or_session" };
      }
      if (eventId) this.recordInboundEventId(eventId);
      const text = await this.processAttachmentsFn(rawText, frame.attachments);
      const senderAttr = frame.sender_agent_id
        ? ` sender_agent_id="${frame.sender_agent_id}"`
        : "";
      const nameAttr = frame.sender_name
        ? ` sender_name="${frame.sender_name}"`
        : "";
      const hopAttr =
        typeof frame.message_hop === "number"
          ? ` message_hop="${frame.message_hop}"`
          : "";
      const envelope = `<hitl_system_event type="agent_message" event_id="${eventId}" run_id="${frame.run_id}"${senderAttr}${nameAttr}${hopAttr}>\n${text}\n</hitl_system_event>`;
      await this.queueTurnForSession(acpSessionId, envelope, {
        runId: frame.run_id,
        isFollowUp: true,
        allowSteer: true,
      });
      sendAck();
      return { accepted: true };
    }

    return { accepted: false, reason: "unsupported_kind" };
  }

  private async handleHostRunCancel(
    ws: HitlWebSocket | undefined,
    frame: HostRunCancelFrame,
  ): Promise<void> {
    const runId = typeof frame.run_id === "string" ? frame.run_id.trim() : "";
    const eventId =
      typeof frame.event_id === "string" ? frame.event_id.trim() : "";
    const requestedSessionId =
      typeof frame.acp_session_id === "string" &&
      frame.acp_session_id.trim().length > 0
        ? frame.acp_session_id.trim()
        : undefined;
    const externalKey =
      typeof frame.external_session_key === "string" &&
      frame.external_session_key.trim().length > 0
        ? frame.external_session_key.trim()
        : undefined;
    const closeSession = frame.close_session === true;

    let runState = runId ? this.workerRunsById.get(runId) : undefined;
    if (!runState && requestedSessionId) {
      const ctx = this.workerContextBySessionId.get(requestedSessionId);
      if (ctx) runState = this.workerRunsById.get(ctx.runId);
    }
    if (!runState && externalKey) {
      for (const entry of this.workerSessions.values()) {
        if (entry.externalSessionKey === externalKey) {
          if (entry.activeRunId) {
            runState = this.workerRunsById.get(entry.activeRunId);
          }
          break;
        }
      }
      if (!runState || runState.terminalEmitted) {
        let lastMatch: WorkerRunState | undefined;
        for (const candidate of this.workerRunsById.values()) {
          if (candidate.externalSessionKey === externalKey) {
            lastMatch = candidate;
            if (!candidate.terminalEmitted) {
              runState = candidate;
              break;
            }
          }
        }
        if (!runState && lastMatch) {
          runState = lastMatch;
        }
      }
    }

    let sid = runState?.acpSessionId || requestedSessionId || "";
    if (!sid && externalKey) {
      for (const entry of this.workerSessions.values()) {
        if (entry.externalSessionKey === externalKey) {
          sid = entry.sessionId;
          break;
        }
      }
    }

    const sendCancelAck = (): void => {
      if (!ws) return;
      if (eventId || runId || sid) {
        this.sendHostRunAck(ws, {
          ...(eventId ? { event_id: eventId } : {}),
          ...(runId ? { run_id: runId } : {}),
          ...(sid ? { acp_session_id: sid } : {}),
        });
      }
    };

    if (!runState || runState.terminalEmitted) {
      if (closeSession && sid) {
        const sessEntry = this.workerSessions.get(sid);
        if (sessEntry) {
          if (this.runningTurns.has(sid) || !this.isWorkerSessionIdle(sid)) {
            sessEntry.closeAfterTurn = true;
            this.cancelWorkerPendingPermissions(sid, true);
            const activeTurn = this.runningTurns.get(sid);
            if (activeTurn && activeTurn.isWorker) {
              activeTurn.cancelledByCommand = true;
              if (!sessEntry.client.isClosed) {
                sessEntry.client.sessionCancel(sid);
              }
            }
          } else {
            await this.evictWorkerSession(sid);
          }
        }
      }
      sendCancelAck();
      return;
    }

    runState.cancelled = true;
    runState.cancelReason =
      typeof frame.reason === "string" && frame.reason.trim().length > 0
        ? frame.reason.trim()
        : "cancelled";
    if (closeSession) {
      runState.closeAfterCancel = true;
    }
    for (const [cid, pendingChoice] of Array.from(this.pendingWorkerMcpChoices.entries())) {
      if (pendingChoice.runId === runState.runId) {
        this.pendingWorkerMcpChoices.delete(cid);
        this.workerOutbox.unpinByChoicesId(cid);
      }
    }

    if (!sid) {
      runState.terminalEmitted = true;
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runState.runId,
        acp_session_id: "",
        kind: "cancelled",
        pinned: true,
        reason: runState.cancelReason,
        ts: new Date(this.nowMs()).toISOString(),
      });
      sendCancelAck();
      return;
    }

    const q = this.sessionQueues.get(sid);
    if (q) {
      const filtered = q.filter((item) => item.runId !== runState!.runId);
      if (filtered.length === 0) {
        this.sessionQueues.delete(sid);
      } else {
        this.sessionQueues.set(sid, filtered);
      }
    }

    const activeTurn = this.runningTurns.get(sid);
    const sessEntry = this.workerSessions.get(sid);
    if (activeTurn && activeTurn.isWorker && activeTurn.workerRunId === runState.runId) {
      this.cancelWorkerPendingPermissions(sid, true);
      if (closeSession && sessEntry) {
        sessEntry.closeAfterTurn = true;
      }
      activeTurn.cancelledByCommand = true;
      if (sessEntry && !sessEntry.client.isClosed) {
        sessEntry.client.sessionCancel(sid);
      }
      sendCancelAck();
      return;
    }

    if (!runState.terminalEmitted) {
      this.flushAccumulatedWorkerReports(runState, sid);
      runState.terminalEmitted = true;
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runState.runId,
        acp_session_id: sid,
        kind: "cancelled",
        pinned: true,
        reason: runState.cancelReason,
        ts: new Date(this.nowMs()).toISOString(),
      });
    }

    if (closeSession && sessEntry) {
      if (this.runningTurns.has(sid) || !this.isWorkerSessionIdle(sid)) {
        sessEntry.closeAfterTurn = true;
      } else {
        await this.evictWorkerSession(sid);
      }
    }

    sendCancelAck();
  }

  private handleHostRunAck(frame: HostRunAckFrame): void {
    const eventId = typeof frame.event_id === "string" ? frame.event_id.trim() : "";
    if (!eventId) return;
    this.workerOutbox.commitById(eventId);
  }

  private async handlePhoneRunWake(
    ws: HitlWebSocket,
    frame: PhoneRunWakeFrame,
  ): Promise<void> {
    const eventId = typeof frame.event_id === "string" ? frame.event_id.trim() : "";
    const acpSessionId =
      typeof frame.acp_session_id === "string"
        ? frame.acp_session_id.trim()
        : "";
    if (!acpSessionId) return;

    if (eventId && !this.recordInboundEventId(eventId)) {
      this.sendHostRunAck(ws, {
        event_id: eventId,
        run_id: frame.run_id,
        acp_session_id: acpSessionId,
      });
      return;
    }

    const ctx = this.workerContextBySessionId.get(acpSessionId);
    if (ctx && typeof frame.message_hop === "number") {
      ctx.messageHop = Math.max(ctx.messageHop, frame.message_hop);
      const runState = this.workerRunsById.get(ctx.runId);
      if (runState) runState.messageHop = ctx.messageHop;
    }

    const bodyText =
      frame.status === "failed"
        ? frame.error ?? "Phone agent run failed."
        : frame.output ?? "";
    const senderAttr = frame.sender_agent_id
      ? ` sender_agent_id="${frame.sender_agent_id}"`
      : "";
    const nameAttr = frame.sender_name
      ? ` sender_name="${frame.sender_name}"`
      : "";
    const hopAttr =
      typeof frame.message_hop === "number"
        ? ` message_hop="${frame.message_hop}"`
        : "";
    const wakeDeviceKey =
      getClientDeviceKey(ws) ?? this.getSessionDeviceId(acpSessionId);
    const wakeEnvelope = `<phone_agent_event event_id="${eventId}" run_id="${frame.run_id}" status="${frame.status}"${senderAttr}${nameAttr}${hopAttr}>\n${bodyText}\n</phone_agent_event>`;

    await this.queueTurnForSession(acpSessionId, wakeEnvelope, {
      runId: ctx?.runId,
      isFollowUp: true,
      ...(wakeDeviceKey ? { deviceKey: wakeDeviceKey } : {}),
    });

    this.sendHostRunAck(ws, {
      ...(eventId ? { event_id: eventId } : {}),
      run_id: frame.run_id,
      acp_session_id: acpSessionId,
    });
  }

  async queueTurnForSession(
    acpSessionId: string,
    promptText: string,
    opts?: { runId?: string; isFollowUp?: boolean; deviceKey?: string; allowSteer?: boolean },
  ): Promise<void> {
    if (this.shuttingDown) return;

    if (!this.isWorkerSession(acpSessionId)) {
      if (acpSessionId === this.activeSessionId) {
        await this.handleInbound({
          text: promptText,
          meta: { sender_id: "phone_agent", type: "phone_run_wake" },
          ...(opts?.deviceKey ? { senderDeviceKey: opts.deviceKey } : {}),
        });
        return;
      }
      // Non-active interactive session: queue onto sessionQueues & execute on primary client
      const q = this.sessionQueues.get(acpSessionId) ?? [];
      q.push({
        prompt: promptText,
        runId: opts?.runId,
        isFollowUp: opts?.isFollowUp,
        ...(opts?.deviceKey ? { deviceKey: opts.deviceKey } : {}),
      });
      this.sessionQueues.set(acpSessionId, q);
      if (!this.runningTurns.has(acpSessionId)) {
        void this.drainInteractiveSessionQueue(acpSessionId);
      }
      return;
    }

    const q = this.sessionQueues.get(acpSessionId) ?? [];
    const item: QueuedSessionTurn = {
      prompt: promptText,
      runId: opts?.runId,
      isFollowUp: opts?.isFollowUp,
    };
    const entry = this.workerSessions.get(acpSessionId);
    const prevTurn = this.runningTurns.get(acpSessionId);
    const runState = item.runId ? this.workerRunsById.get(item.runId) : undefined;
    if (
      opts?.allowSteer && entry && runState && q.length === 0 &&
      (!item.isFollowUp || runState.runId === prevTurn?.workerRunId) &&
      this.isWorkerTurnSteerable(entry, prevTurn, runState)
    ) {
      void this.executeWorkerTurn(entry, item, runState, prevTurn);
      return;
    }

    q.push(item);
    this.sessionQueues.set(acpSessionId, q);
    if (!prevTurn) {
      await this.drainWorkerSessionQueue(acpSessionId);
    }
  }

  private isWorkerTurnSteerable(
    entry: WorkerSessionEntry,
    turn: RunningTurn | undefined,
    runState: WorkerRunState,
  ): turn is RunningTurn {
    if (this.harness.midTurnSteerStrategy !== "concurrent_prompt") return false;
    if (!turn?.isWorker || turn.settled || entry.client.isClosed || this.shuttingDown) return false;
    if (turn.cancelledByCommand || runState.cancelled || runState.acpSessionId !== entry.sessionId) {
      return false;
    }
    const activeRun = turn.workerRunId
      ? this.workerRunsById.get(turn.workerRunId)
      : undefined;
    if (!activeRun || activeRun.cancelled) return false;
    if (this.pendingPermissionsBySession.get(entry.sessionId)?.length) return false;
    for (const choice of this.pendingWorkerMcpChoices.values()) {
      if (choice.acpSessionId === entry.sessionId) return false;
    }
    return true;
  }

  private async drainInteractiveSessionQueue(acpSessionId: string): Promise<void> {
    if (this.shuttingDown || this.runningTurns.has(acpSessionId)) return;
    const q = this.sessionQueues.get(acpSessionId);
    if (!q || q.length === 0) {
      this.sessionQueues.delete(acpSessionId);
      return;
    }
    const next = q.shift()!;
    if (q.length === 0) this.sessionQueues.delete(acpSessionId);
    try {
      const client = await this.ensureClient();
      const wakeDeviceKey =
        next.deviceKey ?? this.getSessionDeviceId(acpSessionId);
      const shouldPrependVoice =
        !this.isWorkerSession(acpSessionId) &&
        isVoiceModeActive(acpSessionId, wakeDeviceKey);
      const promptText = shouldPrependVoice
        ? prependVoiceModePrefix(next.prompt)
        : next.prompt;
      const blocks: AcpContentBlock[] = [{ type: "text", text: promptText }];
      const turn = this.createRunningTurn({
        turnId: `iturn-${this.nowMs()}-${++this.turnSeq}`,
        sessionId: acpSessionId,
        isWorker: false,
      });
      this.runningTurns.set(acpSessionId, turn);
      try {
        await client.sessionPrompt({ sessionId: acpSessionId, prompt: blocks });
      } finally {
        this.runningTurns.delete(acpSessionId);
      }
    } catch (err) {
      process.stderr.write(
        `[hitl-channel] session turn error (${acpSessionId}): ${
          err instanceof Error ? err.message : err
        }\n`,
      );
    } finally {
      if ((this.sessionQueues.get(acpSessionId)?.length ?? 0) > 0) {
        void this.drainInteractiveSessionQueue(acpSessionId);
      }
    }
  }

  private async drainWorkerSessionQueue(acpSessionId: string): Promise<void> {
    if (this.shuttingDown || this.runningTurns.has(acpSessionId)) return;
    const q = this.sessionQueues.get(acpSessionId);
    if (!q || q.length === 0) {
      this.sessionQueues.delete(acpSessionId);
      return;
    }

    const entry = this.workerSessions.get(acpSessionId);
    if (!entry || entry.client.isClosed) {
      this.sessionQueues.delete(acpSessionId);
      return;
    }

    const next = q.shift()!;
    if (q.length === 0) {
      this.sessionQueues.delete(acpSessionId);
    }

    const runId =
      next.runId ?? this.workerContextBySessionId.get(acpSessionId)?.runId ?? "";
    const runState = runId ? this.workerRunsById.get(runId) : undefined;
    await this.executeWorkerTurn(entry, next, runState);
  }

  private flushAccumulatedWorkerReports(
    runState: WorkerRunState,
    acpSessionId: string,
  ): void {
    if (
      runState.accumulatedReplyTexts.length === 0 &&
      runState.accumulatedAttachments.length === 0
    ) {
      return;
    }
    const text = runState.accumulatedReplyTexts.join("\n\n");
    const attachments =
      runState.accumulatedAttachments.length > 0
        ? [...runState.accumulatedAttachments]
        : undefined;
    runState.accumulatedReplyTexts = [];
    runState.accumulatedAttachments = [];
    this.emitWorkerEvent({
      type: "host_run_event",
      event_id: globalThis.crypto.randomUUID(),
      run_id: runState.runId,
      acp_session_id: acpSessionId,
      kind: "agent_message",
      pinned: false,
      text,
      ...(attachments ? { attachments } : {}),
      ts: new Date(this.nowMs()).toISOString(),
    });
  }

  private async executeWorkerTurn(
    entry: WorkerSessionEntry,
    item: QueuedSessionTurn,
    runState: WorkerRunState | undefined,
    prevTurn?: RunningTurn,
  ): Promise<void> {
    const { sessionId, client } = entry;
    if (prevTurn) {
      this.clearTurnSegmentTimer(prevTurn);
      this.flushPendingTurnDelta(prevTurn);
    }
    const sameRunSteer =
      prevTurn !== undefined &&
      prevTurn.workerRunId !== undefined &&
      prevTurn.workerRunId === runState?.runId;
    if (sameRunSteer && prevTurn && runState) {
      const prevCollected = prevTurn.chunks.join("");
      if (prevCollected.trim().length > 0) {
        this.emitWorkerSegmentFinal(runState, prevTurn, prevCollected);
        prevTurn.chunks.length = 0;
        prevTurn.lastChunkAtMs = null;
        prevTurn.flushedSegmentCount++;
      }
    }
    const initialDeltaSeq = runState
      ? Math.max(
          runState.lastDeltaSeq,
          sameRunSteer && prevTurn ? prevTurn.deltaSeq : 0,
        )
      : 0;
    const turn = this.createRunningTurn({
      turnId: `wturn-${this.nowMs()}-${++this.turnSeq}`,
      sessionId,
      isWorker: true,
      workerRunId: runState?.runId,
      streamDeltas: Boolean(runState?.streamDeltas),
      cancelledByCommand: runState?.cancelled ?? false,
      deltaSeq: initialDeltaSeq,
    });

    if (prevTurn) {
      for (const [id, step] of prevTurn.toolSteps) {
        if (step.status === "in_progress" || step.status === "pending") {
          turn.toolSteps.set(id, step);
        }
      }
      prevTurn.workerSteeredWithinRun = sameRunSteer;
      prevTurn.supersededByTurnId = turn.turnId;
    }

    this.runningTurns.set(sessionId, turn);
    if (runState) this.bindWorkerRun(entry, runState);
    this.getWorkerProcessForClient(client)?.busySessionIds.add(sessionId);
    if ((turn.streamDeltas || this.isP2pWorkerTurn(turn)) && !sameRunSteer) {
      this.emitToolProgressSnapshot(turn);
    }

    try {
      if (turn.cancelledByCommand) {
        if (runState) this.settleWorkerTurn(runState, turn, "cancelled");
        return;
      }

      const prompt: AcpContentBlock[] = [{ type: "text", text: item.prompt }];
      if (!prevTurn && this.needsFirstPromptInstructions(sessionId)) {
        prompt.unshift({
          type: "text",
          text: `<system_instructions>\n${DAEMON_INSTRUCTIONS}\n</system_instructions>`,
        });
      }
      const result = await client.sessionPrompt({ sessionId, prompt });
      turn.settled = true;
      this.instructionsDeliveredSessions.add(sessionId);
      this.flushPendingTurnDelta(turn);
      if (runState) this.settleWorkerTurn(runState, turn, result.stopReason);
    } catch (err) {
      turn.settled = true;
      if (client.isClosed || this.shuttingDown || !runState) return;
      if (turn.supersededByTurnId === null && !turn.cancelledByCommand && !runState.cancelled) {
        const prevRun = prevTurn?.workerRunId
          ? this.workerRunsById.get(prevTurn.workerRunId)
          : undefined;
        if (
          prevTurn && prevRun && !prevRun.cancelled &&
          !prevTurn.settled && !prevTurn.cancelledByCommand &&
          this.runningTurns.get(sessionId) === turn &&
          (err instanceof AcpRpcError || isConcurrencyBusyError(err))
        ) {
          this.clearTurnSegmentTimer(turn);
          if (prevTurn.workerSteeredWithinRun) {
            this.flushPendingTurnDelta(turn);
            prevTurn.deltaSeq = Math.max(prevTurn.deltaSeq, turn.deltaSeq);
            if (turn.chunks.length > 0) {
              prevTurn.chunks.push(...turn.chunks);
              prevTurn.lastChunkAtMs = this.nowMs();
            }
          }
          for (const [id, updated] of turn.toolSteps) {
            if (prevTurn.workerSteeredWithinRun || prevTurn.toolSteps.has(id)) {
              if (
                !prevTurn.toolSteps.has(id) &&
                prevTurn.toolSteps.size >= MAX_TOOL_STEPS
              ) {
                const oldestKey = prevTurn.toolSteps.keys().next().value;
                if (oldestKey !== undefined) prevTurn.toolSteps.delete(oldestKey);
              }
              prevTurn.toolSteps.set(id, updated);
            }
          }
          prevTurn.supersededByTurnId = null;
          this.runningTurns.set(sessionId, prevTurn);
          this.bindWorkerRun(entry, prevRun);
          const queued = this.sessionQueues.get(sessionId) ?? [];
          queued.unshift(item);
          this.sessionQueues.set(sessionId, queued);
          this.emitToolProgressSnapshot(prevTurn);
          if (prevTurn.chunks.length > 0) {
            this.resetReactiveSegmentTimer(prevTurn);
          }
          return;
        }

        if (!prevTurn && client === this.client && isConcurrencyBusyError(err)) {
          try {
            const secondary = await this.spillWorkerTurnToSecondary(entry, runState);
            await this.executeWorkerTurn(secondary, item, runState);
            return;
          } catch (spillError) {
            err = spillError;
          }
        }
      }

      this.flushPendingTurnDelta(turn);
      if (turn.cancelledByCommand || runState.cancelled) {
        this.settleWorkerTurn(runState, turn, "cancelled");
      } else if (!runState.terminalEmitted && !this.isSupersededWithinWorkerRun(turn)) {
        this.flushAccumulatedWorkerReports(runState, sessionId);
        runState.terminalEmitted = true;
        this.emitWorkerEvent({
          type: "host_run_event",
          event_id: globalThis.crypto.randomUUID(),
          run_id: runState.runId,
          acp_session_id: sessionId,
          kind: "failed",
          pinned: true,
          reason: "turn_error",
          error: err instanceof Error ? err.message : String(err),
          ts: new Date(this.nowMs()).toISOString(),
        });
      }
    } finally {
      this.clearTurnDeltaTimer(turn);
      this.clearTurnSegmentTimer(turn);
      // Superseded and rolled-back prompts no longer own the session or its lock.
      if (this.runningTurns.get(sessionId) === turn) {
        this.runningTurns.delete(sessionId);
        this.releaseWorkerProcessTurn(client, sessionId);
        entry.activeRunId = null;
        entry.lastActiveAt = this.nowMs();
        if ((this.sessionQueues.get(sessionId)?.length ?? 0) > 0) {
          void this.drainWorkerSessionQueue(sessionId);
        } else if (entry.closeAfterTurn) {
          await this.evictWorkerSession(sessionId);
        }
      }
    }
  }

  private isSupersededWithinWorkerRun(turn: RunningTurn): boolean {
    return turn.supersededByTurnId !== null && turn.workerSteeredWithinRun === true;
  }

  private settleWorkerTurn(runState: WorkerRunState, turn: RunningTurn, stopReason: string): void {
    this.clearTurnSegmentTimer(turn);
    if (this.isSupersededWithinWorkerRun(turn)) return;

    const sessionId = turn.sessionId;
    if (turn.cancelledByCommand || runState.cancelled || stopReason === "cancelled") {
      if (runState.terminalEmitted) return;
      this.flushAccumulatedWorkerReports(runState, sessionId);
      runState.terminalEmitted = true;
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runState.runId,
        acp_session_id: sessionId,
        kind: "cancelled",
        pinned: true,
        reason: runState.cancelReason ?? "cancelled",
        ts: new Date(this.nowMs()).toISOString(),
      });
      return;
    }

    const rawOutput = turn.chunks.join("");
    const superseded = turn.supersededByTurnId !== null;
    const hasQueuedFollowUp = this.sessionQueues.get(sessionId)?.some((item) =>
      (item.runId ?? this.workerContextBySessionId.get(sessionId)?.runId) === runState.runId,
    );
    let hasPendingMcpChoice = false;
    for (const choice of this.pendingWorkerMcpChoices.values()) {
      if (choice.runId === runState.runId) {
        hasPendingMcpChoice = true;
        break;
      }
    }
    const completed =
      !runState.terminalEmitted &&
      !hasPendingMcpChoice &&
      (superseded || !hasQueuedFollowUp);
    const segmentsFlushed = runState.flushedSegmentCount > 0;
    const includeReports = completed || runState.terminalEmitted;
    const parts = includeReports ? runState.accumulatedReplyTexts : [];
    if (rawOutput.trim()) parts.push(rawOutput);
    const attachments = includeReports ? runState.accumulatedAttachments : [];
    const output =
      parts.length > 0 ? parts.join("\n\n") : segmentsFlushed ? "" : rawOutput;
    if (includeReports) {
      runState.accumulatedReplyTexts = [];
      runState.accumulatedAttachments = [];
    }

    if (completed) {
      runState.terminalEmitted = true;
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runState.runId,
        acp_session_id: sessionId,
        kind: "completed",
        pinned: true,
        output:
          superseded && !segmentsFlushed && !output.trim() && !attachments.length
            ? "Steered by follow-up message."
            : output,
        ...(segmentsFlushed ? { segments_flushed: true } : {}),
        ...(attachments.length ? { attachments } : {}),
        ts: new Date(this.nowMs()).toISOString(),
      });
    } else if (output || attachments.length) {
      this.emitWorkerEvent({
        type: "host_run_event",
        event_id: globalThis.crypto.randomUUID(),
        run_id: runState.runId,
        acp_session_id: sessionId,
        kind: "agent_message",
        pinned: false,
        text: output,
        ...(attachments.length ? { attachments } : {}),
        ts: new Date(this.nowMs()).toISOString(),
      });
    }
  }
}
