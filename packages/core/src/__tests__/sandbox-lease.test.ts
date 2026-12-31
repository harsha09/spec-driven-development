import { spawn } from "node:child_process";
import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import { describe, expect, it } from "vitest";
import {
  __leaseHolderMarkForTests,
  __leaseListenScriptForTests,
  __leaseLockFreshMsForTests,
  __looksLikeHolderForTests,
  __releaseAllocationLockForTests,
  __setLeaseCommandProbeForTests,
  __setLeaseLockPauseAfterStaleReadForTests,
  __tryCreateAllocationLockForTests,
  holderState,
  processAlive,
} from "../sandbox/lease.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("sandbox lease internals", () => {
  it("keeps HOLDER_MARK in sync with LISTEN_SCRIPT", () => {
    expect(__leaseListenScriptForTests).toContain(__leaseHolderMarkForTests);
  });

  it("treats invalid or huge pids as not alive", () => {
    expect(processAlive(0)).toBe(false);
    expect(processAlive(-1)).toBe(false);
    expect(processAlive(2 ** 31)).toBe(false);
    expect(processAlive(Number.NaN)).toBe(false);
    expect(processAlive(1)).toBe(true);
  });

  it("classifies holder, other, dead, and unknown from an injected command probe", async () => {
    const port = 45_010;
    const id = "demo-change";
    const live = process.pid;
    const holderCmd = `node -e 'script' ${__leaseHolderMarkForTests} ${port} sdd-holder:${id}`;
    try {
      expect(await holderState(2 ** 31, port, id)).toBe("dead");

      __setLeaseCommandProbeForTests(async () => ({ kind: "unknown" }));
      expect(await holderState(live, port, id)).toBe("unknown");

      __setLeaseCommandProbeForTests(async () => ({ kind: "missing" }));
      expect(await holderState(live, port, id)).toBe("dead");

      __setLeaseCommandProbeForTests(async () => ({
        kind: "found",
        command: holderCmd,
      }));
      expect(await holderState(live, port, id)).toBe("holder");

      __setLeaseCommandProbeForTests(async () => ({
        kind: "found",
        command: "sleep 999",
      }));
      expect(await holderState(live, port, id)).toBe("other");

      __setLeaseCommandProbeForTests(async () => ({
        kind: "found",
        command: holderCmd.replace(id, "other-id"),
      }));
      expect(await holderState(live, port, id)).toBe("other");
    } finally {
      __setLeaseCommandProbeForTests(null);
    }
  });

  it("treats a live pid missing from a ps snapshot as unknown", async () => {
    const port = 45_010;
    const id = "demo-change";
    const snapshot = new Map<number, string>();
    expect(await holderState(process.pid, port, id, snapshot)).toBe("unknown");
  });

  it("does not confuse lease ids that share a prefix", () => {
    const port = 45_000;
    const cmd = `node -e 'x' ${__leaseHolderMarkForTests} ${port} sdd-holder:demo-2`;
    expect(__looksLikeHolderForTests(cmd, port, "demo")).toBe(false);
    expect(__looksLikeHolderForTests(cmd, port, "demo-2")).toBe(true);
  });

  it("removes a stale empty allocation lock file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sdd-lease-lock-"));
    const lockPath = join(dir, ".lock-leases");
    await writeFile(lockPath, "");
    const stale = new Date(Date.now() - __leaseLockFreshMsForTests - 5_000);
    await utimes(lockPath, stale, stale);
    expect(await __tryCreateAllocationLockForTests(lockPath)).toBe("ok");
    await __releaseAllocationLockForTests(lockPath);
  });

  it("takes a lock whose pid is alive but whose command line changed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sdd-lease-lock-reuse-"));
    const lockPath = join(dir, ".lock-leases");
    await writeFile(lockPath, `${process.pid}\nnot-the-lock-holder\n`);
    expect(await __tryCreateAllocationLockForTests(lockPath)).toBe("ok");
    const body = await readFile(lockPath, "utf8");
    expect(body.startsWith(`${process.pid}\n`)).toBe(true);
    expect(body).not.toContain("not-the-lock-holder");
    await __releaseAllocationLockForTests(lockPath);
  });

  it("does not steal a live lock that replaced a stale one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sdd-lease-lock-live-"));
    const lockPath = join(dir, ".lock-leases");
    await writeFile(lockPath, "999999\n");
    let releasePause: (() => void) | undefined;
    const paused = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    let seen = 0;
    let announce: (() => void) | undefined;
    const firstSawStale = new Promise<void>((resolve) => {
      announce = resolve;
    });
    __setLeaseLockPauseAfterStaleReadForTests(async () => {
      seen += 1;
      if (seen === 1) {
        announce?.();
        await paused;
      }
    });
    try {
      const late = __tryCreateAllocationLockForTests(lockPath);
      await firstSawStale;
      expect(await __tryCreateAllocationLockForTests(lockPath)).toBe("ok");
      const live = await readFile(lockPath, "utf8");
      expect(live.startsWith(`${process.pid}\n`)).toBe(true);
      releasePause?.();
      expect(await late).toBe("held");
      expect(await readFile(lockPath, "utf8")).toBe(live);
    } finally {
      releasePause?.();
      __setLeaseLockPauseAfterStaleReadForTests(null);
      await __releaseAllocationLockForTests(lockPath);
    }
  });

  it("lets only one waiter claim a stale allocation lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sdd-lease-lock-race-"));
    const lockPath = join(dir, ".lock-leases");
    await writeFile(lockPath, "999999\n");
    const results = await Promise.all(
      Array.from({ length: 16 }, () => __tryCreateAllocationLockForTests(lockPath)),
    );
    expect(results.filter((result) => result === "ok")).toHaveLength(1);
    await __releaseAllocationLockForTests(lockPath);
  });

  it("lets only one process hold a stale allocation lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sdd-lease-lock-proc-"));
    const lockPath = join(dir, ".lock-leases");
    const heldPath = join(dir, "held");
    const outDir = join(dir, "worker");
    await writeFile(lockPath, "999999\n");
    await build({
      entry: [join(here, "sandbox-lock-race-worker.ts")],
      outDir,
      format: ["esm"],
      dts: false,
      clean: true,
      silent: true,
      splitting: false,
      noExternal: [/.*/],
    });
    const worker = join(outDir, "sandbox-lock-race-worker.js");

    function runWorker(): Promise<{ status: number | null; stderr: string }> {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [worker, lockPath, heldPath, "50"], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stderr }));
      });
    }

    const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
    for (const result of results) {
      expect(result.status, result.stderr).toBe(0);
    }
  });

  it("reads pid 1 with an injected probe without assuming privilege", async () => {
    try {
      __setLeaseCommandProbeForTests(async () => ({
        kind: "found",
        command: "/sbin/init",
      }));
      expect(await holderState(1, 45_000, "demo")).toBe("other");
    } finally {
      __setLeaseCommandProbeForTests(null);
    }
  });
});
