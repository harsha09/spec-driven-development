import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildContext,
  canLeaveStage,
  canonicalRequirementId,
  countRequirementsByConfidence,
  createChange,
  defaultTemplatesDir,
  formatChangeStatus,
  initProject,
  loadConfig,
  parseRequirementsMarkdown,
  runRequirementConfidenceCheck,
} from "../index.js";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const FILLED_FEATURE = `# Feature

Users need CSV export of the current report for offline analysis. Scope is the filtered result set. Success: the download finishes for a large result.
`;

async function featureProject() {
  const root = await mkdtemp(join(tmpdir(), "sdd-conf-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  const config = await loadConfig(root);
  const ctx = await createChange({
    projectRoot: root,
    config,
    title: "Export report rows",
    workflowName: "feature",
  });
  return { root, config, ctx };
}

describe("parseRequirementsMarkdown", () => {
  it("reads optional confidence, reason, and question from a requirements list", () => {
    const items = parseRequirementsMarkdown(`# Feature

## Requirements

- id: R1
  text: Export the filtered report as CSV.
  confidence: low
  reason: Archived-row policy is not settled.
  question: Q1
- id: R2
  text: Keep the current sort order.
  confidence: high
`);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "R1",
      confidence: "low",
      reason: "Archived-row policy is not settled.",
      question: "Q1",
    });
    expect(items[1]).toMatchObject({ id: "R2", confidence: "high" });
  });

  it("leaves confidence unset when the field is omitted", () => {
    const items = parseRequirementsMarkdown(`# Feature

## Requirements

- id: R1
  text: Export the filtered report as CSV.
`);
    expect(items).toHaveLength(1);
    expect(items[0]?.confidence).toBeNull();
    expect(countRequirementsByConfidence(items)).toEqual({
      high: 0,
      medium: 0,
      low: 0,
      unset: 1,
    });
  });

  it("treats a spec with no requirements as an empty list", () => {
    expect(parseRequirementsMarkdown(FILLED_FEATURE)).toEqual([]);
  });

  it("reads a requirements table and keeps a missing confidence column unset", () => {
    const withColumn = parseRequirementsMarkdown(`# Requirements

## Must have

| ID | Requirement | Acceptance signal | Confidence |
|----|-------------|-------------------|------------|
| R-001 | Users shall add items. | Item appears | medium |
| R-002 | Users shall mark bought. | Row is checked | |
`);
    expect(withColumn.map((item) => [item.id, item.confidence])).toEqual([
      ["R-001", "medium"],
      ["R-002", null],
    ]);

    const withoutColumn = parseRequirementsMarkdown(`# Requirements

## Must have

| ID | Requirement | Acceptance signal |
|----|-------------|-------------------|
| R-001 | Users shall add items. | Item appears |
`);
    expect(withoutColumn[0]?.confidence).toBeNull();
  });

  it("leaves prose confidence wording unset and still reads a trailing level", () => {
    const prose = parseRequirementsMarkdown(`# Feature

## Requirements

- The model must report confidence: a score between zero and one.
`);
    expect(prose).toHaveLength(1);
    expect(prose[0]?.confidence).toBeNull();
    expect(prose[0]?.invalidConfidence).toBe("");
    expect(prose[0]?.text).toContain("confidence: a score between zero and one.");

    const trailing = parseRequirementsMarkdown(`# Feature

## Requirements

- Export the filtered report as CSV confidence: HIGH
`);
    expect(trailing[0]?.confidence).toBe("high");
    expect(trailing[0]?.text).toBe("Export the filtered report as CSV");
  });

  it("attaches a nested confidence bullet and keeps flat generated ids", () => {
    const nested = parseRequirementsMarkdown(`# Feature

## Requirements

- Export the filtered report as CSV.
  - confidence: low
  - follow-up: Confirm archived rows with the planner.
`);
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({
      text: "Export the filtered report as CSV.",
      confidence: "low",
      followUp: "Confirm archived rows with the planner.",
    });

    const flat = parseRequirementsMarkdown(`# Feature

## Requirements

- Export reports.
- Import reports.
`);
    expect(flat.map((item) => item.id)).toEqual(["R1", "R2"]);
  });

  it("reserves explicit ids before numbering nested and unnumbered requirements", () => {
    const nested = parseRequirementsMarkdown(`# Feature

## Requirements

- R1: Export reports.
  - Support CSV.
  - Support JSON.
- R2: Import reports.
  confidence: low
  question: Q1
  decision: D1
`);
    expect(nested.map((item) => [item.id, item.text, item.confidence])).toEqual([
      ["R1", "Export reports.", null],
      ["R3", "Support CSV.", null],
      ["R4", "Support JSON.", null],
      ["R2", "Import reports.", "low"],
    ]);

    const mixed = parseRequirementsMarkdown(`# Feature

## Requirements

- Export reports.
- R1: Import reports.
- R2: Delete reports.
`);
    expect(mixed.map((item) => [item.id, item.text])).toEqual([
      ["R3", "Export reports."],
      ["R1", "Import reports."],
      ["R2", "Delete reports."],
    ]);
  });

  it("keeps explicit R-1 ids and treats R1 as the same reserved id", () => {
    expect(canonicalRequirementId("R-1")).toBe("r1");
    expect(canonicalRequirementId("R1")).toBe("r1");
    expect(canonicalRequirementId("AC-1")).toBe("ac1");
    expect(canonicalRequirementId("AC1")).toBe("ac1");
    expect(canonicalRequirementId("R-001")).toBe("r001");

    const items = parseRequirementsMarkdown(`# Feature

## Requirements

- Export reports.
- R-1: Import reports.
  confidence: low
- R-2: Delete reports.
`);
    expect(items.map((item) => [item.id, item.text, item.confidence])).toEqual([
      ["R3", "Export reports.", null],
      ["R-1", "Import reports.", "low"],
      ["R-2", "Delete reports.", null],
    ]);
  });

  it("reads an empty confidence field as unset and accepts mixed-case levels", () => {
    const items = parseRequirementsMarkdown(`# Feature

## Requirements

- id: R1
  text: Export the filtered report as CSV.
  confidence:
- id: R2
  text: Keep the current sort order.
  confidence: Medium
`);
    expect(items[0]?.confidence).toBeNull();
    expect(items[1]?.confidence).toBe("medium");
  });

  it("skips template requirement stubs", () => {
    const items = parseRequirementsMarkdown(`# Feature

## Requirements

- id:
  text:
  confidence:
  reason:
  question:
  follow-up:
`);
    expect(items).toEqual([]);
  });
});

