/**
 * Instance identity management.
 *
 * - Default path: identity.json in the channel home (or identity-port-<port>.json
 *   when HITL_CHANNEL_PORT is set to a port other than 8789)
 * - Overridable via HITL_CHANNEL_IDENTITY_FILE
 * - Instance ID is a random UUID (stable across restarts)
 * - Used for multi-instance support
 */

import { mkdir } from "node:fs/promises";
import {
  hostname as osHostname,
  networkInterfaces as osNetworkInterfaces,
  type NetworkInterfaceInfo,
} from "node:os";
import { dirname, join } from "node:path";
import { assertTestStatePath, getChannelHome } from "./channel_home.js";

export const DEFAULT_CHANNEL_PORT = 8789;

/**
 * Resolve the identity JSON path for this instance.
 *
 * Default-port (8789) and unset-port instances keep `identity.json`.
 * Non-default ports intentionally get their own `identity-port-<port>.json`
 * with a fresh UUID rather than copying or migrating `identity.json`, because
 * `identity.json` carries no port metadata and may belong to a default-port
 * instance — reusing it would cause both instances to collide on `instanceId`.
 */
export function getIdentityFilePath(): string {
  const override = process.env.HITL_CHANNEL_IDENTITY_FILE?.trim();
  if (override) {
    return override;
  }
  const rawPort = process.env.HITL_CHANNEL_PORT?.trim();
  if (rawPort) {
    const port = Number(rawPort);
    if (
      Number.isInteger(port) &&
      port > 0 &&
      port <= 65535 &&
      port !== DEFAULT_CHANNEL_PORT
    ) {
      return join(getChannelHome(), `identity-port-${port}.json`);
    }
  }
  return join(getChannelHome(), "identity.json");
}

export interface InstanceIdentity {
  instanceId: string;
  hostname: string;
  displayName: string;
  createdAt: string;
}

/**
 * Ensure the identity directory exists.
 */
async function ensureDir(filePath: string): Promise<void> {
  try {
    await mkdir(dirname(filePath), { recursive: true });
  } catch (error) {
    process.stderr.write(`[hitl-channel] Failed to create directory: ${error}\n`);
  }
}

/**
 * Load the instance identity from disk.
 * Creates a new identity if it doesn't exist.
 */
export async function loadIdentity(): Promise<InstanceIdentity> {
  const filePath = getIdentityFilePath();
  assertTestStatePath(filePath);
  try {
    const file = Bun.file(filePath);
    if (await file.exists()) {
      const content = await file.text();
      return JSON.parse(content) as InstanceIdentity;
    }
  } catch (error) {
    process.stderr.write(`[hitl-channel] Failed to load identity: ${error}\n`);
  }

  // Create new identity
  const identity = await createIdentity();
  await saveIdentity(identity, filePath);
  return identity;
}

/**
 * Create a new instance identity.
 */
async function createIdentity(): Promise<InstanceIdentity> {
  const hostname = await getHostname();
  const displayName = process.env.HITL_CHANNEL_NAME || hostname;
  const identity: InstanceIdentity = {
    instanceId: crypto.randomUUID(),
    hostname,
    displayName,
    createdAt: new Date().toISOString(),
  };
  process.stderr.write(`[hitl-channel] Created new instance identity: ${identity.instanceId}\n`);
  return identity;
}

/**
 * Save the instance identity to disk.
 */
async function saveIdentity(identity: InstanceIdentity, filePath = getIdentityFilePath()): Promise<void> {
  assertTestStatePath(filePath);
  await ensureDir(filePath);
  const file = Bun.file(filePath);
  await Bun.write(file, JSON.stringify(identity, null, 2));
}

/**
 * Get the current instance identity.
 */
export async function getIdentity(): Promise<InstanceIdentity> {
  const identity = await loadIdentity();
  // Always prefer HITL_CHANNEL_NAME env var over stored displayName
  const envName = process.env.HITL_CHANNEL_NAME;
  if (envName && envName !== identity.displayName) {
    identity.displayName = envName;
    await saveIdentity(identity);
  }
  return identity;
}

/**
 * Get the hostname (for identity purposes).
 */
