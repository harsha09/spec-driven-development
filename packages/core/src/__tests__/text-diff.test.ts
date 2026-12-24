import { describe, expect, it } from "vitest";
import {
  formatUnifiedDiff,
  hasMergeConflictMarkers,
  hunks,
  splitLines,
  threeWayMerge,
} from "../text-diff.js";

describe("hunks", () => {
  it("anchors non-overlapping single-line edits on distinct base indices", () => {
    const b = splitLines("line1\nline2\nline3\n");
    expect(hunks(b, splitLines("line1\nL2\nline3\n"))).toEqual([
      { aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 },
    ]);
    expect(hunks(b, splitLines("line1\nline2\nR3\n"))).toEqual([
      { aStart: 2, aEnd: 3, bStart: 2, bEnd: 3 },
    ]);
    expect(hunks(splitLines("mid\n"), splitLines("top\nmid\n"))).toEqual([
      { aStart: 0, aEnd: 0, bStart: 0, bEnd: 1 },
    ]);
  });
});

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

  it("combines non-overlapping edits on different base lines", () => {
    const base = "line1\nline2\nline3\n";
    const local = "line1\nL2\nline3\n";
    const remote = "line1\nline2\nR3\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(false);
    expect(merged).toBe("line1\nL2\nR3\n");
  });

  it("combines non-overlapping insertion and end insertion", () => {
    const base = "mid\n";
    const local = "top\nmid\n";
    const remote = "mid\nbottom\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(false);
    expect(merged).toBe("top\nmid\nbottom\n");
  });

  it("applies a local-only deletion without dropping sibling lines", () => {
    const base = "keep\nremove\nstay\n";
    const local = "keep\nstay\n";
    const remote = "keep\nremove\nstay\nmore\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(false);
    expect(merged).toBe("keep\nstay\nmore\n");
  });

  it("produces unequal-length output without undefined lines", () => {
    const base = "a\nb\n";
    const local = "a\nb\nc\nd\n";
    const remote = "a\nx\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(merged).not.toContain("undefined");
    expect(merged.split("\n").filter((line) => line === "undefined")).toHaveLength(0);
    expect(conflict || merged.includes("<<<<<<< local") || merged.includes("x")).toBe(true);
  });

  it("marks conflicts when both sides edit the same base range", () => {
    const base = "a\nb\nc\n";
    const local = "a\nlocal\nc\n";
    const remote = "a\nremote\nc\n";
    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(true);
    expect(merged).toContain("<<<<<<< local");
    expect(merged).toContain(">>>>>>> SDD upstream");
  });

  it("conflicts on partially overlapping hunks [0,2) vs [1,3) without dropping edits", () => {
    const base = "A\nB\nC\nD\n";
    const local = "La\nLb\nC\nD\n";
    const remote = "A\nRb\nRc\nD\n";
    const b = splitLines(base);
    expect(hunks(b, splitLines(local))).toEqual([{ aStart: 0, aEnd: 2, bStart: 0, bEnd: 2 }]);
    expect(hunks(b, splitLines(remote))).toEqual([{ aStart: 1, aEnd: 3, bStart: 1, bEnd: 3 }]);

    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(true);
    expect(merged).toContain("<<<<<<< local");
    expect(merged).toContain("La");
    expect(merged).toContain("Lb");
    expect(merged).toContain("Rb");
    expect(merged).toContain("Rc");
    expect(merged).toContain(">>>>>>> SDD upstream");
    expect(merged).not.toContain("undefined");
  });

  it("conflicts on partially overlapping hunks [0,2) vs [1,4) at EOF and terminates", () => {
    const base = "A\nB\nC\nD\n";
    const local = "La\nLb\nC\nD\n";
    const remote = "A\nRb\nRc\nRd\n";
    const b = splitLines(base);
    expect(hunks(b, splitLines(local))).toEqual([{ aStart: 0, aEnd: 2, bStart: 0, bEnd: 2 }]);
    expect(hunks(b, splitLines(remote))).toEqual([{ aStart: 1, aEnd: 4, bStart: 1, bEnd: 4 }]);

    const { merged, conflict } = threeWayMerge(base, local, remote);
    expect(conflict).toBe(true);
    expect(merged).toContain("<<<<<<< local");
    expect(merged).toContain("La");
    expect(merged).toContain("Rd");
    expect(merged).toContain(">>>>>>> SDD upstream");
    expect(merged.split("\n").filter((line) => line === "undefined")).toHaveLength(0);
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

describe("hasMergeConflictMarkers", () => {
  it("detects unresolved three-way markers", () => {
    expect(hasMergeConflictMarkers("ok\n")).toBe(false);
    expect(hasMergeConflictMarkers("<<<<<<< local\nx\n=======\ny\n>>>>>>> upstream\n")).toBe(true);
  });
});
