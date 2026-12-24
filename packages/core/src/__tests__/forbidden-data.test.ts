import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadForbiddenTermPatterns,
  runForbiddenDataCheck,
  scanTrackedFilesForForbiddenTerms,
} from "../forbidden-data.js";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function git(root: string, args: string[]) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

async function gitRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sdd-forbidden-"));
  temps.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  return root;
}

describe("forbidden data guard", () => {
  it("loads patterns from env and file, ignoring comments", () => {
    const patterns = loadForbiddenTermPatterns(" Acme ,\n# secret\nfoo", undefined);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]!.test("uses acme here")).toBe(true);
    expect(patterns[1]!.test("foo")).toBe(true);
  });

  it("ignores comma-separated words on env comment lines", () => {
    const patterns = loadForbiddenTermPatterns("active\n# ghost, phantom", undefined);
    expect(patterns).toHaveLength(1);
    expect(patterns[0]!.test("active")).toBe(true);
    expect(patterns.some((p) => p.test("phantom"))).toBe(false);
  });

  it("keeps commas inside a local file line as one term", async () => {
    const path = join(tmpdir(), `forbidden-terms-${Date.now()}.local`);
    await writeFile(path, "# do not ban: foo, bar\nAcme, Widget Inc.\n", "utf8");
    const patterns = loadForbiddenTermPatterns(undefined, path);
    expect(patterns).toHaveLength(1);
    expect(patterns[0]!.test("say Acme, Widget Inc. here")).toBe(true);
    expect(patterns[0]!.test("Acme only")).toBe(false);
    await rm(path, { force: true });
  });

  it("reports file and line without printing the forbidden value", async () => {
    const root = await gitRepo();
    const secret = "TOP_SECRET_MARKER_XYZ";
    await writeFile(join(root, "fixture.txt"), `ok line\ncontains ${secret} here\n`, "utf8");
    git(root, ["add", "fixture.txt"]);
    git(root, ["commit", "-q", "-m", "add"]);

    const patterns = loadForbiddenTermPatterns(secret, undefined);
    const hits = await scanTrackedFilesForForbiddenTerms(root, patterns);
    expect(hits).toEqual([{ file: "fixture.txt", line: 2 }]);

    const prior = process.env.SDD_FORBIDDEN_TERMS;
    process.env.SDD_FORBIDDEN_TERMS = secret;
    try {
      const result = await runForbiddenDataCheck(root);
      expect(result.ok).toBe(false);
      expect(result.stdout).toBe("forbidden personal data: fixture.txt:2");
      expect(result.stdout).not.toContain(secret);
    } finally {
      if (prior === undefined) process.env.SDD_FORBIDDEN_TERMS = undefined;
      else process.env.SDD_FORBIDDEN_TERMS = prior;
    }
  });

  it("is a no-op when no terms are configured", async () => {
    const root = await gitRepo();
    await writeFile(join(root, "a.txt"), "anything\n", "utf8");
    git(root, ["add", "a.txt"]);
    git(root, ["commit", "-q", "-m", "add"]);
    const result = await runForbiddenDataCheck(root);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
  });
});
