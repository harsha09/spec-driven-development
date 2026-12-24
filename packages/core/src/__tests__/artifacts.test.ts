import { describe, expect, it } from "vitest";
import { incompleteArtifactReason, newChangeArtifactExamples } from "../artifacts.js";

describe("incompleteArtifactReason", () => {
  it("names stage and file for a missing artifact", () => {
    const msg = incompleteArtifactReason({ stageId: "intent", artifactPath: "feature.md" }, null);
    expect(msg).toMatch(/stage "intent", file feature\.md/);
  });

  it("uses feature-oriented hints for design.md", () => {
    const msg = incompleteArtifactReason(
      { stageId: "design", artifactPath: "design.md" },
      "# Design\n\n## Approach\n\n-\n",
    );
    expect(msg).toMatch(/stage "design", file design\.md/);
    expect(msg).toMatch(/Which approach did you choose/);
    expect(msg).not.toMatch(/What is broken or missing/);
  });

  it("uses fix-oriented hints for hotfix intent.md", () => {
    const msg = incompleteArtifactReason(
      { stageId: "intent", artifactPath: "intent.md" },
      "# Intent\n\n-\n",
    );
    expect(msg).toMatch(/stage "intent", file intent\.md/);
    expect(msg).toMatch(/What is broken or missing/);
  });

  it("uses verify hints for local test artifacts", () => {
    const plan = incompleteArtifactReason(
      { stageId: "local_verify", artifactPath: "local-test-plan.md" },
      "# Plan\n\n-\n",
    );
    expect(plan).toMatch(/happy path/i);
    const results = incompleteArtifactReason(
      { stageId: "local_verify", artifactPath: "local-test-results.md" },
      "# Results\n\n-\n",
    );
    expect(results).toMatch(/what you ran/i);
  });
});

describe("newChangeArtifactExamples", () => {
  it("returns workflow-specific starters", () => {
    const feature = newChangeArtifactExamples("feature.md");
    expect(feature?.lines.some((l) => /CSV/i.test(l))).toBe(true);
    const hotfix = newChangeArtifactExamples("intent.md");
    expect(hotfix?.lines.some((l) => /empty state/i.test(l))).toBe(true);
    expect(newChangeArtifactExamples("design.md")).toBeNull();
  });

  it("labels end without a colon so CLI output has a single colon", () => {
    for (const path of ["feature.md", "intent.md"] as const) {
      const ex = newChangeArtifactExamples(path);
      expect(ex).not.toBeNull();
      expect(ex!.label).not.toMatch(/:$/);
      expect(`${ex!.label}:`).not.toMatch(/::/);
    }
  });
});
