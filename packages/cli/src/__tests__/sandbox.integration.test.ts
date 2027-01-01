import { spawn, spawnSync } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const temps: string[] = [];
const here = dirname(fileURLToPath(import.meta.url));
const sddBin = join(here, "../../dist/index.js");

function runSdd(
  cwd: string,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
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
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

beforeAll(async () => {
  await readFile(sddBin, "utf8");
});

/** Stop the port holder of any sandbox a test left open. Only a real holder is killed. */
async function stopHolders(root: string): Promise<void> {
  try {
    const raw = await readFile(join(root, ".sdd", "sandboxes", "leases.json"), "utf8");
    const parsed = JSON.parse(raw) as { leases?: { pid?: number }[] };
    for (const row of parsed.leases ?? []) {
      if (!row.pid) continue;
      const shown = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(row.pid)], {
        encoding: "utf8",
      });
      const cmd = shown.stdout ?? "";
      if (!cmd.includes("sdd-holder:") || !cmd.includes("exclusive: true }")) continue;
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  } catch {
    // No lease table here.
  }
}

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (!dir) continue;
    await stopHolders(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

describe("sdd sandbox", () => {
  it("opens, lists the status, and closes the worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-sandbox-cli-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.email", "sdd-test@example.com"]);
    git(root, ["config", "user.name", "sdd test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    git(root, ["config", "core.fsmonitor", "false"]);
    await writeFile(join(root, "README.md"), "keep\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "start"]);
    const created = runSdd(root, ["new", "Sandbox slice", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const ids = (await readdir(join(root, "changes"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(ids).toHaveLength(1);
    const id = ids[0] ?? "";

    const openHelp = runSdd(root, ["sandbox", "open", "--help"]);
    expect(openHelp.stdout).toContain(".sdd/sandbox.yaml");
    expect(openHelp.stdout).toContain("devbox");
    expect(openHelp.stdout).toContain("PATH");

    const help = runSdd(root, ["sandbox", "--help"]);
    expect(help.stdout).toContain("open");
    expect(help.stdout).toContain("list");
    expect(help.stdout).toContain("run");
    expect(help.stdout).toContain("stop");
    expect(help.stdout).toContain("close");
    expect(help.stdout).toContain("inspect");
    expect(help.stdout).toContain("prune");

    const opened = runSdd(root, ["sandbox", "open", "--change", id]);
    expect(opened.status, opened.stderr + opened.stdout).toBe(0);
    expect(opened.stdout).toBe(`Sandbox ${id} is ready.\n`);
    const listed = runSdd(root, ["sandbox", "list"]);
    expect(listed.status, listed.stderr + listed.stdout).toBe(0);
    expect(listed.stdout).toBe(`${id} ready devbox\n`);
    expect((await lstat(join(root, ".git"))).isDirectory()).toBe(true);

    const closed = runSdd(root, ["sandbox", "close", id]);
    expect(closed.status, closed.stderr + closed.stdout).toBe(0);
    expect(closed.stdout).toBe(`Sandbox ${id} is closed.\n`);
    expect((await lstat(join(root, ".git"))).isDirectory()).toBe(true);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("keep\n");
    const empty = runSdd(root, ["sandbox", "list"]);
    expect(empty.stdout).toBe("No sandboxes.\n");

    const escaped = runSdd(root, ["sandbox", "open", "--change", "../outside"]);
    expect(escaped.status).toBe(1);
    expect(escaped.stdout).toContain("path separator");
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("keep\n");
  });

  it("runs a command in the sandbox and stores the log", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-sandbox-cli-run-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.email", "sdd-test@example.com"]);
    git(root, ["config", "user.name", "sdd test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    git(root, ["config", "core.fsmonitor", "false"]);
    await writeFile(join(root, "README.md"), "keep\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "start"]);
    expect(runSdd(root, ["new", "Sandbox run", "-w", "hotfix", "-y", "--no-agent"]).status).toBe(0);
    const id =
      (await readdir(join(root, "changes"), { withFileTypes: true })).find((entry) =>
        entry.isDirectory(),
      )?.name ?? "";
    const ran = runSdd(root, [
      "sandbox",
      "run",
      "--change",
      id,
      "--argv",
      JSON.stringify(["node", "-e", "process.stdout.write('cli-ok')"]),
    ]);
    expect(ran.status, ran.stderr + ran.stdout).toBe(0);
    expect(ran.stdout).toContain("cli-ok");
    expect(ran.stdout).toContain("logs/latest.json");
    const fast = runSdd(root, ["sandbox", "run", "--change", id, "--argv", '["true"]']);
    expect(fast.status, fast.stderr + fast.stdout).toBe(0);
    expect(fast.stdout).toContain("exit 0");
    const echoed = runSdd(root, ["sandbox", "run", "--change", id, "--argv", '["echo","hi"]']);
    expect(echoed.status, echoed.stderr + echoed.stdout).toBe(0);
    expect(echoed.stdout).toContain("hi");
    const closed = runSdd(root, ["sandbox", "close", id]);
    expect(closed.status, closed.stderr + closed.stdout).toBe(0);
  });

  it("accepts close --change and discards edits only with --force", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-sandbox-cli-force-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.email", "sdd-test@example.com"]);
    git(root, ["config", "user.name", "sdd test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    git(root, ["config", "core.fsmonitor", "false"]);
    await writeFile(join(root, "README.md"), "keep\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "start"]);
    expect(runSdd(root, ["new", "Sandbox force", "-w", "hotfix", "-y", "--no-agent"]).status).toBe(
      0,
    );
    const id =
      (await readdir(join(root, "changes"), { withFileTypes: true })).find((entry) =>
        entry.isDirectory(),
      )?.name ?? "";
    expect(runSdd(root, ["sandbox", "open", "--change", id]).status).toBe(0);
    const dirs = await readdir(join(root, ".sdd", "sandboxes", id));
    expect(dirs).toContain("worktree");
    await writeFile(join(root, ".sdd", "sandboxes", id, "worktree", "local.txt"), "edit\n");

    const refused = runSdd(root, ["sandbox", "close", "--change", id]);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("uncommitted changes");
    expect(
      await readFile(join(root, ".sdd", "sandboxes", id, "worktree", "local.txt"), "utf8"),
    ).toBe("edit\n");

    const forced = runSdd(root, ["sandbox", "close", "--change", id, "--force"]);
    expect(forced.status, forced.stderr + forced.stdout).toBe(0);
    expect(forced.stdout).toContain("Local edits were discarded.");
    expect((await lstat(join(root, ".git"))).isDirectory()).toBe(true);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("keep\n");
  });

  it("overlaps two opens without registering the worktree twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-sandbox-cli-race-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.email", "sdd-test@example.com"]);
    git(root, ["config", "user.name", "sdd test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    git(root, ["config", "core.fsmonitor", "false"]);
    await writeFile(join(root, "README.md"), "keep\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "start"]);
    expect(runSdd(root, ["new", "Sandbox race", "-w", "hotfix", "-y", "--no-agent"]).status).toBe(
      0,
    );
    const id =
      (await readdir(join(root, "changes"), { withFileTypes: true })).find((entry) =>
        entry.isDirectory(),
      )?.name ?? "";

    function openOnce(): Promise<{ status: number | null; stdout: string }> {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [sddBin, "sandbox", "open", "--change", id], {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            USER: process.env.USER,
            LANG: process.env.LANG,
            CI: "1",
          },
        });
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout }));
      });
    }

    const [first, second] = await Promise.all([openOnce(), openOnce()]);
    expect(first.status, first.stdout).toBe(0);
    expect(second.status, second.stdout).toBe(0);
    const listed = spawnSync("git", ["worktree", "list", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(listed.status, listed.stderr).toBe(0);
    const porcelain = listed.stdout ?? "";
    expect(porcelain).not.toContain("0000000000000000000000000000000000000000");
    const paths = porcelain
      .split("\n")
      .filter(
        (line) => line.startsWith("worktree ") && line.includes(`.sdd/sandboxes/${id}/worktree`),
      );
    expect(paths).toHaveLength(1);
  });
});
