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

describe("open questions CLI", () => {
  it("blocks sdd next, lists the question in check, and shows a deferral in status", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-oq-cli-"));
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

## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer:
  status: open
`,
      "utf8",
    );

    const blocked = runSdd(root, ["next", "--no-agent"]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stdout).toContain("Does export include archived rows?");
    expect(blocked.stdout).toContain("planner");

    const checked = runSdd(root, ["check"]);
    expect(checked.status).toBe(1);
    expect(checked.stdout).toContain("Q1 [open] owner=planner");

    await writeFile(
      spec,
      `# Feature

Users need CSV export of the current report for offline analysis. Scope is the filtered result set. Success: the download finishes.

## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer:
  status: deferred
  reason: Archived rows stay out of this change.
`,
      "utf8",
    );
    const status = runSdd(root, ["status"]);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("Q1 deferred");
    expect(status.stdout).toContain("Archived rows stay out of this change.");
  });

  it("fails check and next when open-questions.yaml is not valid YAML", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-oq-cli-"));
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
    await writeFile(
      join(root, "changes", id, "open-questions.yaml"),
      '- id: Q2\n  question: "Archived?\n  owner: planner\n  status: open\n',
      "utf8",
    );

    const checked = runSdd(root, ["check"]);
    expect(checked.status).toBe(1);
    expect(checked.stdout).toContain("open-questions.yaml is not valid YAML:");
    expect(checked.stdout).not.toContain("Open questions: none listed.");

    const blocked = runSdd(root, ["next", "--no-agent"]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stdout).toContain("open-questions.yaml is not valid YAML:");
    expect(blocked.stdout).not.toMatch(/intent → design|intent → clarify/);
  });
});
