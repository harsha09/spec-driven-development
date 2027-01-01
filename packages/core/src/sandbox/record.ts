/**
 * One sandbox record and its git worktree. Opening also leases a port range
 * and a build slot. Commands run through `sandbox/exec.ts`.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "pathe";
import { z } from "zod";
import { loadChangeMeta } from "../change-context.js";
import { loadConfig } from "../config.js";
import { getHeadSha } from "../git-head.js";
import {
  type LeaseInspection,
  type SandboxLease,
  allocateLease,
  inspectLeases,
  pruneLeases,
  releaseLease,
} from "./lease.js";
import { createLock, releaseLock } from "./lock.js";
import { type SandboxProfile, loadSandboxProfile } from "./profile.js";

const RECORD_FILE = "record.json";
const WORKTREE_DIR = "worktree";
const IGNORE_LINE = "sandboxes/";
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,120}$/;
const LEAVE = "A sandbox path cannot leave the repository.\n";

const STATUSES = ["opening", "ready", "running", "needs-input", "failed", "closed"] as const;

export type SandboxStatus = (typeof STATUSES)[number];

export interface SandboxRecord {
  id: string;
  path: string;
  baseSha: string;
  branch: string;
  status: SandboxStatus;
  port: number;
  portEnd: number;
  buildSlot: number;
  buildDir: string;
  leasePid: number;
  env: SandboxLease["env"];
  profile: SandboxProfile;
}

export interface SandboxCommandResult {
  exitCode: number;
  stdout: string;
}

const SandboxRecordSchema = z.preprocess(
  (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return input;
    if ("profile" in input && input.profile !== undefined) return input;
    return {
      ...input,
      profile: {
        name: "devbox",
        env: ["PATH"],
        caches: [],
        network: [],
        commands: [],
        boot: null,
        ready: null,
        drive: null,
        screens: [],
        checks: [],
      },
    };
  },
  z
    .object({
      id: z.string(),
      path: z.string(),
      baseSha: z.string().regex(SHA),
      branch: z.string().min(1),
      status: z.enum(STATUSES),
      port: z.number().int(),
      portEnd: z.number().int(),
      buildSlot: z.number().int(),
      buildDir: z.string(),
      leasePid: z.number().int(),
      env: z
        .object({
          PORT: z.string(),
          CARGO_TARGET_DIR: z.string(),
        })
        .strict(),
      profile: z
        .object({
          name: z.enum(["workspace", "devbox", "read-only"]),
          env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)),
          caches: z.array(z.string()),
          network: z.array(z.string()),
          commands: z.array(z.string()).default([]),
          boot: z.string().nullable().default(null),
          ready: z.string().nullable().default(null),
          drive: z.string().nullable().default(null),
          screens: z.array(z.string()).default([]),
          checks: z.array(z.string()).default([]),
        })
        .strict(),
    })
    .strict(),
);

type Anchored =
  | { ok: true; path: string }
  | { ok: false; missing: true }
  | { ok: false; error: string };

type WorktreeKind = "absent" | "partial" | "ours" | "escape";

function ok(stdout: string): SandboxCommandResult {
  return { exitCode: 0, stdout };
}

function fail(stdout: string): SandboxCommandResult {
  return { exitCode: 1, stdout };
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String(err.code) : "";
}

function isEnoent(err: unknown): boolean {
  return !!err && typeof err === "object" && "code" in err && err.code === "ENOENT";
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function sandboxIdError(id: string): string | null {
  if (
    id === "." ||
    id === ".." ||
    id.includes("..") ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("\0")
  ) {
    return "A sandbox id cannot contain a path separator.\n";
  }
  if (!ID_RE.test(id)) return "A sandbox id is not valid.\n";
  return null;
}

function worktreeRel(id: string): string {
  return `.sdd/sandboxes/${id}/${WORKTREE_DIR}`;
}

function stale(id: string): string {
  return `Sandbox ${id} is stale. Close it with sdd sandbox close ${id}.\n`;
}

function git(
  cwd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === "GIT_DIR" || key === "GIT_WORK_TREE" || value === undefined) continue;
    env[key] = value;
  }
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function readNoFollow(file: string): Promise<string | null> {
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await fh.readFile({ encoding: "utf8" });
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

const LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 20;
const heldSandboxLocks = new Map<string, number>();
let recordTempSeq = 0;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function nextRecordTempName(): string {
  recordTempSeq += 1;
  return `.${RECORD_FILE}.${process.pid}.${recordTempSeq}.${randomBytes(8).toString("hex")}.tmp`;
}

function repoFromRecordDir(recordDir: string): { repo: string; id: string } | null {
  const id = basename(recordDir);
  const sandboxes = dirname(recordDir);
  if (basename(sandboxes) !== "sandboxes") return null;
  const sdd = dirname(sandboxes);
  if (basename(sdd) !== ".sdd") return null;
  return { repo: dirname(sdd), id };
}

async function withSandboxLock<T>(
  repo: string,
  id: string,
  body: () => Promise<T>,
  failLock: (message: string) => T,
  create = true,
): Promise<T> {
  const sandboxes = await anchor(repo, [".sdd", "sandboxes"], create);
  if (!sandboxes.ok) {
    return failLock("error" in sandboxes ? sandboxes.error : LEAVE);
  }
  const lockPath = join(sandboxes.path, `.lock-${id}`);
  const held = heldSandboxLocks.get(lockPath) ?? 0;
  if (held > 0) {
    heldSandboxLocks.set(lockPath, held + 1);
    try {
      return await body();
    } finally {
      const next = (heldSandboxLocks.get(lockPath) ?? 1) - 1;
      if (next <= 0) heldSandboxLocks.delete(lockPath);
      else heldSandboxLocks.set(lockPath, next);
    }
  }
  const started = Date.now();
  let release: (() => Promise<void>) | null = null;
  while (Date.now() - started < LOCK_WAIT_MS) {
    const created = await createLock(lockPath);
    if (created === "error") return failLock(LEAVE);
    if (created === "ok") {
      release = () => releaseLock(lockPath);
      break;
    }
    await delay(LOCK_POLL_MS);
  }
  if (!release) return failLock(`Sandbox ${id} is busy. Try again.\n`);
  heldSandboxLocks.set(lockPath, 1);
  try {
    return await body();
  } finally {
    heldSandboxLocks.delete(lockPath);
    await release();
  }
}

async function writeNoFollow(file: string, body: string, create: boolean): Promise<boolean> {
  const flags = create
    ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
    : constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW;
  try {
    const fh = await open(file, flags, 0o644);
    try {
      await fh.writeFile(body, "utf8");
    } finally {
      await fh.close();
    }
    return true;
  } catch {
    return false;
  }
}

async function anchor(repoReal: string, parts: string[], create: boolean): Promise<Anchored> {
  let current = repoReal;
  for (const part of parts) {
    const next = join(current, part);
    let st: Stats;
    try {
      st = await lstat(next);
    } catch (err) {
      if (!isEnoent(err)) throw err;
      if (!create) return { ok: false, missing: true };
      try {
        await mkdir(next, { recursive: true });
      } catch (mkdirErr) {
        if (errnoCode(mkdirErr) !== "EEXIST") throw mkdirErr;
      }
      st = await lstat(next);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: LEAVE };
    const real = await realpath(next);
    const parentReal = await realpath(current);
    if (real !== join(parentReal, part) || !inside(repoReal, real))
      return { ok: false, error: LEAVE };
    current = real;
  }
  return { ok: true, path: current };
}

async function ensureSandboxIgnore(sddReal: string): Promise<string | null> {
  const file = join(sddReal, ".gitignore");
  let exists = false;
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return LEAVE;
    exists = true;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  const original = exists ? await readNoFollow(file) : "";
  if (original === null) return LEAVE;
  const present = new Set(
    original
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
  if (present.has(IGNORE_LINE)) return null;
  let next = original;
  if (next.length > 0 && !next.endsWith("\n")) next += "\n";
  next += `${IGNORE_LINE}\n`;
  if (!(await writeNoFollow(file, next, !exists))) return LEAVE;
  return null;
}

async function resolveBase(
  repo: string,
  branch: string | undefined,
): Promise<{ sha: string; branch: string } | { error: string }> {
  const named = branch?.trim();
  if (named) {
    if (
      named.startsWith("-") ||
      named.includes("\n") ||
      named.includes("\0") ||
      named.includes("..")
    ) {
      return { error: `Change branch ${named} is not in this repository.\n` };
    }
    const found = await git(repo, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${named}^{commit}`,
    ]);
    if (found.code !== 0) return { error: `Change branch ${named} is not in this repository.\n` };
    const sha = found.stdout.trim().toLowerCase();
    if (!SHA.test(sha)) return { error: "Git HEAD is unavailable.\n" };
    return { sha, branch: named };
  }
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return { error: "Git HEAD is unavailable.\n" };
  const sha = head.stdout.trim().toLowerCase();
  if (!SHA.test(sha)) return { error: "Git HEAD is unavailable.\n" };
  const current = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const name = current.code === 0 ? current.stdout.trim() : "HEAD";
  if (!name || name.includes("\n") || name.includes("\0"))
    return { error: "Git HEAD is unavailable.\n" };
  return { sha, branch: name };
}

async function commitExists(repo: string, sha: string): Promise<boolean> {
  if (!SHA.test(sha)) return false;
  const found = await git(repo, ["cat-file", "-e", `${sha}^{commit}`]);
  return found.code === 0;
}

async function registeredWorktree(repo: string, worktreeReal: string): Promise<boolean> {
  const listed = await git(repo, ["worktree", "list", "--porcelain"]);
  if (listed.code !== 0) return false;
  for (const line of listed.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const path = line.slice("worktree ".length).trim();
    try {
      if ((await realpath(path)) === worktreeReal) return true;
    } catch {
      if (path === worktreeReal) return true;
    }
  }
  return false;
}

async function classifyWorktree(repo: string, recordReal: string): Promise<WorktreeKind> {
  const expected = join(recordReal, WORKTREE_DIR);
  let st: Stats;
  try {
    st = await lstat(expected);
  } catch (err) {
    if (isEnoent(err)) return "absent";
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return "escape";
  const real = await realpath(expected);
  if (real !== expected || !inside(recordReal, real) || real === repo) return "escape";
  const top = await git(real, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return "partial";
  let topReal: string;
  try {
    topReal = await realpath(top.stdout.trim());
  } catch {
    return "partial";
  }
  if (topReal === real && (await registeredWorktree(repo, real))) return "ours";
  if (topReal === repo && inside(recordReal, real)) return "partial";
  return "escape";
}

function deletable(
  repo: string,
  sandboxesReal: string,
  recordReal: string,
  target: string,
): boolean {
  if (
    target === repo ||
    target === sandboxesReal ||
    target === recordReal ||
    target === join(repo, ".git")
  ) {
    return false;
  }
  return inside(repo, target) && inside(sandboxesReal, target) && inside(recordReal, target);
}

async function removeWorktree(
  repo: string,
  recordReal: string,
  discard: boolean,
): Promise<string | null> {
  const sandboxes = await anchor(repo, [".sdd", "sandboxes"], false);
  if (!sandboxes.ok) return "error" in sandboxes ? sandboxes.error : LEAVE;
  const expected = join(recordReal, WORKTREE_DIR);
  let st: Stats;
  try {
    st = await lstat(expected);
  } catch (err) {
    if (isEnoent(err)) {
      await git(repo, ["worktree", "prune"]);
      return null;
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    await unlink(expected);
    await git(repo, ["worktree", "prune"]);
    return null;
  }
  if (!st.isDirectory()) {
    await unlink(expected);
    return null;
  }
  const real = await realpath(expected);
  if (!deletable(repo, sandboxes.path, recordReal, real) || real !== expected) return LEAVE;
  const top = await git(real, ["rev-parse", "--show-toplevel"]);
  let topReal = "";
  if (top.code === 0) {
    try {
      topReal = await realpath(top.stdout.trim());
    } catch {
      topReal = "";
    }
    if (topReal !== real && topReal !== repo) return LEAVE;
  }
  if (topReal === real && (await registeredWorktree(repo, real))) {
    const args = discard ? ["worktree", "remove", "--force", real] : ["worktree", "remove", real];
    const removed = await git(repo, args);
    if (removed.code !== 0) return "The sandbox worktree could not be removed.\n";
    try {
      await lstat(expected);
      return "The sandbox worktree could not be removed.\n";
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    await git(repo, ["worktree", "prune"]);
    return null;
  }
  if (topReal === repo || top.code !== 0) {
    await rm(real, { recursive: true, force: true });
    await git(repo, ["worktree", "prune"]);
    return null;
  }
  return LEAVE;
}

async function worktreeHead(recordReal: string): Promise<string | null> {
  const path = join(recordReal, WORKTREE_DIR);
  const found = await git(path, ["rev-parse", "HEAD"]);
  if (found.code !== 0) return null;
  const sha = found.stdout.trim().toLowerCase();
  return SHA.test(sha) ? sha : null;
}

async function addWorktree(
  repo: string,
  recordReal: string,
  sha: string,
): Promise<"ready" | "fail"> {
  const path = join(recordReal, WORKTREE_DIR);
  if (
    (await classifyWorktree(repo, recordReal)) === "ours" &&
    (await worktreeHead(recordReal)) === sha
  ) {
    return "ready";
  }
  await git(repo, ["worktree", "prune"]);
  const added = await git(repo, ["worktree", "add", "--detach", path, sha]);
  const present =
    (await classifyWorktree(repo, recordReal)) === "ours" &&
    (await worktreeHead(recordReal)) === sha;
  if (added.code !== 0) return present ? "ready" : "fail";
  return present ? "ready" : "fail";
}

async function readRecord(recordReal: string): Promise<SandboxRecord | null | "bad"> {
  const raw = await readNoFollow(join(recordReal, RECORD_FILE));
  if (raw === null) {
    try {
      await lstat(join(recordReal, RECORD_FILE));
      return "bad";
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }
  try {
    const parsed = SandboxRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : "bad";
  } catch {
    return "bad";
  }
}

async function cleanStaleRecordTemps(recordReal: string): Promise<void> {
  let names: string[] = [];
  try {
    names = await readdir(recordReal);
  } catch {
    return;
  }
  const pattern = new RegExp(`^\\.${RECORD_FILE}\\.(\\d+)(?:\\.[A-Za-z0-9]+)*\\.tmp$`);
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match?.[1]) continue;
    const pid = Number(match[1]);
    if (runPidAlive(pid)) continue;
    try {
      await unlink(join(recordReal, name));
    } catch (err) {
      if (!isEnoent(err)) {
        // Another writer may already have replaced the temp file.
      }
    }
  }
}

async function writeRecord(recordReal: string, record: SandboxRecord): Promise<boolean> {
  const file = join(recordReal, RECORD_FILE);
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return false;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  await cleanStaleRecordTemps(recordReal);
  const body = `${JSON.stringify(record, null, 2)}\n`;
  for (let attempt = 0; attempt < 8; attempt++) {
    const tmp = join(recordReal, nextRecordTempName());
    try {
      const st = await lstat(tmp);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      continue;
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    if (!(await writeNoFollow(tmp, body, true))) continue;
    try {
      await rename(tmp, file);
      return true;
    } catch (err) {
      try {
        await unlink(tmp);
      } catch {
        // The temp file may already have been renamed or removed.
      }
      if (!isEnoent(err)) throw err;
    }
  }
  return false;
}

async function withLease(
  repo: string,
  record: SandboxRecord,
): Promise<SandboxRecord | { error: string }> {
  const lease = await allocateLease(repo, record.id, record.profile);
  if ("error" in lease) return lease;
  return { ...record, ...lease };
}

async function resume(
  repo: string,
  recordReal: string,
  record: SandboxRecord,
  profile: SandboxProfile,
): Promise<SandboxCommandResult> {
  const id = record.id;
  if (record.path !== worktreeRel(id) || !(await commitExists(repo, record.baseSha)))
    return fail(stale(id));
  if (record.status === "failed" || record.status === "closed") {
    return fail(`Sandbox ${id} is ${record.status}. Close it with sdd sandbox close ${id}.\n`);
  }
  const leased = await withLease(repo, { ...record, profile });
  if ("error" in leased) return fail(leased.error);
  record = leased;
  const kind = await classifyWorktree(repo, recordReal);
  if (record.status === "opening") {
    if (kind === "escape") return fail(LEAVE);
    if (kind === "partial") {
      const removed = await removeWorktree(repo, recordReal, false);
      if (removed) return fail(removed);
    }
    if (kind !== "ours") {
      if ((await addWorktree(repo, recordReal, record.baseSha)) === "fail") {
        return fail("The sandbox worktree could not be created.\n");
      }
    } else if ((await worktreeHead(recordReal)) !== record.baseSha) {
      return fail(stale(id));
    }
    const ready: SandboxRecord = { ...record, status: "ready" };
    if (!(await writeRecord(recordReal, ready))) return fail(LEAVE);
    return ok(`Sandbox ${id} is ready.\n`);
  }
  if (kind !== "ours") return fail(stale(id));
  if (!(await writeRecord(recordReal, record))) return fail(LEAVE);
  return ok(`Sandbox ${id} is ${record.status}.\n`);
}

let openPauseAfterLease: (() => Promise<void>) | null = null;

/** @internal Pause after the lease is allocated and before record.json is written. */
export function __setSandboxOpenPauseForTests(pause: (() => Promise<void>) | null): void {
  openPauseAfterLease = pause;
}

