/**
 * Port range and build slot for one sandbox. The table lives under
 * `.sdd/sandboxes`. A dead holder pid is reclaimed. This slice does not
 * run a command in the worktree.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "pathe";
import { z } from "zod";
import {
  LOCK_FRESH_MS_FOR_TESTS,
  __setLockPauseAfterStaleReadForTests,
  createLock,
  releaseLock,
} from "./lock.js";
import { type SandboxProfile, profileEnv } from "./profile.js";

const PORT_BASE = 45_000;
const PORT_SPAN = 10;
const PORT_MAX = 45_999;
const PID_MAX = 2 ** 31 - 1;
const LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 20;
const LEAVE = "A sandbox path cannot leave the repository.\n";
const TABLE_FILE = "leases.json";
const LOCK_FILE = ".lock-leases";
let tableTempSeq = 0;

function nextTableTempName(): string {
  tableTempSeq += 1;
  return `.${TABLE_FILE}.${process.pid}.${tableTempSeq}.${randomBytes(8).toString("hex")}.tmp`;
}
const BUILD_DIR = "build";
const PS_DEADLINE_MS = 5_000;
const BUSY_NAMED_MAX = 20;

const LISTEN_SCRIPT = [
  'const net = require("net");',
  "const port = Number(process.argv[1]);",
  "const token = process.argv[2] ?? '';",
  "if (!Number.isInteger(port) || port < 1024 || port > 65535) process.exit(1);",
  "if (!/^sdd-holder:/.test(token)) process.exit(1);",
  "const server = net.createServer();",
  'server.on("error", () => process.exit(1));',
  'server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {',
  '  process.stdout.write("ok\\n");',
  "});",
].join("");

/** Appears in the holder's command line, so a holder can be told from any other process. */
const HOLDER_MARK = 'server.listen({ port, host: "127.0.0.1", exclusive: true }';
if (!LISTEN_SCRIPT.includes(HOLDER_MARK)) {
  throw new Error("HOLDER_MARK is out of sync with LISTEN_SCRIPT");
}

const LeaseRowSchema = z
  .object({
    id: z.string(),
    port: z.number().int(),
    portEnd: z.number().int(),
    buildSlot: z.number().int(),
    buildDir: z.string(),
    pid: z.number().int(),
  })
  .strict();

const TableSchema = z
  .object({
    leases: z.array(LeaseRowSchema),
  })
  .strict();

type LeaseRow = z.infer<typeof LeaseRowSchema>;

export interface SandboxLease {
  port: number;
  portEnd: number;
  buildSlot: number;
  buildDir: string;
  leasePid: number;
  env: {
    PORT: string;
    CARGO_TARGET_DIR: string;
  };
}

function errnoCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err ? String(err.code) : "";
}

function isEnoent(err: unknown): boolean {
  return errnoCode(err) === "ENOENT";
}

