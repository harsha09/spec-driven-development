import { join } from "pathe";
import { h2Title } from "./artifacts.js";
import type { ChangeContext } from "./change-context.js";
import { pathExists, readText } from "./fs.js";
import { findSpecPath, loadOpenQuestions } from "./open-questions.js";
import { parseMarkdownTables } from "./personas.js";
import type { RoleCommandResult } from "./role/types.js";
import type { Stage } from "./schemas.js";

export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;

export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export interface SpecRequirement {
  id: string;
  text: string;
  /** Spec file this row came from. Empty when the markdown was parsed alone. */
  file: string;
  /** Unset when the spec omits `confidence`. */
  confidence: ConfidenceLevel | null;
  invalidConfidence: string;
  reason: string;
  question: string;
  decision: string;
  followUp: string;
}

export interface ConfidenceCounts {
  high: number;
  medium: number;
  low: number;
  unset: number;
}

const SPEC_FILES = [
  "feature.md",
  "intent.md",
  "requirements.md",
  "vision.md",
  "stories.md",
  "story.md",
] as const;

const PLAN_TASK_FILES = [
  "design.md",
  "plan.md",
  "tasks.md",
  "hl-design.md",
  "hld.md",
  "lld.md",
  "architecture.md",
  "greenfield-architecture.md",
  "features.md",
] as const;

const REQUIREMENT_SECTIONS = new Set([
  "requirements",
  "must have",
  "should have",
  "nice to have",
  "nice to have (later)",
]);

const FIELD_KEYS = new Set([
  "id",
  "text",
  "requirement",
  "confidence",
  "reason",
  "question",
  "open-question",
  "decision",
  "decision-ref",
  "follow-up",
  "followup",
  "follow_up",
]);

function ok(stdout = ""): RoleCommandResult {
  return { exitCode: 0, stdout };
}

function fail(stdout: string): RoleCommandResult {
  return { exitCode: 1, stdout };
}

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isConfidenceLevel(value: string): value is ConfidenceLevel {
  return value === "high" || value === "medium" || value === "low";
}

function isEmptySection(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return true;
  if (trimmed === "-" || trimmed === "—" || trimmed === "–") return true;
  if (trimmed === "none" || trimmed === "none.") return true;
  let i = 0;
  while (i < trimmed.length && isAsciiDigit(trimmed[i] ?? "")) i += 1;
  if (i === 0) return false;
  if (i === trimmed.length) return true;
  return i === trimmed.length - 1 && trimmed[i] === ".";
}

function isPlaceholderText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (isEmptySection(trimmed)) return true;
  if (/^R-?\d+$/i.test(trimmed)) return true;
  return false;
}

function leadingIndent(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 2;
    else break;
  }
  return n;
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

/** Markdown table rows start or end with `|`. A field value may still contain a pipe. */
function isMarkdownTableLine(trimmed: string): boolean {
  if (!trimmed.includes("|")) return false;
  return trimmed.startsWith("|") || trimmed.endsWith("|");
}

function parseFieldLine(line: string): { key: string; value: string } | null {
  const trimmed = line.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const key = trimmed.slice(0, colon).trim().toLowerCase();
  if (!FIELD_KEYS.has(key)) return null;
  return { key, value: trimmed.slice(colon + 1).trim() };
}

function blankRequirement(): SpecRequirement {
  return {
    id: "",
    text: "",
    file: "",
    confidence: null,
    invalidConfidence: "",
    reason: "",
    question: "",
    decision: "",
    followUp: "",
  };
}

/**
 * `R1`, `R-1`, and `r-1` share one key. Leading zeros stay, so `R-001` is not `R1`.
 * `AC1` and `AC-1` follow the same rule when those ids appear.
 */