async function createFresh(
  repo: string,
  recordReal: string,
  id: string,
  base: { sha: string; branch: string },
  profile: SandboxProfile,
): Promise<SandboxCommandResult> {
  const kind = await classifyWorktree(repo, recordReal);
  if (kind === "escape") return fail(LEAVE);
  if (kind === "ours" && (await worktreeHead(recordReal)) !== base.sha) return fail(stale(id));
  const lease = await allocateLease(repo, id, profile);
  if ("error" in lease) return fail(lease.error);
  if (openPauseAfterLease) await openPauseAfterLease();
  if (kind === "ours") {
    const ready: SandboxRecord = {
      id,
      path: worktreeRel(id),
      baseSha: base.sha,
      branch: base.branch,
      status: "ready",
      ...lease,
      profile,
    };
    if (!(await writeRecord(recordReal, ready))) return fail(LEAVE);
    return ok(`Sandbox ${id} is ready.\n`);
  }
  if (kind === "partial") {
    const removed = await removeWorktree(repo, recordReal, false);
    if (removed) return fail(removed);
  }
  const opening: SandboxRecord = {
    id,
    path: worktreeRel(id),
    baseSha: base.sha,
    branch: base.branch,
    status: "opening",
    ...lease,
    profile,
  };
  if (!(await writeRecord(recordReal, opening))) return fail(LEAVE);
  if ((await addWorktree(repo, recordReal, base.sha)) === "fail") {
    return fail("The sandbox worktree could not be created.\n");
  }
  const ready: SandboxRecord = { ...opening, status: "ready" };
  if (!(await writeRecord(recordReal, ready))) return fail(LEAVE);
  return ok(`Sandbox ${id} is ready.\n`);
}

