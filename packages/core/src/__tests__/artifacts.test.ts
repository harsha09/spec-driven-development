import { describe, expect, it } from "vitest";
import {
  incompleteArtifactReason,
  isSubstantiveArtifactContent,
  newChangeArtifactExamples,
  stripHtmlComments,
  stripMustachePlaceholders,
} from "../artifacts.js";

describe("stripHtmlComments", () => {
  it("removes closed comments and leaves unclosed <!-- tails", () => {
    expect(stripHtmlComments("a<!--x-->b")).toBe("ab");
    expect(stripHtmlComments("<!--one--><!--two-->rest")).toBe("rest");
    const manyOpens = `pre${"<!--".repeat(500)}tail`;
    expect(stripHtmlComments(manyOpens)).toBe(manyOpens);
    expect(stripHtmlComments("<!-- closed --> ok")).toBe(" ok");
  });

  it("does not confuse nested-looking opens inside a closed comment", () => {
    expect(stripHtmlComments("<!-- outer <!-- inner --> after -->")).toBe(" after -->");
  });
});

describe("stripMustachePlaceholders", () => {
  it("removes closed placeholders and leaves unclosed {{ tails", () => {
    expect(stripMustachePlaceholders("a{{x}}b")).toBe("ab");
    expect(stripMustachePlaceholders("{{one}}{{two}}rest")).toBe("rest");
    const manyOpens = `pre${"{{".repeat(500)}tail`;
    expect(stripMustachePlaceholders(manyOpens)).toBe(manyOpens);
  });
});

describe("isSubstantiveArtifactContent", () => {
  it("treats template hidden in html comments as non-substantive", () => {
    expect(isSubstantiveArtifactContent("<!-- todo -->\n# X\n\n- TBD\n")).toBe(false);
  });

  it("treats requirement-id template rows as non-substantive", () => {
    expect(
      isSubstantiveArtifactContent(
        "# Feature\n\n## Requirements\n\n| ID | Requirement |\n|----|-------------|\n| R-1 | |\n| R-2 | |\n",
      ),
    ).toBe(false);
  });

  it("handles many repeated <!-- without hanging", () => {
    const prefix =
      "# Feature\n\nUsers need CSV export for filtered report rows with streaming for large sets.\n";
    const noise = "<!--".repeat(2_000);
    expect(isSubstantiveArtifactContent(`${noise}\n${prefix}`)).toBe(true);
  });

  it("handles many repeated {{ without hanging", () => {
    const prefix =
      "# Feature\n\nUsers need CSV export for filtered report rows with streaming for large sets.\n";
    const noise = "{{".repeat(2_000);
    expect(isSubstantiveArtifactContent(`${noise}\n${prefix}`)).toBe(true);
  });
});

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

  it("adds skip --optional hint only when requested", () => {
    const stub = "# Feature\n\n-\n";
    const withHint = incompleteArtifactReason(
      { stageId: "intent", artifactPath: "feature.md" },
      stub,
      { showOptionalSkipHint: true },
    );
    expect(withHint).toMatch(/skip --optional/);
    const without = incompleteArtifactReason(
      { stageId: "intent", artifactPath: "feature.md" },
      stub,
    );
    expect(without).not.toMatch(/skip --optional/);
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
