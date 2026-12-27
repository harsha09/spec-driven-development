import { lstat } from "node:fs/promises";
import { join } from "pathe";
import { pathExists, readText } from "./fs.js";
import {
  type GeneratedManifest,
  contentHash,
  loadGeneratedManifest,
  manifestBaseHash,
  manifestFileHash,
  readBaseSnapshot,
} from "./generated.js";
import { sddRoot } from "./paths.js";
import { loadShippedDefaults } from "./shipped-defaults.js";
import {
  type GeneratedFileKind,
  type GeneratedFileState,
  classifyGeneratedFile,
} from "./template-status.js";
import { formatUnifiedDiff } from "./text-diff.js";
import { SDD_CORE_VERSION } from "./version.js";

export interface TemplateDiffEntry {
  path: string;
  kind: GeneratedFileKind;
  baseSddVersion: string;
  shippedSddVersion: string;
  state: GeneratedFileState;
  baseSnapshotMissing: boolean;
  upstreamDiff: string;
  localDiff: string;
  /** When the base snapshot is missing: local → shipped (full picture without base). */
  fallbackDiff: string;
}

export interface TemplateDiffReport {
  version: 1;
  sddVersion: string;
  files: TemplateDiffEntry[];
}

export interface CollectTemplateDiffsOptions {
  manifest?: GeneratedManifest;
  skipPaths?: ReadonlySet<string>;
}

export class TemplateDiffPathError extends Error {
  readonly code: "invalid_path" | "unknown_path" | "ambiguous_path";

  constructor(
    code: TemplateDiffPathError["code"],
    message: string,
    readonly trackedPaths?: string[],
  ) {
    super(message);
    this.name = "TemplateDiffPathError";
    this.code = code;
  }
}

function listTrackedManifestPaths(manifest: GeneratedManifest): string[] {
  return Object.keys(manifest.files)
    .filter((path) => kindForPath(path) !== null)
    .sort((a, b) => a.localeCompare(b));
}

function levenshtein(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0),
  );
  for (let i = 0; i <= a.length; i++) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[a.length]![b.length]!;
}

/** Up to `limit` tracked paths closest to a misspelled filter (basename / path similarity). */
export function closestTrackedTemplatePaths(tracked: string[], raw: string, limit = 5): string[] {
  const q = raw.trim().toLowerCase();
  if (!q) return [];
  const scored = tracked.map((path) => {
    const base = (path.split("/").pop() ?? path).toLowerCase();
    let score = 0;
    if (path.toLowerCase().includes(q)) score += 30;
    if (base.includes(q)) score += 20;
    score -= levenshtein(base, q);
    return { path, score };
  });
  return scored
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map((row) => row.path);
}

/** Resolve a CLI filter to a project-relative manifest path. */
export async function resolveTemplateDiffFilter(
  projectRoot: string,
  raw: string,
  manifest?: GeneratedManifest,
): Promise<string> {
  const input = raw.trim().replace(/^\.\//, "");
  if (!input || input.includes("..") || input.startsWith("/") || input.includes("\\")) {
    throw new TemplateDiffPathError(
      "invalid_path",
      `Invalid template path "${raw}"; use a project-relative path under .sdd/workflows/, .sdd/templates/, or .sdd/roles/.`,
    );
  }

  const loaded =
    manifest ?? (await loadGeneratedManifest(join(sddRoot(projectRoot), ".generated.json")));
  const tracked = listTrackedManifestPaths(loaded);
  if (tracked.includes(input)) return input;

  const matches =
    input.includes("/") || !input
      ? []
      : tracked.filter((path) => path.endsWith(`/${input}`) || path === input);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new TemplateDiffPathError(
      "ambiguous_path",
      `Path "${raw}" matches multiple tracked files: ${matches.join(", ")}`,
      tracked,
    );
  }

  const suggestions = closestTrackedTemplatePaths(tracked, input);
  const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  throw new TemplateDiffPathError(
    "unknown_path",
    `Unknown template path "${raw}".${hint}`,
    suggestions.length > 0 ? suggestions : undefined,
  );
}

function kindForPath(projectRelative: string): GeneratedFileKind | null {
  if (projectRelative.startsWith(".sdd/workflows/")) return "workflow";
  if (projectRelative.startsWith(".sdd/templates/")) return "template";
  if (projectRelative.startsWith(".sdd/roles/")) return "role";
  return null;
}

