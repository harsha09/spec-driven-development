import { join, relative } from "pathe";
import { parse as parseYaml } from "yaml";
import { runForbiddenDataCheck } from "./forbidden-data.js";
import "./zod-v3-messages.js";
import { z } from "zod";
import { listFiles, pathExists, readText } from "./fs.js";
import { changePath, sddRoot } from "./paths.js";
import type { Config } from "./schemas.js";

export const PersonaRecordSchema = z
  .object({
    id: z.string().trim().min(1),
    display_name: z.string().trim().min(1).optional(),
  })
  .passthrough();

export type PersonaRecord = z.infer<typeof PersonaRecordSchema>;

type JsonSchema = {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, { type?: string | string[] }>;
};

export interface PersonaValidationIssue {
  file: string;
  message: string;
}

export interface PersonaCheckResult {
  ok: boolean;
  issues: PersonaValidationIssue[];
  knownIds: Set<string>;
  stdout: string;
  exitCode: number;
}

export function projectPersonasDir(projectRoot: string, config: Config): string {
  const rel = config.personas?.project_dir ?? "personas";
  return join(sddRoot(projectRoot), rel);
}

export function changePersonasDir(projectRoot: string, config: Config, changeId: string): string {
  return join(changePath(projectRoot, config, changeId), "personas");
}

function personaSchemaPath(projectRoot: string, config: Config): string | null {
  const rel = config.personas?.schema_file?.trim();
  if (!rel) return null;
  return join(sddRoot(projectRoot), rel);
}

async function listPersonaFiles(dir: string): Promise<string[]> {
  if (!(await pathExists(dir))) return [];
  return (await listFiles(dir)).filter((name) => /\.(ya?ml)$/i.test(name));
}

function validateWithProjectSchema(data: unknown, schema: JsonSchema, file: string): string[] {
  const errors: string[] = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return [`${file}: persona must be a mapping`];
  }
  const record = data as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    if (!(key in record)) errors.push(`${file}: missing required field "${key}"`);
  }
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    if (!(key in record)) continue;
    const value = record[key];
    const types = Array.isArray(spec.type) ? spec.type : spec.type ? [spec.type] : [];
    if (!types.length) continue;
    const ok =
      (types.includes("string") && typeof value === "string") ||
      (types.includes("number") && typeof value === "number") ||
      (types.includes("boolean") && typeof value === "boolean") ||
      (types.includes("object") && value && typeof value === "object" && !Array.isArray(value)) ||
      (types.includes("array") && Array.isArray(value));
    if (!ok) errors.push(`${file}: field "${key}" has wrong type`);
  }
  return errors;
}

async function loadPersonaFile(
  absPath: string,
  relDisplay: string,
): Promise<{
  id: string | null;
  errors: string[];
}> {
  let raw: string;
  try {
    raw = await readText(absPath);
  } catch {
    return { id: null, errors: [`${relDisplay}: cannot read file`] };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return { id: null, errors: [`${relDisplay}: invalid YAML`] };
  }
  const base = PersonaRecordSchema.safeParse(parsed);
  if (!base.success) {
    const issue = base.error.issues[0];
    const path = issue?.path.join(".") || "persona";
    return { id: null, errors: [`${relDisplay}: ${path} ${issue?.message ?? "invalid"}`] };
  }
  const stem =
    absPath
      .replace(/\.(ya?ml)$/i, "")
      .split(/[/\\]/)
      .pop() ?? "";
  if (stem && base.data.id !== stem) {
    return {
      id: base.data.id,
      errors: [`${relDisplay}: id "${base.data.id}" must match file name "${stem}"`],
    };
  }
  return { id: base.data.id, errors: [] };
}

export function parseMarkdownTables(text: string): Array<{ headers: string[]; rows: string[][] }> {
  const tables: Array<{ headers: string[]; rows: string[][] }> = [];
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const header = lines[index]!;
    if (!header.includes("|")) {
      index++;
      continue;
    }
    const divider = lines[index + 1];
    if (!divider || !isMarkdownTableDivider(divider)) {
      index++;
      continue;
    }
    const headers = splitTableRow(header);
    const rows: string[][] = [];
    index += 2;
    while (index < lines.length && lines[index]!.includes("|")) {
      rows.push(splitTableRow(lines[index]!));
      index++;
    }
    if (headers.length) tables.push({ headers, rows });
  }
  return tables;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

/** GFM-style separator row: each cell is only spaces, colons, and dashes (with at least one dash). */
function isMarkdownTableDivider(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitTableRow(line);
  if (cells.length === 0) return false;
  return cells.every(isDividerTableCell);
}

function isDividerTableCell(cell: string): boolean {
  if (!cell.length) return false;
  let hasDash = false;
  for (let at = 0; at < cell.length; at++) {
    const code = cell.charCodeAt(at);
    if (code === 45) {
      hasDash = true;
      continue;
    }
    if (code === 58 || code === 32 || code === 9) continue;
    return false;
  }
  return hasDash;
}

