import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  TemplateDiffPathError,
  collectTemplateDiffs,
  contentHash,
  defaultTemplatesDir,
  initProject,
  loadGeneratedManifest,
  manifestBaseHash,
  manifestFileHash,
  reconcileOneGeneratedFile,
  resolveTemplateDiffFilter,
  saveGeneratedManifest,
  setManifestFileRecord,
  upgradeProject,
  writeBaseSnapshot,
} from "../index.js";
import { hasMergeConflictMarkers } from "../text-diff.js";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function freshProject() {
  const root = await mkdtemp(join(tmpdir(), "sdd-template-diff-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  return root;
}

describe("collectTemplateDiffs", () => {
  it("reports upstream diff and local diff for a customized file", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = `${shipped}\n<!-- recorded-base -->\n`;
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const recorded = contentHash(oldBase);
    const local = `${oldBase}\n# team tweak\n`;
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: recorded,
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const report = await collectTemplateDiffs(root, relative);
    expect(report.files).toHaveLength(1);
    const entry = report.files[0]!;
    expect(entry.baseSddVersion).toBe("0.24.0");
    expect(entry.shippedSddVersion).toMatch(/\d+\.\d+\.\d+/);
    expect(entry.state).toBe("customized");
    expect(entry.upstreamDiff).toContain("shipped (SDD");
    expect(entry.localDiff).toContain("local");
    expect(entry.baseSnapshotMissing).toBe(false);
  });

  it("resolves bare filenames when unambiguous", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const resolved = await resolveTemplateDiffFilter(root, "intent.md");
    expect(resolved).toBe(relative);
  });

  it("rejects traversal and unknown paths", async () => {
    const root = await freshProject();
    await expect(collectTemplateDiffs(root, "../secret")).rejects.toBeInstanceOf(
      TemplateDiffPathError,
    );
    await expect(collectTemplateDiffs(root, "not-a-real-template.md")).rejects.toMatchObject({
      code: "unknown_path",
    });
  });

  it("uses local→shipped fallback when the base snapshot is missing", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = `${shipped}\n<!-- gone-base -->\n`;
    const recorded = contentHash(oldBase);
    await writeFile(join(root, relative), oldBase);
    manifest.files[relative] = {
      hash: recorded,
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);
    await rm(join(root, ".sdd/.generated-bases"), { recursive: true, force: true });

    const report = await collectTemplateDiffs(root, relative);
    expect(report.files).toHaveLength(1);
    const entry = report.files[0]!;
    expect(entry.baseSnapshotMissing).toBe(true);
    expect(entry.upstreamDiff).toBe("");
    expect(entry.fallbackDiff).toContain("shipped (SDD");
  });
});

