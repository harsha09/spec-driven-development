/**
 * Run one argv in a change sandbox and store the log. The lease environment
 * (`PORT`, `CARGO_TARGET_DIR`) is applied here. Lease allocation stays in lease.ts.
 */
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir } from "node:fs/promises";
import { join } from "pathe";
import { getActiveChangeId } from "../change-context.js";
import { loadConfig } from "../config.js";
import { loadSandboxProfile, profileEnv } from "./profile.js";
import {
  type SandboxCommandResult,
  clearSandboxRunPid,
  loadReadySandbox,
  openSandbox,
  recoverStaleSandboxRun,
  sandboxHeadSha,
  setSandboxStatus,
  stopSandboxRun,
  writeSandboxRunPid,
} from "./record.js";

const LOG_DIR = "logs";
const LATEST = "latest.json";
const MAX_ARGS = 32;
const MAX_ARG = 500;
const OUT_CAP = 50_000;

export interface SandboxLog {
  kind: "run" | "verify";
  argv: string[];
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  startedAt: string;
  endedAt: string;
  headSha: string | null;
  stopped: boolean;
}

function fail(stdout: string): SandboxCommandResult {
  return { exitCode: 1, stdout };
}

function ok(stdout: string): SandboxCommandResult {
  return { exitCode: 0, stdout };
}

export function commandLine(argv: string[]): string {
  return argv.join(" ");
}

export function parseArgv(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGS) {
    return { error: "A sandbox command must be an argv list.\n" };
  }
  const argv: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_ARG) {
      return { error: "A sandbox command must be an argv list.\n" };
    }
    if (item.includes("\0") || item.includes("\n")) {
      return { error: "A sandbox command must be an argv list.\n" };
    }
    argv.push(item);
  }
  return argv;
}

async function writeLog(
  changeId: string,
  recordDir: string,
  log: SandboxLog,
): Promise<string | { error: string }> {
  const dir = join(recordDir, LOG_DIR);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    return { error: "The sandbox log could not be written.\n" };
  }
  const stamp = log.startedAt.replace(/[:.]/g, "-");
  const file = join(dir, `${stamp}.json`);
  const body = `${JSON.stringify(log, null, 2)}\n`;
  try {
    const fh = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    try {
      await fh.writeFile(body, "utf8");
    } finally {
      await fh.close();
    }
    const latest = await open(
      join(dir, LATEST),
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      0o644,
    );
    try {
      await latest.writeFile(body, "utf8");
    } finally {
      await latest.close();
    }
  } catch {
    return { error: "The sandbox log could not be written.\n" };
  }
  return `.sdd/sandboxes/${changeId}/${LOG_DIR}/${LATEST}`;
}

async function readLogFile(file: string): Promise<SandboxLog | null> {
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const raw = await fh.readFile({ encoding: "utf8" });
      const parsed = JSON.parse(raw) as SandboxLog;
      if (!parsed || typeof parsed !== "object") return null;
      return parsed;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function readLatestSandboxLog(
  projectRoot: string,
  changeId: string,
): Promise<SandboxLog | null> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if ("error" in loaded || "missing" in loaded) return null;
  return readLogFile(join(loaded.recordDir, LOG_DIR, LATEST));
}

/** Newest verify log. A later `sandbox run` must not hide a passing verify. */
export async function readLatestVerifyLog(
  projectRoot: string,
  changeId: string,
): Promise<SandboxLog | null> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if ("error" in loaded || "missing" in loaded) return null;
  const dir = join(loaded.recordDir, LOG_DIR);
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  let best: SandboxLog | null = null;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const log = await readLogFile(join(dir, name));
    if (!log || log.kind !== "verify") continue;
    if (
      !best ||
      log.endedAt > best.endedAt ||
      (log.endedAt === best.endedAt && log.startedAt > best.startedAt)
    ) {
      best = log;
    }
  }
  return best;
}

export async function sandboxLogMatchesHead(
  projectRoot: string,
  changeId: string,
): Promise<boolean> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if ("error" in loaded || "missing" in loaded) return false;
  const log = await readLatestVerifyLog(projectRoot, changeId);
  if (!log || log.kind !== "verify" || log.stopped || log.exitCode !== 0 || !log.headSha) {
    return false;
  }
  const head = await sandboxHeadSha(loaded.worktree);
  return Boolean(head && log.headSha === head);
}

async function ensureOpen(projectRoot: string, changeId: string): Promise<string | null> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if (!("missing" in loaded) && !("error" in loaded)) return null;
  if ("error" in loaded && !loaded.error.includes("stale")) return loaded.error;
  const opened = await openSandbox(projectRoot, changeId);
  if (opened.exitCode !== 0) return opened.stdout;
  return null;
}