function isPermDenied(err: unknown): boolean {
  const code = errnoCode(err);
  return code === "EPERM" || code === "EACCES";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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

export function processAlive(pid: number): boolean {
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

function holderArgvToken(leaseId: string): string {
  return `sdd-holder:${leaseId}`;
}

function expectedBuildDir(id: string): string {
  return `.sdd/sandboxes/${id}/${BUILD_DIR}`;
}

function toLease(row: LeaseRow): SandboxLease {
  return {
    port: row.port,
    portEnd: row.portEnd,
    buildSlot: row.buildSlot,
    buildDir: row.buildDir,
    leasePid: row.pid,
    env: {
      PORT: String(row.port),
      CARGO_TARGET_DIR: row.buildDir,
    },
  };
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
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

function psText(args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("ps", args, { timeout: PS_DEADLINE_MS, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      resolve(err ? null : out.toString());
    });
  });
}

type PsSnapshot = Map<number, string>;

let commandOfOverride: ((pid: number) => Promise<CommandProbe>) | null = null;

type CommandProbe = { kind: "found"; command: string } | { kind: "unknown" } | { kind: "missing" };

/** @internal Overrides command lookup in unit tests. */
export function __setLeaseCommandProbeForTests(
  probe: ((pid: number) => Promise<CommandProbe>) | null,
): void {
  commandOfOverride = probe;
}

async function probeCommand(pid: number, snapshot?: PsSnapshot): Promise<CommandProbe> {
  if (commandOfOverride) return commandOfOverride(pid);
  if (snapshot !== undefined) {
    const command = snapshot.get(pid);
    return command === undefined ? { kind: "missing" } : { kind: "found", command };
  }
  if (process.platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`);
      const args = raw
        .toString("utf8")
        .split("\0")
        .filter((arg) => arg.length > 0);
      if (args.length > 0) return { kind: "found", command: args.join(" ") };
    } catch (err) {
      if (isPermDenied(err)) return { kind: "unknown" };
      // Fall back to ps below.
    }
  }
  const text = await psText(["-ww", "-o", "command=", "-p", String(pid)]);
  const line = text?.trim() ?? "";
  if (line === "") return { kind: "unknown" };
  return { kind: "found", command: line };
}

function looksLikeHolder(command: string, port: number, leaseId: string): boolean {
  if (!command.includes(HOLDER_MARK)) return false;
  return command.trimEnd().endsWith(` ${port} ${holderArgvToken(leaseId)}`);
}

type HolderState = "holder" | "dead" | "other" | "unknown";

/**
 * `holder`: the pid is our port holder. `dead`: no such process. `other`: the pid now
 * belongs to some other process, so it was reused. `unknown`: alive but its command cannot
 * be read, so it is neither killed nor reclaimed.
 */
export async function holderState(
  pid: number,
  port: number,
  leaseId: string,
  snapshot?: PsSnapshot,
): Promise<HolderState> {
  if (!processAlive(pid)) return "dead";
  const probe = await probeCommand(pid, snapshot);
  if (probe.kind === "unknown") return "unknown";
  if (probe.kind === "missing") {
    if (snapshot !== undefined) return processAlive(pid) ? "unknown" : "dead";
    return "dead";
  }
  return looksLikeHolder(probe.command, port, leaseId) ? "holder" : "other";
}

async function isHolder(
  pid: number,
  port: number,
  leaseId: string,
  snapshot?: PsSnapshot,
): Promise<boolean> {
  return (await holderState(pid, port, leaseId, snapshot)) === "holder";
}

export interface BusyHolder {
  pid: number;
  port: number;
  leaseId: string | null;
}

/** Every port holder this tool left running on this machine, in any repository. */
export async function listPortHolders(): Promise<BusyHolder[]> {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const text = await psText(["-ww", "-axo", "pid=,uid=,command="]);
  if (text === null) return [];
  const found: BusyHolder[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    if (uid !== null && Number(match[2]) !== uid) continue;
    const command = match[3];
    if (!command.includes(HOLDER_MARK)) continue;
    const tail = /\s(\d+)\s+(sdd-holder:\S+)\s*$/.exec(command);
    if (!tail?.[1] || !tail[2]) continue;
    const port = Number(tail[1]);
    if (!Number.isInteger(port) || port < PORT_BASE || port > PORT_MAX) continue;
    const leaseId = tail[2].slice("sdd-holder:".length) || null;
    found.push({ pid: Number(match[1]), port, leaseId });
  }
  return found;
}

export async function noFreePortMessage(live: LeaseRow[]): Promise<string> {
  const byPid = new Map<number, { port: number; leaseId: string }>();
  for (const row of live) byPid.set(row.pid, { port: row.port, leaseId: row.id });
  for (const holder of await listPortHolders()) {
    if (!byPid.has(holder.pid)) {
      byPid.set(holder.pid, { port: holder.port, leaseId: holder.leaseId ?? "?" });
    }
  }
  const busy = [...byPid.entries()].sort((a, b) => a[1].port - b[1].port);
  if (busy.length === 0) return "No free sandbox port.\n";
  const named = busy
    .slice(0, BUSY_NAMED_MAX)
    .map(([pid, entry]) => `${pid} (port ${entry.port})`)
    .join(", ");
  const more = busy.length > BUSY_NAMED_MAX ? `, and ${busy.length - BUSY_NAMED_MAX} more` : "";
  return `No free sandbox port. Busy holder pids: ${named}${more}. Stop a leaked holder with sdd sandbox prune.\n`;
}

async function stopHolder(pid: number, port: number, leaseId: string): Promise<void> {
  if (!(await isHolder(pid, port, leaseId))) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let i = 0; i < 50; i++) {
    if (!processAlive(pid)) return;
    await delay(10);
  }
  if (await isHolder(pid, port, leaseId)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

async function sandboxesDir(
  repo: string,
  missing: "error" | "empty" = "error",
): Promise<{ path: string } | { error: string } | { empty: true }> {
  const dir = join(repo, ".sdd", "sandboxes");
  let st: Stats;
  try {
    st = await lstat(dir);
  } catch (err) {
    if (!isEnoent(err)) throw err;
    return missing === "empty" ? { empty: true } : { error: LEAVE };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { error: LEAVE };
  const real = await realpath(dir);
  const parent = await realpath(join(repo, ".sdd"));
  if (real !== join(parent, "sandboxes") || !inside(repo, real)) return { error: LEAVE };
  return { path: real };
}

async function readTable(dir: string): Promise<LeaseRow[] | { error: string }> {
  const file = join(dir, TABLE_FILE);
  let st: Stats | null = null;
  try {
    st = await lstat(file);
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) return { error: LEAVE };
  const raw = await readNoFollow(file);
  if (raw === null) return { error: LEAVE };
  try {
    const parsed = TableSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { error: "The sandbox lease table cannot be read.\n" };
    return parsed.data.leases;
  } catch {
    return { error: "The sandbox lease table cannot be read.\n" };
  }
}

async function writeTable(dir: string, leases: LeaseRow[]): Promise<string | null> {
  const file = join(dir, TABLE_FILE);
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return LEAVE;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  const body = `${JSON.stringify({ leases }, null, 2)}\n`;
  for (let attempt = 0; attempt < 8; attempt++) {
    const tmp = join(dir, nextTableTempName());
    try {
      const st = await lstat(tmp);
      if (st.isSymbolicLink() || !st.isFile()) return LEAVE;
      continue;
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(
        tmp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
    } catch (err) {
      if (errnoCode(err) === "EEXIST") continue;
      throw err;
    }
    try {
      await fh.writeFile(body, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tmp, file);
      return null;
    } catch (err) {
      try {
        await unlink(tmp);
      } catch {
        // The temp file may already have been renamed or removed.
      }
      if (!isEnoent(err)) throw err;
    }
  }
  return LEAVE;
}

async function cleanStaleTemps(dir: string): Promise<void> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const pattern = new RegExp(`^\\.${TABLE_FILE}\\.(\\d+)(?:\\.[A-Za-z0-9]+)*\\.tmp$`);
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match?.[1]) continue;
    const pid = Number(match[1]);
    if (processAlive(pid)) continue;
    try {
      await unlink(join(dir, name));
    } catch (err) {
      if (!isEnoent(err)) {
        // Another writer may already have replaced the temp file.
      }
    }
  }
}

async function withAllocationLock<T>(
  dir: string,
  body: () => Promise<T>,
): Promise<T | { error: string }> {
  const lockPath = join(dir, LOCK_FILE);
  const started = Date.now();
  let release: (() => Promise<void>) | null = null;
  while (Date.now() - started < LOCK_WAIT_MS) {
    const created = await createLock(lockPath);
    if (created === "error") return { error: LEAVE };
    if (created === "ok") {
      release = () => releaseLock(lockPath);
      break;
    }
    await delay(LOCK_POLL_MS);
  }
  if (!release) return { error: "The sandbox lease table is busy. Try again.\n" };
  try {
    return await body();
  } finally {
    await release();
  }
}

async function ensureBuildDir(repo: string, id: string): Promise<string | { error: string }> {
  const parent = join(repo, ".sdd", "sandboxes", id);
  let parentStat: Stats;
  try {
    parentStat = await lstat(parent);
  } catch (err) {
    if (isEnoent(err)) return { error: LEAVE };
    throw err;
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return { error: LEAVE };
  const parentReal = await realpath(parent);
  const sandboxes = await realpath(join(repo, ".sdd", "sandboxes"));
  if (parentReal !== join(sandboxes, id) || !inside(sandboxes, parentReal)) return { error: LEAVE };
  const dir = join(parentReal, BUILD_DIR);
  try {
    await mkdir(dir, { recursive: true });
  } catch (err) {
    if (errnoCode(err) !== "EEXIST") throw err;
  }
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) return { error: LEAVE };
  const real = await realpath(dir);
  if (real !== dir || !inside(parentReal, real)) return { error: LEAVE };
  return expectedBuildDir(id);
}

async function startHolder(
  port: number,
  leaseId: string,
  env: Record<string, string>,
): Promise<number | null> {
  const child = spawn(
    process.execPath,
    ["-e", LISTEN_SCRIPT, String(port), holderArgvToken(leaseId)],
    {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    },
  );
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 2_000);
    child.stdout?.once("data", () => {
      clearTimeout(timer);
      resolve(true);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  const pid = child.pid;
  const stdout = child.stdout as { unref?: () => void } | null;
  stdout?.unref?.();
  child.unref();
  if (!ready || !pid || !processAlive(pid)) {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    return null;
  }
  return pid;
}

function nextBuildSlot(leases: LeaseRow[]): number {
  const used = new Set(leases.map((row) => row.buildSlot));
  let slot = 0;
  while (used.has(slot)) slot += 1;
  return slot;
}

function nextPort(leases: LeaseRow[], skipped: Set<number>): number | null {
  for (let port = PORT_BASE; port + PORT_SPAN - 1 <= PORT_MAX; port += PORT_SPAN) {
    if (skipped.has(port)) continue;
    const end = port + PORT_SPAN - 1;
    const taken = leases.some((row) => rangesOverlap(row.port, row.portEnd, port, end));
    if (!taken) return port;
  }
  return null;
}

async function psSnapshot(): Promise<PsSnapshot | null> {
  const text = await psText(["-ww", "-axo", "pid=,command="]);
  if (text === null) return null;
  const snapshot = new Map<number, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match?.[1] && match[2]) snapshot.set(Number(match[1]), match[2]);
  }
  return snapshot;
}

async function reclaimDead(leases: LeaseRow[]): Promise<LeaseRow[]> {
  const snapshot = await psSnapshot();
  const kept: LeaseRow[] = [];
  for (const row of leases) {
    const state = await holderState(row.pid, row.port, row.id, snapshot ?? undefined);
    // A dead holder, or a pid that now belongs to another process, frees the lease.
    if (state === "holder" || state === "unknown") kept.push(row);
  }
  return kept;
}

export async function allocateLease(
  repo: string,
  id: string,
  profile: SandboxProfile,
): Promise<SandboxLease | { error: string }> {
  const sandboxes = await sandboxesDir(repo);
  if (!("path" in sandboxes)) return "error" in sandboxes ? sandboxes : { error: LEAVE };
  const locked = await withAllocationLock(sandboxes.path, async () => {
    await cleanStaleTemps(sandboxes.path);
    const loaded = await readTable(sandboxes.path);
    if ("error" in loaded) return loaded;
    const live = await reclaimDead(loaded);
    const own = live.find((row) => row.id === id);
    if (own) {
      if (own.buildDir !== expectedBuildDir(id)) return { error: LEAVE };
      const built = await ensureBuildDir(repo, id);
      if (typeof built !== "string") return built;
      if (live.length !== loaded.length) {
        const written = await writeTable(sandboxes.path, live);
        if (written) return { error: written };
      }
      return toLease(own);
    }
    const buildDir = await ensureBuildDir(repo, id);
    if (typeof buildDir !== "string") return buildDir;
    const buildSlot = nextBuildSlot(live);
    const skipped = new Set<number>();
    while (true) {
      const port = nextPort(live, skipped);
      if (port === null) return { error: await noFreePortMessage(live) };
      const pid = await startHolder(port, id, profileEnv(profile, process.env));
      if (pid === null) {
        skipped.add(port);
        continue;
      }
      const row: LeaseRow = {
        id,
        port,
        portEnd: port + PORT_SPAN - 1,
        buildSlot,
        buildDir,
        pid,
      };
      const written = await writeTable(sandboxes.path, [...live, row]);
      if (written) {
        await stopHolder(pid, port, id);
        return { error: written };
      }
      return toLease(row);
    }
  });
  return locked;
}

export async function releaseLease(repo: string, id: string): Promise<string | null> {
  const sandboxes = await sandboxesDir(repo);
  if (!("path" in sandboxes)) return "error" in sandboxes ? sandboxes.error : LEAVE;
  const locked = await withAllocationLock(sandboxes.path, async () => {
    await cleanStaleTemps(sandboxes.path);
    const loaded = await readTable(sandboxes.path);
    if ("error" in loaded) return loaded.error;
    const own = loaded.find((row) => row.id === id);
    let unstopped = false;
    if (own) {
      await stopHolder(own.pid, own.port, own.id);
      const after = await holderState(own.pid, own.port, own.id);
      unstopped = after === "holder" || after === "unknown";
    }
    const reclaimed = await reclaimDead(loaded);
    const kept = reclaimed.filter((row) => row.id !== id || unstopped);
    return writeTable(sandboxes.path, kept);
  });
  if (!locked) return null;
  if (typeof locked === "string") return locked;
  return locked.error;
}

export interface InspectedLease {
  id: string;
  port: number;
  portEnd: number;
  buildSlot: number;
  buildDir: string;
  pid: number;
  state: HolderState;
}

export interface LeaseInspection {
  leases: InspectedLease[];
  orphans: BusyHolder[];
}

async function knownSandboxIds(dir: string, leases: LeaseRow[]): Promise<Set<string>> {
  const ids = new Set(leases.map((row) => row.id));
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) ids.add(entry.name);
    }
  } catch {
    // The table ids are enough when the directory cannot be listed.
  }
  return ids;
}

function orphansForRepo(
  holders: BusyHolder[],
  leases: InspectedLease[],
  knownIds: Set<string>,
): BusyHolder[] {
  const live = new Set(
    leases.filter((row) => row.state === "holder" || row.state === "unknown").map((row) => row.pid),
  );
  return holders.filter((holder) => {
    if (!holder.leaseId || !knownIds.has(holder.leaseId)) return false;
    return !live.has(holder.pid);
  });
}

/** Each lease row with its holder state, plus orphan holders that belong to this repository. */
export async function inspectLeases(repo: string): Promise<LeaseInspection | { error: string }> {
  const sandboxes = await sandboxesDir(repo, "empty");
  if ("empty" in sandboxes) return { leases: [], orphans: [] };
  if ("error" in sandboxes) return sandboxes;
  const locked = await withAllocationLock(sandboxes.path, async () => {
    const loaded = await readTable(sandboxes.path);
    if ("error" in loaded) return loaded;
    const snapshot = await psSnapshot();
    const leases: InspectedLease[] = [];
    for (const row of loaded) {
      leases.push({
        ...row,
        state: await holderState(row.pid, row.port, row.id, snapshot ?? undefined),
      });
    }
    const knownIds = await knownSandboxIds(sandboxes.path, loaded);
    return { leases, orphans: orphansForRepo(await listPortHolders(), leases, knownIds) };
  });
  return locked;
}

/**
 * Drop dead or reused lease rows, stop holders named in `stopIds`, and stop orphan
 * holders whose token matches this repository. Live sandboxes stay leased.
 */
export async function pruneLeases(
  repo: string,
  stopIds: Iterable<string> = [],
): Promise<{ dropped: number; stopped: number } | { error: string }> {
  const sandboxes = await sandboxesDir(repo, "empty");
  if ("empty" in sandboxes) return { dropped: 0, stopped: 0 };
  if ("error" in sandboxes) return sandboxes;
  const stop = new Set(stopIds);
  const locked = await withAllocationLock(sandboxes.path, async () => {
    await cleanStaleTemps(sandboxes.path);
    const loaded = await readTable(sandboxes.path);
    if ("error" in loaded) return loaded;
    const snapshot = await psSnapshot();
    const kept: LeaseRow[] = [];
    let stopped = 0;
    for (const row of loaded) {
      const state = await holderState(row.pid, row.port, row.id, snapshot ?? undefined);
      if (stop.has(row.id) && (state === "holder" || state === "unknown")) {
        if (state === "holder") {
          await stopHolder(row.pid, row.port, row.id);
          const after = await holderState(row.pid, row.port, row.id);
          if (after === "holder" || after === "unknown") {
            kept.push(row);
            continue;
          }
          stopped += 1;
        } else {
          kept.push(row);
        }
      } else if (state === "holder" || state === "unknown") {
        kept.push(row);
      }
    }
    const dropped = loaded.length - kept.length;
    const inspected: InspectedLease[] = [];
    for (const row of kept) {
      inspected.push({
        ...row,
        state: await holderState(row.pid, row.port, row.id, snapshot ?? undefined),
      });
    }
    const knownIds = await knownSandboxIds(sandboxes.path, loaded);
    for (const orphan of orphansForRepo(await listPortHolders(), inspected, knownIds)) {
      if (!orphan.leaseId) continue;
      await stopHolder(orphan.pid, orphan.port, orphan.leaseId);
      if (!(await isHolder(orphan.pid, orphan.port, orphan.leaseId))) stopped += 1;
    }
    const written = await writeTable(sandboxes.path, kept);
    if (written) return { error: written };
    return { dropped, stopped };
  });
  return locked;
}

/** @internal Exported for drift and holder-shape tests. */
export const __leaseListenScriptForTests = LISTEN_SCRIPT;
export const __leaseHolderMarkForTests = HOLDER_MARK;
export const __leaseLockFreshMsForTests = LOCK_FRESH_MS_FOR_TESTS;

/** @internal Try to create the allocation lock file (for stale-lock unit tests). */
export async function __tryCreateAllocationLockForTests(
  lockPath: string,
): Promise<"ok" | "held" | "error"> {
  return createLock(lockPath);
}

/** @internal Release a lock this process holds (for stale-lock unit tests). */
export async function __releaseAllocationLockForTests(lockPath: string): Promise<void> {
  await releaseLock(lockPath);
}

/** @internal Pause after a stale lock is observed (for lock interleaving tests). */
export function __setLeaseLockPauseAfterStaleReadForTests(
  pause: (() => Promise<void>) | null,
): void {
  __setLockPauseAfterStaleReadForTests(pause);
}

/** @internal Holder argv matching (prefix-collision tests). */
export function __looksLikeHolderForTests(command: string, port: number, leaseId: string): boolean {
  return looksLikeHolder(command, port, leaseId);
}
