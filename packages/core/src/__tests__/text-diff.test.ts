import { describe, expect, it } from "vitest";
import { formatUnifiedDiff, threeWayMerge } from "../text-diff.js";

describe("threeWayMerge", () => {
  it("takes upstream when local matches base", () => {
    const base = "a\nb\nc\n";
    const local = base;
    const remote = "a\nB\nc\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(false);
    expect(merged).toBe(remote);
  });

  it("keeps local when upstream matches base", () => {
    const base = "a\nb\nc\n";
    const local = "a\nL\nc\n";
    const remote = base;
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(false);
    expect(merged).toBe(local);
  });

  it("combines non-overlapping edits", () => {
    const base = "line1\nline2\nline3\n";
    const local = "line1\nL2\nline3\n";
    const remote = "line1\nline2\nR3\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(false);
    expect(merged).toBe("line1\nL2\nR3\n");
  });

  it("marks conflicts when both sides edit the same line", () => {
    const base = "a\nb\nc\n";
    const local = "a\nlocal\nc\n";
    const remote = "a\nremote\nc\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(true);
    expect(merged).toContain("<<<<<<< local");
    expect(merged).toContain(">>>>>>> SDD upstream");
  });
});

describe("formatUnifiedDiff", () => {
  it("returns empty string when bodies match", () => {
    expect(formatUnifiedDiff("a", "b", "f", "f", "same\n", "same\n")).toBe("");
  });

  it("includes SDD version labels in headers", () => {
    const diff = formatUnifiedDiff(
      "base (SDD 0.24.0)",
      "shipped (SDD 0.25.0)",
      ".sdd/templates/x.md",
      ".sdd/templates/x.md",
      "one\n",
      "two\n",
    );
    expect(diff).toContain("base (SDD 0.24.0)");
    expect(diff).toContain("shipped (SDD 0.25.0)");
    expect(diff).toContain("+two");
    expect(diff).toContain("-one");
  });
});
