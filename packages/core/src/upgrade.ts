import { join } from "pathe";
import { defaultTemplatesDir, defaultWorkflowsDir } from "./defaults.js";
import { pathExists, readText, writeText } from "./fs.js";
import {
  type KeptFile,
  acknowledgeShippedGeneratedBase,
  contentHash,
  loadGeneratedManifest,
  manifestFileHash,
  reconcileGeneratedTree,
  reconcileManifestShippedFiles,
  saveGeneratedManifest,
  setManifestFileRecord,
  setManifestReviewConflict,
  writeBaseSnapshot,
} from "./generated.js";
import { repairRequiredIgnores } from "./init.js";
import { sddRoot, templatesDir, workflowsDir } from "./paths.js";
import { loadShippedDefaults } from "./shipped-defaults.js";
import { collectTemplateDiffs, resolveBaseBody } from "./template-diff.js";
import { hasMergeConflictMarkers, threeWayMerge } from "./text-diff.js";

export interface UpgradeOptions {
  projectRoot: string;
  review?: boolean;
  /** When true, write conflicted merges to `<path>.new` and leave the original untouched. */
  sidecarNew?: boolean;
  /** Keep local bodies for pending upstream files and advance the manifest base. */
  acceptLocal?: boolean;
}

export interface UpgradeFileResult {
  path: string;
  action:
    | "updated"
    | "merged"
    | "conflict"
    | "kept"
    | "sidecar"
    | "sidecar-exists"
    | "missing-base"
    | "still-conflicted"
    | "resolved"
    | "accepted-local";
  detail?: string;
}

export interface UpgradeResult {
  refreshed: string[];
  kept: KeptFile[];
  files: UpgradeFileResult[];
  ok: boolean;
  customizedKept: number;
}

async function writeSidecarIfMissing(
  projectRoot: string,
  projectRelative: string,
  body: string,
): Promise<"written" | "exists"> {
  const path = join(projectRoot, `${projectRelative}.new`);
  if (await pathExists(path)) return "exists";
  await writeText(path, body);
  return "written";
}

function sidecarExistsDetail(acceptLocal: boolean): string {
  if (acceptLocal) {
    return "delete the .new sidecar first, then re-run with --accept-local";
  }
  return "sidecar .new already exists — compare, apply your edits, or delete it";
}

export async function upgradeProject(opts: UpgradeOptions): Promise<UpgradeResult> {
  const { projectRoot, review = false, sidecarNew = false, acceptLocal = false } = opts;
  const manifestPath = join(sddRoot(projectRoot), ".generated.json");
  const manifest = await loadGeneratedManifest(manifestPath);
  const shipped = await loadShippedDefaults(projectRoot);
  const shippedContent = new Map([...shipped.entries()].map(([path, def]) => [path, def.content]));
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

  const roleResult = await reconcileManifestShippedFiles(
    projectRoot,
    manifest,
    shippedContent,
    ".sdd/roles/",
    true,
  );
  refreshed.push(...roleResult.refreshed);
  kept.push(...roleResult.kept);

  const refreshedSet = new Set(refreshed);
  const customizedKept = kept.filter((k) => k.reason === "edited").length;

  if (review) {
    const pending = await collectTemplateDiffs(projectRoot, undefined, {
      manifest,
      skipPaths: refreshedSet,
    });
    for (const entry of pending.files) {
      const shippedDef = shipped.get(entry.path);
      if (!shippedDef) continue;
      const record = manifest.files[entry.path];
      if (!record) continue;
      const dest = join(projectRoot, entry.path);
      const sidecarPath = join(projectRoot, `${entry.path}.new`);
      if (await pathExists(sidecarPath)) {
        ok = false;
        files.push({
          path: entry.path,
          action: "sidecar-exists",
          detail: sidecarExistsDetail(acceptLocal),
        });
        continue;
      }

      const local = await readText(dest);
      const currentHash = contentHash(local);
      const manifestHash = manifestFileHash(record);

      if (hasMergeConflictMarkers(local)) {
        ok = false;
        setManifestReviewConflict(manifest, entry.path, true);
        files.push({
          path: entry.path,
          action: "still-conflicted",
          detail: "conflict markers present — edit or resolve, then re-run",
        });
        continue;
      }

      if (record.reviewConflict) {
        acknowledgeShippedGeneratedBase(manifest, entry.path, shippedDef.content, {
          clearReviewConflict: true,
        });
        await writeBaseSnapshot(projectRoot, entry.path, shippedDef.content);
        files.push({ path: entry.path, action: "resolved" });
        continue;
      }

      if (acceptLocal && currentHash !== manifestHash) {
        acknowledgeShippedGeneratedBase(manifest, entry.path, shippedDef.content, {
          clearReviewConflict: true,
        });
        await writeBaseSnapshot(projectRoot, entry.path, shippedDef.content);
        files.push({ path: entry.path, action: "accepted-local" });
        continue;
      }

      if (currentHash === manifestHash) {
        await writeText(dest, shippedDef.content);
        setManifestFileRecord(manifest, entry.path, shippedDef.content, {
          clearReviewConflict: true,
        });
        await writeBaseSnapshot(projectRoot, entry.path, shippedDef.content);
        if (!refreshedSet.has(entry.path)) {
          refreshed.push(entry.path);
          refreshedSet.add(entry.path);
        }
        files.push({ path: entry.path, action: "updated" });
        continue;
      }

      const baseBody = await resolveBaseBody(projectRoot, entry.path, record.baseHash);
      if (baseBody === null) {
        ok = false;
        const sidecarRel = `${entry.path}.new`;
        const wrote = await writeSidecarIfMissing(projectRoot, entry.path, shippedDef.content);
        if (wrote === "exists") {
          files.push({
            path: entry.path,
            action: "sidecar-exists",
            detail: sidecarExistsDetail(acceptLocal),
          });
        } else {
          files.push({
            path: entry.path,
            action: "missing-base",
            detail: `wrote ${sidecarRel} (shipped body; base snapshot missing — merge skipped)`,
          });
        }
        continue;
      }

      const { merged, conflict } = threeWayMerge(baseBody, local, shippedDef.content);
      if (conflict) {
        ok = false;
        setManifestReviewConflict(manifest, entry.path, true);
        if (sidecarNew) {
          const wrote = await writeSidecarIfMissing(projectRoot, entry.path, merged);
          if (wrote === "exists") {
            files.push({
              path: entry.path,
              action: "sidecar-exists",
              detail: sidecarExistsDetail(acceptLocal),
            });
          } else {
            files.push({
              path: entry.path,
              action: "sidecar",
              detail:
                "compare the .new sidecar, edit this file, delete the sidecar, then re-run `sdd upgrade --review` (or use --accept-local)",
            });
          }
        } else {
          await writeText(dest, merged);
          files.push({ path: entry.path, action: "conflict" });
        }
        continue;
      }

      await writeText(dest, merged);
      acknowledgeShippedGeneratedBase(manifest, entry.path, shippedDef.content, {
        clearReviewConflict: true,
      });
      await writeBaseSnapshot(projectRoot, entry.path, shippedDef.content);
      files.push({ path: entry.path, action: "merged" });
    }
  }

  await saveGeneratedManifest(manifestPath, manifest);
  await repairRequiredIgnores(projectRoot);

  return { refreshed, kept, files, ok, customizedKept };
}
