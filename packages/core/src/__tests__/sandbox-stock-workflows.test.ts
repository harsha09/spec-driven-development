import { execFile } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceStage,
  approveGate,
  buildContext,
  canLeaveStage,
  closeSandbox,
  completeChange,
  createChange,
  initProject,
  loadConfig,
  loadWorkflow,
  openSandbox,
  runLocalVerify,
  skipStage,
  startGreenfield,
} from "../index.js";

const exec = promisify(execFile);
const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd });
  return result.stdout.trim();
}

async function project(): Promise<string> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "sdd-sandbox-stock-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "sdd-test@example.com"]);
  await git(root, ["config", "user.name", "sdd test"]);
  await git(root, ["config", "commit.gpgsign", "false"]);
  await git(root, ["config", "core.fsmonitor", "false"]);
  await writeFile(join(root, "README.md"), "keep\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "start"]);
  return root;
}

function meat(title: string): string {
  return [
    `# ${title}`,
    "",
    "This change records enough local detail that the stage artifact is not an empty template stub.",
    "The expected result is a completed change with an open sandbox and no verify commands.",
    "",
  ].join("\n");
}

async function fillRequired(
  changePath: string,
  artifacts: { path: string; required?: boolean }[],
): Promise<void> {
  for (const artifact of artifacts) {
    if (artifact.required === false) continue;
    if (artifact.path.endsWith("/")) continue;
    await writeFile(join(changePath, artifact.path), meat(artifact.path), "utf8");
  }
}

async function walkToLastStage(root: string, changeId: string): Promise<void> {
  const config = await loadConfig(root);
  for (;;) {
    const ctx = await buildContext(root, config, changeId);
    const stages = ctx.workflow.stages;
    const index = stages.findIndex((stage) => stage.id === ctx.meta.stage);
    const stage = stages[index];
    if (!stage || index === stages.length - 1) return;
    if (stage.optional) {
      await skipStage(root, config, changeId, stage.id, "not needed for this check");
      continue;
    }
    await fillRequired(ctx.path, stage.artifacts);
    if (stage.gate?.type === "hard" && !(stage.gate.approvers ?? []).includes("human")) {
      await approveGate(root, config, changeId, stage.id, "checked locally");
    }
    await advanceStage(root, config, changeId);
  }
}

