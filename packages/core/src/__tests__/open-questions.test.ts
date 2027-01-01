import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceStage,
  buildContext,
  canLeaveStage,
  closeSandbox,
  createChange,
  formatChangeStatus,
  initProject,
  landClarifyAnswersInSpec,
  loadConfig,
  loadOpenQuestions,
  openSandbox,
  parseOpenQuestionsMarkdown,
  parseOpenQuestionsYaml,
  runLocalVerify,
  runOpenQuestionsCheck,
  skipStage,
} from "../index.js";

const exec = promisify(execFile);

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (!dir) continue;
    try {
      const raw = await readFile(join(dir, ".sdd", "sandboxes", "leases.json"), "utf8");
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
    await rm(dir, { recursive: true, force: true });
  }
});

const FILLED_FEATURE = `# Feature

Users need CSV export of the current report for offline analysis. Scope is the filtered result set. Success: the download finishes for a large result.
`;

const OPEN_BLOCK = `
## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer:
  status: open
`;

async function featureProject(workflowName = "feature") {
  const root = await mkdtemp(join(tmpdir(), "sdd-oq-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  const config = await loadConfig(root);
  const ctx = await createChange({
    projectRoot: root,
    config,
    title: "Export report rows",
    workflowName,
  });
  return { root, config, ctx };
}

async function gitRepo(): Promise<string> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "sdd-oq-sandbox-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  await exec("git", ["init", "-b", "main"], { cwd: root });
  await exec("git", ["config", "user.email", "sdd-test@example.com"], { cwd: root });
  await exec("git", ["config", "user.name", "sdd test"], { cwd: root });
  await exec("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  await exec("git", ["config", "core.fsmonitor", "false"], { cwd: root });
  await writeFile(join(root, "README.md"), "keep\n");
  await exec("git", ["add", "README.md"], { cwd: root });
  await exec("git", ["commit", "-m", "start"], { cwd: root });
  return root;
}

describe("open questions format", () => {
  it("parses a hand-edited markdown block and a yaml list", () => {
    const markdown = parseOpenQuestionsMarkdown(`# Feature\n${OPEN_BLOCK}`);
    expect(markdown).toEqual([
      {
        id: "Q1",
        question: "Does export include archived rows?",
        owner: "planner",
        answer: "",
        status: "open",
        reason: "",
        decision: "",
      },
    ]);
    const yaml = parseOpenQuestionsYaml(`
questions:
  - id: Q2
    question: Which timezone is used?
    owner: architect
    answer: Use UTC.
    status: answered
    decision: daily-cap-utc
`);
    expect(yaml[0]?.decision).toBe("daily-cap-utc");
    expect(yaml[0]?.status).toBe("answered");
  });

  it("treats a spec with no Open questions section as an empty list", () => {
    expect(parseOpenQuestionsMarkdown(FILLED_FEATURE)).toEqual([]);
  });

  it("parses padded lines without a polynomial regex", () => {
    const pad = " ".repeat(20_000);
    const markdown = `# Feature\n\n## Open questions\n\n- id:${pad}Q1\n  question:${pad}Does export include archived rows?\n  owner:${pad}planner\n  status:${pad}open\n`;
    const started = Date.now();
    const parsed = parseOpenQuestionsMarkdown(markdown);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(parsed[0]?.id).toBe("Q1");
    expect(parsed[0]?.owner).toBe("planner");
  });
});

describe("planning gate", () => {
  it("lets a spec without an Open questions section leave the spec stage", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(join(ctx.path, "feature.md"), FILLED_FEATURE, "utf8");
    await skipStage(root, config, ctx.id, "clarify_intent", "clear");
    await skipStage(root, config, ctx.id, "brainstorm", "one approach");
    const check = await canLeaveStage(await buildContext(root, config, ctx.id), config);
    expect(check.ok).toBe(true);
    const advanced = await advanceStage(root, config, ctx.id);
    expect(advanced.to).toBe("design");
  });

  it("blocks planning and names the question and its owner", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(join(ctx.path, "feature.md"), `${FILLED_FEATURE}${OPEN_BLOCK}`, "utf8");
    const check = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(check.ok).toBe(false);
    const message = check.errors.join("\n");
    expect(message).toContain("Does export include archived rows?");
    expect(message).toContain("planner");
    await expect(advanceStage(root, config, ctx.id)).rejects.toThrow(/archived rows/);
  });

  it("requires a reason to defer, then shows the deferred question in status", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Open questions

- id: Q1
  question: Can the admin screen wait?
  owner: planner
  answer:
  status: deferred
`,
      "utf8",
    );
    const blocked = await canLeaveStage(await buildContext(root, config, ctx.id), config);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.join("\n")).toMatch(/needs a reason/);

    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Open questions

- id: Q1
  question: Can the admin screen wait?
  owner: planner
  answer:
  status: deferred
  reason: Admin screen is out of this change.
`,
      "utf8",
    );
    const allowed = await canLeaveStage(await buildContext(root, config, ctx.id), config);
    expect(allowed.ok).toBe(true);
    const status = await formatChangeStatus(await buildContext(root, config, ctx.id));
    expect(status).toContain("Q1 deferred");
    expect(status).toContain("Admin screen is out of this change.");
  });

  it("lists open questions from sdd check", async () => {
    const { ctx } = await featureProject();
    await writeFile(join(ctx.path, "feature.md"), `${FILLED_FEATURE}${OPEN_BLOCK}`, "utf8");
    const listed = await runOpenQuestionsCheck(ctx.path);
    expect(listed.exitCode).toBe(1);
    expect(listed.stdout).toContain("Q1 [open] owner=planner");
    expect(listed.stdout).toContain("Does export include archived rows?");
  });

  it("lands clarify answers on the spec list", async () => {
    const { ctx } = await featureProject();
    await writeFile(join(ctx.path, "feature.md"), FILLED_FEATURE, "utf8");
    await landClarifyAnswersInSpec(ctx.path, {
      queue: [],
      answers: [
        {
          id: "q1",
          question: "Which rows are in scope?",
          answer: "Only the filtered result set.",
          status: "confirmed",
        },
      ],
    });
    const body = await readFile(join(ctx.path, "feature.md"), "utf8");
    expect(body).toContain("## Open questions");
    expect(body).toContain("Which rows are in scope?");
    expect(body).toContain("status: answered");
    const loaded = await loadOpenQuestions(ctx.path);
    expect(loaded.parseError).toBeNull();
    expect(loaded.questions[0]?.status).toBe("answered");
  });

  it("fails check and planning when open-questions.yaml is not valid YAML", async () => {
    const { root, config, ctx } = await featureProject();
    await writeFile(join(ctx.path, "feature.md"), FILLED_FEATURE, "utf8");
    await writeFile(
      join(ctx.path, "open-questions.yaml"),
      '- id: Q2\n  question: "Archived?\n  owner: planner\n  status: open\n',
      "utf8",
    );
    const loaded = await loadOpenQuestions(ctx.path);
    expect(loaded.parseError).toMatch(/^open-questions\.yaml is not valid YAML:/);
    const listed = await runOpenQuestionsCheck(ctx.path);
    expect(listed.exitCode).toBe(1);
    expect(listed.stdout).toContain("open-questions.yaml is not valid YAML:");
    const gate = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(gate.ok).toBe(false);
    expect(gate.errors.join("\n")).toContain("open-questions.yaml is not valid YAML:");
    await expect(advanceStage(root, config, ctx.id)).rejects.toThrow(
      /open-questions\.yaml is not valid YAML/,
    );
  });

  it("blocks the plan workflow while a spec question is open", async () => {
    const { root, config, ctx } = await featureProject("plan");
    expect(ctx.workflow.stages.some((stage) => stage.id === "implement")).toBe(false);
    await writeFile(join(ctx.path, "feature.md"), `${FILLED_FEATURE}${OPEN_BLOCK}`, "utf8");
    const check = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(check.ok).toBe(false);
    expect(check.errors.join("\n")).toContain("Does export include archived rows?");
    expect(check.errors.join("\n")).toContain("planner");
    await expect(advanceStage(root, config, ctx.id)).rejects.toThrow(/archived rows/);

    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer: Archived rows stay out of this export.
  status: answered
`,
      "utf8",
    );
    const advanced = await advanceStage(root, config, ctx.id);
    expect(advanced.to).toBe("design");
  });

  it("still blocks planning when a sandbox is open, and sandbox verify still runs", async () => {
    const root = await gitRepo();
    const workflowPath = join(root, ".sdd", "workflows", "feature.yaml");
    const workflow = await readFile(workflowPath, "utf8");
    await writeFile(
      workflowPath,
      workflow.replace(
        "      commands: []",
        [
          "      commands:",
          "        - name: t",
          '          run: "true"',
          "          required: true",
        ].join("\n"),
      ),
      "utf8",
    );
    const config = await loadConfig(root);
    const ctx = await createChange({
      projectRoot: root,
      config,
      title: "Export report rows",
      workflowName: "feature",
    });
    expect((await openSandbox(root, ctx.id)).exitCode).toBe(0);
    await writeFile(join(ctx.path, "feature.md"), `${FILLED_FEATURE}${OPEN_BLOCK}`, "utf8");
    const blocked = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.join("\n")).toContain("Does export include archived rows?");
    expect(blocked.errors.join("\n")).toContain("planner");

    await writeFile(
      join(ctx.path, "feature.md"),
      `${FILLED_FEATURE}
## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer: Archived rows stay out of this export.
  status: answered
`,
      "utf8",
    );
    await skipStage(root, config, ctx.id, "clarify_intent", "clear");
    await skipStage(root, config, ctx.id, "brainstorm", "one approach");
    expect((await advanceStage(root, config, ctx.id)).to).toBe("design");

    await writeFile(
      join(ctx.path, "design.md"),
      "# Design\n\nExport the filtered rows as CSV from the report query. The download includes only the current filter and writes one file per request.\n",
      "utf8",
    );
    await skipStage(root, config, ctx.id, "clarify_design", "design is clear");
    expect((await advanceStage(root, config, ctx.id)).to).toBe("tasks");
    await writeFile(
      join(ctx.path, "tasks.md"),
      "# Tasks\n\nBreak the export into small steps.\n\n- [x] Read the filtered report rows\n- [x] Write those rows as CSV\n",
      "utf8",
    );
    await skipStage(root, config, ctx.id, "clarify_tasks", "tasks are clear");
    expect((await advanceStage(root, config, ctx.id)).to).toBe("implement");
    expect((await advanceStage(root, config, ctx.id)).to).toBe("local_verify");
    const beforeVerify = await canLeaveStage(
      await buildContext(root, config, ctx.id),
      config,
      root,
    );
    expect(beforeVerify.errors.join("\n")).toMatch(/sandbox log/);
    const verified = await runLocalVerify(root, config, ctx.id);
    expect(verified.stageId).toBe("local_verify");
    expect(verified.ok, verified.reason).toBe(true);
    const afterVerify = await canLeaveStage(await buildContext(root, config, ctx.id), config, root);
    expect(afterVerify.errors.join("\n")).not.toMatch(/sandbox log/);
    expect((await closeSandbox(root, ctx.id, { force: true })).exitCode).toBe(0);
  });
});
