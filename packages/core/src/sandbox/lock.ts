/**
 * Exclusive lock files for sandbox allocation and per-sandbox records.
 * A stale lock is never renamed away. Waiters serialize the break with an
 * O_EXCL `<lock>.break` file, re-read the body, and unlink only if it is still
 * the same stale bytes.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, open, readFile, rename, unlink } from "node:fs/promises";

const PID_MAX = 2 ** 31 - 1;
const LOCK_FRESH_MS = 1_000;
const PS_DEADLINE_MS = 5_000;

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String(err.code) : "";
}

function isEnoent(err: unknown): boolean {
  return errnoCode(err) === "ENOENT";
}

function processAlive(pid: number): boolean {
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

function psCommand(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-ww", "-o", "command=", "-p", String(pid)],
      { timeout: PS_DEADLINE_MS, maxBuffer: 1024 * 1024 },
      (err, out) => {
        if (err) {
          resolve(null);
          return;
        }
        const line = out.toString().trim();
        resolve(line === "" ? null : line);
      },
    );
  });
}

async function commandOf(pid: number): Promise<string | null> {
  if (process.platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`);
      const args = raw
        .toString("utf8")
        .split("\0")
        .filter((arg) => arg.length > 0);
      if (args.length > 0) return args.join(" ");
    } catch {
      // Fall back to ps below.
    }
  }
  return psCommand(pid);
}

function parseLock(raw: string): { pid: number | null; command: string | null; body: string } {
  const body = raw.trim();
  if (body === "") return { pid: null, command: null, body };
  const nl = body.indexOf("\n");
  const first = (nl === -1 ? body : body.slice(0, nl)).trim();
  const pid = Number(first);
  const command = nl === -1 ? null : body.slice(nl + 1).trim() || null;
  if (!Number.isInteger(pid) || pid <= 0) return { pid: null, command: null, body };
  return { pid, command, body };
}

async function lockBody(): Promise<string> {
  const command = (await commandOf(process.pid)) ?? process.argv.join(" ");
  return `${process.pid}\n${command}\n`;
}

async function holderStillOurs(pid: number, command: string | null): Promise<boolean> {
  if (!processAlive(pid)) return false;
  if (!command) return true;
  const current = await commandOf(pid);
  if (current === null) return processAlive(pid);
  return current === command;
}

async function lockStillStale(lockPath: string, expected: string): Promise<boolean> {
  let st: Stats;
  try {
    st = await lstat(lockPath);
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  const raw = await readNoFollow(lockPath);
  if (raw === null || raw.trim() !== expected) return false;
  const parsed = parseLock(raw);
  if (parsed.pid === null) return Date.now() - st.mtimeMs >= LOCK_FRESH_MS;
  return !(await holderStillOurs(parsed.pid, parsed.command));
}

async function breakHeld(breakPath: string): Promise<boolean> {
  let st: Stats;
  try {
    st = await lstat(breakPath);
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return true;
  const raw = await readNoFollow(breakPath);
  if (raw === null) return true;
  const parsed = parseLock(raw);
  if (parsed.pid === null) return Date.now() - st.mtimeMs < LOCK_FRESH_MS;
  return holderStillOurs(parsed.pid, parsed.command);
}

async function ownsBreak(breakPath: string): Promise<boolean> {
  const raw = await readNoFollow(breakPath);
  if (!raw) return false;
  return parseLock(raw).pid === process.pid;
}

/** Put a claimed `.break` back with link(), which fails if the path is occupied. */
async function restoreBreak(claimed: string, breakPath: string): Promise<void> {
  try {
    await link(claimed, breakPath);
    await unlink(claimed);
  } catch {
    // The path is occupied again. Leave the claimed file; it is not the live break.
  }
}

async function claimStaleBreak(breakPath: string, expected: string): Promise<boolean> {
  const claimed = `${breakPath}.${process.pid}.${randomBytes(4).toString("hex")}.stale`;
  try {
    await rename(breakPath, claimed);
  } catch (err) {
    if (isEnoent(err) || errnoCode(err) === "EEXIST") return false;
    throw err;
  }
  const got = (await readNoFollow(claimed))?.trim() ?? "";
  if (got !== expected) {
    await restoreBreak(claimed, breakPath);
    return false;
  }
  try {
    await unlink(claimed);
  } catch (err) {
    if (!isEnoent(err)) {
      // The next waiter treats a leftover claimed file as unrelated.
    }
  }
  return true;
}

