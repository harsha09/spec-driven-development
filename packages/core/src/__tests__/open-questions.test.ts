import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceStage,
  buildContext,
  canLeaveStage,
  createChange,
  formatChangeStatus,
  initProject,
  landClarifyAnswersInSpec,
  loadConfig,
  loadOpenQuestions,
  parseOpenQuestionsMarkdown,
  parseOpenQuestionsYaml,
  runOpenQuestionsCheck,
  skipStage,
} from "../index.js";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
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

async function featureProject() {
  const root = await mkdtemp(join(tmpdir(), "sdd-oq-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  const config = await loadConfig(root);
  const ctx = await createChange({
    projectRoot: root,
    config,
    title: "Export report rows",
    workflowName: "feature",
  });
  return { root, config, ctx };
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
    expect(loaded[0]?.status).toBe("answered");
  });
});
