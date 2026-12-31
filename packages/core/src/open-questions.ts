import { join } from "pathe";
import { parse as parseYaml } from "yaml";
import type { ChangeContext } from "./change-context.js";
import { pathExists, readText, writeText, writeYaml } from "./fs.js";
import type { RoleCommandResult } from "./role/types.js";
import { getStage, nextStageId } from "./workflow.js";

/** Hand-editable file in the change pack. Optional when the spec already has the block. */
export const OPEN_QUESTIONS_FILE = "open-questions.yaml";

export const OPEN_QUESTION_STATUSES = ["open", "answered", "needs-owner-call", "deferred"] as const;

export type OpenQuestionStatus = (typeof OPEN_QUESTION_STATUSES)[number];

export interface OpenQuestion {
  id: string;
  question: string;
  owner: string;
  answer: string;
  status: OpenQuestionStatus;
  reason: string;
  decision: string;
}

const SPEC_FILES = [
  "feature.md",
  "intent.md",
  "requirements.md",
  "vision.md",
  "stories.md",
  "story.md",
] as const;

const SPEC_STAGE_IDS = new Set(["intent", "feature", "vision", "requirements", "stories", "story"]);

const PLAN_STAGE_IDS = new Set([
  "design",
  "hld",
  "hl_arb",
  "lld",
  "architecture",
  "plan",
  "hl-design",
]);

const SPEC_ARTIFACTS = new Set<string>(SPEC_FILES);
const PLAN_ARTIFACTS = new Set([
  "design.md",
  "hl-design.md",
  "hld.md",
  "lld.md",
  "architecture.md",
  "plan.md",
  "greenfield-architecture.md",
]);

const EMPTY_SECTION = /^(?:no blocking questions remain\.?|none\.?|-|—|–|\d+\.?)$/i;
const FIELD_LINE = /^(id|question|owner|answer|status|reason|decision|decision-ref)\s*:\s*(.*)$/i;

function ok(stdout = ""): RoleCommandResult {
  return { exitCode: 0, stdout };
}

function fail(stdout: string): RoleCommandResult {
  return { exitCode: 1, stdout };
}

function isStatus(value: string): value is OpenQuestionStatus {
  return (OPEN_QUESTION_STATUSES as readonly string[]).includes(value);
}

function blankQuestion(): OpenQuestion {
  return {
    id: "",
    question: "",
    owner: "",
    answer: "",
    status: "open",
    reason: "",
    decision: "",
  };
}

function finishQuestion(raw: OpenQuestion, index: number): OpenQuestion | null {
  const question = raw.question.trim();
  if (!question || EMPTY_SECTION.test(question)) return null;
  const id = raw.id.trim() || `Q${index + 1}`;
  let status = raw.status;
  if (!raw.status || !isStatus(raw.status)) {
    status = raw.answer.trim() ? "answered" : "open";
  }
  return {
    id,
    question,
    owner: raw.owner.trim(),
    answer: raw.answer.trim(),
    status,
    reason: raw.reason.trim(),
    decision: raw.decision.trim(),
  };
}

function applyField(target: OpenQuestion, key: string, value: string): void {
  const field = key.toLowerCase();
  if (field === "id") target.id = value;
  else if (field === "question") target.question = value;
  else if (field === "owner") target.owner = value;
  else if (field === "answer") target.answer = value;
  else if (field === "status") {
    const status = value.trim().toLowerCase();
    target.status = isStatus(status) ? status : "open";
  } else if (field === "reason") target.reason = value;
  else if (field === "decision" || field === "decision-ref") target.decision = value;
}

function sectionBody(markdown: string, heading: string): string | null {
  const lines = markdown.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const title = lines[i]?.trim() ?? "";
    if (
      /^##\s+/.test(title) &&
      title
        .replace(/^##\s+/, "")
        .trim()
        .toLowerCase() === heading
    ) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return null;
  const body: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^##\s+/.test(line.trim()) && !line.trim().startsWith("###")) break;
    body.push(line);
  }
  return body.join("\n");
}