export function canonicalRequirementId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return "";
  const upper = trimmed.toUpperCase();
  let prefix = "";
  let i = 0;
  if (upper.startsWith("AC")) {
    prefix = "ac";
    i = 2;
  } else if (upper.startsWith("R")) {
    prefix = "r";
    i = 1;
  } else {
    return trimmed.toLowerCase();
  }
  if (upper[i] === "-") i += 1;
  if (i >= upper.length) return trimmed.toLowerCase();
  for (let j = i; j < upper.length; j++) {
    if (!isAsciiDigit(upper[j] ?? "")) return trimmed.toLowerCase();
  }
  return `${prefix}${upper.slice(i).toLowerCase()}`;
}

function requirementIdKey(id: string): string {
  return canonicalRequirementId(id);
}

function applyConfidence(item: SpecRequirement, raw: string): void {
  const value = raw.trim().toLowerCase();
  if (!value) {
    item.confidence = null;
    item.invalidConfidence = "";
    return;
  }
  if (isConfidenceLevel(value)) {
    item.confidence = value;
    item.invalidConfidence = "";
    return;
  }
  item.confidence = null;
  item.invalidConfidence = raw.trim();
}

function applyField(item: SpecRequirement, key: string, value: string): void {
  if (key === "id") item.id = value;
  else if (key === "text" || key === "requirement") item.text = value;
  else if (key === "confidence") applyConfidence(item, value);
  else if (key === "reason") item.reason = value;
  else if (key === "question" || key === "open-question") item.question = value;
  else if (key === "decision" || key === "decision-ref") item.decision = value;
  else if (key === "follow-up" || key === "followup" || key === "follow_up") item.followUp = value;
}

function finishRequirement(item: SpecRequirement): SpecRequirement | null {
  const text = item.text.trim();
  const id = item.id.trim();
  if (!id && isPlaceholderText(text) && !item.confidence && !item.invalidConfidence) return null;
  if (id && isPlaceholderText(text) && !item.confidence && !item.invalidConfidence) return null;
  return {
    ...item,
    id,
    text,
  };
}

function isDelimiterBefore(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "," || ch === "(" || ch === ";" || ch === "[";
}

function stripTrailingCloser(value: string): string {
  let rest = value.trim();
  while (
    rest.endsWith(")") ||
    rest.endsWith("]") ||
    rest.endsWith(".") ||
    rest.endsWith(",") ||
    rest.endsWith(";")
  ) {
    rest = rest.slice(0, -1).trim();
  }
  return rest;
}

/**
 * Treat a trailing `confidence: high|medium|low` as metadata.
 * Prose such as `confidence: a score between zero and one` stays in the text.
 */
function takeInlineConfidence(text: string): { text: string; confidence: string } {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const marker = "confidence:";
  const at = lower.lastIndexOf(marker);
  if (at < 0) return { text: trimmed, confidence: "" };
  if (at > 0 && !isDelimiterBefore(trimmed[at - 1] ?? "")) {
    return { text: trimmed, confidence: "" };
  }
  const level = stripTrailingCloser(trimmed.slice(at + marker.length)).toLowerCase();
  if (!isConfidenceLevel(level)) return { text: trimmed, confidence: "" };
  let before = trimmed.slice(0, at).trim();
  if (
    before.endsWith(",") ||
    before.endsWith("(") ||
    before.endsWith(";") ||
    before.endsWith("[")
  ) {
    before = before.slice(0, -1).trim();
  }
  return { text: before, confidence: level };
}

function nextGeneratedId(used: Set<string>): string {
  let n = 1;
  while (used.has(`r${n}`)) n += 1;
  return `R${n}`;
}

/** Reserve every explicit id, then give generated ids the next free R-number. */
function assignGeneratedIds(items: SpecRequirement[]): SpecRequirement[] {
  const used = new Set<string>();
  for (const item of items) {
    const id = item.id.trim();
    if (id) used.add(requirementIdKey(id));
  }
  return items.map((item) => {
    const explicit = item.id.trim();
    if (explicit) return { ...item, id: explicit };
    const id = nextGeneratedId(used);
    used.add(requirementIdKey(id));
    return { ...item, id };
  });
}

