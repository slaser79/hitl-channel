import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Create a temporary directory rooted under HITL_CHANNEL_TEST_ROOT when set,
 * falling back to os.tmpdir() for standalone runs without test preload.
 */
export function createTestTempDir(prefix: string): string {
  const root = process.env.HITL_CHANNEL_TEST_ROOT?.trim() || tmpdir();
  return realpathSync(mkdtempSync(join(root, prefix)));
}