/** Parse the `## Open questions` block. Missing section → empty list. */
export function parseOpenQuestionsMarkdown(markdown: string): OpenQuestion[] {
  const body = sectionBody(markdown, "open questions");
  if (body == null) return [];
  const trimmed = body.trim();
  if (!trimmed || EMPTY_SECTION.test(trimmed)) return [];

  const fence = trimmed.match(/```(?:ya?ml)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    return parseOpenQuestionsYaml(fence[1]);
  }

  const questions: OpenQuestion[] = [];
  let current: OpenQuestion | null = null;
  const flush = () => {
    if (!current) return;
    const done = finishQuestion(current, questions.length);
    if (done) questions.push(done);
    current = null;
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, "  ");
    const trimmedLine = line.trim();
    if (!trimmedLine || EMPTY_SECTION.test(trimmedLine)) continue;
    const bullet = trimmedLine.match(/^[-*+]\s+(.*)$/);
    if (bullet) {
      flush();
      current = blankQuestion();
      const rest = bullet[1] ?? "";
      const field = rest.match(FIELD_LINE);
      if (field) applyField(current, field[1] ?? "", field[2] ?? "");
      else current.question = rest;
      continue;
    }
    const field = trimmedLine.match(FIELD_LINE);
    if (field && current) {
      applyField(current, field[1] ?? "", field[2] ?? "");
    }
  }
  flush();
  return questions;
}

function rowFromUnknown(item: unknown, index: number): OpenQuestion | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const row = item as Record<string, unknown>;
  const raw = blankQuestion();
  raw.id = typeof row.id === "string" ? row.id : "";
  raw.question = typeof row.question === "string" ? row.question : "";
  raw.owner = typeof row.owner === "string" ? row.owner : "";
  raw.answer = typeof row.answer === "string" ? row.answer : "";
  raw.reason = typeof row.reason === "string" ? row.reason : "";
  const decision =
    typeof row.decision === "string"
      ? row.decision
      : typeof row["decision-ref"] === "string"
        ? row["decision-ref"]
        : "";
  raw.decision = decision;
  if (typeof row.status === "string" && isStatus(row.status.trim().toLowerCase())) {
    raw.status = row.status.trim().toLowerCase() as OpenQuestionStatus;
  } else if (raw.answer.trim()) {
    raw.status = "answered";
  }
  return finishQuestion(raw, index);
}

export function parseOpenQuestionsYaml(text: string): OpenQuestion[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { questions?: unknown }).questions)
      ? ((parsed as { questions: unknown[] }).questions ?? [])
      : [];
  const questions: OpenQuestion[] = [];
  for (const item of list) {
    const row = rowFromUnknown(item, questions.length);
    if (row) questions.push(row);
  }
  return questions;
}

export function renderOpenQuestionsMarkdown(questions: OpenQuestion[]): string {
  if (!questions.length) return "No blocking questions remain.\n";
  const lines: string[] = [];
  for (const item of questions) {
    lines.push(`- id: ${item.id}`);
    lines.push(`  question: ${item.question}`);
    lines.push(`  owner: ${item.owner}`);
    lines.push(`  answer: ${item.answer}`);
    lines.push(`  status: ${item.status}`);
    if (item.reason) lines.push(`  reason: ${item.reason}`);
    if (item.decision) lines.push(`  decision: ${item.decision}`);
    lines.push("");
  }
  return lines.join("\n");
}

export function upsertOpenQuestionsMarkdown(markdown: string, incoming: OpenQuestion[]): string {
  const existing = parseOpenQuestionsMarkdown(markdown);
  const byId = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    const prior = byId.get(item.id);
    if (prior?.status === "deferred" && prior.reason) {
      byId.set(item.id, prior);
      continue;
    }
    byId.set(item.id, { ...prior, ...item, reason: item.reason || prior?.reason || "" });
  }
  const merged = [...byId.values()];
  const block = `## Open questions\n\n${renderOpenQuestionsMarkdown(merged)}`;
  const heading = /^##\s+open questions\s*$/im;
  if (!heading.test(markdown)) {
    const trimmed = markdown.replace(/\s*$/, "");
    return `${trimmed}\n\n${block}`;
  }
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (/^##\s+open questions\s*$/i.test(line.trim())) {
      out.push(
        "## Open questions",
        "",
        ...renderOpenQuestionsMarkdown(merged).replace(/\n$/, "").split("\n"),
      );
      i += 1;
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (/^##\s+/.test(next.trim()) && !next.trim().startsWith("###")) break;
        i += 1;
      }
      continue;
    }
    out.push(line);
    i += 1;
  }
  return `${out.join("\n").replace(/\s*$/, "")}\n`;
}