export function duplicateRequirementIds(items: SpecRequirement[]): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const item of items) {
    const id = item.id.trim();
    if (!id) continue;
    const key = requirementIdKey(id);
    if (seen.has(key)) {
      if (!duplicates.some((entry) => requirementIdKey(entry) === key)) duplicates.push(id);
    } else {
      seen.add(key);
    }
  }
  return duplicates;
}

function isCanonicalRequirementKey(key: string): boolean {
  if (key.length < 2 || key[0] !== "r") return false;
  for (let i = 1; i < key.length; i++) {
    if (!isAsciiDigit(key[i] ?? "")) return false;
  }
  return true;
}

function isCanonicalAcceptanceKey(key: string): boolean {
  if (!key.startsWith("ac") || key.length < 3) return false;
  for (let i = 2; i < key.length; i++) {
    if (!isAsciiDigit(key[i] ?? "")) return false;
  }
  return true;
}

function looksLikeRequirementId(token: string): boolean {
  return isCanonicalRequirementKey(canonicalRequirementId(token));
}

function splitIdAndText(rest: string): { id: string; text: string } {
  const trimmed = rest.trim();
  if (!trimmed) return { id: "", text: "" };
  const field = parseFieldLine(trimmed);
  if (field) return { id: "", text: trimmed };

  let end = 0;
  while (
    end < trimmed.length &&
    trimmed[end] !== " " &&
    trimmed[end] !== "\t" &&
    trimmed[end] !== ":"
  ) {
    end += 1;
  }
  const token = trimmed.slice(0, end).replace(/^\*+|\*+$/g, "");
  if (!looksLikeRequirementId(token)) return { id: "", text: trimmed };
  let text = trimmed.slice(end).trim();
  if (text.startsWith(":")) text = text.slice(1).trim();
  return { id: token, text };
}

function headerKey(header: string): string {
  return header.trim().toLowerCase().replace(/[_/]+/g, " ").replace(/\s+/g, " ");
}