async function runArgv(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  recordDir: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; stopped: boolean }> {
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout = (stdout + chunk.toString()).slice(0, OUT_CAP);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(0, OUT_CAP);
  });
  const finished = new Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    stopped: boolean;
  }>((resolve) => {
    child.on("error", (err) => {
      resolve({ exitCode: 1, stdout, stderr: String(err), stopped: false });
    });
    child.on("close", (code, signal) => {
      resolve({ exitCode: code, stdout, stderr, stopped: Boolean(signal) });
    });
  });
  if (child.pid) await writeSandboxRunPid(recordDir, child.pid);
  return await finished;
}

export async function runInSandbox(
  projectRoot: string,
  changeId: string,
  argv: string[],
): Promise<SandboxCommandResult> {
  const parsed = parseArgv(argv);
  if ("error" in parsed) return fail(parsed.error);
  const opened = await ensureOpen(projectRoot, changeId);
  if (opened) return fail(opened);
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if ("error" in loaded) return fail(loaded.error);
  if ("missing" in loaded) return fail(`Sandbox ${changeId} is not open.\n`);
  loaded.record = await recoverStaleSandboxRun(loaded.recordDir, loaded.record);
  if (loaded.record.status === "running") {
    return fail(`Sandbox ${changeId} is running. Stop it before a second command.\n`);
  }
  const profile = await loadSandboxProfile(loaded.repo);
  if ("error" in profile) return fail(profile.error);
  const env = {
    ...profileEnv(profile, process.env),
    PORT: loaded.record.env.PORT,
    CARGO_TARGET_DIR: loaded.record.env.CARGO_TARGET_DIR,
  };
  await setSandboxStatus(projectRoot, changeId, "running");
  const startedAt = new Date().toISOString();
  const ran = await runArgv(parsed, loaded.worktree, env, loaded.recordDir);
  await clearSandboxRunPid(loaded.recordDir);
  const endedAt = new Date().toISOString();
  const headSha = await sandboxHeadSha(loaded.worktree);
  const log: SandboxLog = {
    kind: "run",
    argv: parsed,
    command: commandLine(parsed),
    stdout: ran.stdout,
    stderr: ran.stderr,
    exitCode: ran.stopped ? null : ran.exitCode,
    startedAt,
    endedAt,
    headSha,
    stopped: ran.stopped,
  };
  const stored = await writeLog(changeId, loaded.recordDir, log);
  const nextStatus = ran.stopped ? "ready" : ran.exitCode === 0 ? "ready" : "failed";
  await setSandboxStatus(projectRoot, changeId, nextStatus);
  if (typeof stored !== "string") return fail(stored.error);
  if (ran.stopped) {
    return fail(`stopped\n${stored}\n`);
  }
  const text = [
    commandLine(parsed),
    `exit ${ran.exitCode ?? "none"}`,
    stored,
    ran.stdout,
    ran.stderr,
  ]
    .filter((part) => part.length > 0)
    .join("\n");
  return ran.exitCode === 0 ? ok(`${text}\n`) : fail(`${text}\n`);
}

export async function stopSandboxCommand(
  projectRoot: string,
  changeId: string,
): Promise<SandboxCommandResult> {
  const stopped = await stopSandboxRun(projectRoot, changeId);
  if (stopped) return fail(stopped);
  return ok(`Sandbox ${changeId} stopped.\n`);
}

export async function listedSandboxCommand(projectRoot: string, argv: string[]): Promise<boolean> {
  const profile = await loadSandboxProfile(projectRoot);
  if ("error" in profile) return false;
  return profile.commands.includes(commandLine(argv));
}

export async function resolveSandboxChange(
  projectRoot: string,
  named: string | undefined,
): Promise<string | { error: string }> {
  const trimmed = named?.trim() ?? "";
  if (trimmed) return trimmed;
  const config = await loadConfig(projectRoot);
  const active = await getActiveChangeId(projectRoot, config);
  if (!active) return { error: "No active change.\n" };
  return active;
}

/** Store the verify command results as the sandbox log for this HEAD. */
export async function writeSandboxVerifyLog(
  projectRoot: string,
  changeId: string,
  results: { name: string; command: string; exitCode: number | null; output: string }[],
  headSha: string | null,
): Promise<void> {
  const loaded = await loadReadySandbox(projectRoot, changeId);
  if ("error" in loaded || "missing" in loaded) return;
  const failed = results.find((row) => row.exitCode !== 0);
  const log: SandboxLog = {
    kind: "verify",
    argv: results.map((row) => row.command),
    command: results.map((row) => row.command).join(" && "),
    stdout: results.map((row) => row.output).join("\n"),
    stderr: "",
    exitCode: failed ? (failed.exitCode ?? 1) : results.length ? 0 : null,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    headSha,
    stopped: false,
  };
  await writeLog(changeId, loaded.recordDir, log);
}

/** Used by tests to see that a log directory exists. */
export async function listSandboxLogs(recordDir: string): Promise<string[]> {
  try {
    return await readdir(join(recordDir, LOG_DIR));
  } catch {
    return [];
  }
}
