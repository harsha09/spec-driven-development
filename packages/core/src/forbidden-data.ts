import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "pathe";
import type { Config } from "./schemas.js";

export const DEFAULT_FORBIDDEN_LOCAL_FILE = ".sdd-forbidden-terms.local";
export const DEFAULT_FORBIDDEN_ENV_VAR = "SDD_FORBIDDEN_TERMS";

export interface ForbiddenDataHit {
  file: string;
  line: number;
}

export interface ForbiddenDataResult {
  ok: boolean;
  hits: ForbiddenDataHit[];
  stdout: string;
  exitCode: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseForbiddenEnvTerms(envValue: string): string[] {
  const terms: string[] = [];
  for (const line of envValue.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    for (const part of trimmed.split(",")) {
      const term = part.trim();
      if (term) terms.push(term);
    }
  }
  return terms;
}

function parseForbiddenFileTerms(fileContent: string): string[] {
  const terms: string[] = [];
  for (const line of fileContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    terms.push(trimmed);
  }
  return terms;
}

/** Load case-insensitive literal patterns from env (comma/newline) and an optional local file. */
export function loadForbiddenTermPatterns(
  envValue: string | undefined,
  localFile: string | undefined,
): RegExp[] {
  const terms: string[] = [];
  if (envValue?.trim()) terms.push(...parseForbiddenEnvTerms(envValue));
  if (localFile && existsSync(localFile)) {
    terms.push(...parseForbiddenFileTerms(readFileSync(localFile, "utf8")));
  }
  return terms.map((term) => new RegExp(escapeRegExp(term), "i"));
}

export function forbiddenLocalPath(
  projectRoot: string,
  config?: Pick<Config, "forbidden_data">,
): string {
  const rel = config?.forbidden_data?.local_file ?? DEFAULT_FORBIDDEN_LOCAL_FILE;
  return join(projectRoot, rel);
}

export function forbiddenEnvVarName(config?: Pick<Config, "forbidden_data">): string {
  return config?.forbidden_data?.env_var ?? DEFAULT_FORBIDDEN_ENV_VAR;
}

function gitTrackedFiles(root: string): string[] | null {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return result.stdout
    .split("\0")
    .map((line) => line.trim())
    .filter(Boolean);
}

function findForbiddenHits(content: string, patterns: RegExp[]): ForbiddenDataHit[] {
  if (!patterns.length) return [];
  const hits: ForbiddenDataHit[] = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    for (const pattern of patterns) {
      if (pattern.test(line)) {
        hits.push({ file: "", line: index + 1 });
        break;
      }
    }
  }
  return hits;
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

export async function scanTrackedFilesForForbiddenTerms(
  projectRoot: string,
  patterns: RegExp[],
): Promise<ForbiddenDataHit[]> {
  if (!patterns.length) return [];
  const tracked = gitTrackedFiles(projectRoot);
  if (!tracked) return [];
  const hits: ForbiddenDataHit[] = [];
  for (const rel of tracked) {
    const abs = join(projectRoot, rel);
    let raw: Buffer;
    try {
      raw = await readFile(abs);
    } catch {
      continue;
    }
    if (looksBinary(raw)) continue;
    const content = raw.toString("utf8");
    const fileHits = findForbiddenHits(content, patterns);
    for (const hit of fileHits) {
      hits.push({ file: rel, line: hit.line });
    }
  }
  return hits;
}

function formatHits(hits: ForbiddenDataHit[]): string {
  if (!hits.length) return "";
  return hits.map((hit) => `forbidden personal data: ${hit.file}:${hit.line}`).join("\n");
}

export async function runForbiddenDataCheck(
  projectRoot: string,
  config?: Config,
): Promise<ForbiddenDataResult> {
  const enabled = config?.forbidden_data?.enabled ?? true;
  if (!enabled) {
    return { ok: true, hits: [], stdout: "", exitCode: 0 };
  }
  const envName = forbiddenEnvVarName(config);
  const localPath = forbiddenLocalPath(projectRoot, config);
  const patterns = loadForbiddenTermPatterns(process.env[envName], localPath);
  if (!patterns.length) {
    return { ok: true, hits: [], stdout: "", exitCode: 0 };
  }
  const hits = await scanTrackedFilesForForbiddenTerms(projectRoot, patterns);
  if (!hits.length) {
    return { ok: true, hits: [], stdout: "Forbidden data checks passed.", exitCode: 0 };
  }
  const stdout = formatHits(hits);
  return { ok: false, hits, stdout, exitCode: 1 };
}