export async function findSpecPath(changeDir: string): Promise<string | null> {
  for (const name of SPEC_FILES) {
    const path = join(changeDir, name);
    if (await pathExists(path)) return path;
  }
  return null;
}

function mergeQuestions(primary: OpenQuestion[], overlay: OpenQuestion[]): OpenQuestion[] {
  const byId = new Map(primary.map((item) => [item.id, item]));
  for (const item of overlay) byId.set(item.id, item);
  return [...byId.values()];
}

export async function loadOpenQuestions(changeDir: string): Promise<OpenQuestion[]> {
  let fromSpec: OpenQuestion[] = [];
  const spec = await findSpecPath(changeDir);
  if (spec) fromSpec = parseOpenQuestionsMarkdown(await readText(spec));
  const yamlPath = join(changeDir, OPEN_QUESTIONS_FILE);
  if (!(await pathExists(yamlPath))) return fromSpec;
  try {
    const fromYaml = parseOpenQuestionsYaml(await readText(yamlPath));
    // Hand edits in the spec win over the yaml copy of the same id.
    return mergeQuestions(fromYaml, fromSpec);
  } catch {
    return fromSpec;
  }
}

export function isBlockingQuestion(item: OpenQuestion): boolean {
  if (item.status === "answered") return false;
  if (item.status === "deferred") return !item.reason.trim();
  return item.status === "open" || item.status === "needs-owner-call";
}

export function blockingQuestionErrors(questions: OpenQuestion[]): string[] {
  const errors: string[] = [];
  for (const item of questions) {
    if (item.status === "deferred" && !item.reason.trim()) {
      errors.push(
        `Deferred question ${item.id} needs a reason: ${item.question} (owner: ${item.owner || "unset"})`,
      );
      continue;
    }
    if (!isBlockingQuestion(item)) continue;
    const owner = item.owner || "unset";
    errors.push(`Open question ${item.id} is ${item.status}: ${item.question} (owner: ${owner})`);
  }
  if (errors.length) {
    errors.unshift("Cannot start planning while questions are still open.");
  }
  return errors;
}

function stageLooksLike(
  stage: { id: string; artifacts: { path: string }[] } | undefined,
  ids: Set<string>,
  files: Set<string>,
): boolean {
  if (!stage) return false;
  if (ids.has(stage.id)) return true;
  return stage.artifacts.some((artifact) => files.has(artifact.path));
}

export function isSpecStage(
  stage: { id: string; artifacts: { path: string }[] } | undefined,
): boolean {
  return stageLooksLike(stage, SPEC_STAGE_IDS, SPEC_ARTIFACTS);
}

export function isPlanStage(
  stage: { id: string; artifacts: { path: string }[] } | undefined,
): boolean {
  return stageLooksLike(stage, PLAN_STAGE_IDS, PLAN_ARTIFACTS);
}

function workflowHasPlanStage(ctx: ChangeContext): boolean {
  return ctx.workflow.stages.some((stage) => isPlanStage(stage));
}

function isBetweenSpecAndPlan(ctx: ChangeContext): boolean {
  const stages = ctx.workflow.stages;
  const currentIdx = stages.findIndex((stage) => stage.id === ctx.meta.stage);
  if (currentIdx < 0) return false;
  const specIdx = stages.findIndex((stage) => isSpecStage(stage));
  const planIdx = stages.findIndex((stage) => isPlanStage(stage));
  if (specIdx < 0) return false;
  if (planIdx < 0) return currentIdx === specIdx;
  return currentIdx >= specIdx && currentIdx < planIdx;
}

/**
 * Shared planning entry gate. Specs with no Open questions block stay allowed.
 * Used when leaving the spec, while sitting between spec and plan, and when the
 * next stage is the plan.
 */
export async function planningEntryErrors(ctx: ChangeContext): Promise<string[]> {
  const stage = getStage(ctx.workflow, ctx.meta, ctx.meta.stage);
  const nextId = nextStageId(ctx.workflow, ctx.meta);
  const next = nextId ? getStage(ctx.workflow, ctx.meta, nextId) : undefined;
  const atEntry =
    isSpecStage(stage) ||
    isPlanStage(next) ||
    isBetweenSpecAndPlan(ctx) ||
    (!workflowHasPlanStage(ctx) && isSpecStage(stage));
  if (!atEntry) return [];
  return blockingQuestionErrors(await loadOpenQuestions(ctx.path));
}

