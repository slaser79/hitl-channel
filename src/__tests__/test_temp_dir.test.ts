import { describe, expect, it } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { createTestTempDir } from "./test_temp_dir.js";

describe("createTestTempDir", () => {
  it("roots directories under HITL_CHANNEL_TEST_ROOT when set", () => {
    const root = process.env.HITL_CHANNEL_TEST_ROOT!;
    expect(root).toBeTruthy();

    const dir = createTestTempDir("hitl-td-rooted-");
    try {
      const rel = relative(realpathSync(root), dir);
      expect(rel).not.toBe("");
      expect(rel).not.toBe("..");
      expect(rel.startsWith(`..${sep}`)).toBe(false);
      expect(isAbsolute(rel)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to os.tmpdir() when HITL_CHANNEL_TEST_ROOT is unset or blank", () => {
    const prev = process.env.HITL_CHANNEL_TEST_ROOT;
    try {
      delete process.env.HITL_CHANNEL_TEST_ROOT;
      const unsetDir = createTestTempDir("hitl-td-unset-");
      try {
        const rel = relative(realpathSync(tmpdir()), unsetDir);
        expect(rel).not.toBe("");
        expect(rel).not.toBe("..");
        expect(rel.startsWith(`..${sep}`)).toBe(false);
        expect(isAbsolute(rel)).toBe(false);
      } finally {
        rmSync(unsetDir, { recursive: true, force: true });
      }

      process.env.HITL_CHANNEL_TEST_ROOT = "   ";
      const blankDir = createTestTempDir("hitl-td-blank-");
      try {
        const rel = relative(realpathSync(tmpdir()), blankDir);
        expect(rel).not.toBe("");
        expect(rel).not.toBe("..");
        expect(rel.startsWith(`..${sep}`)).toBe(false);
        expect(isAbsolute(rel)).toBe(false);
      } finally {
        rmSync(blankDir, { recursive: true, force: true });
      }
    } finally {
      if (prev !== undefined) {
        process.env.HITL_CHANNEL_TEST_ROOT = prev;
      } else {
        delete process.env.HITL_CHANNEL_TEST_ROOT;
      }
    }
  });
});