export async function getHostname(): Promise<string> {
  try {
    // Try to read from /etc/hostname first
    const hostnameFile = Bun.file("/etc/hostname");
    if (await hostnameFile.exists()) {
      const fileHost = (await hostnameFile.text()).trim();
      if (fileHost) return fileHost;
    }
  } catch {
    // Fall through to env / os.hostname()
  }

  const envHost = process.env.HOSTNAME?.trim();
  if (envHost) return envHost;

  try {
    const sysHost = osHostname().trim();
    if (sysHost) return sysHost;
  } catch {
    // Fall through
  }

  return "unknown";
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isTailscaleCgnatIpv4(address: string): boolean {
  const o = parseIpv4Octets(address);
  if (!o) return false;
  // 100.64.0.0/10 -> 100.64.0.0 - 100.127.255.255
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

function isPrivateLanIpv4(address: string): boolean {
  const o = parseIpv4Octets(address);
  if (!o) return false;
  if (o[0] === 10) return true; // 10.0.0.0/8
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true; // 172.16.0.0/12
  if (o[0] === 192 && o[1] === 168) return true; // 192.168.0.0/16
  return false;
}

export function isDisallowedPeerHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return true;
  if (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "0.0.0.0" ||
    normalized === "::1" ||
    normalized === "::" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  const o = parseIpv4Octets(normalized);
  if (o && (o[0] === 127 || (o[0] === 0 && o[1] === 0 && o[2] === 0 && o[3] === 0))) {
    return true;
  }
  return false;
}

export interface ResolvePeerUrlOptions {
  env?: Record<string, string | undefined>;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /**
   * Optional HTTP `Host` header value from the incoming request or WS upgrade.
   * Fail-closed: only accepted when it parses cleanly as a hostname bound to
   * one of this machine's own non-internal routable IPv4 interfaces, and only
   * within its own tier (Tailscale CGNAT beats other Tailscale IPs; private
   * LAN beats other LAN IPs only when no Tailscale CGNAT IP exists).
   */
  requestHost?: string | null;
}

const DEDICATED_TAILSCALE_IFACE_RE = /^(tailscale\d*|utun\d*|wg\d*|ts\d*)$/i;

function isDedicatedTailscaleInterface(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return (
    DEDICATED_TAILSCALE_IFACE_RE.test(trimmed) ||
    trimmed.toLowerCase().includes("tailscale")
  );
}

function extractRequestHostHostname(requestHost?: string | null): string | null {
  if (typeof requestHost !== "string") return null;
  const trimmed = requestHost.trim();
  if (!trimmed) return null;
  // Reject whitespace, scheme/path/query/fragment/userinfo characters.
  if (/[\s/@?#\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return hostname || null;
  } catch {
    return null;
  }
}

/**
 * SPEC-HITL-APP-10848 §4.1.4 #3 — Resolve the reachable LAN or Tailscale peer URL
 * advertised by this hitl-channel instance.
 *
 * Precedence:
 * 1. Explicit `HITL_CHANNEL_PEER_URL` env override (validated `http://` or `https://`,
 *    trailing slash stripped, never loopback/unspecified).
 * 2. Caller-verified `requestHost` matching a local non-internal Tailscale CGNAT
 *    (`100.64.0.0/10`) interface IP (`http://<ip>:<port>`).
 * 3. Non-internal Tailscale CGNAT IPv4 (`100.64.0.0/10`) on a dedicated Tailscale/
 *    TUN/WireGuard interface (`tailscale*`, `utun*`, `wg*`, `ts*`, or name containing
 *    `tailscale`), then any other interface carrying `100.64.0.0/10` (e.g. WSL2
 *    mirrored `eth*`), deterministically sorted by interface name.
 * 4. Non-internal private LAN IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`),
 *    preferring a caller-verified local private LAN `requestHost` only when no
 *    Tailscale CGNAT IP exists (never downgrading Tailscale to LAN).
 * 5. `null` (NEVER advertises `127.0.0.1`, `::1`, or `0.0.0.0`).
 */
export function resolveAdvertisedPeerUrl(
  port: number,
  opts?: ResolvePeerUrlOptions,
): string | null {
  const env = opts?.env ?? process.env;
  const rawOverride = env.HITL_CHANNEL_PEER_URL?.trim();
  if (rawOverride) {
    try {
      const parsed = new URL(rawOverride);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !isDisallowedPeerHostname(parsed.hostname)
      ) {
        return rawOverride.replace(/\/+$/, "");
      }
    } catch {
      // Fall through to network interface discovery if env override is invalid
    }
  }

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return null;
  }

  let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>;
  try {
    ifaces = opts?.interfaces ?? osNetworkInterfaces();
  } catch {
    return null;
  }

  const localRoutableIpv4s = new Set<string>();
  const dedicatedTailscaleIps: string[] = [];
  const otherTailscaleIps: string[] = [];
  const privateLanIps: string[] = [];

  for (const name of Object.keys(ifaces).sort()) {
    const entries = ifaces[name];
    if (!entries) continue;
    const isDedicatedTs = isDedicatedTailscaleInterface(name);
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const isV4 = entry.family === "IPv4" || (entry.family as unknown) === 4;
      if (!isV4 || typeof entry.address !== "string") continue;
      const addr = entry.address.trim();
      if (!addr || isDisallowedPeerHostname(addr)) continue;
      if (isTailscaleCgnatIpv4(addr)) {
        localRoutableIpv4s.add(addr);
        if (isDedicatedTs) {
          dedicatedTailscaleIps.push(addr);
        } else {
          otherTailscaleIps.push(addr);
        }
      } else if (isPrivateLanIpv4(addr)) {
        localRoutableIpv4s.add(addr);
        privateLanIps.push(addr);
      }
    }
  }

  const reqHostname = extractRequestHostHostname(opts?.requestHost);
  const verifiedReqHost =
    reqHostname &&
    !isDisallowedPeerHostname(reqHostname) &&
    localRoutableIpv4s.has(reqHostname)
      ? reqHostname
      : null;

  // Priority #2: caller-verified local Tailscale CGNAT IP wins within Tailscale tier.
  if (verifiedReqHost && isTailscaleCgnatIpv4(verifiedReqHost)) {
    return `http://${verifiedReqHost}:${port}`;
  }

  // Priority #3: dedicated Tailscale/TUN/WireGuard adapter before mirrored/other adapters.
  if (dedicatedTailscaleIps.length > 0) {
    return `http://${dedicatedTailscaleIps[0]}:${port}`;
  }
  if (otherTailscaleIps.length > 0) {
    return `http://${otherTailscaleIps[0]}:${port}`;
  }

  // Priority #4: private LAN (only when no Tailscale CGNAT IP exists), preferring
  // caller-verified local private LAN requestHost when matched.
  if (verifiedReqHost && isPrivateLanIpv4(verifiedReqHost)) {
    return `http://${verifiedReqHost}:${port}`;
  }
  if (privateLanIps.length > 0) {
    return `http://${privateLanIps[0]}:${port}`;
  }

  // Priority #5: no routable non-internal address found.
  return null;
}
