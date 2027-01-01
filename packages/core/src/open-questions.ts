import { join } from "pathe";
import { parse as parseYaml } from "yaml";
import { h2Title } from "./artifacts.js";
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

const FIELD_KEYS = new Set([
  "id",
  "question",
  "owner",
  "answer",
  "status",
  "reason",
  "decision",
  "decision-ref",
]);

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/** Placeholder lines in the Open questions block. Linear scan, no regex. */
function isEmptySection(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return true;
  if (trimmed === "-" || trimmed === "—" || trimmed === "–") return true;
  if (trimmed === "none" || trimmed === "none.") return true;
  if (trimmed === "no blocking questions remain" || trimmed === "no blocking questions remain.") {
    return true;
  }
  let i = 0;
  while (i < trimmed.length && isAsciiDigit(trimmed[i] ?? "")) i += 1;
  if (i === 0) return false;
  if (i === trimmed.length) return true;
  return i === trimmed.length - 1 && trimmed[i] === ".";
}

function parseFieldLine(line: string): { key: string; value: string } | null {
  const trimmed = line.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const key = trimmed.slice(0, colon).trim().toLowerCase();
  if (!FIELD_KEYS.has(key)) return null;
  return { key, value: trimmed.slice(colon + 1).trim() };
}

function bulletRest(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length < 2) return null;
  const mark = trimmed[0];
  if (mark !== "-" && mark !== "*" && mark !== "+") return null;
  const next = trimmed[1];
  if (next !== " " && next !== "\t") return null;
  return trimmed.slice(2).trim();
}

function isOpenQuestionsHeading(line: string): boolean {
  const title = h2Title(line);
  return title !== null && title.toLowerCase() === "open questions";
}

function isH2Line(line: string): boolean {
  return h2Title(line) !== null;
}

/** First fenced yaml/yml block. Linear scan, no regex. */
function extractYamlFence(text: string): string | null {
  const start = text.indexOf("```");
  if (start < 0) return null;
  let i = start + 3;
  const tag = text.slice(i, i + 4).toLowerCase();
  if (tag.startsWith("yaml")) i += 4;
  else if (tag.startsWith("yml")) i += 3;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  if (text[i] === "\r") i += 1;
  if (text[i] === "\n") i += 1;
  const end = text.indexOf("```", i);
  if (end < 0) return null;
  return text.slice(i, end);
}

function trimTrailingSpace(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") break;
    end -= 1;
  }
  return text.slice(0, end);
}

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
  if (!question || isEmptySection(question)) return null;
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
    const title = h2Title(lines[i] ?? "");
    if (title && title.toLowerCase() === heading) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return null;
  const body: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (isH2Line(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

/** Parse the `## Open questions` block. Missing section → empty list. */
export function parseOpenQuestionsMarkdown(markdown: string): OpenQuestion[] {
  const body = sectionBody(markdown, "open questions");
  if (body == null) return [];
  const trimmed = body.trim();
  if (!trimmed || isEmptySection(trimmed)) return [];

  const fence = extractYamlFence(trimmed);
  if (fence != null) {
    return parseOpenQuestionsYaml(fence);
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
    if (!trimmedLine || isEmptySection(trimmedLine)) continue;
    const rest = bulletRest(trimmedLine);
    if (rest != null) {
      flush();
      current = blankQuestion();
      const field = parseFieldLine(rest);
      if (field) applyField(current, field.key, field.value);
      else current.question = rest;
      continue;
    }
    const field = parseFieldLine(trimmedLine);
    if (field && current) {
      applyField(current, field.key, field.value);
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

function yamlParseDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const first = message.split(/\r?\n/, 1)[0]?.trim();
  return first || "parse failed";
}

function questionsFromParsedYaml(parsed: unknown): OpenQuestion[] {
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

export function parseOpenQuestionsYaml(text: string): OpenQuestion[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return [];
  }
  return questionsFromParsedYaml(parsed);
}

function parseOpenQuestionsYamlStrict(
  text: string,
): { questions: OpenQuestion[]; error: null } | { questions: []; error: string } {
  try {
    return { questions: questionsFromParsedYaml(parseYaml(text)), error: null };
  } catch (err) {
    return {
      questions: [],
      error: `open-questions.yaml is not valid YAML: ${yamlParseDetail(err)}`,
    };
  }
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
  const hasHeading = markdown.split(/\r?\n/).some((line) => isOpenQuestionsHeading(line));
  if (!hasHeading) {
    const trimmed = trimTrailingSpace(markdown);
    return `${trimmed}\n\n${block}`;
  }
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isOpenQuestionsHeading(line)) {
      out.push(
        "## Open questions",
        "",
        ...trimTrailingSpace(renderOpenQuestionsMarkdown(merged)).split("\n"),
      );
      i += 1;
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (isH2Line(next)) break;
        i += 1;
      }
      continue;
    }
    out.push(line);
    i += 1;
  }
  return `${trimTrailingSpace(out.join("\n"))}\n`;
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

export interface LoadedOpenQuestions {
  questions: OpenQuestion[];
  parseError: string | null;
}

export async function loadOpenQuestions(changeDir: string): Promise<LoadedOpenQuestions> {
  let fromSpec: OpenQuestion[] = [];
  const spec = await findSpecPath(changeDir);
  if (spec) fromSpec = parseOpenQuestionsMarkdown(await readText(spec));
  const yamlPath = join(changeDir, OPEN_QUESTIONS_FILE);
  if (!(await pathExists(yamlPath))) return { questions: fromSpec, parseError: null };
  const parsed = parseOpenQuestionsYamlStrict(await readText(yamlPath));
  if (parsed.error) {
    return { questions: fromSpec, parseError: parsed.error };
  }
  // Hand edits in the spec win over the yaml copy of the same id.
  return { questions: mergeQuestions(parsed.questions, fromSpec), parseError: null };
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
  const loaded = await loadOpenQuestions(ctx.path);
  if (loaded.parseError) return [loaded.parseError];
  return blockingQuestionErrors(loaded.questions);
}

export async function formatOpenQuestionStatusLines(changeDir: string): Promise<string[]> {
  const loaded = await loadOpenQuestions(changeDir);
  if (loaded.parseError) return ["", loaded.parseError];
  const questions = loaded.questions;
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
  const loaded = await loadOpenQuestions(changeDir);
  if (loaded.parseError) return fail(loaded.parseError);
  const questions = loaded.questions;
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
  const loaded = await loadOpenQuestions(changeDir);
  if (loaded.parseError) return;
  const merged = loaded.questions;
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