async function createBreak(breakPath: string): Promise<boolean> {
  try {
    const fh = await open(
      breakPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      await fh.writeFile(await lockBody(), "utf8");
    } finally {
      await fh.close();
    }
    return true;
  } catch (err) {
    if (isEnoent(err) || errnoCode(err) === "EEXIST") return false;
    throw err;
  }
}

async function acquireBreak(breakPath: string): Promise<boolean> {
  if (await createBreak(breakPath)) return true;
  if (await breakHeld(breakPath)) return false;
  let st: Stats;
  try {
    st = await lstat(breakPath);
  } catch (err) {
    if (isEnoent(err)) return createBreak(breakPath);
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  const raw = await readNoFollow(breakPath);
  if (raw === null) return false;
  if (await breakHeld(breakPath)) return false;
  if (!(await claimStaleBreak(breakPath, raw.trim()))) return false;
  return createBreak(breakPath);
}

async function releaseBreak(breakPath: string): Promise<void> {
  if (!(await ownsBreak(breakPath))) return;
  try {
    await unlink(breakPath);
  } catch {
    // The next waiter treats a leftover break file as stale.
  }
}

let pauseAfterStaleRead: (() => Promise<void>) | null = null;

/** @internal Pause after a stale lock is observed and before the break file is taken. */
export function __setLockPauseAfterStaleReadForTests(pause: (() => Promise<void>) | null): void {
  pauseAfterStaleRead = pause;
}

/** Unlink a stale lock only while holding `.break`, and only if the bytes still match. */
async function claimStaleLock(lockPath: string, expected: string): Promise<boolean> {
  const breakPath = `${lockPath}.break`;
  if (!(await acquireBreak(breakPath))) return false;
  try {
    if (!(await ownsBreak(breakPath))) return false;
    if (!(await lockStillStale(lockPath, expected))) return false;
    if (!(await ownsBreak(breakPath))) return false;
    try {
      await unlink(lockPath);
    } catch (err) {
      if (!isEnoent(err)) return false;
    }
    return await ownsBreak(breakPath);
  } finally {
    await releaseBreak(breakPath);
  }
}

export async function createLock(lockPath: string): Promise<"ok" | "held" | "error"> {
  let st: Stats | null = null;
  try {
    st = await lstat(lockPath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  if (st?.isSymbolicLink() || (st && !st.isFile())) return "error";
  if (st) {
    const raw = await readNoFollow(lockPath);
    if (raw === null) return "held";
    const parsed = parseLock(raw);
    const fresh = Date.now() - st.mtimeMs < LOCK_FRESH_MS;
    if (parsed.pid === null) {
      if (fresh) return "held";
    } else if (await holderStillOurs(parsed.pid, parsed.command)) {
      return "held";
    }
    const again = await readNoFollow(lockPath);
    if (again?.trim() !== parsed.body) return "held";
    if (parsed.pid !== null && (await holderStillOurs(parsed.pid, parsed.command))) return "held";
    if (parsed.pid === null && Date.now() - st.mtimeMs < LOCK_FRESH_MS) return "held";
    if (pauseAfterStaleRead) await pauseAfterStaleRead();
    await claimStaleLock(lockPath, parsed.body);
  }
  try {
    const fh = await open(
      lockPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      await fh.writeFile(await lockBody(), "utf8");
    } finally {
      await fh.close();
    }
    return "ok";
  } catch (err) {
    if (isEnoent(err) || errnoCode(err) === "EEXIST") return "held";
    return "error";
  }
}

export async function releaseLock(lockPath: string): Promise<void> {
  try {
    const st = await lstat(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) return;
  } catch {
    return;
  }
  const raw = await readNoFollow(lockPath);
  if (!raw) return;
  const parsed = parseLock(raw);
  if (parsed.pid !== process.pid) return;
  try {
    await unlink(lockPath);
  } catch {
    // A dead pid is stale on the next allocation.
  }
}

export const LOCK_FRESH_MS_FOR_TESTS = LOCK_FRESH_MS;
