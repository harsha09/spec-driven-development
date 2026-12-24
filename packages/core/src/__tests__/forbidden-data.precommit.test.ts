import { fileURLToPath } from "node:url";
import { dirname, join } from "pathe";
import { describe, expect, it } from "vitest";
import { runForbiddenDataCheck } from "../forbidden-data.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Invoked from the repo-root pre-commit hook via `pnpm check:forbidden-data`.
 * Passes when no forbidden terms are configured; otherwise enforces the guard on this repo.
 */
describe("repo forbidden-data precommit", () => {
  it("tracked files contain no configured forbidden literals", async () => {
    const result = await runForbiddenDataCheck(repoRoot);
    if (!result.ok) {
      throw new Error(result.stdout);
    }
    expect(result.exitCode).toBe(0);
  });
});
