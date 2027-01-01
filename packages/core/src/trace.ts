import { promises as fs } from "node:fs";
import { join } from "pathe";
import { parse as parseYaml } from "yaml";
import { buildContext } from "./change-context.js";
import { pathExists, readText } from "./fs.js";
import {
  type SpecItem,
  extractSpecItemIds,
  isAcceptanceId,
  isRequirementId,
  parseSpecItems,
} from "./requirements.js";
import type { RoleCommandResult } from "./role/types.js";
import type { Config } from "./schemas.js";

export interface TraceLanguageConvention {
  extensions: string[];
  dirs: string[];
  name_includes: string[];
  name_prefixes: string[];
  name_suffixes: string[];
}

export const DEFAULT_TRACE_LANGUAGES: Record<string, TraceLanguageConvention> = {
  typescript: {
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
    dirs: ["__tests__", "tests"],
    name_includes: [".test.", ".spec."],
    name_prefixes: [],
    name_suffixes: [],
  },
  rust: {
    extensions: [".rs"],
    dirs: ["tests"],
    name_includes: [],
    name_prefixes: [],
    name_suffixes: ["_test.rs"],
  },
  python: {
    extensions: [".py"],
    dirs: ["tests"],
    name_includes: [],
    name_prefixes: ["test_"],
    name_suffixes: ["_test.py"],
  },
};

const SPEC_FILES = [
  "feature.md",
  "intent.md",
  "requirements.md",
  "vision.md",
  "stories.md",
  "story.md",
  "acceptance.md",
] as const;

const PACK_TEST_FILES = ["local-test-plan.md", "local-test-results.md", "qa-testing.md"] as const;

const SKIP_DIRS = new Set([
  ".git",
  ".sdd",
  "node_modules",
  "dist",
  "coverage",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
]);

export interface TraceTestRef {
  file: string;
  ids: string[];
  tagged: boolean;
}

export interface TraceRow {
  id: string;
  kind: SpecItem["kind"];
  text: string;
  file: string;
  covers: string[];
  tests: string[];
}

export interface TraceGapUnknown {
  file: string;
  id: string;
}

export interface TraceMatrix {
  changeId: string;
  requirements: TraceRow[];
  acceptance: TraceRow[];
  tests: TraceTestRef[];
  gaps: {
    untested: string[];
    unknown: TraceGapUnknown[];
    unmapped_tests: string[];
  };
}

export interface TraceCheckResult extends RoleCommandResult {
  matrix: TraceMatrix | null;
  skipped: boolean;
}

function ok(stdout = ""): RoleCommandResult {
  return { exitCode: 0, stdout };
}

function fail(stdout: string): RoleCommandResult {
  return { exitCode: 1, stdout };
}

function languageConventions(config: Config): Record<string, TraceLanguageConvention> {
  const merged: Record<string, TraceLanguageConvention> = { ...DEFAULT_TRACE_LANGUAGES };
  for (const [name, value] of Object.entries(config.trace.languages)) {
    merged[name] = {
      extensions: value.extensions,
      dirs: value.dirs,
      name_includes: value.name_includes,
      name_prefixes: value.name_prefixes,
      name_suffixes: value.name_suffixes,
    };
  }
  return merged;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function matchesLanguage(rel: string, languages: Record<string, TraceLanguageConvention>): boolean {
  const parts = rel.split("/");
  const name = parts[parts.length - 1] ?? "";
  const ext = extensionOf(name);
  const dirs = new Set(parts.slice(0, -1));
  for (const convention of Object.values(languages)) {
    if (convention.extensions.length && !convention.extensions.includes(ext)) continue;
    if (convention.name_includes.some((token) => name.includes(token))) return true;
    if (convention.name_prefixes.some((prefix) => name.startsWith(prefix))) return true;
    if (convention.name_suffixes.some((suffix) => name.endsWith(suffix))) return true;
    if (convention.dirs.some((dir) => dirs.has(dir))) return true;
  }
  return false;
}

async function walkFiles(root: string, prefix: string, out: string[]): Promise<void> {
  const abs = prefix ? join(root, prefix) : root;
  if (!(await pathExists(abs))) return;
  const entries = await fs.readdir(abs, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walkFiles(root, rel, out);
    } else if (entry.isFile()) {
      out.push(rel.split("\\").join("/"));
    }
  }
}

function isTagSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

/** Ids after each `tag` occurrence. Linear scan so a long run of spaces stays cheap. */
function idsFromTag(text: string, tag: string): { ids: string[]; tagged: boolean } {
  const ids = new Set<string>();
  if (!tag) return { ids: [], tagged: false };
  const haystack = text.toLowerCase();
  const needle = tag.toLowerCase();
  let tagged = false;
  let from = 0;
  while (from < haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    tagged = true;
    let end = at + needle.length;
    while (end < text.length && isTagSpace(text[end] ?? "")) end += 1;
    const lineEnd = text.indexOf("\n", end);
    const rest = text.slice(end, lineEnd < 0 ? text.length : lineEnd);
    for (const id of extractSpecItemIds(rest)) ids.add(id);
    from = at + needle.length;
  }
  return { ids: [...ids], tagged };
}

