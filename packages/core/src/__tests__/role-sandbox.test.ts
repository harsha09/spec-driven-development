import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import { closeSandbox, createChange, initProject, loadConfig, pathExists } from "../index.js";
import { allowRole, createRole, runRole } from "../role/index.js";
import type { RoleModel } from "../role/types.js";

const exec = promisify(execFile);
const temps: string[] = [];
const T0 = "2026-10-19T00:00:00.000Z";

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (!dir) continue;
    await stopHolders(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

async function stopHolders(root: string): Promise<void> {
  try {
    const raw = await readFile(join(root, ".sdd", "sandboxes", "leases.json"), "utf8");
    const parsed = JSON.parse(raw) as { leases?: { pid?: number }[] };
    for (const row of parsed.leases ?? []) {
      if (!row.pid) continue;
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  } catch {
    // No lease table.
  }
}

function clock(seconds: number): () => Date {
  return () => new Date(Date.parse(T0) + seconds * 1000);
}

function stamp(seconds: number): string {
  const iso = clock(seconds)().toISOString();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(iso);
  if (!match) throw new Error("bad clock");
  return `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${match[6]}Z`;
}

function fake(replies: string[]): RoleModel {
  let n = 0;
  return {
    async complete() {
      const next = replies[n];
      n += 1;
      if (next === undefined) throw new Error("unexpected model call");
      return next;
    },
  };
}

async function project(): Promise<{ root: string; change: string }> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "sdd-role-sandbox-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  await writeFile(
    join(root, ".sdd", "workflows", "sandbox.yaml"),
    ["name: sandbox", "version: 1", "stages:", "  - id: intent", "    artifacts: []", ""].join(
      "\n",
    ),
  );
  await exec("git", ["init", "-b", "main"], { cwd: root });
  await exec("git", ["config", "user.email", "sdd-test@example.com"], { cwd: root });
  await exec("git", ["config", "user.name", "sdd test"], { cwd: root });
  await exec("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  await writeFile(join(root, "README.md"), "keep\n");
  await exec("git", ["add", "README.md"], { cwd: root });
  await exec("git", ["commit", "-m", "start"], { cwd: root });
  const config = await loadConfig(root);
  const ctx = await createChange({
    projectRoot: root,
    config,
    title: "Role sandbox",
    workflowName: "sandbox",
  });
  const created = await createRole(root, {
    name: "builder",
    label: "Builder",
    job: "Implement the accepted change",
    description: "Builds the change",
  });
  expect(created.exitCode).toBe(0);
  return { root, change: ctx.id };
}

describe("role run_in_sandbox", () => {
  it("runs after allow once, stores a log, and deny runs nothing", async () => {
    const { root, change } = await project();
    const action = {
      name: "run_in_sandbox",
      words: "Run the unit check",
      inputs: { argv: ["node", "-e", "process.stdout.write('ok')"], change },
    };
    const opened = await runRole(root, {
      name: "builder",
      task: "check",
      model: fake([JSON.stringify({ text: "ready", action })]),
      now: clock(0),
    });
    expect(opened.stdout).toContain("Allow once, Always allow, or Deny.");
    expect(opened.runId).toBe(stamp(0));
    const allowed = await allowRole(root, { runId: stamp(0), mode: "once", now: clock(1) });
    expect(allowed.exitCode, allowed.stdout).toBe(0);
    expect(allowed.stdout).toContain("exit 0");
    expect(await pathExists(join(root, ".sdd", "sandboxes", change, "logs", "latest.json"))).toBe(
      true,
    );

    const deniedRun = await runRole(root, {
      name: "builder",
      task: "check",
      model: fake([JSON.stringify({ text: "ready", action })]),
      now: clock(2),
    });
    expect(deniedRun.stdout).toContain("Allow once");
    const denied = await allowRole(root, { runId: stamp(2), mode: "deny", now: clock(3) });
    expect(denied.exitCode).toBe(0);
    expect((await closeSandbox(root, change)).exitCode).toBe(0);
  });

  it("always-allow remembers only a command listed in sandbox.yaml", async () => {
    const { root, change } = await project();
    await writeFile(
      join(root, ".sdd", "sandbox.yaml"),
      [
        "profile: devbox",
        "env:",
        "  - PATH",
        "commands:",
        '  - node -e process.stdout.write("listed")',
        "",
      ].join("\n"),
    );
    const listed = {
      name: "run_in_sandbox",
      words: "Run the listed check",
      inputs: { argv: ["node", "-e", 'process.stdout.write("listed")'], change },
    };
    await runRole(root, {
      name: "builder",
      task: "check",
      model: fake([JSON.stringify({ text: "ready", action: listed })]),
      now: clock(0),
    });
    const always = await allowRole(root, { runId: stamp(0), mode: "always", now: clock(1) });
    expect(always.exitCode, always.stdout).toBe(0);

    const again = await runRole(root, {
      name: "builder",
      task: "check",
      model: fake([JSON.stringify({ text: "ready", action: listed })]),
      now: clock(2),
    });
    expect(again.exitCode, again.stdout).toBe(0);
    expect(again.stdout).toContain("exit 0");
    expect(again.stdout).not.toContain("Allow once");

    const other = {
      name: "run_in_sandbox",
      words: "Run an unlisted line",
      inputs: { argv: ["node", "-e", "process.exit(0)"], change },
    };
    await runRole(root, {
      name: "builder",
      task: "check",
      model: fake([JSON.stringify({ text: "ready", action: other })]),
      now: clock(3),
    });
    const refused = await allowRole(root, { runId: stamp(3), mode: "always", now: clock(4) });
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain("A role cannot do that.");
    expect((await closeSandbox(root, change)).exitCode).toBe(0);
  });
});
