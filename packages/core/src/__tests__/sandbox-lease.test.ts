import { mkdtemp, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { describe, expect, it } from "vitest";
import {
  __leaseHolderMarkForTests,
  __leaseListenScriptForTests,
  __leaseLockFreshMsForTests,
  __looksLikeHolderForTests,
  __setLeaseCommandProbeForTests,
  __tryCreateAllocationLockForTests,
  holderState,
  processAlive,
} from "../sandbox/lease.js";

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
    await unlink(lockPath);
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