/** Loads the recorded base body only when a snapshot matches `entryBaseHash`. */
export async function resolveBaseBody(
  projectRoot: string,
  projectRelative: string,
  entryBaseHash: string | undefined,
): Promise<string | null> {
  if (!entryBaseHash) return null;
  const snapshot = await readBaseSnapshot(projectRoot, projectRelative);
  if (snapshot !== null && contentHash(snapshot) === entryBaseHash) return snapshot;
  return null;
}

export async function collectTemplateDiffs(
  projectRoot: string,
  filterPath?: string,
  opts: CollectTemplateDiffsOptions = {},
): Promise<TemplateDiffReport> {
  const manifest =
    opts.manifest ?? (await loadGeneratedManifest(join(sddRoot(projectRoot), ".generated.json")));
  const shipped = await loadShippedDefaults(projectRoot);
  const files: TemplateDiffEntry[] = [];
  const normalizedFilter =
    filterPath !== undefined && filterPath.trim() !== ""
      ? await resolveTemplateDiffFilter(projectRoot, filterPath, manifest)
      : undefined;

  for (const [path, record] of Object.entries(manifest.files).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (normalizedFilter && path !== normalizedFilter) continue;
    if (opts.skipPaths?.has(path)) continue;
    const kind = kindForPath(path);
    if (!kind) continue;
    const shippedDef = shipped.get(path);
    if (!shippedDef) continue;
    const baseHash = manifestBaseHash(record);
    if (!baseHash || shippedDef.hash === baseHash) continue;

    const diskPath = join(projectRoot, path);
    if (!(await pathExists(diskPath))) continue;
    try {
      const st = await lstat(diskPath);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    const local = await readText(diskPath);
    const currentHash = contentHash(local);
    const state = classifyGeneratedFile({
      manifestHash: manifestFileHash(record),
      currentHash,
      shippedHash: shippedDef.hash,
    });
    const baseBody = await resolveBaseBody(projectRoot, path, baseHash);
    const baseSnapshotMissing = baseBody === null;
    const baseLabel = `base (SDD ${record.sddVersion})`;
    const shippedLabel = `shipped (SDD ${SDD_CORE_VERSION})`;

    let upstreamDiff = "";
    let localDiff = "";
    let fallbackDiff = "";

    if (baseSnapshotMissing) {
      fallbackDiff = formatUnifiedDiff(
        "local",
        shippedLabel,
        path,
        path,
        local,
        shippedDef.content,
      );
    } else {
      upstreamDiff = formatUnifiedDiff(
        baseLabel,
        shippedLabel,
        path,
        path,
        baseBody,
        shippedDef.content,
      );
      if (state === "customized") {
        localDiff = formatUnifiedDiff(baseLabel, "local", path, path, baseBody, local);
      }
    }

    files.push({
      path,
      kind,
      baseSddVersion: record.sddVersion,
      shippedSddVersion: SDD_CORE_VERSION,
      state,
      baseSnapshotMissing,
      upstreamDiff,
      localDiff,
      fallbackDiff,
    });
  }

  return { version: 1, sddVersion: SDD_CORE_VERSION, files };
}

export function formatTemplateDiffReport(report: TemplateDiffReport): string {
  const lines: string[] = [];
  if (report.files.length === 0) {
    lines.push("No upstream template changes since the recorded base.");
    return `${lines.join("\n")}\n`;
  }
  for (const file of report.files) {
    lines.push(`${file.path}  (${file.baseSddVersion} → ${file.shippedSddVersion}, ${file.state})`);
    if (file.baseSnapshotMissing) {
      lines.push(
        `Note: base snapshot missing for recorded base (SDD ${file.baseSddVersion}); showing local → shipped.`,
      );
      if (file.fallbackDiff) {
        lines.push(file.fallbackDiff.trimEnd());
      }
    } else {
      if (file.upstreamDiff) {
        lines.push("Upstream (base → shipped):");
        lines.push(file.upstreamDiff.trimEnd());
      }
      if (file.localDiff) {
        lines.push("Local edits (base → yours):");
        lines.push(file.localDiff.trimEnd());
      }
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}