describe("upgradeProject --review", () => {
  it("updates stock files and merges non-conflicting customized edits", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = `${shipped}\n<!-- old-base -->\n`;
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = `${oldBase}\n# footer\n`;
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const result = await upgradeProject({ projectRoot: root, review: true });
    expect(result.ok).toBe(true);
    const body = await readFile(join(root, relative), "utf8");
    expect(body).toContain("# footer");
    expect(body).not.toContain("old-base");
    expect(result.files.some((f) => f.path === relative && f.action === "merged")).toBe(true);
    const after = await loadGeneratedManifest(manifestPath);
    const diskBody = await readFile(join(root, relative), "utf8");
    const shippedHash = contentHash(shipped);
    expect(manifestBaseHash(after.files[relative])).toBe(shippedHash);
    expect(manifestFileHash(after.files[relative])).toBe(shippedHash);
    expect(contentHash(diskBody)).not.toBe(shippedHash);
    expect(diskBody).toContain("# footer");
  });

  it("does not clobber merged customizations on later upgrade, review, or init --force", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const shippedHash = contentHash(shipped);
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = `${shipped}\n<!-- old-base -->\n`;
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = `${oldBase}\n# team footer\n`;
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const merged = await upgradeProject({ projectRoot: root, review: true });
    expect(merged.ok).toBe(true);
    const keptBody = await readFile(join(root, relative), "utf8");
    expect(keptBody).toContain("# team footer");

    const afterMerge = await loadGeneratedManifest(manifestPath);
    expect(manifestFileHash(afterMerge.files[relative])).toBe(shippedHash);
    expect(contentHash(keptBody)).not.toBe(shippedHash);

    const plain = await upgradeProject({ projectRoot: root });
    expect(plain.refreshed).not.toContain(relative);
    expect(await readFile(join(root, relative), "utf8")).toBe(keptBody);

    const reviewAgain = await upgradeProject({ projectRoot: root, review: true });
    expect(reviewAgain.refreshed).not.toContain(relative);
    expect(await readFile(join(root, relative), "utf8")).toBe(keptBody);

    await initProject({ projectRoot: root, agents: false, force: true });
    expect(await readFile(join(root, relative), "utf8")).toBe(keptBody);

    const v3Shipped = `${shipped}\n<!-- upstream-v3 -->\n`;
    const manifestV3 = await loadGeneratedManifest(manifestPath);
    const one = await reconcileOneGeneratedFile(root, relative, v3Shipped, manifestV3, true);
    expect(one.kind).toBe("kept");
    expect(await readFile(join(root, relative), "utf8")).toBe(keptBody);
  });

  it("keeps stock manifest hash after --accept-local on a customized pending file", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const shippedHash = contentHash(shipped);
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = `${shipped}\n<!-- base -->\n`;
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = `${oldBase}\n# local only\n`;
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const result = await upgradeProject({
      projectRoot: root,
      review: true,
      acceptLocal: true,
    });
    expect(result.ok).toBe(true);
    expect(result.files.some((f) => f.path === relative && f.action === "accepted-local")).toBe(
      true,
    );
    expect(result.files.some((f) => f.path === relative && f.action === "resolved")).toBe(false);
    const after = await loadGeneratedManifest(manifestPath);
    expect(manifestFileHash(after.files[relative])).toBe(shippedHash);
    expect(await readFile(join(root, relative), "utf8")).toContain("# local only");
  });

  it("exits not-ok on conflict unless sidecar-new is used", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const conflict = await upgradeProject({ projectRoot: root, review: true });
    expect(conflict.ok).toBe(false);
    const body = await readFile(join(root, relative), "utf8");
    expect(body).toContain("<<<<<<< local");

    const root2 = await freshProject();
    const manifest2 = await loadGeneratedManifest(join(root2, ".sdd/.generated.json"));
    setManifestFileRecord(manifest2, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root2, relative, oldBase);
    await writeFile(join(root2, relative), local);
    manifest2.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(join(root2, ".sdd/.generated.json"), manifest2);
    const sidecar = await upgradeProject({
      projectRoot: root2,
      review: true,
      sidecarNew: true,
    });
    expect(sidecar.ok).toBe(false);
    expect(await readFile(join(root2, relative), "utf8")).toBe(local);
    await readFile(join(root2, `${relative}.new`), "utf8");
  });

  it("does not merge or advance baseHash when the base snapshot is missing", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = `${shipped}\n<!-- missing -->\n`;
    await writeFile(join(root, relative), `${oldBase}\n# local\n`);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);
    await rm(join(root, ".sdd/.generated-bases"), { recursive: true, force: true });

    const result = await upgradeProject({ projectRoot: root, review: true });
    expect(result.ok).toBe(false);
    expect(result.files.some((f) => f.path === relative && f.action === "missing-base")).toBe(true);
    expect(await readFile(join(root, relative), "utf8")).toContain("# local");
    const after = await loadGeneratedManifest(manifestPath);
    expect(manifestBaseHash(after.files[relative])).toBe(contentHash(oldBase));
    await readFile(join(root, `${relative}.new`), "utf8");
  });

  it("does not re-merge when conflict markers remain", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const first = await upgradeProject({ projectRoot: root, review: true });
    expect(first.ok).toBe(false);
    const withMarkers = await readFile(join(root, relative), "utf8");
    expect(hasMergeConflictMarkers(withMarkers)).toBe(true);

    const second = await upgradeProject({ projectRoot: root, review: true });
    expect(second.ok).toBe(false);
    expect(second.files.some((f) => f.path === relative && f.action === "still-conflicted")).toBe(
      true,
    );
    const again = await readFile(join(root, relative), "utf8");
    expect(again.split("<<<<<<< local").length).toBe(withMarkers.split("<<<<<<< local").length);
  });

  it("advances the manifest after manual conflict resolution", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);
    await upgradeProject({ projectRoot: root, review: true });

    const manual = `${shipped.replace("# Intent", "# Intent RESOLVED")}\n`;
    await writeFile(join(root, relative), manual);

    const third = await upgradeProject({ projectRoot: root, review: true });
    expect(third.ok).toBe(true);
    expect(third.files.some((f) => f.path === relative && f.action === "resolved")).toBe(true);
    const after = await loadGeneratedManifest(manifestPath);
    expect(manifestBaseHash(after.files[relative])).toBe(contentHash(shipped));
    expect(after.files[relative]?.reviewConflict).toBeUndefined();
  });

  it("does not auto-resolve while a sidecar .new remains from --sidecar-new", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);
    const baseHashBefore = manifestBaseHash(manifest.files[relative]);

    const first = await upgradeProject({
      projectRoot: root,
      review: true,
      sidecarNew: true,
    });
    expect(first.ok).toBe(false);
    expect(first.files.some((f) => f.path === relative && f.action === "sidecar")).toBe(true);
    expect(await readFile(join(root, `${relative}.new`), "utf8")).toContain("<<<<<<< local");

    const secondSidecar = await upgradeProject({
      projectRoot: root,
      review: true,
      sidecarNew: true,
    });
    expect(secondSidecar.ok).toBe(false);
    expect(
      secondSidecar.files.some((f) => f.path === relative && f.action === "sidecar-exists"),
    ).toBe(true);
    const afterSidecar = await loadGeneratedManifest(manifestPath);
    expect(manifestBaseHash(afterSidecar.files[relative])).toBe(baseHashBefore);
    expect(afterSidecar.files[relative]?.reviewConflict).toBe(true);

    const plainReview = await upgradeProject({ projectRoot: root, review: true });
    expect(plainReview.ok).toBe(false);
    expect(
      plainReview.files.some((f) => f.path === relative && f.action === "sidecar-exists"),
    ).toBe(true);
    const afterPlain = await loadGeneratedManifest(manifestPath);
    expect(manifestBaseHash(afterPlain.files[relative])).toBe(baseHashBefore);
  });

  it("resolves a sidecar-new conflict after editing the original and deleting .new", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const shippedHash = contentHash(shipped);
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);

    const first = await upgradeProject({
      projectRoot: root,
      review: true,
      sidecarNew: true,
    });
    expect(first.ok).toBe(false);
    expect(first.files.some((f) => f.path === relative && f.action === "sidecar")).toBe(true);
    expect((await loadGeneratedManifest(manifestPath)).files[relative]?.reviewConflict).toBe(true);

    const manual = shipped.replace("# Intent", "# Intent RESOLVED");
    await writeFile(join(root, relative), manual);
    await rm(join(root, `${relative}.new`));

    const finished = await upgradeProject({ projectRoot: root, review: true });
    expect(finished.ok).toBe(true);
    expect(finished.files.some((f) => f.path === relative && f.action === "resolved")).toBe(true);
    expect(await readFile(join(root, relative), "utf8")).toBe(manual);
    expect(hasMergeConflictMarkers(manual)).toBe(false);
    const after = await loadGeneratedManifest(manifestPath);
    expect(manifestBaseHash(after.files[relative])).toBe(shippedHash);
    expect(manifestFileHash(after.files[relative])).toBe(shippedHash);
    expect(after.files[relative]?.reviewConflict).toBeUndefined();
  });

  it("refuses --accept-local while a sidecar .new is still present", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);
    await upgradeProject({ projectRoot: root, review: true, sidecarNew: true });

    const blocked = await upgradeProject({
      projectRoot: root,
      review: true,
      acceptLocal: true,
    });
    expect(blocked.ok).toBe(false);
    const entry = blocked.files.find((f) => f.path === relative);
    expect(entry?.action).toBe("sidecar-exists");
    expect(entry?.detail).toMatch(/delete the \.new sidecar first/i);
  });

  it("does not overwrite an existing .new sidecar", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const oldBase = shipped.replace("# Intent", "# Intent OLD");
    setManifestFileRecord(manifest, relative, oldBase, { sddVersion: "0.24.0" });
    await writeBaseSnapshot(root, relative, oldBase);
    const local = shipped.replace("# Intent", "# Intent LOCAL");
    await writeFile(join(root, relative), local);
    manifest.files[relative] = {
      hash: contentHash(oldBase),
      baseHash: contentHash(oldBase),
      sddVersion: "0.24.0",
    };
    await saveGeneratedManifest(manifestPath, manifest);
    await writeFile(join(root, `${relative}.new`), "sidecar sentinel\n");

    const result = await upgradeProject({
      projectRoot: root,
      review: true,
      sidecarNew: true,
    });
    expect(result.ok).toBe(false);
    expect(result.files.some((f) => f.path === relative && f.action === "sidecar-exists")).toBe(
      true,
    );
    expect(await readFile(join(root, `${relative}.new`), "utf8")).toBe("sidecar sentinel\n");
  });

  it("does not run --review update twice on paths already refreshed by reconcile", async () => {
    const root = await freshProject();
    const relative = ".sdd/templates/intent.md";
    const shipped = await readFile(join(defaultTemplatesDir(), "intent.md"), "utf8");
    const manifestPath = join(root, ".sdd/.generated.json");
    const manifest = await loadGeneratedManifest(manifestPath);
    const stale = `${shipped}\n<!-- stale stock -->\n`;
    await writeFile(join(root, relative), stale);
    const staleHash = contentHash(stale);
    manifest.files[relative] = { hash: staleHash, baseHash: staleHash, sddVersion: "0.24.0" };
    await writeBaseSnapshot(root, relative, stale);
    await saveGeneratedManifest(manifestPath, manifest);

    const result = await upgradeProject({ projectRoot: root, review: true });
    expect(result.ok).toBe(true);
    expect(result.refreshed.filter((p) => p === relative)).toHaveLength(1);
    expect(result.files.filter((f) => f.path === relative)).toHaveLength(0);
    expect(await readFile(join(root, relative), "utf8")).toBe(shipped);
  });
});
