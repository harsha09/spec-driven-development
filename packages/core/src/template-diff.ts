import { lstat } from "node:fs/promises";
import { join } from "pathe";
import { pathExists, readText } from "./fs.js";
import {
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
  upstreamDiff: string;
  localDiff: string;
}

export interface TemplateDiffReport {
  version: 1;
  sddVersion: string;
  files: TemplateDiffEntry[];
}

function kindForPath(projectRelative: string): GeneratedFileKind | null {
  if (projectRelative.startsWith(".sdd/workflows/")) return "workflow";
  if (projectRelative.startsWith(".sdd/templates/")) return "template";
  if (projectRelative.startsWith(".sdd/roles/")) return "role";
  return null;
}

async function resolveBaseBody(
  projectRoot: string,
  projectRelative: string,
  entryBaseHash: string | undefined,
  shippedContent: string | undefined,
): Promise<string> {
  const snapshot = await readBaseSnapshot(projectRoot, projectRelative);
  if (snapshot !== null && contentHash(snapshot) === entryBaseHash) return snapshot;
  if (
    shippedContent !== undefined &&
    entryBaseHash &&
    contentHash(shippedContent) === entryBaseHash
  ) {
    return shippedContent;
  }
  if (snapshot !== null) return snapshot;
  return shippedContent ?? "";
}

export async function collectTemplateDiffs(
  projectRoot: string,
  filterPath?: string,
): Promise<TemplateDiffReport> {
  const manifest = await loadGeneratedManifest(join(sddRoot(projectRoot), ".generated.json"));
  const shipped = await loadShippedDefaults(projectRoot);
  const files: TemplateDiffEntry[] = [];
  const normalizedFilter = filterPath?.replace(/^\.\//, "");

  for (const [path, record] of Object.entries(manifest.files).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (normalizedFilter && path !== normalizedFilter) continue;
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
    const baseBody = await resolveBaseBody(projectRoot, path, baseHash, shippedDef.content);
    const baseLabel = `base (SDD ${record.sddVersion})`;
    const upstreamDiff = formatUnifiedDiff(
      baseLabel,
      `shipped (SDD ${SDD_CORE_VERSION})`,
      path,
      path,
      baseBody,
      shippedDef.content,
    );
    const localDiff =
      state === "customized"
        ? formatUnifiedDiff(baseLabel, "local", path, path, baseBody, local)
        : "";

    files.push({
      path,
      kind,
      baseSddVersion: record.sddVersion,
      shippedSddVersion: SDD_CORE_VERSION,
      state,
      upstreamDiff,
      localDiff,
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
    if (file.upstreamDiff) {
      lines.push("Upstream (base → shipped):");
      lines.push(file.upstreamDiff.trimEnd());
    }
    if (file.localDiff) {
      lines.push("Local edits (base → yours):");
      lines.push(file.localDiff.trimEnd());
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}