async function openLocked(
  repo: string,
  changeId: string,
  branch: string | undefined,
  profile: SandboxProfile,
): Promise<SandboxCommandResult> {
  const existingDir = await anchor(repo, [".sdd", "sandboxes", changeId], false);
  if (existingDir.ok) {
    const existing = await readRecord(existingDir.path);
    if (existing === "bad" || (existing && existing.id !== changeId)) return fail(stale(changeId));
    if (existing) return resume(repo, existingDir.path, existing, profile);
  } else if (!("missing" in existingDir)) {
    return fail(existingDir.error);
  }
  const base = await resolveBase(repo, branch);
  if ("error" in base) return fail(base.error);
  const recordDir = await anchor(repo, [".sdd", "sandboxes", changeId], true);
  if (!recordDir.ok) return fail("error" in recordDir ? recordDir.error : LEAVE);
  return createFresh(repo, recordDir.path, changeId, base, profile);
}

export async function openSandbox(
  projectRoot: string,
  changeId: string,
): Promise<SandboxCommandResult> {
  const idError = sandboxIdError(changeId);
  if (idError) return fail(idError);
  const config = await loadConfig(projectRoot);
  let meta: { branch?: string };
  try {
    meta = await loadChangeMeta(projectRoot, config, changeId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Change not found.";
    return fail(message.endsWith("\n") ? message : `${message}\n`);
  }
  const repo = await realpath(projectRoot);
  const sdd = await anchor(repo, [".sdd"], false);
  if (!sdd.ok) return fail("error" in sdd ? sdd.error : "SDD is not initialized here.\n");
  const ignored = await ensureSandboxIgnore(sdd.path);
  if (ignored) return fail(ignored);
  const profile = await loadSandboxProfile(repo);
  if ("error" in profile) return fail(profile.error);
  const placed = await anchor(repo, [".sdd", "sandboxes", changeId], false);
  if (!placed.ok && !("missing" in placed)) return fail(placed.error);
  if (!placed.ok) {
    const base = await resolveBase(repo, meta.branch);
    if ("error" in base) return fail(base.error);
  }
  return withSandboxLock(
    repo,
    changeId,
    () => openLocked(repo, changeId, meta.branch, profile),
    fail,
  );
}

export async function listSandboxes(projectRoot: string): Promise<SandboxCommandResult> {
  const repo = await realpath(projectRoot);
  const sandboxes = await anchor(repo, [".sdd", "sandboxes"], false);
  if (!sandboxes.ok) {
    if ("missing" in sandboxes) return ok("No sandboxes.\n");
    return fail(sandboxes.error);
  }
  const names = (await readdir(sandboxes.path, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
  const lines: string[] = [];
  for (const id of names) {
    if (sandboxIdError(id)) continue;
    const dir = join(sandboxes.path, id);
    let real: string;
    try {
      real = await realpath(dir);
    } catch {
      continue;
    }
    if (real !== dir || !inside(sandboxes.path, real)) continue;
    const record = await readRecord(real);
    if (!record) lines.push(`${id} opening`);
    else if (record === "bad" || record.id !== id) lines.push(`${id} failed`);
    else lines.push(`${id} ${record.status} ${record.profile.name}`);
  }
  if (lines.length === 0) return ok("No sandboxes.\n");
  return ok(`${lines.join("\n")}\n`);
}

function formatInspection(inspection: LeaseInspection): string {
  const lines: string[] = [];
  for (const row of inspection.leases) {
    lines.push(`${row.id} ${row.state} pid ${row.pid} port ${row.port}`);
  }
  for (const orphan of inspection.orphans) {
    lines.push(`orphan pid ${orphan.pid} port ${orphan.port} id ${orphan.leaseId ?? "?"}`);
  }
  if (lines.length === 0) return "No leases.\n";
  return `${lines.join("\n")}\n`;
}

export async function inspectSandboxes(projectRoot: string): Promise<SandboxCommandResult> {
  const repo = await realpath(projectRoot);
  const inspection = await inspectLeases(repo);
  if ("error" in inspection) return fail(inspection.error);
  return ok(formatInspection(inspection));
}

async function stopIdsForRepo(repo: string): Promise<string[]> {
  const sandboxes = await anchor(repo, [".sdd", "sandboxes"], false);
  if (!sandboxes.ok) return [];
  const stop = new Set<string>();
  const folders = new Set<string>();
  for (const entry of await readdir(sandboxes.path, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (sandboxIdError(entry.name)) continue;
    folders.add(entry.name);
    const lockPath = join(sandboxes.path, `.lock-${entry.name}`);
    const created = await createLock(lockPath);
    if (created !== "ok") continue;
    try {
      const record = await readRecord(join(sandboxes.path, entry.name));
      if (
        record &&
        record !== "bad" &&
        (record.status === "closed" || record.status === "failed")
      ) {
        stop.add(entry.name);
      }
    } finally {
      await releaseLock(lockPath);
    }
  }
  const inspection = await inspectLeases(repo);
  if (!("error" in inspection)) {
    for (const row of inspection.leases) {
      if (!folders.has(row.id)) stop.add(row.id);
    }
  }
  return [...stop];
}

export async function pruneSandboxes(projectRoot: string): Promise<SandboxCommandResult> {
  const repo = await realpath(projectRoot);
  const pruned = await pruneLeases(repo, await stopIdsForRepo(repo));
  if ("error" in pruned) return fail(pruned.error);
  if (pruned.dropped === 0 && pruned.stopped === 0) return ok("Nothing to prune.\n");
  return ok(`Pruned ${pruned.dropped} leases. Stopped ${pruned.stopped} holders.\n`);
}

async function hasLocalEdits(
  repo: string,
  recordReal: string,
): Promise<boolean | "absent" | "symlink"> {
  const expected = join(recordReal, WORKTREE_DIR);
  let st: Stats;
  try {
    st = await lstat(expected);
  } catch (err) {
    if (isEnoent(err)) return "absent";
    throw err;
  }
  if (st.isSymbolicLink()) return "symlink";
  if (!st.isDirectory()) return "absent";
  const real = await realpath(expected);
  if (real !== expected || !inside(recordReal, real) || real === repo) return "absent";
  const status = await git(real, ["status", "--porcelain"]);
  if (status.code !== 0) return "absent";
  return status.stdout.trim().length > 0;
}

async function removeRecord(
  repo: string,
  recordReal: string,
  discard: boolean,
): Promise<string | null> {
  const sandboxes = await anchor(repo, [".sdd", "sandboxes"], false);
  if (!sandboxes.ok) return "error" in sandboxes ? sandboxes.error : LEAVE;
  let st: Stats;
  try {
    st = await lstat(recordReal);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return LEAVE;
  const real = await realpath(recordReal);
  if (
    real !== recordReal ||
    real === repo ||
    real === sandboxes.path ||
    !inside(sandboxes.path, real)
  ) {
    return LEAVE;
  }
  const removed = await removeWorktree(repo, real, discard);
  if (removed) return removed;
  let again: Stats;
  try {
    again = await lstat(real);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  if (again.isSymbolicLink() || !again.isDirectory()) return LEAVE;
  const againReal = await realpath(real);
  if (againReal !== real || againReal === repo || !inside(sandboxes.path, againReal)) return LEAVE;
  await rm(againReal, { recursive: true, force: true });
  return null;
}

export async function closeSandbox(
  projectRoot: string,
  sandboxId: string,
  options?: { force?: boolean },
): Promise<SandboxCommandResult> {
  const idError = sandboxIdError(sandboxId);
  if (idError) return fail(idError);
  const repo = await realpath(projectRoot);
  const recordDir = await anchor(repo, [".sdd", "sandboxes", sandboxId], false);
  if (!recordDir.ok) {
    if ("missing" in recordDir) return fail(`Sandbox ${sandboxId} is not open.\n`);
    return fail(recordDir.error);
  }
  return withSandboxLock(
    repo,
    sandboxId,
    async () => {
      const again = await anchor(repo, [".sdd", "sandboxes", sandboxId], false);
      if (!again.ok) {
        if ("missing" in again) return fail(`Sandbox ${sandboxId} is not open.\n`);
        return fail(again.error);
      }
      const edits = await hasLocalEdits(repo, again.path);
      if (edits === true && options?.force !== true) {
        return fail(
          `Sandbox ${sandboxId} has uncommitted changes. Pass --force to discard them.\n`,
        );
      }
      await stopRecordedRun(again.path);
      const removed = await removeRecord(repo, again.path, options?.force === true);
      if (removed) return fail(removed);
      const released = await releaseLease(repo, sandboxId);
      if (released) return fail(released);
      if (edits === true)
        return ok(`Sandbox ${sandboxId} is closed. Local edits were discarded.\n`);
      return ok(`Sandbox ${sandboxId} is closed.\n`);
    },
    fail,
  );
}

export interface ReadySandbox {
  repo: string;
  recordDir: string;
  worktree: string;
  record: SandboxRecord;
}

const RUN_PID = "run.pid";
const PID_MAX = 2 ** 31 - 1;

function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid > PID_MAX) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

async function stopRecordedRun(recordReal: string): Promise<void> {
  const raw = await readNoFollow(join(recordReal, RUN_PID));
  const pid = raw ? Number(raw.trim()) : Number.NaN;
  if (Number.isInteger(pid) && pid > 0) {
    killGroup(pid, "SIGTERM");
    killGroup(pid, "SIGKILL");
  }
  try {
    await unlink(join(recordReal, RUN_PID));
  } catch {
    // No run pid file.
  }
}

/** Ready sandbox for one change, or why it cannot run a command. */
export async function loadReadySandbox(
  projectRoot: string,
  changeId: string,
): Promise<ReadySandbox | { error: string } | { missing: true }> {
  const idError = sandboxIdError(changeId);
  if (idError) return { error: idError };
  const repo = await realpath(projectRoot);
  const placed = await anchor(repo, [".sdd", "sandboxes", changeId], false);
  if (!placed.ok) {
    if ("missing" in placed) return { missing: true };
    return { error: placed.error };
  }
  const record = await readRecord(placed.path);
  if (!record || record === "bad" || record.id !== changeId) {
    return { error: stale(changeId) };
  }
  if (record.status === "closed") return { missing: true };
  if (record.status !== "ready" && record.status !== "running" && record.status !== "failed") {
    return { error: `Sandbox ${changeId} is ${record.status}.\n` };
  }
  const worktree = join(placed.path, WORKTREE_DIR);
  try {
    const real = await realpath(worktree);
    if (real !== worktree || !inside(placed.path, real)) return { error: LEAVE };
  } catch {
    return { error: stale(changeId) };
  }
  const current = await recoverStaleSandboxRun(placed.path, record);
  return { repo, recordDir: placed.path, worktree, record: current };
}

function runPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > PID_MAX) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return false;
  }
}

async function recoverStaleSandboxRunUnlocked(
  recordDir: string,
  record: SandboxRecord,
): Promise<SandboxRecord> {
  const current = (await readRecord(recordDir)) ?? record;
  if (current === "bad" || current.status !== "running") {
    return current === "bad" ? record : current;
  }
  const raw = await readNoFollow(join(recordDir, RUN_PID));
  const pid = raw ? Number(raw.trim()) : Number.NaN;
  if (runPidAlive(pid)) return current;
  await clearSandboxRunPid(recordDir);
  const next = { ...current, status: "ready" as const };
  if (!(await writeRecord(recordDir, next))) return current;
  return next;
}

/** A `running` record whose command pid is gone is stale. Reset it to `ready`. */
export async function recoverStaleSandboxRun(
  recordDir: string,
  record: SandboxRecord,
): Promise<SandboxRecord> {
  if (record.status !== "running") return record;
  const placed = repoFromRecordDir(recordDir);
  if (!placed) return recoverStaleSandboxRunUnlocked(recordDir, record);
  return withSandboxLock(
    placed.repo,
    placed.id,
    () => recoverStaleSandboxRunUnlocked(recordDir, record),
    () => record,
    false,
  );
}

export async function setSandboxStatus(
  projectRoot: string,
  changeId: string,
  status: SandboxStatus,
): Promise<string | null> {
  const idError = sandboxIdError(changeId);
  if (idError) return idError;
  const repo = await realpath(projectRoot);
  return withSandboxLock(
    repo,
    changeId,
    async () => {
      const loaded = await loadReadySandbox(projectRoot, changeId);
      if ("error" in loaded) return loaded.error;
      if ("missing" in loaded) return `Sandbox ${changeId} is not open.\n`;
      const next = { ...loaded.record, status };
      if (!(await writeRecord(loaded.recordDir, next))) return LEAVE;
      return null;
    },
    (message) => message,
    false,
  );
}

export async function sandboxHeadSha(worktree: string): Promise<string | null> {
  const found = await git(worktree, ["rev-parse", "HEAD"]);
  if (found.code !== 0) return null;
  const sha = found.stdout.trim().toLowerCase();
  return SHA.test(sha) ? sha : null;
}

/** HEAD used for verify records: the open sandbox worktree, otherwise the project root. */
export async function resolveVerifyHeadSha(
  projectRoot: string,
  changeId: string,
): Promise<string | null> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if (!("error" in loaded) && !("missing" in loaded)) {
    return sandboxHeadSha(loaded.worktree);
  }
  return getHeadSha(projectRoot);
}

export async function writeSandboxRunPid(recordDir: string, pid: number): Promise<boolean> {
  const file = join(recordDir, RUN_PID);
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    await unlink(file);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  return writeNoFollow(file, `${pid}\n`, true);
}

export async function clearSandboxRunPid(recordDir: string): Promise<void> {
  try {
    await unlink(join(recordDir, RUN_PID));
  } catch {
    // Already cleared.
  }
}

export async function stopSandboxRun(
  projectRoot: string,
  changeId: string,
): Promise<string | null> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if ("error" in loaded) return loaded.error;
  if ("missing" in loaded) return `Sandbox ${changeId} is not open.\n`;
  await stopRecordedRun(loaded.recordDir);
  await setSandboxStatus(projectRoot, changeId, "ready");
  return null;
}