describe("sandbox complete on shipped workflows", () => {
  it.each(["hotfix", "patch", "feature", "enterprise-feature"] as const)(
    "completes stock %s with an open sandbox and empty verify commands",
    async (workflowName) => {
      const root = await project();
      const config = await loadConfig(root);
      const workflow = await loadWorkflow(root, workflowName);
      const verifyStage = workflow.stages.find((stage) => stage.verify);
      expect(verifyStage?.verify?.commands ?? []).toEqual([]);

      const ctx = await createChange({
        projectRoot: root,
        config,
        title: `Stock ${workflowName} sandbox`,
        workflowName,
      });
      expect((await openSandbox(root, ctx.id)).exitCode).toBe(0);
      await walkToLastStage(root, ctx.id);

      const current = await buildContext(root, config, ctx.id);
      expect(current.meta.stage).toBe(verifyStage?.id);
      await fillRequired(current.path, current.workflow.stages.at(-1)?.artifacts ?? []);
      const verified = await runLocalVerify(root, config, ctx.id);
      expect(verified.status).toBe("not_run");
      expect(verified.ok).toBe(false);

      if (verifyStage?.gate?.type === "hard") {
        await approveGate(root, config, ctx.id, verifyStage.id, "checked locally");
      }

      const leave = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
      expect(leave.errors.join("\n")).not.toContain("sandbox log");
      const done = await completeChange(root, config, ctx.id);
      expect(done.ctx.meta.status).toBe("completed");
      expect((await closeSandbox(root, ctx.id)).exitCode).toBe(0);
    },
  );

  it("still refuses complete when a required command has no verify log", async () => {
    const root = await project();
    await writeFile(
      join(root, ".sdd", "workflows", "sandbox.yaml"),
      [
        "name: sandbox",
        "version: 1",
        "stages:",
        "  - id: intent",
        "    artifacts: []",
        "  - id: local_verify",
        "    artifacts: []",
        "    verify:",
        "      commands:",
        "        - name: ok",
        '          run: node -e "process.exit(0)"',
        "          required: true",
        "",
      ].join("\n"),
    );
    const config = await loadConfig(root);
    const ctx = await createChange({
      projectRoot: root,
      config,
      title: "Required command sandbox",
      workflowName: "sandbox",
    });
    await advanceStage(root, config, ctx.id);
    expect((await openSandbox(root, ctx.id)).exitCode).toBe(0);
    const leave = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(leave.ok).toBe(false);
    expect(leave.errors.join("\n")).toContain("sandbox log");
    await expect(completeChange(root, config, ctx.id)).rejects.toThrow(/sandbox log/);
    expect((await closeSandbox(root, ctx.id)).exitCode).toBe(0);
  });

  it.each(["plan", "spike"] as const)(
    "completes stock %s with an open sandbox and no verify stage",
    async (workflowName) => {
      const root = await project();
      const config = await loadConfig(root);
      const workflow = await loadWorkflow(root, workflowName);
      expect(workflow.stages.some((stage) => stage.verify)).toBe(false);

      const ctx = await createChange({
        projectRoot: root,
        config,
        title: `Stock ${workflowName} sandbox`,
        workflowName,
      });
      expect((await openSandbox(root, ctx.id)).exitCode).toBe(0);
      await walkToLastStage(root, ctx.id);
      const current = await buildContext(root, config, ctx.id);
      await fillRequired(current.path, current.workflow.stages.at(-1)?.artifacts ?? []);
      if (current.workflow.stages.at(-1)?.gate?.type === "hard") {
        await approveGate(root, config, ctx.id, current.meta.stage, "reviewed");
      }
      const leave = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
      expect(leave.errors.join("\n")).not.toContain("sandbox log");
      const done = await completeChange(root, config, ctx.id);
      expect(done.ctx.meta.status).toBe("completed");
      expect((await closeSandbox(root, ctx.id)).exitCode).toBe(0);
    },
  );

  it("completes stock greenfield with an open sandbox and no verify stage", async () => {
    const root = await project();
    const config = await loadConfig(root);
    const workflow = await loadWorkflow(root, "greenfield");
    expect(workflow.stages.some((stage) => stage.verify)).toBe(false);
    const { ctx } = await startGreenfield({
      projectRoot: root,
      config,
      idea: "Shared list for a small team",
    });
    expect((await openSandbox(root, ctx.id)).exitCode).toBe(0);
    await walkToLastStage(root, ctx.id);
    const current = await buildContext(root, config, ctx.id);
    await fillRequired(current.path, current.workflow.stages.at(-1)?.artifacts ?? []);
    const leave = await canLeaveStage(current, config, root);
    expect(leave.errors.join("\n")).not.toContain("sandbox log");
    const done = await completeChange(root, config, ctx.id);
    expect(done.ctx.meta.status).toBe("completed");
    expect((await closeSandbox(root, ctx.id)).exitCode).toBe(0);
  });

  it("does not demand a sandbox log on team-software stages", async () => {
    const root = await project();
    const config = await loadConfig(root);
    const workflow = await loadWorkflow(root, "team-software");
    expect(workflow.stages.some((stage) => stage.verify)).toBe(false);
    const ctx = await createChange({
      projectRoot: root,
      config,
      title: "Team software sandbox",
      workflowName: "team-software",
    });
    expect((await openSandbox(root, ctx.id)).exitCode).toBe(0);
    await fillRequired(ctx.path, workflow.stages[0]?.artifacts ?? []);
    const leave = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(leave.errors.join("\n")).not.toContain("sandbox log");
    expect((await closeSandbox(root, ctx.id)).exitCode).toBe(0);
  });

  it("ships no other workflow whose empty verify list would need a sandbox log", async () => {
    const root = await project();
    const names = (await readdir(join(root, ".sdd", "workflows")))
      .filter((name) => name.endsWith(".yaml"))
      .map((name) => name.replace(/\.yaml$/, ""));
    expect(names.sort()).toEqual(
      [
        "enterprise-feature",
        "feature",
        "greenfield",
        "hotfix",
        "patch",
        "plan",
        "spike",
        "team-software",
      ].sort(),
    );
    for (const name of names) {
      const workflow = await loadWorkflow(root, name);
      for (const stage of workflow.stages) {
        if (!stage.verify) continue;
        expect(stage.verify.commands ?? []).toEqual([]);
      }
    }
  });
});
