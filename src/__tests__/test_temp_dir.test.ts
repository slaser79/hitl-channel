import { describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createTestTempDir } from "./test_temp_dir.js";

function assertInsideRoot(parentRoot: string, childDir: string): void {
  const rel = relative(realpathSync(parentRoot), childDir);
  expect(rel).not.toBe("");
  expect(rel).not.toBe("..");
  expect(rel.startsWith(`..${sep}`)).toBe(false);
  expect(isAbsolute(rel)).toBe(false);
}

describe("createTestTempDir", () => {
  it("roots directories under HITL_CHANNEL_TEST_ROOT when set", () => {
    const prev = process.env.HITL_CHANNEL_TEST_ROOT;
    if (prev?.trim()) {
      const preloadedDir = createTestTempDir("hitl-td-preloaded-");
      try {
        assertInsideRoot(prev, preloadedDir);
      } finally {
        rmSync(preloadedDir, { recursive: true, force: true });
      }
    }

    const customRoot = mkdtempSync(join(tmpdir(), "hitl-td-root-"));
    try {
      process.env.HITL_CHANNEL_TEST_ROOT = customRoot;
      const dir = createTestTempDir("hitl-td-rooted-");
      try {
        assertInsideRoot(customRoot, dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      if (prev !== undefined) {
        process.env.HITL_CHANNEL_TEST_ROOT = prev;
      } else {
        delete process.env.HITL_CHANNEL_TEST_ROOT;
      }
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it("falls back to os.tmpdir() when HITL_CHANNEL_TEST_ROOT is unset or blank", () => {
    const prev = process.env.HITL_CHANNEL_TEST_ROOT;
    try {
      delete process.env.HITL_CHANNEL_TEST_ROOT;
      const unsetDir = createTestTempDir("hitl-td-unset-");
      try {
        assertInsideRoot(tmpdir(), unsetDir);
      } finally {
        rmSync(unsetDir, { recursive: true, force: true });
      }

      process.env.HITL_CHANNEL_TEST_ROOT = "   ";
      const blankDir = createTestTempDir("hitl-td-blank-");
      try {
        assertInsideRoot(tmpdir(), blankDir);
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