export async function formatOpenQuestionStatusLines(changeDir: string): Promise<string[]> {
  const questions = await loadOpenQuestions(changeDir);
  if (!questions.length) return [];
  const lines = ["", "Open questions:"];
  for (const item of questions) {
    const owner = item.owner || "unset";
    if (item.status === "deferred") {
      const reason = item.reason || "(reason missing)";
      lines.push(`  - ${item.id} deferred (owner: ${owner}): ${item.question} — ${reason}`);
    } else if (item.status === "answered") {
      const decision = item.decision ? ` decision-ref: ${item.decision}` : "";
      lines.push(`  - ${item.id} answered (owner: ${owner}): ${item.question}${decision}`);
    } else {
      lines.push(`  - ${item.id} ${item.status} (owner: ${owner}): ${item.question}`);
    }
  }
  return lines;
}

export async function runOpenQuestionsCheck(
  changeDir: string | undefined,
): Promise<RoleCommandResult> {
  if (!changeDir) return ok("Open questions: no active change.");
  const questions = await loadOpenQuestions(changeDir);
  if (!questions.length) return ok("Open questions: none listed.");
  const lines = ["Open questions:"];
  for (const item of questions) {
    const owner = item.owner || "unset";
    const reason = item.status === "deferred" ? ` reason: ${item.reason || "(missing)"}` : "";
    const decision = item.decision ? ` decision-ref: ${item.decision}` : "";
    lines.push(
      `  ${item.id} [${item.status}] owner=${owner}${reason}${decision} — ${item.question}`,
    );
  }
  const errors = blockingQuestionErrors(questions);
  if (errors.length) {
    lines.push(...errors);
    return fail(lines.join("\n"));
  }
  return ok(lines.join("\n"));
}

export interface ClarifyLandingState {
  queue: { id: string; question: string }[];
  answers: { id: string; question: string; answer: string; status: "confirmed" | "proposed" }[];
}

function clarifyToQuestions(state: ClarifyLandingState): OpenQuestion[] {
  const out: OpenQuestion[] = [];
  for (const item of state.queue) {
    out.push({
      id: item.id,
      question: item.question,
      owner: "person",
      answer: "",
      status: "open",
      reason: "",
      decision: "",
    });
  }
  for (const item of state.answers) {
    out.push({
      id: item.id,
      question: item.question,
      owner: "person",
      answer: item.answer,
      status: item.status === "confirmed" ? "answered" : "needs-owner-call",
      reason: "",
      decision: "",
    });
  }
  return out;
}

/** Copy clarify answers into the spec so there is one list. */
export async function landClarifyAnswersInSpec(
  changeDir: string,
  state: ClarifyLandingState,
): Promise<void> {
  const incoming = clarifyToQuestions(state);
  if (!incoming.length) return;
  const spec = await findSpecPath(changeDir);
  if (spec) {
    const current = await readText(spec);
    const next = upsertOpenQuestionsMarkdown(current, incoming);
    if (next !== current) await writeText(spec, next.endsWith("\n") ? next : `${next}\n`);
  }
  const merged = await loadOpenQuestions(changeDir);
  await writeYaml(join(changeDir, OPEN_QUESTIONS_FILE), {
    questions: merged.map((item) => ({
      id: item.id,
      question: item.question,
      owner: item.owner,
      answer: item.answer,
      status: item.status,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.decision ? { decision: item.decision } : {}),
    })),
  });
}

/** Put the yaml list back on the spec after a draft rewrite. */
export async function syncOpenQuestionsOntoSpec(changeDir: string): Promise<void> {
  const yamlPath = join(changeDir, OPEN_QUESTIONS_FILE);
  if (!(await pathExists(yamlPath))) return;
  const spec = await findSpecPath(changeDir);
  if (!spec) return;
  const questions = parseOpenQuestionsYaml(await readText(yamlPath));
  if (!questions.length) return;
  const current = await readText(spec);
  const next = upsertOpenQuestionsMarkdown(current, questions);
  if (next !== current) await writeText(spec, next.endsWith("\n") ? next : `${next}\n`);
}
