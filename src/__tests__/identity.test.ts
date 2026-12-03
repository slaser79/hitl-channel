import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAcpTransport } from "../acp_client.js";
import { startDaemon } from "../daemon.js";
import {
  DEFAULT_CHANNEL_PORT,
  getIdentity,
  getIdentityFilePath,
  loadIdentity,
} from "../identity.js";

const FAKE_AGENT_PATH = join(
  import.meta.dir,
  "fixtures",
  "fake_acp_agent.ts",
);

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for predicate");
}

describe("identity.ts port-scoped channel identity", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  let savedPort: string | undefined;
  let savedIdentityFile: string | undefined;
  let savedChannelName: string | undefined;
  let savedInstanceId: string | undefined;

  beforeEach(() => {
    savedPort = process.env.HITL_CHANNEL_PORT;
    savedIdentityFile = process.env.HITL_CHANNEL_IDENTITY_FILE;
    savedChannelName = process.env.HITL_CHANNEL_NAME;
    savedInstanceId = process.env.HITL_INSTANCE_ID;

    delete process.env.HITL_CHANNEL_PORT;
    delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    delete process.env.HITL_CHANNEL_NAME;
    delete process.env.HITL_INSTANCE_ID;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }

    if (savedPort !== undefined) process.env.HITL_CHANNEL_PORT = savedPort;
    else delete process.env.HITL_CHANNEL_PORT;

    if (savedIdentityFile !== undefined) {
      process.env.HITL_CHANNEL_IDENTITY_FILE = savedIdentityFile;
    } else {
      delete process.env.HITL_CHANNEL_IDENTITY_FILE;
    }

    if (savedChannelName !== undefined) {
      process.env.HITL_CHANNEL_NAME = savedChannelName;
    } else {
      delete process.env.HITL_CHANNEL_NAME;
    }

    if (savedInstanceId !== undefined) {
      process.env.HITL_INSTANCE_ID = savedInstanceId;
    } else {
      delete process.env.HITL_INSTANCE_ID;
    }
  });

  it("uses identity.json when HITL_CHANNEL_PORT is unset, empty, or 8789", async () => {
    const channelHome = process.env.HITL_CHANNEL_HOME!;
    const expectedPath = join(channelHome, "identity.json");

    expect(getIdentityFilePath()).toBe(expectedPath);

    process.env.HITL_CHANNEL_PORT = "";
    expect(getIdentityFilePath()).toBe(expectedPath);

    process.env.HITL_CHANNEL_PORT = "   ";
    expect(getIdentityFilePath()).toBe(expectedPath);

    process.env.HITL_CHANNEL_PORT = String(DEFAULT_CHANNEL_PORT);
    expect(getIdentityFilePath()).toBe(expectedPath);

    process.env.HITL_CHANNEL_PORT = ` ${DEFAULT_CHANNEL_PORT} `;
    expect(getIdentityFilePath()).toBe(expectedPath);

    // Invalid or non-positive ports fall back safely to identity.json
    process.env.HITL_CHANNEL_PORT = "not-a-port";
    expect(getIdentityFilePath()).toBe(expectedPath);

    process.env.HITL_CHANNEL_PORT = "0";
    expect(getIdentityFilePath()).toBe(expectedPath);

    const idUnset = await (() => {
      delete process.env.HITL_CHANNEL_PORT;
      return loadIdentity();
    })();
    process.env.HITL_CHANNEL_PORT = String(DEFAULT_CHANNEL_PORT);
    const idDefaultPort = await loadIdentity();

    expect(existsSync(expectedPath)).toBe(true);
    expect(idDefaultPort.instanceId).toBe(idUnset.instanceId);
  });

  it("gives distinct identity paths and instanceIds for different non-default ports", async () => {
    const channelHome = process.env.HITL_CHANNEL_HOME!;

    // Create default identity.json first to ensure non-default ports do not reuse its UUID
    const pathDefault = getIdentityFilePath();
    const idDefault = await getIdentity();

    process.env.HITL_CHANNEL_PORT = "8788";
    process.env.HITL_CHANNEL_NAME = "App Screenshot";
    const pathA = getIdentityFilePath();
    const idA = await getIdentity();

    process.env.HITL_CHANNEL_PORT = "8795";
    process.env.HITL_CHANNEL_NAME = "Beta PM";
    const pathB = getIdentityFilePath();
    const idB = await getIdentity();

    expect(pathA).toBe(join(channelHome, "identity-port-8788.json"));
    expect(pathB).toBe(join(channelHome, "identity-port-8795.json"));
    expect(pathDefault).toBe(join(channelHome, "identity.json"));

    expect(idA.instanceId).not.toBe(idB.instanceId);
    expect(idA.instanceId).not.toBe(idDefault.instanceId);
    expect(idB.instanceId).not.toBe(idDefault.instanceId);
    expect(idA.displayName).toBe("App Screenshot");
    expect(idB.displayName).toBe("Beta PM");

    // Re-loading on the same port returns the same stable UUID
    process.env.HITL_CHANNEL_PORT = "8788";
    const idAReloaded = await getIdentity();
    expect(idAReloaded.instanceId).toBe(idA.instanceId);
  });

  it("gives HITL_CHANNEL_IDENTITY_FILE precedence over non-default HITL_CHANNEL_PORT", async () => {
    const channelHome = process.env.HITL_CHANNEL_HOME!;
    const overridePath = join(channelHome, "custom-port-override.json");

    process.env.HITL_CHANNEL_PORT = "8788";
    process.env.HITL_CHANNEL_IDENTITY_FILE = overridePath;

    expect(getIdentityFilePath()).toBe(overridePath);
    const identity = await loadIdentity();
    expect(await Bun.file(overridePath).json()).toEqual(identity);
    expect(existsSync(join(channelHome, "identity-port-8788.json"))).toBe(false);

    // Containment still rejects overrides outside HITL_CHANNEL_TEST_ROOT
    const outside = mkdtempSync(join(tmpdir(), "hitl-outside-id-"));
    try {
      process.env.HITL_CHANNEL_IDENTITY_FILE = join(outside, "identity.json");
      await expect(loadIdentity()).rejects.toThrow(
        "outside the temporary test directory",
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("keeps daemon mode identity path unchanged even when HITL_CHANNEL_PORT is non-default", async () => {
    const channelHome = process.env.HITL_CHANNEL_HOME!;
    const dir = mkdtempSync(join(process.env.HOME!, "hitl-daemon-id-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const daemonPort = await getFreePort();
    process.env.HITL_CHANNEL_PORT = String(daemonPort);

    const logFile = join(dir, "fake_acp.log");
    const daemon = await startDaemon({
      harness: "agy",
      cwd: dir,
      enableMdns: false,
      enableDesktopNotifications: false,
      transportFactory: (_cmd, _args, opts) =>
        spawnAcpTransport(process.execPath, ["run", FAKE_AGENT_PATH], {
          cwd: opts?.cwd,
          env: { FAKE_ACP_LOG_FILE: logFile },
        }),
    });
    cleanups.push(() => daemon.shutdown());

    const daemonIdentityPath = join(channelHome, "identity-daemon-agy.json");
    const portIdentityPath = join(channelHome, `identity-port-${daemonPort}.json`);

    expect(existsSync(daemonIdentityPath)).toBe(true);
    expect(existsSync(portIdentityPath)).toBe(false);
    expect(getIdentityFilePath()).toBe(daemonIdentityPath);

    const persisted = JSON.parse(readFileSync(daemonIdentityPath, "utf8")) as {
      instanceId: string;
    };
    expect(persisted.instanceId).toBe(daemon.instanceId);
  });

  it("two server.ts processes sharing HITL_CHANNEL_HOME on different ports serve distinct instanceIds and share allowlist.json", async () => {
    const channelHome = process.env.HITL_CHANNEL_HOME!;
    const portA = await getFreePort();
    const portB = await getFreePort();
    const repoRoot = join(import.meta.dir, "..", "..");

    const spawnServer = (port: number, name: string) => {
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.BUN_ENV;
      delete env.HITL_CHANNEL_IDENTITY_FILE;
      env.NODE_ENV = "production";
      env.HITL_CHANNEL_PORT = String(port);
      env.HITL_CHANNEL_NAME = name;
      env.HITL_CHANNEL_HOME = channelHome;

      let stderr = "";
      const child = spawn(process.execPath, ["run", "src/server.ts"], {
        cwd: repoRoot,
        env: env as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      cleanups.push(async () => {
        try {
          child.stdin.end();
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      });

      return {
        child,
        getStderr: () => stderr,
      };
    };

    const procA = spawnServer(portA, "Instance Alpha");
    const procB = spawnServer(portB, "Instance Beta");

    const fetchInstance = async (port: number) => {
      let result: { instanceId: string; displayName: string } | null = null;
      await waitFor(async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/instance`);
          if (res.status === 200) {
            result = (await res.json()) as {
              instanceId: string;
              displayName: string;
            };
            return true;
          }
          return false;
        } catch {
          return false;
        }
      });
      return result!;
    };

    const [instA, instB] = await Promise.all([
      fetchInstance(portA),
      fetchInstance(portB),
    ]);

    expect(instA.instanceId).not.toBe(instB.instanceId);
    expect(instA.displayName).toBe("Instance Alpha");
    expect(instB.displayName).toBe("Instance Beta");

    expect(existsSync(join(channelHome, `identity-port-${portA}.json`))).toBe(true);
    expect(existsSync(join(channelHome, `identity-port-${portB}.json`))).toBe(true);

    // Pair with Instance Alpha and verify the resulting token authorizes both instances via shared allowlist.json
    const pairReq = await fetch(`http://127.0.0.1:${portA}/pair/request`, {
      method: "POST",
    });
    expect(pairReq.status).toBe(202);

    let pairingCode = "";
    await waitFor(() => {
      const match = procA.getStderr().match(/PAIRING CODE:\s*(\d{6})/);
      if (match?.[1]) {
        pairingCode = match[1];
        return true;
      }
      return false;
    });

    const pairVal = await fetch(`http://127.0.0.1:${portA}/pair/validate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: pairingCode }),
    });
    expect(pairVal.status).toBe(200);
    const { device_token: token } = (await pairVal.json()) as {
      device_token: string;
    };
    expect(token).toBeTruthy();

    const [postA, postB] = await Promise.all([
      fetch(`http://127.0.0.1:${portA}/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "hello A" }),
      }),
      fetch(`http://127.0.0.1:${portB}/`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "hello B" }),
      }),
    ]);

    expect(postA.status).toBe(200);
    expect(postB.status).toBe(200);
  });
});