describe("requirement confidence check and status", () => {
  it("ships the confidence field on the spec templates", async () => {
    const dir = defaultTemplatesDir();
    expect(await readFile(join(dir, "feature.md"), "utf8")).toContain("confidence:");
    expect(await readFile(join(dir, "intent.md"), "utf8")).toContain("confidence:");
    expect(await readFile(join(dir, "requirements.md"), "utf8")).toContain("Confidence");
  });

  it("keeps a spec without confidence working and omits status counts", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(join(ctx.path, "feature.md"), FILLED_FEATURE, "utf8");
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toBe("Requirements: none listed.");
    const status = await formatChangeStatus(await buildContext(root, config, ctx.id));
    expect(status).not.toContain("Requirements:");
    const allowed = await canLeaveStage(await buildContext(root, config, ctx.id), config);
    expect(allowed.ok).toBe(true);
  });

  it("counts requirements by confidence in status and warns on unlinked low items", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R1
  text: Export the filtered report as CSV.
  confidence: high
- id: R2
  text: Include archived rows.
  confidence: low
`,
      "utf8",
    );
    await writeFile(
      join(ctx.path, "design.md"),
      "# Design\n\n## Approach\n\nExport R1 and R2 from the reports API.\n",
      "utf8",
    );

    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("Requirements: high 1, medium 0, low 1, unset 0");
    expect(listed.stdout).toContain("R1 [high]");
    expect(listed.stdout).toContain("R2 [low]");
    expect(listed.stdout).toContain(
      "warning: requirement R2 is low confidence and has no linked open question or follow-up.",
    );
    expect(listed.stdout).toContain("design.md: R1 (high), R2 (low)");

    const status = await formatChangeStatus(await buildContext(root, config, ctx.id));
    expect(status).toContain("Requirements: high 1, medium 0, low 1, unset 0");
    expect(status).toContain("R2 low: Include archived rows.");
    expect(status).toContain("design.md: R1 (high), R2 (low)");
  });

  it("does not warn when a low requirement links an open question", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R2
  text: Include archived rows.
  confidence: low
  question: Q1

## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer:
  status: deferred
  reason: Decide after the first export ships.
`,
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).not.toContain("has no linked open question or follow-up");
  });

  it("does not fail check when requirement prose mentions confidence", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- The model must report confidence: a score between zero and one.
`,
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("unset");
    expect(listed.stdout).not.toContain("has confidence");
  });

  it("fails check when confidence is not high, medium, or low", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R1
  text: Export the filtered report as CSV.
  confidence: maybe
`,
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(1);
    expect(listed.stdout).toContain('Requirement R1 has confidence "maybe"');
  });

  it("links design.md R2 to the explicit import requirement", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- R1: Export reports.
  - Support CSV.
  - Support JSON.
- R2: Import reports.
  confidence: low
  question: Q1
  decision: D1

## Open questions

- id: Q1
  question: Does import include archived rows?
  owner: planner
  answer:
  status: deferred
  reason: Decide after the first import ships.
`,
      "utf8",
    );
    await writeFile(
      join(ctx.path, "design.md"),
      "# Design\n\n## Approach\n\nImplement R2 only.\n",
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("R2 [low]");
    expect(listed.stdout).toContain("Import reports.");
    expect(listed.stdout).toContain("design.md: R2 (low)");
    expect(listed.stdout).not.toContain("R2-2");
    expect(listed.stdout).not.toContain("R2 [unset] — Support CSV.");
  });

  it("links design.md R1 and R2 to the explicit flat requirements", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- Export reports.
- R1: Import reports.
- R2: Delete reports.
`,
      "utf8",
    );
    await writeFile(
      join(ctx.path, "design.md"),
      "# Design\n\n## Approach\n\nImplement R1 and R2.\n",
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("R3 [unset] — Export reports.");
    expect(listed.stdout).toContain("R1 [unset] — Import reports.");
    expect(listed.stdout).toContain("R2 [unset] — Delete reports.");
    expect(listed.stdout).toContain("design.md: R1 (unset), R2 (unset)");
    expect(listed.stdout).not.toContain("R1-2");
    expect(listed.stdout).not.toContain("R1 [unset] — Export reports.");
  });

  it("fails check when two requirements share the same explicit id", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R2
  text: Keep the current sort order.
- id: R2
  text: Retry a failed download once.
`,
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(1);
    expect(listed.stdout).toContain("Duplicate requirement id R2.");
    expect(listed.stdout).not.toContain("R2-2");
  });

  it("links design.md R1 to an explicit R-1 requirement", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- R-1: Import reports.
  confidence: low
  question: Q1
  decision: D1

## Open questions

- id: Q1
  question: Does import include archived rows?
  owner: planner
  answer:
  status: deferred
  reason: Decide after the first import ships.
`,
      "utf8",
    );
    await writeFile(
      join(ctx.path, "design.md"),
      "# Design\n\n## Approach\n\nImplement R1 only.\n",
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("R-1 [low]");
    expect(listed.stdout).toContain("Import reports.");
    expect(listed.stdout).toContain("design.md: R-1 (low)");
  });

  it("fails check when R1 and R-1 name the same requirement", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R1
  text: Keep the current sort order.
- id: R-1
  text: Retry a failed download once.
`,
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(1);
    expect(listed.stdout).toMatch(/Duplicate requirement id R-?1\./);
    expect(listed.stdout).not.toContain("R1-2");
    expect(listed.stdout).not.toContain("R-1-2");
  });

  it("fails check when a confidence field value contains a pipe", async () => {
    const { ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R1
  text: Export the filtered report as CSV.
  confidence: maybe | low
`,
      "utf8",
    );
    const listed = await runRequirementConfidenceCheck(ctx.path);
    expect(listed.exitCode).toBe(1);
    expect(listed.stdout).toContain('Requirement R1 has confidence "maybe | low"');
  });

  it("warns on leave only when the gate asks for low-confidence attention", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Requirements

- id: R2
  text: Include archived rows.
  confidence: low
  follow-up: Confirm with the planner.
`,
      "utf8",
    );
    const quiet = await canLeaveStage(await buildContext(root, config, ctx.id), config);
    expect(quiet.warnings.join("\n")).not.toContain("low-confidence");

    const reloaded = await buildContext(root, config, ctx.id);
    const intent = reloaded.workflow.stages.find((item) => item.id === "intent");
    expect(intent).toBeTruthy();
    intent!.gate.low_confidence_attention = true;
    const warned = await canLeaveStage(reloaded, config);
    expect(warned.ok).toBe(true);
    expect(warned.warnings.join("\n")).toContain(
      'Reviewer attention: low-confidence requirements on "intent": R2.',
    );
  });
});