function tableColumnIndex(headers: string[], names: string[]): number {
  const keys = headers.map(headerKey);
  for (const name of names) {
    const at = keys.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

function parseRequirementTables(markdown: string): SpecRequirement[] {
  const out: SpecRequirement[] = [];
  for (const table of parseMarkdownTables(markdown)) {
    const idAt = tableColumnIndex(table.headers, ["id", "requirement id"]);
    const textAt = tableColumnIndex(table.headers, ["requirement", "requirements", "text"]);
    if (idAt < 0 || textAt < 0) continue;
    const confidenceAt = tableColumnIndex(table.headers, ["confidence"]);
    const reasonAt = tableColumnIndex(table.headers, ["reason"]);
    const questionAt = tableColumnIndex(table.headers, ["question", "open question"]);
    const decisionAt = tableColumnIndex(table.headers, [
      "decision",
      "decision ref",
      "decision-ref",
    ]);
    const followAt = tableColumnIndex(table.headers, ["follow-up", "follow up", "followup"]);
    for (const row of table.rows) {
      const item = blankRequirement();
      item.id = (row[idAt] ?? "").trim();
      item.text = (row[textAt] ?? "").trim();
      if (confidenceAt >= 0) applyConfidence(item, row[confidenceAt] ?? "");
      if (reasonAt >= 0) item.reason = (row[reasonAt] ?? "").trim();
      if (questionAt >= 0) item.question = (row[questionAt] ?? "").trim();
      if (decisionAt >= 0) item.decision = (row[decisionAt] ?? "").trim();
      if (followAt >= 0) item.followUp = (row[followAt] ?? "").trim();
      const done = finishRequirement(item);
      if (done) out.push(done);
    }
  }
  return out;
}

function sectionBodies(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const bodies: string[] = [];
  let current: string[] | null = null;
  const flush = () => {
    if (current) bodies.push(current.join("\n"));
    current = null;
  };
  for (const line of lines) {
    const title = h2Title(line);
    if (title) {
      flush();
      if (REQUIREMENT_SECTIONS.has(title.toLowerCase())) current = [];
      continue;
    }
    if (current) current.push(line);
  }
  flush();
  return bodies;
}

function applyBullet(current: SpecRequirement, rest: string): void {
  const field = parseFieldLine(rest);
  if (field) {
    applyField(current, field.key, field.value);
    return;
  }
  const split = splitIdAndText(rest);
  if (split.id) current.id = split.id;
  const inline = takeInlineConfidence(split.text);
  if (!current.text) current.text = inline.text;
  else if (inline.text) current.text = `${current.text} ${inline.text}`.trim();
  if (inline.confidence) applyConfidence(current, inline.confidence);
}

function parseRequirementList(body: string): SpecRequirement[] {
  const trimmed = body.trim();
  if (!trimmed || isEmptySection(trimmed)) return [];
  const items: SpecRequirement[] = [];
  let current: SpecRequirement | null = null;
  let currentIndent = 0;
  const flush = () => {
    if (!current) return;
    const done = finishRequirement(current);
    if (done) items.push(done);
    current = null;
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, "  ");
    const indent = leadingIndent(line);
    const trimmedLine = line.trim();
    if (!trimmedLine || isEmptySection(trimmedLine)) continue;
    if (isMarkdownTableLine(trimmedLine)) continue;
    const rest = bulletRest(trimmedLine);
    if (rest != null) {
      const nested = current != null && indent > currentIndent ? parseFieldLine(rest) : null;
      if (nested && current) {
        applyField(current, nested.key, nested.value);
        continue;
      }
      flush();
      current = blankRequirement();
      currentIndent = indent;
      applyBullet(current, rest);
      continue;
    }
    const field = parseFieldLine(trimmedLine);
    if (field && current) applyField(current, field.key, field.value);
  }
  flush();
  return items;
}

function overlayExplicitIds(
  primary: SpecRequirement[],
  overlay: SpecRequirement[],
): SpecRequirement[] {
  const overlayCounts = new Map<string, number>();
  for (const item of overlay) {
    const key = requirementIdKey(item.id);
    if (!key) continue;
    overlayCounts.set(key, (overlayCounts.get(key) ?? 0) + 1);
  }
  const primaryCounts = new Map<string, number>();
  for (const item of primary) {
    const key = requirementIdKey(item.id);
    if (!key) continue;
    primaryCounts.set(key, (primaryCounts.get(key) ?? 0) + 1);
  }
  const replaced = new Set<string>();
  const out = primary.map((item) => {
    const key = requirementIdKey(item.id);
    if (!key || primaryCounts.get(key) !== 1 || overlayCounts.get(key) !== 1) return item;
    const match = overlay.find((row) => requirementIdKey(row.id) === key);
    if (!match) return item;
    replaced.add(key);
    return match;
  });
  for (const item of overlay) {
    const key = requirementIdKey(item.id);
    if (key && replaced.has(key)) continue;
    out.push(item);
  }
  return out;
}

function parseRequirementsRaw(markdown: string, file = ""): SpecRequirement[] {
  const fromTables = parseRequirementTables(markdown);
  const fromLists: SpecRequirement[] = [];
  for (const body of sectionBodies(markdown)) {
    fromLists.push(...parseRequirementList(body));
  }
  return overlayExplicitIds(fromTables, fromLists).map((item) => ({ ...item, file }));
}

/** Parse requirement rows and optional confidence fields. Missing confidence stays unset. */
export function parseRequirementsMarkdown(markdown: string, file = ""): SpecRequirement[] {
  return assignGeneratedIds(parseRequirementsRaw(markdown, file));
}

export function countRequirementsByConfidence(items: SpecRequirement[]): ConfidenceCounts {
  const counts: ConfidenceCounts = { high: 0, medium: 0, low: 0, unset: 0 };
  for (const item of items) {
    if (item.confidence === "high") counts.high += 1;
    else if (item.confidence === "medium") counts.medium += 1;
    else if (item.confidence === "low") counts.low += 1;
    else counts.unset += 1;
  }
  return counts;
}

export function formatConfidenceCounts(counts: ConfidenceCounts): string {
  return `high ${counts.high}, medium ${counts.medium}, low ${counts.low}, unset ${counts.unset}`;
}

export function requirementHasFollowUp(item: SpecRequirement): boolean {
  return Boolean(item.question.trim() || item.decision.trim() || item.followUp.trim());
}

export function lowConfidenceWithoutFollowUp(items: SpecRequirement[]): SpecRequirement[] {
  return items.filter((item) => item.confidence === "low" && !requirementHasFollowUp(item));
}

export async function loadSpecRequirements(changeDir: string): Promise<SpecRequirement[]> {
  const raw: SpecRequirement[] = [];
  for (const name of SPEC_FILES) {
    const path = join(changeDir, name);
    if (!(await pathExists(path))) continue;
    raw.push(...parseRequirementsRaw(await readText(path), name));
  }
  if (!raw.length) {
    const spec = await findSpecPath(changeDir);
    if (spec) {
      const name = spec.split(/[/\\]/).pop() ?? spec;
      raw.push(...parseRequirementsRaw(await readText(spec), name));
    }
  }
  return assignGeneratedIds(raw);
}

function isIdBodyChar(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
}

function readMentionedId(text: string, start: number): { id: string; end: number } | null {
  if (start > 0 && isIdBodyChar(text[start - 1] ?? "")) return null;
  const upper = text.toUpperCase();
  let prefix = 0;
  if (upper.startsWith("AC", start)) prefix = 2;
  else if (upper.startsWith("R", start)) prefix = 1;
  else return null;
  let i = start + prefix;
  if (text[i] === "-") i += 1;
  const digitsStart = i;
  while (i < text.length && isAsciiDigit(text[i] ?? "")) i += 1;
  if (i === digitsStart) return null;
  if (i < text.length && isIdBodyChar(text[i] ?? "")) return null;
  return { id: text.slice(start, i), end: i };
}

function idMentioned(haystack: string, id: string): boolean {
  const key = requirementIdKey(id);
  if (!key) return false;
  if (isCanonicalRequirementKey(key) || isCanonicalAcceptanceKey(key)) {
    for (let i = 0; i < haystack.length; i++) {
      const hit = readMentionedId(haystack, i);
      if (!hit) continue;
      if (requirementIdKey(hit.id) === key) return true;
      i = hit.end - 1;
    }
    return false;
  }
  const lower = haystack.toLowerCase();
  const needle = id.toLowerCase();
  let from = 0;
  while (from <= lower.length - needle.length) {
    const at = lower.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : (lower[at - 1] ?? "");
    const after = lower[at + needle.length] ?? "";
    const beforeOk = !before || !isIdBodyChar(before);
    const afterOk = !after || !isIdBodyChar(after);
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
  return false;
}

export interface PlanRequirementRef {
  file: string;
  id: string;
  confidence: ConfidenceLevel | null;
}

export async function loadPlanRequirementRefs(
  changeDir: string,
  requirements: SpecRequirement[],
): Promise<PlanRequirementRef[]> {
  if (!requirements.length) return [];
  const refs: PlanRequirementRef[] = [];
  for (const name of PLAN_TASK_FILES) {
    const path = join(changeDir, name);
    if (!(await pathExists(path))) continue;
    const body = await readText(path);
    for (const item of requirements) {
      if (!idMentioned(body, item.id)) continue;
      refs.push({ file: name, id: item.id, confidence: item.confidence });
    }
  }
  return refs;
}

function confidenceLabel(item: SpecRequirement): string {
  if (item.invalidConfidence) return `invalid (${item.invalidConfidence})`;
  return item.confidence ?? "unset";
}

function formatRequirementLine(item: SpecRequirement): string {
  const bits = [`  ${item.id} [${confidenceLabel(item)}]`];
  if (item.reason) bits.push(`reason: ${item.reason}`);
  if (item.question) bits.push(`question: ${item.question}`);
  if (item.decision) bits.push(`decision: ${item.decision}`);
  if (item.followUp) bits.push(`follow-up: ${item.followUp}`);
  const text = item.text || "(no text)";
  return `${bits.join(" ")} — ${text}`;
}

function formatPlanRefLines(refs: PlanRequirementRef[]): string[] {
  if (!refs.length) return [];
  const byFile = new Map<string, PlanRequirementRef[]>();
  for (const ref of refs) {
    const list = byFile.get(ref.file) ?? [];
    list.push(ref);
    byFile.set(ref.file, list);
  }
  const lines = ["Plans and tasks:"];
  for (const [file, list] of byFile) {
    const shown = list.map((ref) => `${ref.id} (${ref.confidence ?? "unset"})`).join(", ");
    lines.push(`  ${file}: ${shown}`);
  }
  return lines;
}

export async function formatRequirementStatusLines(changeDir: string): Promise<string[]> {
  const items = await loadSpecRequirements(changeDir);
  if (!items.length) return [];
  const counts = countRequirementsByConfidence(items);
  const lines = ["", `Requirements: ${formatConfidenceCounts(counts)}`];
  for (const item of items) {
    lines.push(`  - ${item.id} ${confidenceLabel(item)}: ${item.text || "(no text)"}`);
  }
  const refs = await loadPlanRequirementRefs(changeDir, items);
  if (refs.length) {
    lines.push(...formatPlanRefLines(refs));
  }
  return lines;
}

export async function runRequirementConfidenceCheck(
  changeDir: string | undefined,
): Promise<RoleCommandResult> {
  if (!changeDir) return ok("Requirements: no active change.");
  const items = await loadSpecRequirements(changeDir);
  if (!items.length) return ok("Requirements: none listed.");

  const counts = countRequirementsByConfidence(items);
  const lines = [`Requirements: ${formatConfidenceCounts(counts)}`];
  for (const item of items) lines.push(formatRequirementLine(item));

  const duplicates = duplicateRequirementIds(items);
  for (const id of duplicates) {
    lines.push(`Duplicate requirement id ${id}.`);
  }

  const refs = await loadPlanRequirementRefs(changeDir, items);
  lines.push(...formatPlanRefLines(refs));

  const invalid = items.filter((item) => item.invalidConfidence);
  for (const item of invalid) {
    lines.push(
      `Requirement ${item.id} has confidence "${item.invalidConfidence}". Use high, medium, or low.`,
    );
  }

  const questions = await loadOpenQuestions(changeDir);
  const questionIds = new Set(questions.questions.map((q) => q.id.toLowerCase()));
  for (const item of items) {
    if (item.question && !questionIds.has(item.question.toLowerCase())) {
      lines.push(
        `warning: requirement ${item.id} links question ${item.question}, which is not on the open questions list.`,
      );
    }
  }

  for (const item of lowConfidenceWithoutFollowUp(items)) {
    lines.push(
      `warning: requirement ${item.id} is low confidence and has no linked open question or follow-up.`,
    );
  }

  if (invalid.length || duplicates.length) return fail(lines.join("\n"));
  return ok(lines.join("\n"));
}

/** Optional gate flag: warn so a reviewer looks at low-confidence requirements. */
export async function lowConfidenceAttentionWarnings(
  ctx: ChangeContext,
  stage: Stage | undefined,
): Promise<string[]> {
  if (!stage?.gate?.low_confidence_attention) return [];
  const items = await loadSpecRequirements(ctx.path);
  const lows = items.filter((item) => item.confidence === "low");
  if (!lows.length) return [];
  const listed = lows.map((item) => item.id).join(", ");
  return [
    `Reviewer attention: low-confidence requirements on "${stage.id}": ${listed}. This warning can be ignored.`,
  ];
}
