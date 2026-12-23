/**
 * What to tell an agent when a call to a phone fails: which phone it went to,
 * what happened there, and what to do next.
 */
import { clients } from "./http_bridge.js";
import type { HitlWebSocket, ToolCallResultFrame } from "./types.js";

/**
 * The longest a phone gets for one ordinary call. With the grace period on top,
 * a call ends inside the 5 minutes after which some agents drop a tool call.
 */
export const kMaxPhoneSeconds = 295;

/** Which phone a call went to. */
export function phoneFacts(ws: HitlWebSocket | undefined) {
  return { device_id: ws?.data?.tokenHash ?? null };
}

function inWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  return `${Math.round(seconds / 60)} minutes`;
}

/** For a phone that sent no answer at all: is it still there, and what now? */
export function explainSilence(ws: HitlWebSocket): string {
  const id = ws.data?.tokenHash;
  const open = [...clients].filter(
    (c) => c.readyState === 1 && (c === ws || (id !== undefined && c.data?.tokenHash === id)),
  );
  const lastSeen = Math.max(
    ...[ws, ...open].map((c) => Date.parse(c.data?.lastSeen ?? "")).filter(Number.isFinite),
  );
  const heard = Number.isFinite(lastSeen) ? `It was last heard from ${inWords(Date.now() - lastSeen)} ago` : "";
  const mayHaveRun = "The call may still have gone through, so check before you repeat anything that changes data.";
  if (open.length === 0) {
    return (
      `The phone never answered and has disconnected. ${heard ? `${heard}. ` : ""}` +
      `It connects again once the HITL app is open on it; list_devices shows which phones are connected now. ${mayHaveRun}`
    );
  }
  if (!open.includes(ws)) {
    return (
      `The phone never answered. It lost its connection during the call and has connected again, so the answer may be lost. ` +
      `${heard ? `${heard}. ` : ""}Try again. ${mayHaveRun}`
    );
  }
  return (
    `The phone never answered. ${heard ? `${heard} and is` : "It is"} still connected. ` +
    `Try again once; if it stays silent, the HITL app needs to be opened on that phone, or pass \`device\` to use another one from list_devices. ${mayHaveRun}`
  );
}

/**
 * Plain words for the codes today's app sends without any. An app that explains
 * itself in `output` is left to speak for itself.
 */
function explainRefusal(result: ToolCallResultFrame, tookMs: number): string | undefined {
  if (typeof result.output === "string" && result.output.trim()) return undefined;
  if (result.error === "approval_denied" || result.approval === "user_denied") {
    return "The person declined this on the phone. Do not send it again unless they ask for it.";
  }
  switch (result.error) {
    case "timeout_in_approval_queue":
      return (
        `The phone answered: time ran out after ${inWords(tookMs)}, before a card for this call was shown. ` +
        "Either an earlier card on that phone is still waiting for an answer, or this tool needs no card and was slow. " +
        "Wait for your other calls to that phone to end, then try again with a longer `timeout_seconds`."
      );
    case "execution_timeout":
      return (
        `The phone answered: time ran out after ${inWords(tookMs)}. ` +
        "Either nobody answered the card, or the call was approved and was still working. " +
        "It may still finish, so check before you repeat it."
      );
  }
  return undefined;
}

/** Fields to add to the reply when the phone answered that a call failed. */
export function refusalFields(result: ToolCallResultFrame, ws: HitlWebSocket, startedAt: number) {
  const message = explainRefusal(result, Date.now() - startedAt);
  return {
    ...(result.output != null ? { output: result.output } : {}),
    ...(message ? { message } : {}),
    phone: phoneFacts(ws),
  };
}