function idsFromTestText(text: string, tag: string): { ids: string[]; tagged: boolean } {
  const tagged = idsFromTag(text, tag);
  const ids = new Set(tagged.ids);
  for (const id of extractSpecItemIds(text)) ids.add(id);
  return { ids: [...ids], tagged: tagged.tagged };
}

async function loadMappingTable(changeDir: string): Promise<Map<string, string[]>> {
  const path = join(changeDir, "trace.yaml");
  const mapped = new Map<string, string[]>();
  if (!(await pathExists(path))) return mapped;
  let raw: unknown;
  try {
    raw = parseYaml(await readText(path));
  } catch {
    return mapped;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return mapped;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isRequirementId(id) && !isAcceptanceId(id)) continue;
    const files = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : typeof value === "string" && value.trim()
        ? [value.trim()]
        : [];
    mapped.set(
      id,
      files.map((file) => file.trim().split("\\").join("/")),
    );
  }
  return mapped;
}

async function loadSpecItems(changeDir: string, displayPath: string): Promise<SpecItem[]> {
  const items: SpecItem[] = [];
  const seen = new Set<string>();
  for (const name of SPEC_FILES) {
    const path = join(changeDir, name);
    if (!(await pathExists(path))) continue;
    const rel = `${displayPath}/${name}`;
    for (const item of parseSpecItems(await readText(path), rel)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

export async function buildTraceMatrix(
  projectRoot: string,
  config: Config,
  changeId: string,
): Promise<TraceMatrix> {
  const ctx = await buildContext(projectRoot, config, changeId);
  const items = await loadSpecItems(ctx.path, ctx.displayPath);
  const languages = languageConventions(config);
  const tag = config.trace.tag;
  const mapping = await loadMappingTable(ctx.path);

  const files: string[] = [];
  await walkFiles(projectRoot, "", files);

  const tests: TraceTestRef[] = [];
  const seenTests = new Set<string>();

  const consider = async (rel: string, force: boolean) => {
    if (seenTests.has(rel)) return;
    if (!force && !matchesLanguage(rel, languages)) return;
    const abs = join(projectRoot, rel);
    if (!(await pathExists(abs))) return;
    const parsed = idsFromTestText(await readText(abs), tag);
    // Untagged repo tests stay out of the matrix until they name an id.
    // A tagged test with no id is a participant and is reported as unmapped.
    if (!force && !parsed.tagged && parsed.ids.length === 0) return;
    seenTests.add(rel);
    tests.push({ file: rel, ids: parsed.ids, tagged: parsed.tagged });
  };

  for (const rel of files) {
    if (rel.startsWith(`${config.changes_path}/`) || rel.startsWith(`${config.archive_path}/`)) {
      continue;
    }
    await consider(rel, false);
  }

  for (const name of PACK_TEST_FILES) {
    const rel = `${ctx.displayPath}/${name}`;
    if (await pathExists(join(projectRoot, rel))) await consider(rel, true);
  }

  for (const mappedFiles of mapping.values()) {
    for (const rel of mappedFiles) await consider(rel, true);
  }

  const testsById = new Map<string, Set<string>>();
  const addCover = (id: string, file: string) => {
    const set = testsById.get(id) ?? new Set<string>();
    set.add(file);
    testsById.set(id, set);
  };

  for (const test of tests) {
    for (const id of test.ids) addCover(id, test.file);
  }
  for (const [id, mappedFiles] of mapping) {
    for (const file of mappedFiles) {
      if (await pathExists(join(projectRoot, file))) addCover(id, file);
    }
  }

  const acceptance = items.filter((item) => item.kind === "acceptance");
  for (const item of acceptance) {
    const acTests = testsById.get(item.id);
    if (!acTests) continue;
    for (const reqId of item.covers) {
      for (const file of acTests) addCover(reqId, file);
    }
  }

  const allow = new Set(config.trace.allow);
  const declared = new Set(items.map((item) => item.id));

  const toRow = (item: SpecItem): TraceRow => ({
    id: item.id,
    kind: item.kind,
    text: item.text,
    file: item.file,
    covers: item.covers,
    tests: [...(testsById.get(item.id) ?? [])].sort(),
  });

  const requirements = items.filter((item) => item.kind === "requirement").map(toRow);
  const acceptanceRows = acceptance.map(toRow);

  const untested = [...requirements, ...acceptanceRows]
    .filter((row) => row.tests.length === 0 && !allow.has(row.id))
    .map((row) => row.id);

  const declaredRequirements = items.some((item) => item.kind === "requirement");
  const declaredAcceptance = items.some((item) => item.kind === "acceptance");
  const unknownId = (id: string) => {
    if (declared.has(id)) return false;
    if (isRequirementId(id)) return declaredRequirements;
    if (isAcceptanceId(id)) return declaredAcceptance;
    return false;
  };

  const unknown: TraceGapUnknown[] = [];
  for (const test of tests) {
    for (const id of test.ids) {
      if (unknownId(id)) unknown.push({ file: test.file, id });
    }
  }
  for (const [id, mappedFiles] of mapping) {
    if (!unknownId(id)) continue;
    for (const file of mappedFiles) unknown.push({ file, id });
  }

  const unmapped_tests = tests
    .filter(
      (test) =>
        test.ids.length === 0 &&
        (test.tagged || PACK_TEST_FILES.some((name) => test.file.endsWith(`/${name}`))),
    )
    .map((test) => test.file);

  return {
    changeId,
    requirements,
    acceptance: acceptanceRows,
    tests: tests.sort((a, b) => a.file.localeCompare(b.file)),
    gaps: { untested, unknown, unmapped_tests },
  };
}

function hasGaps(matrix: TraceMatrix): boolean {
  return (
    matrix.gaps.untested.length > 0 ||
    matrix.gaps.unknown.length > 0 ||
    matrix.gaps.unmapped_tests.length > 0
  );
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : `${value}${" ".repeat(width - value.length)}`;
}

export function formatTraceTable(matrix: TraceMatrix): string {
  const rows = [...matrix.requirements, ...matrix.acceptance];
  if (!rows.length) return "Traceability: no requirement ids.";
  const idWidth = Math.max(2, ...rows.map((row) => row.id.length));
  const kindWidth = Math.max(4, ...rows.map((row) => row.kind.length));
  const lines = [
    `${pad("ID", idWidth)}  ${pad("Kind", kindWidth)}  Tests`,
    `${"-".repeat(idWidth)}  ${"-".repeat(kindWidth)}  -----`,
  ];
  for (const row of rows) {
    const tests = row.tests.length ? row.tests.join(", ") : "(none)";
    lines.push(`${pad(row.id, idWidth)}  ${pad(row.kind, kindWidth)}  ${tests}`);
  }
  return lines.join("\n");
}

export function formatTraceGaps(matrix: TraceMatrix): string[] {
  const lines: string[] = [];
  if (matrix.gaps.untested.length) {
    lines.push(`requirements with no test: ${matrix.gaps.untested.join(", ")}`);
  }
  for (const row of matrix.gaps.unknown) {
    lines.push(`unknown id ${row.id} in ${row.file}`);
  }
  if (matrix.gaps.unmapped_tests.length) {
    lines.push(`tests with no requirement: ${matrix.gaps.unmapped_tests.join(", ")}`);
  }
  return lines;
}

export function formatTraceJson(matrix: TraceMatrix): string {
  return `${JSON.stringify(matrix, null, 2)}\n`;
}

export async function runTraceCheck(
  projectRoot: string,
  config: Config,
  changeId: string | undefined,
): Promise<TraceCheckResult> {
  if (!changeId) {
    return { ...ok("Traceability: no active change."), matrix: null, skipped: true };
  }
  const matrix = await buildTraceMatrix(projectRoot, config, changeId);
  if (!matrix.requirements.length && !matrix.acceptance.length) {
    return { ...ok("Traceability: no requirement ids."), matrix, skipped: true };
  }
  const gaps = formatTraceGaps(matrix);
  if (!gaps.length) {
    return { ...ok("Traceability checks passed."), matrix, skipped: false };
  }
  const body = ["Traceability:", ...gaps.map((line) => `  ${line}`)].join("\n");
  if (config.policy.trace_checks === "strict") {
    return { ...fail(body), matrix, skipped: false };
  }
  return { ...ok(`warning: ${body}`), matrix, skipped: false };
}

export async function runTraceCommand(
  projectRoot: string,
  config: Config,
  changeId: string,
  json: boolean,
): Promise<RoleCommandResult> {
  const matrix = await buildTraceMatrix(projectRoot, config, changeId);
  if (json) {
    const stdout = formatTraceJson(matrix);
    if (!matrix.requirements.length && !matrix.acceptance.length) return ok(stdout);
    if (hasGaps(matrix) && config.policy.trace_checks === "strict") return fail(stdout);
    return ok(stdout);
  }
  const lines = [formatTraceTable(matrix)];
  const gaps = formatTraceGaps(matrix);
  if (gaps.length) {
    lines.push("");
    lines.push(...gaps);
  }
  const stdout = lines.join("\n");
  if (
    (matrix.requirements.length || matrix.acceptance.length) &&
    hasGaps(matrix) &&
    config.policy.trace_checks === "strict"
  ) {
    return fail(stdout);
  }
  return ok(stdout);
}
