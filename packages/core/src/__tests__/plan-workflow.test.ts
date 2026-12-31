import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceStage,
  approveGate,
  completeChange,
  createChange,
  initProject,
  loadConfig,
  loadWorkflow,
  pathExists,
  recommendWorkflow,
  skipStage,
} from "../index.js";

const meat = (title: string) =>
  `# ${title}\n\nThis change records a planning-only spec, plan, and task list with enough detail that the stage artifact is not an empty template stub. Constraints and success criteria are explicit.\n`;

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sdd-plan-wf-"));
  temps.push(root);
  await initProject({ projectRoot: root });
  return root;
}

describe("plan workflow", () => {
  it("ships spec, plan, tasks, and review with no implement stage", async () => {
    const root = await project();
    const wf = await loadWorkflow(root, "plan");
    expect(wf.stages.map((stage) => stage.id)).toEqual(["intent", "design", "tasks", "review"]);
    expect(wf.stages.some((stage) => stage.id === "implement" || stage.id === "local_verify")).toBe(
      false,
    );
    const spec = wf.stages[0]!;
    expect(spec.title).toBe("Spec");
    expect(spec.artifacts[0]?.path).toBe("feature.md");
    expect(wf.stages[1]?.title).toBe("Plan");
    expect(wf.stages[1]?.artifacts[0]?.path).toBe("design.md");
    expect(wf.stages[3]?.gate?.type).toBe("hard");
    expect(wf.stages.every((stage) => stage.skippable === false)).toBe(true);
  });

  it("does not steal a normal feature recommendation", async () => {
    const root = await project();
    const config = await loadConfig(root);
    const rec = await recommendWorkflow(root, "Add CSV export for reports", config);
    expect(rec.name).not.toBe("plan");
    const forced = await recommendWorkflow(root, "planning-only task list for CSV export", config, {
      preferred: "plan",
    });
    expect(forced.name).toBe("plan");
  });

  it("reaches complete after review approval and never offers implement", async () => {
    const root = await project();
    const config = await loadConfig(root);
    const ctx = await createChange({
      projectRoot: root,
      config,
      title: "Plan the export handoff",
      workflowName: "plan",
    });
    expect(ctx.meta.stage).toBe("intent");
    expect(await pathExists(join(ctx.path, "feature.md"))).toBe(true);

    await expect(skipStage(root, config, ctx.id, "implement", "planning only")).rejects.toThrow(
      /not found/,
    );

    await writeFile(join(ctx.path, "feature.md"), meat("Spec"), "utf8");
    expect((await advanceStage(root, config, ctx.id)).to).toBe("design");
    await writeFile(join(ctx.path, "design.md"), meat("Plan"), "utf8");
    expect((await advanceStage(root, config, ctx.id)).to).toBe("tasks");
    await writeFile(
      join(ctx.path, "tasks.md"),
      `${meat("Tasks")}\n- [ ] Hand the list to the builders\n`,
      "utf8",
    );
    expect((await advanceStage(root, config, ctx.id)).to).toBe("review");

    await writeFile(
      join(ctx.path, "review.md"),
      meat("Review") + "\n## Verdict\n\naccept\n",
      "utf8",
    );
    await expect(completeChange(root, config, ctx.id)).rejects.toThrow(/Hard gate|gate/i);

    await approveGate(root, config, ctx.id, "review", "task list approved");
    const done = await completeChange(root, config, ctx.id);
    expect(done.ctx.meta.status).toBe("completed");
    expect(done.ctx.meta.stage).toBe("review");
    expect(await pathExists(join(ctx.path, "implement.md"))).toBe(false);
  });

  it("feature still cannot skip implement", async () => {
    const root = await project();
    const config = await loadConfig(root);
    const ctx = await createChange({
      projectRoot: root,
      config,
      title: "Add CSV export",
      workflowName: "feature",
    });
    await expect(skipStage(root, config, ctx.id, "implement", "planning only")).rejects.toThrow(
      /not skippable/,
    );
  });
});
