import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ChannelMeta } from "./types.js";

let msgSeq = 0;

export const VOICE_MODE_TAG = "[INTERACTION_MODE: voice]";
export const VOICE_MODE_PREFIX = `${VOICE_MODE_TAG}\n`;

export function prependVoiceModePrefix(text: string): string {
  if (text.trimStart().startsWith(VOICE_MODE_TAG)) {
    return text;
  }
  return `${VOICE_MODE_PREFIX}${text}`;
}

export async function sendChannelNotification(
  mcp: Server,
  content: string,
  meta: Record<string, any> = {}
): Promise<void> {
  const senderId = meta.sender_id || "unknown";
  const agentId = meta.agent_id;

  const channelMeta: ChannelMeta = {
    ts: new Date().toISOString(),
    sender_id: senderId,
    ...meta,
    message_id: meta.client_message_id ?? meta.message_id ?? `m${Date.now()}-${++msgSeq}`,
  };

  if (agentId) {
    channelMeta.agent_id = agentId;
  }

  // SPEC-HITL-APP-10848: pass through P2P channel turn metadata explicitly as strings.
  for (const key of [
    "p2p_channel_id",
    "p2p_thread_id",
    "p2p_run_id",
    "p2p_stop_generation",
  ] as const) {
    const val = meta[key];
    if (val === undefined || val === null || val === "") {
      delete channelMeta[key];
    } else {
      channelMeta[key] = typeof val === "string" ? val : String(val);
    }
  }

  const isVoiceMode =
    typeof channelMeta.interaction_mode === "string" &&
    channelMeta.interaction_mode.trim().toLowerCase() === "voice";
  if (isVoiceMode) {
    channelMeta.interaction_mode = "voice";
  }
  const finalContent = isVoiceMode
    ? prependVoiceModePrefix(content)
    : content;

  // Ensure all meta values are strings for MCP attributes
  const serializedMeta: Record<string, string> = {};
  for (const [key, value] of Object.entries(channelMeta)) {
    if (value === undefined) continue;
    serializedMeta[key] = typeof value === "string" ? value : JSON.stringify(value);
  }

  await mcp.notification({
    method: "notifications/claude/channel",
    params: {
      content: finalContent,
      meta: serializedMeta,
    },
  });
}