function tableColumnIndex(headers: string[], name: string): number {
  const target = name.toLowerCase();
  return headers.findIndex((header) => header.toLowerCase() === target);
}

export function collectPersonaReferencesFromMarkdown(text: string): string[] {
  const refs: string[] = [];
  for (const table of parseMarkdownTables(text)) {
    const personaCol = tableColumnIndex(table.headers, "Persona");
    if (personaCol < 0) continue;
    for (const row of table.rows) {
      const value = row[personaCol]?.trim();
      if (value && value !== "-" && value !== "—") refs.push(value);
    }
  }
  return refs;
}

async function validatePersonaDirectory(
  dir: string,
  displayPrefix: string,
  projectRoot: string,
  config: Config,
): Promise<{ ids: string[]; errors: string[] }> {
  const files = await listPersonaFiles(dir);
  const ids: string[] = [];
  const errors: string[] = [];
  const schemaRel = config.personas?.schema_file?.trim();
  const schemaPath = personaSchemaPath(projectRoot, config);
  let projectSchema: JsonSchema | null = null;
  if (schemaRel) {
    if (!schemaPath || !(await pathExists(schemaPath))) {
      errors.push(`personas.schema_file not found: ${schemaRel} (expected at .sdd/${schemaRel})`);
    } else {
      try {
        projectSchema = JSON.parse(await readText(schemaPath)) as JsonSchema;
      } catch {
        errors.push(`${schemaRel}: invalid JSON schema`);
      }
    }
  }
  for (const file of files) {
    const abs = join(dir, file);
    const relDisplay = `${displayPrefix}/${file}`;
    const loaded = await loadPersonaFile(abs, relDisplay);
    errors.push(...loaded.errors);
    if (loaded.id) ids.push(loaded.id);
    if (projectSchema && loaded.errors.length === 0) {
      const parsed = parseYaml(await readText(abs));
      errors.push(...validateWithProjectSchema(parsed, projectSchema, relDisplay));
    }
  }
  return { ids, errors };
}

export async function runPersonaCheck(
  projectRoot: string,
  config: Config,
  changeId?: string,
): Promise<PersonaCheckResult> {
  const issues: PersonaValidationIssue[] = [];
  const knownIds = new Set<string>();

  const projectDir = projectPersonasDir(projectRoot, config);
  const project = await validatePersonaDirectory(
    projectDir,
    config.personas?.project_dir ?? "personas",
    projectRoot,
    config,
  );
  for (const id of project.ids) knownIds.add(id);
  for (const message of project.errors) issues.push({ file: projectDir, message });

  if (changeId) {
    const changeDir = changePersonasDir(projectRoot, config, changeId);
    const change = await validatePersonaDirectory(
      changeDir,
      `${config.changes_path}/${changeId}/personas`,
      projectRoot,
      config,
    );
    for (const id of change.ids) knownIds.add(id);
    for (const message of change.errors) issues.push({ file: changeDir, message });
  }

  if (changeId) {
    const changeRoot = changePath(projectRoot, config, changeId);
    const acceptancePath = join(changeRoot, "acceptance.md");
    const designPath = join(changeRoot, "design.md");
    const localPlanPath = join(changeRoot, "local-test-plan.md");
    for (const artifact of [acceptancePath, designPath, localPlanPath]) {
      if (!(await pathExists(artifact))) continue;
      const text = await readText(artifact);
      for (const ref of collectPersonaReferencesFromMarkdown(text)) {
        if (!knownIds.has(ref)) {
          issues.push({
            file: relative(projectRoot, artifact),
            message: `unknown persona "${ref}" (define it under .sdd/${config.personas?.project_dir ?? "personas"} or change personas/)`,
          });
        }
      }
    }
  }

  if (!issues.length) {
    return {
      ok: true,
      issues,
      knownIds,
      stdout: knownIds.size ? "Persona checks passed." : "",
      exitCode: 0,
    };
  }
  const stdout = issues.map((row) => `${row.message}`).join("\n");
  return { ok: false, issues, knownIds, stdout, exitCode: 1 };
}

export async function runPersonalDataGuard(
  projectRoot: string,
  config: Config,
  changeId?: string,
): Promise<{ exitCode: number; stdout: string }> {
  const sections: string[] = [];
  let exitCode = 0;

  const forbidden = await runForbiddenDataCheck(projectRoot, config);
  if (forbidden.exitCode !== 0) exitCode = forbidden.exitCode;
  if (forbidden.stdout) sections.push(forbidden.stdout);

  const personas = await runPersonaCheck(projectRoot, config, changeId);
  if (personas.exitCode !== 0) exitCode = personas.exitCode;
  if (personas.stdout) sections.push(personas.stdout);

  if (!sections.length && exitCode === 0) {
    return { exitCode: 0, stdout: "Personal data and persona checks passed." };
  }
  return { exitCode, stdout: sections.join("\n\n") };
}
