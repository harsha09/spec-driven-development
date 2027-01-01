import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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

describe("requirement confidence CLI", () => {
  it("counts confidence in status, warns on check, and leaves specs without confidence unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-conf-cli-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    expect(
      runSdd(root, ["new", "Export report rows", "-w", "feature", "-y", "--no-agent"]).status,
    ).toBe(0);
    const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const spec = join(root, "changes", id, "feature.md");

    await writeFile(
      spec,
      `# Feature

Users need CSV export of the current report for offline analysis. Scope is the filtered result set. Success: the download finishes.
`,
      "utf8",
    );
    const plainStatus = runSdd(root, ["status"]);
    expect(plainStatus.status).toBe(0);
    expect(plainStatus.stdout).not.toContain("Requirements:");
    const plainCheck = runSdd(root, ["check"]);
    expect(plainCheck.status).toBe(0);
    expect(plainCheck.stdout).toContain("Requirements: none listed.");

    await writeFile(
      spec,
      `# Feature

Users need CSV export of the current report for offline analysis. Scope is the filtered result set. Success: the download finishes.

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

    const status = runSdd(root, ["status"]);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("Requirements: high 1, medium 0, low 1, unset 0");

    const checked = runSdd(root, ["check"]);
    expect(checked.status).toBe(0);
    expect(checked.stdout).toContain("R2 [low]");
    expect(checked.stdout).toContain(
      "warning: requirement R2 is low confidence and has no linked open question or follow-up.",
    );

    await writeFile(
      spec,
      `# Feature

Users need CSV export of the current report for offline analysis. Scope is the filtered result set. Success: the download finishes.

## Requirements

- The model must report confidence: a score between zero and one.
`,
      "utf8",
    );
    const prose = runSdd(root, ["check"]);
    expect(prose.status).toBe(0);
    expect(prose.stdout).not.toContain("has confidence");
  });
});
