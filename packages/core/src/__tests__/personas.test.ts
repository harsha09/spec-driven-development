import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { defaultConfig, initProject } from "../index.js";
import { collectPersonaReferencesFromMarkdown, runPersonaCheck } from "../personas.js";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sdd-personas-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  return root;
}

describe("personas", () => {
  it("collects Persona column values from markdown tables", () => {
    const md = `
| # | Persona | Scenario |
|---|---------|----------|
| 1 | alice | does thing |
| 2 | bob | other |
`;
    expect(collectPersonaReferencesFromMarkdown(md)).toEqual(["alice", "bob"]);
  });

  it("validates bundled personas on init", async () => {
    const root = await project();
    const config = defaultConfig();
    const result = await runPersonaCheck(root, config);
    expect(result.ok).toBe(true);
    expect(result.knownIds.has("alice")).toBe(true);
    expect(result.knownIds.has("bob")).toBe(true);
  });

  it("fails when acceptance references an unknown persona", async () => {
    const root = await project();
    const config = defaultConfig();
    const changeId = "2026-01-01-demo";
    const changeDir = join(root, config.changes_path, changeId);
    await mkdir(changeDir, { recursive: true });
    await writeFile(
      join(changeDir, "acceptance.md"),
      `| # | Persona | Scenario | Expected |
|---|---------|----------|----------|
| 1 | unknown-person | case | result |
`,
      "utf8",
    );
    const result = await runPersonaCheck(root, config, changeId);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain("unknown persona");
  });

  it("validates personas against a project schema when configured", async () => {
    const root = await project();
    const config = defaultConfig();
    config.personas = { project_dir: "personas", schema_file: "personas/personas.schema.json" };
    await writeFile(
      join(root, ".sdd/personas/alice.yaml"),
      stringifyYaml({ id: "alice", display_name: "Alice" }),
      "utf8",
    );
    const result = await runPersonaCheck(root, config);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain('missing required field "role"');
  });

  it("fails when personas.schema_file is set but the file is missing", async () => {
    const root = await project();
    const config = defaultConfig();
    config.personas = { project_dir: "personas", schema_file: "personas/custom.schema.json" };
    const result = await runPersonaCheck(root, config);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain("personas.schema_file not found");
  });
});
