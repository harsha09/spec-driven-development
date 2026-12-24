import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectTemplateDiffs,
  contentHash,
  defaultTemplatesDir,
  initProject,
  loadGeneratedManifest,
  manifestBaseHash,
  saveGeneratedManifest,
  setManifestFileRecord,
  upgradeProject,
  writeBaseSnapshot,
} from "../index.js";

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
    expect(manifestBaseHash(after.files[relative])).toBe(contentHash(shipped));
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
});
