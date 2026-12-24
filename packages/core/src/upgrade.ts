import { join } from "pathe";
import { defaultTemplatesDir, defaultWorkflowsDir } from "./defaults.js";
import { readText, writeText } from "./fs.js";
import {
  type KeptFile,
  contentHash,
  loadGeneratedManifest,
  manifestFileHash,
  readBaseSnapshot,
  reconcileGeneratedTree,
  saveGeneratedManifest,
  setManifestFileRecord,
  writeBaseSnapshot,
} from "./generated.js";
import { repairRequiredIgnores } from "./init.js";
import { sddRoot, templatesDir, workflowsDir } from "./paths.js";
import { loadShippedDefaults } from "./shipped-defaults.js";
import { collectTemplateDiffs } from "./template-diff.js";
import { threeWayMerge } from "./text-diff.js";

export interface UpgradeOptions {
  projectRoot: string;
  review?: boolean;
  /** When true, write conflicted merges to `<path>.new` and leave the original untouched. */
  sidecarNew?: boolean;
}

export interface UpgradeFileResult {
  path: string;
  action: "updated" | "merged" | "conflict" | "kept" | "sidecar";
  detail?: string;
}

export interface UpgradeResult {
  refreshed: string[];
  kept: KeptFile[];
  files: UpgradeFileResult[];
  ok: boolean;
}

async function resolveBaseBody(
  projectRoot: string,
  projectRelative: string,
  baseHash: string,
  shippedContent: string,
): Promise<string> {
  const snapshot = await readBaseSnapshot(projectRoot, projectRelative);
  if (snapshot !== null && contentHash(snapshot) === baseHash) return snapshot;
  if (contentHash(shippedContent) === baseHash) return shippedContent;
  if (snapshot !== null) return snapshot;
  return shippedContent;
}

export async function upgradeProject(opts: UpgradeOptions): Promise<UpgradeResult> {
  const { projectRoot, review = false, sidecarNew = false } = opts;
  const manifestPath = join(sddRoot(projectRoot), ".generated.json");
  const manifest = await loadGeneratedManifest(manifestPath);
  const shipped = await loadShippedDefaults(projectRoot);
  const refreshed: string[] = [];
  const kept: KeptFile[] = [];
  const files: UpgradeFileResult[] = [];
  let ok = true;

  const wfResult = await reconcileGeneratedTree(
    projectRoot,
    defaultWorkflowsDir(),
    workflowsDir(projectRoot),
    ".sdd/workflows",
    manifest,
    true,
  );
  refreshed.push(...wfResult.refreshed);
  kept.push(...wfResult.kept);

  const tResult = await reconcileGeneratedTree(
    projectRoot,
    defaultTemplatesDir(),
    templatesDir(projectRoot),
    ".sdd/templates",
    manifest,
    true,
  );
  refreshed.push(...tResult.refreshed);
  kept.push(...tResult.kept);

  if (review) {
    const pending = await collectTemplateDiffs(projectRoot);
    for (const entry of pending.files) {
      const shippedDef = shipped.get(entry.path);
      if (!shippedDef) continue;
      const record = manifest.files[entry.path];
      if (!record) continue;
      const dest = join(projectRoot, entry.path);
      const local = await readText(dest);
      const currentHash = contentHash(local);
      const manifestHash = manifestFileHash(record);

      if (currentHash === manifestHash) {
        await writeText(dest, shippedDef.content);
        setManifestFileRecord(manifest, entry.path, shippedDef.content);
        await writeBaseSnapshot(projectRoot, entry.path, shippedDef.content);
        refreshed.push(entry.path);
        files.push({ path: entry.path, action: "updated" });
        continue;
      }

      const baseBody = await resolveBaseBody(
        projectRoot,
        entry.path,
        record.baseHash,
        shippedDef.content,
      );
      const { merged, conflict } = threeWayMerge(baseBody, local, shippedDef.content);
      if (conflict) {
        ok = false;
        if (sidecarNew) {
          await writeText(`${dest}.new`, merged);
          files.push({
            path: entry.path,
            action: "sidecar",
            detail: `${entry.path}.new`,
          });
        } else {
          await writeText(dest, merged);
          files.push({ path: entry.path, action: "conflict" });
        }
        continue;
      }

      await writeText(dest, merged);
      setManifestFileRecord(manifest, entry.path, merged, { baseBody: shippedDef.content });
      await writeBaseSnapshot(projectRoot, entry.path, shippedDef.content);
      files.push({ path: entry.path, action: "merged" });
    }
  }

  await saveGeneratedManifest(manifestPath, manifest);
  await repairRequiredIgnores(projectRoot);

  const uniqueRefreshed = [...new Set(refreshed)];
  return { refreshed: uniqueRefreshed, kept, files, ok };
}
