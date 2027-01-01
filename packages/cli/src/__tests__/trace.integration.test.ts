import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const temps: string[] = [];
const here = dirname(fileURLToPath(import.meta.url));
const sddBin = join(here, "../../dist/index.js");

function runSdd(cwd: string, args: string[]) {
  const result = spawnSync(process.execPath, [sddBin, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      USER: process.env.USER,
      LANG: process.env.LANG,
      CI: "1",
    },
  });
  return { status: result.status, stdout: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

beforeAll(async () => {
  const { access } = await import("node:fs/promises");
  await access(sddBin);
});

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function started(): Promise<{ root: string; id: string }> {
  const root = await mkdtemp(join(tmpdir(), "sdd-trace-cli-"));
  temps.push(root);
  expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
  expect(runSdd(root, ["new", "Trace CLI", "-w", "feature", "-y", "--no-agent"]).status).toBe(0);
  const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
  return { root, id };
}

const SPEC = `# Feature

Users need CSV export of the current report for offline analysis.

## Requirements

| ID | Requirement |
|----|-------------|
| R-1 | Export the filtered rows as CSV. |
`;

describe("sdd trace and check", () => {
  it("leaves check green when the spec has no requirement ids", async () => {
    const { root, id } = await started();
    await writeFile(
      join(root, "changes", id, "feature.md"),
      "# Feature\n\nUsers need CSV export of the current report for offline analysis.\n",
      "utf8",
    );
    const checked = runSdd(root, ["check"]);
    expect(checked.status).toBe(0);
    expect(checked.stdout).toContain("no requirement ids");
  });

  it("warns in check by default and fails after trace_checks is strict", async () => {
    const { root, id } = await started();
    await writeFile(join(root, "changes", id, "feature.md"), SPEC, "utf8");

    const warned = runSdd(root, ["check"]);
    expect(warned.status).toBe(0);
    expect(warned.stdout).toContain("requirements with no test: R-1");

    const configPath = join(root, ".sdd", "config.yaml");
    const { readFile } = await import("node:fs/promises");
    const config = await readFile(configPath, "utf8");
    await writeFile(configPath, config.replace("trace_checks: warn", "trace_checks: strict"));

    const blocked = runSdd(root, ["check"]);
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain("requirements with no test: R-1");

    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "export.test.ts"), "// req: R-1\n", "utf8");
    const passed = runSdd(root, ["check"]);
    expect(passed.status).toBe(0);

    const table = runSdd(root, ["trace"]);
    expect(table.status).toBe(0);
    expect(table.stdout).toContain("R-1");
    expect(table.stdout).toContain("src/export.test.ts");

    const json = runSdd(root, ["trace", "--json"]);
    expect(json.status).toBe(0);
    expect(json.stdout).toContain('"id": "R-1"');
  });
});
