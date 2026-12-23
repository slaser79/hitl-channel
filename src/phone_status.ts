/**
 * Which phone is which, and what to tell an agent when a call to one fails:
 * what happened there, and what to do next.
 */
import { appendAudit, sha256Hex } from "./audit.js";
import { clients, wsSendAccepted } from "./http_bridge.js";
import { getIdentity } from "./identity.js";
import type { HitlWebSocket, ToolCallResultFrame } from "./types.js";

/**
 * The longest a phone gets for one ordinary call. With the grace period on top,
 * a call ends inside the 5 minutes after which some agents drop a tool call.
 */
export const kMaxPhoneSeconds = 295;

/** Which phone this is, as far as it has said. */
export function phoneFacts(ws: HitlWebSocket) {
  return {
    device_id: ws.data?.tokenHash ?? null,
    platform: ws.data?.platform ?? null,
    app_version: ws.data?.appVersion ?? null,
  };
}

const kDetailsPrefix = "phone-details-";
const kDetailsTool = "get_device_context";

/**
 * Ask a newly connected phone for its platform and app version. The app answers
 * without showing anything. Nobody waits for the answer, so an app that never
 * sends one costs nothing. Apps before protocol 4 get no frames they did not
 * sign up for, so they are not asked.
 */
export async function askForPhoneDetails(ws: HitlWebSocket): Promise<void> {
  if (!ws.data || ws.data.askedForDetails || (ws.data.proto ?? 0) < 4) return;
  ws.data.askedForDetails = true;
  const { instanceId } = await getIdentity();
  const sent = wsSendAccepted(
    ws,
    JSON.stringify({
      type: "tool_call_request",
      request_id: kDetailsPrefix + crypto.randomUUID(),
      name: kDetailsTool,
      arguments: {},
      timeout_seconds: 30,
      cc_instance_id: instanceId,
    }),
  );
  if (!sent) return;
  await appendAudit({
    ts: new Date().toISOString(),
    instance_id: instanceId,
    direction: "cc_calls_phone",
    kind: "tool_call",
    tool_name: kDetailsTool,
    approval: null,
    prompt_hash: sha256Hex("{}"),
    duration_ms: null,
    attachment_count: 0,
    attachment_bytes: 0,
    device_id: ws.data.tokenHash ?? null,
  });
}

/**
 * Take the answer to `askForPhoneDetails`; false for any other frame. It also
 * holds battery, locale and e-mail facts: those are dropped here, before
 * anything is stored, logged or counted as use of the phone.
 */
export function takePhoneDetails(ws: HitlWebSocket, frame: Record<string, unknown>): boolean {
  if (typeof frame.request_id !== "string" || !frame.request_id.startsWith(kDetailsPrefix)) return false;
  let facts: unknown = frame.output;
  try {
    if (typeof facts === "string") facts = JSON.parse(facts);
  } catch {
    facts = null;
  }
  const { platform, app_version } = (facts ?? {}) as { platform?: unknown; app_version?: unknown };
  const word = (value: unknown) =>
    typeof value === "string" && /^[\w.+ ()-]{1,40}$/.test(value) ? value : null;
  if (ws.data && frame.success === true) {
    ws.data.platform = word(platform);
    ws.data.appVersion = word(app_version);
  }
  return true;
}

function nameOf(ws: HitlWebSocket): string {
  const { platform, app_version } = phoneFacts(ws);
  const known = [platform, app_version && `app ${app_version}`].filter(Boolean).join(", ");
  return known ? `The phone (${known})` : "The phone";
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
      `${nameOf(ws)} never answered and has disconnected. ${heard ? `${heard}. ` : ""}` +
      `${mayHaveRun} It connects again once the HITL app is open on it; list_devices shows which phones are connected now.`
    );
  }
  if (!open.includes(ws)) {
    return (
      `${nameOf(ws)} never answered. It lost its connection during the call and has connected again, so the answer may be lost. ` +
      `${heard ? `${heard}. ` : ""}${mayHaveRun}`
    );
  }
  return (
    `${nameOf(ws)} never answered. ${heard ? `${heard} and is` : "It is"} still connected. ` +
    `${mayHaveRun} If it stays silent, the HITL app needs to be opened on that phone, or pass \`device\` to use another one from list_devices.`
  );
}

/**
 * The whole message for a call that got no answer. That is not a failure: a
 * clip, for one, may still be rendering.
 */
export function explainNoAnswer(tool: string, reason: string, ws: HitlWebSocket): string {
  const stillRunning =
    tool === "call_phone_tool"
      ? " Long work, such as rendering a clip, may still be running on the phone. call_phone_tool('list_files') shows which files are there now; a listed file may still be unfinished."
      : "";
  return `${tool} got no answer, so its outcome is unknown: ${reason}. ${explainSilence(ws)}${stillRunning}`;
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
