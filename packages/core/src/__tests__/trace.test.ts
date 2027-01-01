import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  createChange,
  initProject,
  loadConfig,
  parseSpecItems,
  runTraceCheck,
  runTraceCommand,
  saveConfig,
} from "../index.js";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sdd-trace-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  return root;
}

async function changeWithSpec(root: string, spec: string): Promise<string> {
  const config = await loadConfig(root);
  const created = await createChange({
    projectRoot: root,
    config,
    title: "Trace coverage",
    workflowName: "feature",
  });
  await writeFile(join(root, "changes", created.id, "feature.md"), spec, "utf8");
  return created.id;
}

const SPEC_WITH_IDS = `# Feature

Users need CSV export of the current report.

## Requirements

| ID | Requirement |
|----|-------------|
| R-1 | Export the filtered rows as CSV. |
| R-2 | Keep the export under 10 seconds for 10k rows. |
`;

describe("parseSpecItems", () => {
  it("reads table, list, and heading ids and skips empty template rows", () => {
    const items = parseSpecItems(
      [
        "| ID | Requirement |",
        "|----|-------------|",
        "| R-1 | Export rows. |",
        "| R-2 | |",
        "",
        "- R-3: Retry a failed export.",
        "R-4: Keep the previous export format.",
        "",
        "## AC-7 Happy path",
        "",
        "id: AC-8",
        "scenario: The file downloads.",
        "",
      ].join("\n"),
      "feature.md",
    );
    expect(items.map((item) => item.id)).toEqual(["R-1", "R-3", "R-4", "AC-7", "AC-8"]);
    expect(items.find((item) => item.id === "R-1")?.text).toBe("Export rows.");
  });

  it("parses padded lines without a polynomial regex", () => {
    const pad = " ".repeat(20_000);
    const stars = "*".repeat(20_000);
    const markdown = [
      `#${pad}R-1:${pad}Export rows.`,
      `-${pad}**R-2**${pad}Keep the export fast.`,
      "| ID | Requirement |",
      "|----|-------------|",
      `| ${stars}R-3${stars} | Retry a failed export. |`,
      `id:${pad}AC-1`,
      `case:${pad}The file downloads.`,
    ].join("\n");
    const started = Date.now();
    const items = parseSpecItems(markdown, "feature.md");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(items.map((item) => item.id)).toEqual(["R-1", "R-2", "R-3", "AC-1"]);
  });

  it("records requirement ids an acceptance row covers", () => {
    const items = parseSpecItems(
      [
        "| ID | Scenario | Requirements |",
        "|----|----------|--------------|",
        "| AC-1 | Download succeeds | R-1 |",
      ].join("\n"),
      "acceptance.md",
    );
    expect(items).toEqual([
      {
        id: "AC-1",
        kind: "acceptance",
        text: "Download succeeds",
        file: "acceptance.md",
        covers: ["R-1"],
      },
    ]);
  });
});

describe("trace check", () => {
  it("does not fail a spec with no requirement ids", async () => {
    const root = await project();
    const id = await changeWithSpec(
      root,
      "# Feature\n\nUsers need CSV export of the current report for offline analysis.\n",
    );
    const config = await loadConfig(root);
    const check = await runTraceCheck(root, config, id);
    expect(check.exitCode).toBe(0);
    expect(check.skipped).toBe(true);
    expect(check.stdout).toContain("no requirement ids");
  });

  it("warns on gaps by default and does not fail", async () => {
    const root = await project();
    const id = await changeWithSpec(root, SPEC_WITH_IDS);
    const config = await loadConfig(root);
    expect(config.policy.trace_checks).toBe("warn");
    const check = await runTraceCheck(root, config, id);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain("warning:");
    expect(check.stdout).toContain("requirements with no test: R-1, R-2");
  });

  it("fails on gaps when policy.trace_checks is strict", async () => {
    const root = await project();
    const id = await changeWithSpec(root, SPEC_WITH_IDS);
    const config = await loadConfig(root);
    config.policy.trace_checks = "strict";
    await saveConfig(root, config);
    const strict = await loadConfig(root);
    const check = await runTraceCheck(root, strict, id);
    expect(check.exitCode).toBe(1);
    expect(check.stdout).toContain("requirements with no test: R-1, R-2");
  });

  it("passes when TypeScript, Rust, and Python tests name the ids", async () => {
    const root = await project();
    const id = await changeWithSpec(root, SPEC_WITH_IDS);
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "tests"), { recursive: true });
    await writeFile(
      join(root, "src", "export.test.ts"),
      'it("exports rows", () => {\n  // req: R-1\n});\n',
      "utf8",
    );
    await writeFile(
      join(root, "tests", "export_test.rs"),
      "// req: R-2\n#[test]\nfn export_time() {}\n",
      "utf8",
    );
    await writeFile(
      join(root, "tests", "test_export.py"),
      "# req: R-1 R-2\n\ndef test_export():\n    pass\n",
      "utf8",
    );
    const config = await loadConfig(root);
    config.policy.trace_checks = "strict";
    const check = await runTraceCheck(root, config, id);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain("Traceability checks passed.");
  });

  it("reports a renamed requirement id that tests still name", async () => {
    const root = await project();
    const id = await changeWithSpec(
      root,
      `# Feature\n\n## Requirements\n\n| ID | Requirement |\n|----|-------------|\n| R-2 | Export the filtered rows as CSV. |\n`,
    );
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "export.test.ts"), "// req: R-1\n", "utf8");
    const config = await loadConfig(root);
    config.policy.trace_checks = "strict";
    const check = await runTraceCheck(root, config, id);
    expect(check.exitCode).toBe(1);
    expect(check.stdout).toContain("requirements with no test: R-2");
    expect(check.stdout).toContain("unknown id R-1");
  });

  it("honors the allow-list and a change-pack mapping table", async () => {
    const root = await project();
    const id = await changeWithSpec(root, SPEC_WITH_IDS);
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "export.test.ts"), "it('exports', () => {});\n", "utf8");
    await writeFile(
      join(root, "changes", id, "trace.yaml"),
      "R-1:\n  - src/export.test.ts\n",
      "utf8",
    );
    const config = await loadConfig(root);
    config.policy.trace_checks = "strict";
    config.trace.allow = ["R-2"];
    const check = await runTraceCheck(root, config, id);
    expect(check.exitCode).toBe(0);
  });

  it("prints the matrix as a table and as JSON", async () => {
    const root = await project();
    const id = await changeWithSpec(root, SPEC_WITH_IDS);
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "export.test.ts"), "// req: R-1\n// req: R-2\n", "utf8");
    const config = await loadConfig(root);
    const table = await runTraceCommand(root, config, id, false);
    expect(table.stdout).toContain("R-1");
    expect(table.stdout).toContain("src/export.test.ts");
    const json = await runTraceCommand(root, config, id, true);
    const parsed = JSON.parse(json.stdout) as { requirements: { id: string; tests: string[] }[] };
    expect(parsed.requirements.map((row) => row.id)).toEqual(["R-1", "R-2"]);
    expect(parsed.requirements[0]?.tests).toContain("src/export.test.ts");
  });
});
