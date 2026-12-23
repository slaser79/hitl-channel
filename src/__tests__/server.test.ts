import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { replyBuffer, startHttpBridge } from "../http_bridge.js";
import { registerHitlTools } from "../mcp_tools.js";
import type { ReplyPayload } from "../types.js";

// Not a daemon port: a live daemon there would get these requests.
const TEST_PORT = 18790;
const TEST_API_KEY = "test-key";

describe("hitl-channel HTTP Bridge", () => {
  let mcpMock: Server;
  let server: any;
  let lastNotification: any = null;
  let onNotification: ((meta: Record<string, string>) => void) | undefined;
  const mcpClient = new Client({ name: "test-client", version: "1.0.0" });

  beforeAll(async () => {
    process.env.HITL_CHANNEL_PORT = TEST_PORT.toString();
    process.env.HITL_CHANNEL_API_KEY = TEST_API_KEY;

    mcpMock = new Server(
      { name: "hitl-channel", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    mcpMock.notification = async (notif) => {
      lastNotification = notif;
      onNotification?.(lastNotification.params.meta);
    };
    registerHitlTools(mcpMock, { mode: "channel" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpMock.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    server = startHttpBridge(mcpMock);
  });

  afterAll(async () => {
    server.stop();
    await mcpClient.close();
    await mcpMock.close();
  });

  it("GET /health should return 200 OK", async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("ok");
  });

  it("POST / without auth should return 401 Unauthorized", async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/`, {
      method: "POST",
      body: JSON.stringify({ message: "hello" }),
    });
    expect(response.status).toBe(401);
  });

  it("POST / with valid auth should return 200 Delivered", async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message: "hello from test" }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("delivered");
  });

  it("POST / should forward metadata to mcp.notification", async () => {
    lastNotification = null;
    const payload = {
      message: "Submitted 3 answers",
      metadata: {
        type: "questions_batch_response",
        batch_id: "req-123",
        batch_answer: { answers: [{ header: "H1", selected: ["A"] }], cancelled: false }
      }
    };

    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    expect(response.status).toBe(200);
    expect(lastNotification).not.toBeNull();
    expect(lastNotification.params.content).toBe("Submitted 3 answers — H1: [A]");
    expect(lastNotification.params.meta.type).toBe("questions_batch_response");
    expect(lastNotification.params.meta.batch_id).toBe("req-123");
    // Verify batch_id -> request_id mapping
    expect(lastNotification.params.meta.request_id).toBe("req-123");
    expect(JSON.parse(lastNotification.params.meta.batch_answer)).toEqual(payload.metadata.batch_answer);
  });

  it("POST / should handle multi-answer and cancelled rendering for questions_batch_response", async () => {
    lastNotification = null;
    const payload = {
      message: "Submitted 2 answers",
      metadata: {
        type: "questions_batch_response",
        batch_id: "req-456",
        batch_answer: {
          answers: [
            { header: "Horizon", selected: ["Both"] },
            { header: "Primary win", selected: ["Agents+Automations", "Required-vars"] }
          ],
          cancelled: true
        }
      }
    };

    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    expect(response.status).toBe(200);
    expect(lastNotification).not.toBeNull();
    expect(lastNotification.params.content).toBe(
      "Submitted 2 answers (cancelled) — Horizon: [Both]; Primary win: [Agents+Automations, Required-vars]"
    );
    expect(lastNotification.params.meta.type).toBe("questions_batch_response");
    expect(lastNotification.params.meta.batch_id).toBe("req-456");
    expect(lastNotification.params.meta.request_id).toBe("req-456");
    expect(JSON.parse(lastNotification.params.meta.batch_answer)).toEqual(payload.metadata.batch_answer);
  });

  it("POST / should format the phone client's flat questions_batch_response envelope", async () => {
    lastNotification = null;
    const payload = {
      type: "questions_batch_response",
      content: "Submitted 2 answers",
      batch_id: "req-flat-820cdda6",
      batch_answer: {
        answers: [
          { header: "Horizon", selected: ["Both"] },
          { header: "Primary win", selected: ["Agents+Automations", "Required-vars"] },
        ],
        cancelled: false,
      },
      id: "phone-message-123",
      timestamp: "2026-07-10T12:00:00.000Z",
    };

    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    expect(response.status).toBe(200);
    expect(lastNotification).not.toBeNull();
    expect(lastNotification.params.content).toBe(
      "Submitted 2 answers — Horizon: [Both]; Primary win: [Agents+Automations, Required-vars]"
    );
    expect(lastNotification.params.meta.type).toBe("questions_batch_response");
    expect(lastNotification.params.meta.batch_id).toBe("req-flat-820cdda6");
    expect(lastNotification.params.meta.request_id).toBe("req-flat-820cdda6");
    expect(JSON.parse(lastNotification.params.meta.batch_answer)).toEqual(
      payload.batch_answer
    );
  });

  it("POST / with empty message should return 400 Bad Request", async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message: "" }),
    });
    expect(response.status).toBe(400);
  });

  it("WebSocket should connect, receive replies, and commit them on ACK", async () => {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws?api_key=${TEST_API_KEY}`);
      
      ws.onopen = () => {
        import("../http_bridge.js").then(({ broadcastReply }) => {
          broadcastReply("test reply", "msg1", "agent1");
        });
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data.toString());
          expect(data.type).toBe("reply");
          expect(data.text).toBe("test reply");
          expect(data.message_id).toBe("msg1");
          expect(data.agent_id).toBe("agent1");
          
          import("../http_bridge.js").then(({ replyBuffer }) => {
            // Verify it was pushed to the buffer
            expect(replyBuffer.size()).toBe(1);
            
            // Send application-level ACK
            ws.send(JSON.stringify({ type: "ack", id: data.id }));
            
            // Wait for server to process ACK and remove from buffer
            setTimeout(() => {
              try {
                expect(replyBuffer.size()).toBe(0);
                ws.close();
                resolve();
              } catch (err) {
                ws.close();
                reject(err);
              }
            }, 50);
          }).catch(reject);
        } catch (err) {
          ws.close();
          reject(err);
        }
      };

      ws.onerror = (err) => {
        reject(err);
      };
    });
  });

  const delegationId = "3198df41-67d4-46c0-880b-e4af93771dae";

  it.each([
    {
      name: "a voice turn",
      id: "voice-turn-abc",
      content: "Voice message",
      interaction_mode: "voice",
    },
    {
      name: "a delegation using the channel tag",
      id: delegationId,
      content: `<workflow_delegation message_id="${delegationId}">Delegated work</workflow_delegation>`,
      metadata: { message_id: "legacy-id", client_message_id: "legacy-client-id" },
    },
    {
      name: "a delegation using the UUID directly",
      id: delegationId,
      content: "Delegated work",
      replyId: delegationId,
    },
    { name: "a message without a phone ID", content: "Plain message" },
  ])("correlates replies for $name", async ({ name, replyId, ...message }) => {
    const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws?api_key=${TEST_API_KEY}`);
    try {
      const meta = await new Promise<Record<string, string>>((resolve, reject) => {
        onNotification = resolve;
        ws.onerror = reject;
        ws.onopen = () => ws.send(JSON.stringify({ type: "user_message", ...message }));
      });

      const reply = new Promise<ReplyPayload>((resolve) => {
        ws.onmessage = ({ data }) => {
          const frame = JSON.parse(data.toString());
          if (frame.type === "reply" && frame.text === name) resolve(frame);
        };
      });
      const result = await mcpClient.callTool({
        name: "reply_to_hitl",
        arguments: { text: name, message_id: replyId ?? meta.message_id },
      });
      expect(result.isError).toBeUndefined();
      expect((await reply).message_id).toEqual(message.id ?? meta.message_id);
      if (message.id) {
        if (!replyId) expect(meta.message_id).toBe(message.id);
        expect(meta.client_message_id).toBe(message.id);
      } else {
        expect(meta.message_id).toMatch(/^m\d+-\d+$/);
      }
      if (message.interaction_mode) {
        expect(meta.interaction_mode).toBe(message.interaction_mode);
      } else {
        expect(meta.interaction_mode).toBeUndefined();
      }
    } finally {
      onNotification = undefined;
      ws.close();
      replyBuffer.drain();
    }
  });
});
