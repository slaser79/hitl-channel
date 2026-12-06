// SPEC-HITL-CC-001 Phase 3 (issue hitl-app#4010) — AC#23a snapshot:
// the workflow-delegation final-reply ceremony paragraph is part of the
// MCP `serverInfo.instructions` field every connecting CC session
// observes on `initialize`.
//
// We import the composed `MCP_INSTRUCTIONS` constant rather than spinning
// up the full MCP server. The Server constructor stores `instructions`
// opaquely (no `getInstructions` accessor in the public SDK), so the
// constant is the load-bearing surface — if it ever stops including the
// ceremony, every CC connecting to a workflow-delegating phone silently
// misses the contract.
import { describe, expect, it } from "bun:test";
import {
  DAEMON_INSTRUCTIONS,
  MCP_INSTRUCTIONS,
  PHONE_PRESENTATION_AND_VOICE_ORDERS,
  WORKFLOW_DELEGATION_CEREMONY,
} from "../mcp_instructions.js";

// Verified ComposableNodeType wire names from hitl-app composable_surface_parser.dart.
const VALID_COMPOSABLE_NODE_TYPES = new Set([
  "Column",
  "Row",
  "List",
  "Card",
  "Tabs",
  "Modal",
  "Divider",
  "Text",
  "Image",
  "Icon",
  "Avatar",
  "Progress",
  "Button",
  "TextField",
  "CheckBox",
  "Switch",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
  "Embed",
]);

const HALLUCINATED_PRIMITIVES = [
  "Section",
  "KeyValue",
  "Badge",
  "Header",
  "Stack",
  "VStack",
  "HStack",
  "Spacer",
  "Chip",
  "ListItem",
];

describe("MCP instructions — SPEC-HITL-CC-001 Phase 3", () => {
  it("includes the workflow-delegation final-reply ceremony", () => {
    expect(MCP_INSTRUCTIONS).toContain(WORKFLOW_DELEGATION_CEREMONY);
  });

  it("names the <workflow_delegation message_id=X> envelope tag", () => {
    expect(MCP_INSTRUCTIONS).toContain("<workflow_delegation message_id=X>");
  });

  it("requires one correlated final reply or report per delegation", () => {
    expect(MCP_INSTRUCTIONS).toContain(
      "reply_to_hitl(message_id=X, text=<your final answer>)"
    );
    expect(MCP_INSTRUCTIONS).toContain("publish_report(message_id=X, …)");
    expect(MCP_INSTRUCTIONS).toContain("EXACTLY ONCE");
  });

  it("describes the drop-intermediates contract", () => {
    expect(MCP_INSTRUCTIONS).toContain(
      "Intermediate calls to `reply_to_hitl(message_id=X, …)` for the same X are"
    );
    expect(MCP_INSTRUCTIONS).toContain(
      "dropped by the waiter — only the first matching reply resolves"
    );
  });
});

describe("SPEC-HITL-APP-10841 Phase 1 (AV11) — Unified presentation, micro-cheatsheet & voice orders", () => {
  it("composes PHONE_PRESENTATION_AND_VOICE_ORDERS into both DAEMON_INSTRUCTIONS and MCP_INSTRUCTIONS", () => {
    expect(DAEMON_INSTRUCTIONS).toContain(PHONE_PRESENTATION_AND_VOICE_ORDERS);
    expect(MCP_INSTRUCTIONS).toContain(PHONE_PRESENTATION_AND_VOICE_ORDERS);
  });

  it("includes canonical D1 phone-first presentation, publish_report, choices, and SPEC-10834 voice rules", () => {
    // D1 phone-first presentation + publish_report fallback
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("D1");
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("```ui");
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("plain words");
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("publish_report");
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("View as report");

    // End-of-turn reply(...) choices vs mid-turn present_choices_to_hitl
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain('onTap=reply("');
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("present_choices_to_hitl");

    // SPEC-10834 voice rule & TL;DR Phase 2 (hitl-app#14623 / hitl-channel#84)
    const voiceLine = PHONE_PRESENTATION_AND_VOICE_ORDERS.split("\n").find((l) =>
      l.startsWith("Voice:")
    );
    expect(voiceLine).toBeDefined();
    expect(voiceLine).toContain(
      "Lead every card or long answer with a 1-3 sentence plain TL;DR that says what is on screen and the takeaway, then one ```ui card; in voice mode that TL;DR is what the user hears."
    );
    const dontList = "(no markdown, bullets, dashes, asterisks, tables, fences)";
    expect(voiceLine).toContain(dontList);
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS.split(dontList).length - 1).toBe(1);
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("[INTERACTION_MODE: voice]");
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("1-3");
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain("no markdown");

    // Skill pointer for charts/forms/advanced layouts
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain(
      'call_phone_tool("load_skill", {"name": "composable-ui"})'
    );
  });

  it("uses exclusively verified ComposableNodeType primitives and real props with zero hallucinated primitives", () => {
    const uiMatch = PHONE_PRESENTATION_AND_VOICE_ORDERS.match(/```ui\n([\s\S]*?)\n```/);
    expect(uiMatch).not.toBeNull();
    const uiBody = uiMatch![1]!;
    const uiLines = uiBody.split("\n").filter((l) => l.trim().length > 0);
    expect(uiLines.length).toBeLessThanOrEqual(12);
    expect(Math.ceil(uiBody.length / 4)).toBeLessThanOrEqual(200);

    // Every declared node assignment must reference a real ComposableNodeType.
    const nodeTypes: string[] = [];
    for (const line of uiLines) {
      if (line.startsWith("@")) continue;
      const m = line.match(/^[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*([A-Z][a-zA-Z0-9_]*)\(/);
      expect(m).not.toBeNull();
      const nodeType = m![1]!;
      expect(VALID_COMPOSABLE_NODE_TYPES.has(nodeType)).toBe(true);
      nodeTypes.push(nodeType);
    }

    // Core micro-cheatsheet primitives and prop names are present.
    expect(uiBody).toContain('@title "');
    expect(nodeTypes).toContain("Column");
    expect(nodeTypes).toContain("Card");
    expect(nodeTypes).toContain("Text");
    expect(nodeTypes).toContain("Embed");
    expect(nodeTypes).toContain("Divider");
    expect(nodeTypes).toContain("Row");
    expect(nodeTypes).toContain("Button");
    expect(uiBody).toContain('variant="h3"');
    expect(uiBody).toContain('variant="primary"');
    expect(uiBody).toContain('variant="secondary"');
    expect(uiBody).toContain('widget="widget-stat"');
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain('"h3"|"body"|"caption"');
    expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).toContain('"widget-stat"|"widget-table"');

    // Zero hallucinated primitives anywhere in the orders.
    for (const fake of HALLUCINATED_PRIMITIVES) {
      expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).not.toMatch(
        new RegExp(`\\b${fake}\\s*\\(`)
      );
      expect(PHONE_PRESENTATION_AND_VOICE_ORDERS).not.toMatch(
        new RegExp(`\\b${fake}\\b`)
      );
    }
  });

  it("stays within the <= 280 added-token budget", () => {
    const approxTokensByChars = Math.ceil(PHONE_PRESENTATION_AND_VOICE_ORDERS.length / 4);
    const whitespaceWords = PHONE_PRESENTATION_AND_VOICE_ORDERS.trim().split(/\s+/).length;
    expect(approxTokensByChars).toBeLessThanOrEqual(280);
    expect(whitespaceWords).toBeLessThanOrEqual(160);
  });
});
