import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const temps: string[] = [];
const here = dirname(fileURLToPath(import.meta.url));
const sddBin = join(here, "../../dist/index.js");

function runSdd(cwd: string, args: string[], env: Record<string, string> = {}) {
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
      ...env,
    },
  });
  return { status: result.status, stdout: (result.stdout ?? "") + (result.stderr ?? "") };
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

beforeAll(async () => {
  await readFile(sddBin, "utf8");
});

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("sdd check personal-data guard", () => {
  it("fails without printing a forbidden literal", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-check-forbidden-"));
    temps.push(root);
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "T"]);
    const init = runSdd(root, ["init", "--here", "--no-agent"]);
    expect(init.status, init.stdout).toBe(0);

    const marker = "LOCAL_FORBIDDEN_LITERAL_QWERTY";
    await writeFile(join(root, "tracked.txt"), `line\n${marker}\n`, "utf8");
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "-q", "-m", "add"]);

    const checked = runSdd(root, ["check"], { SDD_FORBIDDEN_TERMS: marker });
    expect(checked.status).toBe(1);
    expect(checked.stdout).toContain("forbidden personal data: tracked.txt:2");
    expect(checked.stdout).not.toContain(marker);
  });
});
