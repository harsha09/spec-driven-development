import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  RELEASE_DOC_FILES,
  rewriteReleasedCliDocs,
  rewriteReleasedCliVersion,
} from "./bump-version.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("released CLI version rewrite", () => {
  it("rewrites only the exact CLI and install-pin markers", () => {
    const before = [
      "This page matches CLI **0.25.0** (`sdd --version`).",
      "`npm view @structured-vibe-coding/cli version` prints the current npm release.",
      "npm install -g @structured-vibe-coding/cli@0.25.0",
      "npm install -g --allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core @structured-vibe-coding/cli",
      "CLI 0.25.0 without the bold markers stays.",
      "Recorded validation used CLI **0.24.0**.",
    ].join("\n");

    const after = rewriteReleasedCliVersion(before, "0.25.0", "0.26.0");

    assert.equal(
      after,
      [
        "This page matches CLI **0.26.0** (`sdd --version`).",
        "`npm view @structured-vibe-coding/cli version` prints the current npm release.",
        "npm install -g @structured-vibe-coding/cli@0.26.0",
        "npm install -g --allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core @structured-vibe-coding/cli",
        "CLI 0.25.0 without the bold markers stays.",
        "Recorded validation used CLI **0.24.0**.",
      ].join("\n"),
    );
  });

  it("rewrites the files the released-version test checks", () => {
    const root = mkdtempSync(join(tmpdir(), "sdd-bump-docs-"));
    mkdirSync(join(root, "docs/tutorials"), { recursive: true });
    mkdirSync(join(root, "docs/guides"), { recursive: true });
    writeFileSync(
      join(root, "README.md"),
      "This page matches CLI **0.25.0**.\nnpm install -g @structured-vibe-coding/cli@0.25.0\n",
    );
    writeFileSync(
      join(root, "docs/tutorials/first-change.md"),
      "| **Checked with** | CLI **0.25.0** |\nnpm install -g @structured-vibe-coding/cli@0.25.0\nThis page matches CLI **0.25.0**.\n",
    );
    writeFileSync(join(root, "docs/guides/skills.md"), "used CLI **0.24.0** on Node.js.\n");

    rewriteReleasedCliDocs(root, "0.25.0", "0.26.0");

    assert.deepEqual(RELEASE_DOC_FILES, ["README.md", "docs/tutorials/first-change.md"]);
    for (const rel of RELEASE_DOC_FILES) {
      const text = readFileSync(join(root, rel), "utf8");
      assert.match(text, /CLI \*\*0\.26\.0\*\*/);
      assert.match(text, /@structured-vibe-coding\/cli@0\.26\.0/);
      assert.doesNotMatch(text, /0\.25\.0/);
    }
    assert.equal(
      readFileSync(join(root, "docs/guides/skills.md"), "utf8"),
      "used CLI **0.24.0** on Node.js.\n",
    );
  });

  it("keeps the release commit listing those doc files", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/release.yml"), "utf8");
    assert.match(
      workflow,
      /git add package\.json packages\/core\/package\.json packages\/cli\/package\.json README\.md docs\/tutorials\/first-change\.md/,
    );
  });
});
