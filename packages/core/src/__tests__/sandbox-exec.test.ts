import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceStage,
  buildContext,
  canLeaveStage,
  closeSandbox,
  completeChange,
  createChange,
  initProject,
  loadConfig,
  openSandbox,
  parseSandboxProfile,
  pathExists,
  runInSandbox,
  runLocalVerify,
  sandboxHeadSha,
  sandboxLogMatchesHead,
  stopSandboxCommand,
  syncChangeHead,
} from "../index.js";

const exec = promisify(execFile);
const temps: string[] = [];

afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop();
    if (!dir) continue;
    await stopHolders(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

async function stopHolders(root: string): Promise<void> {
  try {
    const raw = await readFile(join(root, ".sdd", "sandboxes", "leases.json"), "utf8");
    const parsed = JSON.parse(raw) as { leases?: { pid?: number }[] };
    for (const row of parsed.leases ?? []) {
      if (!row.pid) continue;
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  } catch {
    // No lease table.
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd });
  return result.stdout.trim();
}

async function project(): Promise<string> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "sdd-sandbox-exec-"));
  temps.push(root);
  await initProject({ projectRoot: root, agents: false });
  await writeFile(
    join(root, ".sdd", "workflows", "sandbox.yaml"),
    [
      "name: sandbox",
      "version: 1",
      "stages:",
      "  - id: intent",
      "    artifacts: []",
      "  - id: local_verify",
      "    artifacts: []",
      "    verify:",
      "      commands:",
      "        - name: ok",
      '          run: node -e "process.exit(0)"',
      "          required: true",
      "",
    ].join("\n"),
  );
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "sdd-test@example.com"]);
  await git(root, ["config", "user.name", "sdd test"]);
  await git(root, ["config", "commit.gpgsign", "false"]);
  await git(root, ["config", "core.fsmonitor", "false"]);
  await writeFile(join(root, "README.md"), "keep\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "start"]);
  return root;
}

async function commitSandboxFile(root: string, id: string, name: string): Promise<string> {
  const worktree = join(root, ".sdd", "sandboxes", id, "worktree");
  await writeFile(join(worktree, name), `${name}\n`);
  await git(worktree, ["add", name]);
  await git(worktree, ["commit", "-m", name]);
  const head = await sandboxHeadSha(worktree);
  if (!head) throw new Error("sandbox HEAD missing");
  return head;
}

async function addChange(root: string, title: string): Promise<string> {
  const config = await loadConfig(root);
  const ctx = await createChange({
    projectRoot: root,
    config,
    title,
    workflowName: "sandbox",
  });
  return ctx.id;
}

function listen(port: number): Promise<"ok" | "busy"> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve("busy"));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve("ok"));
    });
  });
}

describe("sandbox command log", () => {
  it("runs argv in the worktree, stores the log, and keeps two port leases apart", async () => {
    const root = await project();
    const first = await addChange(root, "First sandbox");
    const second = await addChange(root, "Second sandbox");
    expect((await openSandbox(root, first)).exitCode).toBe(0);
    expect((await openSandbox(root, second)).exitCode).toBe(0);

    const one = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", first, "record.json"), "utf8"),
    ) as { port: number; env: { PORT: string } };
    const two = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", second, "record.json"), "utf8"),
    ) as { port: number };
    expect(one.port).not.toBe(two.port);

    const ran = await runInSandbox(root, first, [
      "node",
      "-e",
      "process.stdout.write(process.env.PORT || '')",
    ]);
    expect(ran.exitCode, ran.stdout).toBe(0);
    expect(ran.stdout).toContain(one.env.PORT);
    const log = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", first, "logs", "latest.json"), "utf8"),
    ) as { exitCode: number; headSha: string; stdout: string };
    expect(log.exitCode).toBe(0);
    expect(log.stdout).toBe(one.env.PORT);
    expect(log.headSha).toMatch(/^[0-9a-f]{40}$/);

    const bind = await runInSandbox(root, second, [
      "node",
      "-e",
      `require("net").createServer().listen(${one.port},"127.0.0.1")`,
    ]);
    expect(bind.exitCode).not.toBe(0);
    expect(await listen(one.port)).toBe("busy");

    expect((await closeSandbox(root, first)).exitCode).toBe(0);
    expect((await closeSandbox(root, second)).exitCode).toBe(0);
    expect(await pathExists(join(root, ".sdd", "sandboxes", first, "worktree"))).toBe(false);
    expect(await pathExists(join(root, ".sdd", "sandboxes", second, "worktree"))).toBe(false);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("keep\n");
  });

  it("makes verify fail when a command exits 1, and refuses a pass with no log", async () => {
    const root = await project();
    await writeFile(
      join(root, ".sdd", "workflows", "sandbox.yaml"),
      [
        "name: sandbox",
        "version: 1",
        "stages:",
        "  - id: intent",
        "    artifacts: []",
        "  - id: local_verify",
        "    artifacts:",
        "      - id: local-test-results",
        "        path: local-test-results.md",
        "        required: true",
        "    verify:",
        "      commands:",
        "        - name: boom",
        '          run: node -e "process.exit(1)"',
        "          required: true",
        "",
      ].join("\n"),
    );
    const id = await addChange(root, "Failing verify");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const failed = await runLocalVerify(root, config, id);
    expect(failed.status).toBe("fail");
    expect(failed.ok).toBe(false);

    await writeFile(
      join(root, "changes", id, "local-test-results.md"),
      "# Local test results\n\nAll checks passed by hand.\n",
    );
    const ctx = await buildContext(root, config, id);
    const leave = await canLeaveStage(ctx, config, root);
    expect(leave.ok).toBe(false);
    expect(leave.errors.join("\n")).toContain("sandbox log");
    expect((await closeSandbox(root, id, { force: true })).exitCode).toBe(0);
  });

  it("stops a running command, keeps the log, and does not mark a pass", async () => {
    const root = await project();
    const id = await addChange(root, "Stop sandbox");
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const running = runInSandbox(root, id, ["node", "-e", "setTimeout(() => {}, 30000)"]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const stopped = await stopSandboxCommand(root, id);
    expect(stopped.exitCode).toBe(0);
    const ran = await running;
    expect(ran.exitCode).not.toBe(0);
    expect(ran.stdout).toContain("stopped");
    const log = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
    ) as { stopped: boolean; exitCode: number | null };
    expect(log.stopped).toBe(true);
    expect(log.exitCode).toBeNull();
    expect((await closeSandbox(root, id)).exitCode).toBe(0);
  });

  it("rejects a waiver that does not name the screens", () => {
    const parsed = parseSandboxProfile({ drive: "waiver", checks: ["unit"] });
    expect("error" in parsed).toBe(true);
    if ("error" in parsed) expect(parsed.error).toContain("screens");
  });

  it.each([{ argv: ["true"] }, { argv: ["echo", "hi"] }])(
    "finishes a fast command $argv, stores the log, and returns to ready",
    async ({ argv }) => {
      const root = await project();
      const id = await addChange(root, "Fast sandbox command");
      expect((await openSandbox(root, id)).exitCode).toBe(0);
      const ran = await runInSandbox(root, id, argv);
      expect(ran.exitCode, ran.stdout).toBe(0);
      const log = JSON.parse(
        await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
      ) as { kind: string; exitCode: number; headSha: string };
      expect(log.kind).toBe("run");
      expect(log.exitCode).toBe(0);
      expect(log.headSha).toMatch(/^[0-9a-f]{40}$/);
      const record = JSON.parse(
        await readFile(join(root, ".sdd", "sandboxes", id, "record.json"), "utf8"),
      ) as { status: string };
      expect(record.status).toBe("ready");
      expect((await closeSandbox(root, id)).exitCode).toBe(0);
    },
  );

  it("resets a running record whose command pid is dead", async () => {
    const root = await project();
    const id = await addChange(root, "Stale running sandbox");
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const dead = spawnSync("node", ["-e", "process.exit(0)"]);
    expect(dead.status).toBe(0);
    expect(dead.pid).toBeGreaterThan(0);
    const recordPath = join(root, ".sdd", "sandboxes", id, "record.json");
    const record = JSON.parse(await readFile(recordPath, "utf8")) as { status: string };
    record.status = "running";
    await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    await writeFile(join(root, ".sdd", "sandboxes", id, "run.pid"), `${dead.pid}\n`);
    const ran = await runInSandbox(root, id, ["true"]);
    expect(ran.exitCode, ran.stdout).toBe(0);
    const after = JSON.parse(await readFile(recordPath, "utf8")) as { status: string };
    expect(after.status).toBe("ready");
    expect((await closeSandbox(root, id)).exitCode).toBe(0);
  });

  it("does not treat a sandbox run log as the verify log for the current HEAD", async () => {
    const root = await project();
    const id = await addChange(root, "Verify log kind");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    expect((await runInSandbox(root, id, ["true"])).exitCode).toBe(0);
    expect(await sandboxLogMatchesHead(root, id)).toBe(false);
    const ctx = await buildContext(root, config, id);
    const before = await canLeaveStage(ctx, config, root);
    expect(before.ok).toBe(false);
    expect(before.errors.join("\n")).toContain("sandbox log");
    const verified = await runLocalVerify(root, config, id);
    expect(verified.ok, verified.reason).toBe(true);
    const log = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
    ) as { kind: string; exitCode: number; headSha: string };
    expect(log.kind).toBe("verify");
    expect(log.exitCode).toBe(0);
    expect(log.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(await sandboxLogMatchesHead(root, id)).toBe(true);
    expect((await runInSandbox(root, id, ["true"])).exitCode).toBe(0);
    const latest = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
    ) as { kind: string };
    expect(latest.kind).toBe("run");
    expect(await sandboxLogMatchesHead(root, id)).toBe(true);
    expect((await closeSandbox(root, id)).exitCode).toBe(0);
  });

  it("re-verifies after a sandbox commit and lets complete use the new HEAD", async () => {
    const root = await project();
    const id = await addChange(root, "Sandbox commit verify");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const worktree = join(root, ".sdd", "sandboxes", id, "worktree");
    const firstHead = await sandboxHeadSha(worktree);
    const projectHead = await git(root, ["rev-parse", "HEAD"]);
    expect(firstHead).toBe(projectHead);

    const first = await runLocalVerify(root, config, id);
    expect(first.ok, first.reason).toBe(true);
    const firstMeta = await buildContext(root, config, id);
    expect(firstMeta.meta.verify_results?.local_verify?.head_sha).toBe(firstHead);

    await writeFile(join(worktree, "sandbox-note.txt"), "after\n");
    await git(worktree, ["add", "sandbox-note.txt"]);
    await git(worktree, ["commit", "-m", "sandbox edit"]);
    const secondHead = await sandboxHeadSha(worktree);
    expect(secondHead).toMatch(/^[0-9a-f]{40}$/);
    expect(secondHead).not.toBe(firstHead);
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(projectHead);

    const blocked = await canLeaveStage(await buildContext(root, config, id), config, root);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.join("\n")).toContain("sandbox log");

    const second = await runLocalVerify(root, config, id);
    expect(second.ok, second.reason).toBe(true);
    const secondMeta = await buildContext(root, config, id);
    expect(secondMeta.meta.verify_results?.local_verify?.head_sha).toBe(secondHead);
    const log = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
    ) as { kind: string; headSha: string };
    expect(log.kind).toBe("verify");
    expect(log.headSha).toBe(secondHead);

    const done = await completeChange(root, config, id);
    expect(done.ctx.meta.status).toBe("completed");
  });

  it("re-verifies a filled results page across sandbox commits and a later run", async () => {
    const root = await project();
    const id = await addChange(root, "Sandbox verify lifecycle");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const resultsPath = join(root, "changes", id, "local-test-results.md");
    await writeFile(resultsPath, "# Human notes\n\nKeep this context.\n");

    const firstHead = await sandboxHeadSha(join(root, ".sdd", "sandboxes", id, "worktree"));
    const first = await runLocalVerify(root, config, id);
    expect(first.ok, first.reason).toBe(true);
    const afterFirst = await readFile(resultsPath, "utf8");
    expect(afterFirst).toContain(`head_sha="${firstHead}"`);
    expect(afterFirst.split("\n")[10]).toContain(`head_sha="${firstHead}"`);

    const secondHead = await commitSandboxFile(root, id, "sandbox-b.txt");
    expect(secondHead).not.toBe(firstHead);
    const second = await runLocalVerify(root, config, id);
    expect(second.ok, second.reason).toBe(true);
    const afterSecond = await readFile(resultsPath, "utf8");
    expect(afterSecond).toContain("# Human notes\n\nKeep this context.");
    expect(afterSecond).toContain(
      `<!-- sdd:verify-superseded stage="local_verify" head_sha="${firstHead}" result_count="1" -->`,
    );
    expect(afterSecond).toContain(
      `<!-- sdd:verify stage="local_verify" head_sha="${secondHead}" result_count="1" -->`,
    );

    const again = await runLocalVerify(root, config, id);
    expect(again.ok, again.reason).toBe(true);
    const afterAgain = await readFile(resultsPath, "utf8");
    expect(afterAgain.match(/## Latest run \(/g)).toHaveLength(3);
    expect(afterAgain.match(/<!-- sdd:verify stage="local_verify"/g)).toHaveLength(1);
    expect(afterAgain).toContain(`head_sha="${secondHead}"`);

    expect((await runInSandbox(root, id, ["true"])).exitCode).toBe(0);
    expect(await sandboxLogMatchesHead(root, id)).toBe(true);
    const leaveAfterRun = await canLeaveStage(await buildContext(root, config, id), config, root);
    expect(leaveAfterRun.ok, leaveAfterRun.errors.join("\n")).toBe(true);

    const thirdHead = await commitSandboxFile(root, id, "sandbox-c.txt");
    expect(thirdHead).not.toBe(secondHead);
    const blocked = await canLeaveStage(await buildContext(root, config, id), config, root);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.join("\n")).toContain("sandbox log");
    expect((await runInSandbox(root, id, ["true"])).exitCode).toBe(0);
    expect(await sandboxLogMatchesHead(root, id)).toBe(false);

    const third = await runLocalVerify(root, config, id);
    expect(third.ok, third.reason).toBe(true);
    const thirdMeta = await buildContext(root, config, id);
    expect(thirdMeta.meta.verify_results?.local_verify?.head_sha).toBe(thirdHead);
    expect((await runInSandbox(root, id, ["true"])).exitCode).toBe(0);
    const latest = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
    ) as { kind: string; headSha: string };
    expect(latest.kind).toBe("run");
    expect(latest.headSha).toBe(thirdHead);
    expect(await sandboxLogMatchesHead(root, id)).toBe(true);

    const done = await completeChange(root, config, id);
    expect(done.ctx.meta.status).toBe("completed");
  });

  it("lets complete succeed after a passing verify and a later sandbox run", async () => {
    const root = await project();
    const id = await addChange(root, "Verify then sandbox run");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    await commitSandboxFile(root, id, "sandbox-b.txt");
    const verified = await runLocalVerify(root, config, id);
    expect(verified.ok, verified.reason).toBe(true);
    expect((await runInSandbox(root, id, ["true"])).exitCode).toBe(0);
    const latest = JSON.parse(
      await readFile(join(root, ".sdd", "sandboxes", id, "logs", "latest.json"), "utf8"),
    ) as { kind: string };
    expect(latest.kind).toBe("run");
    expect(await sandboxLogMatchesHead(root, id)).toBe(true);
    const done = await completeChange(root, config, id);
    expect(done.ctx.meta.status).toBe("completed");
  });

  it("re-verifies when an older live marker is still on the results page", async () => {
    const root = await project();
    const id = await addChange(root, "Older live marker");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const resultsPath = join(root, "changes", id, "local-test-results.md");
    await writeFile(resultsPath, "# Human notes\n\nKeep this context.\n");
    const firstHead = await sandboxHeadSha(join(root, ".sdd", "sandboxes", id, "worktree"));
    expect((await runLocalVerify(root, config, id)).ok).toBe(true);
    await commitSandboxFile(root, id, "sandbox-b.txt");
    expect((await runLocalVerify(root, config, id)).ok).toBe(true);
    const report = await readFile(resultsPath, "utf8");
    await writeFile(
      resultsPath,
      report.replace(
        `sdd:verify-superseded stage="local_verify" head_sha="${firstHead}"`,
        `sdd:verify stage="local_verify" head_sha="${firstHead}"`,
      ),
    );
    const again = await runLocalVerify(root, config, id);
    expect(again.ok, again.reason).toBe(true);
    expect((await closeSandbox(root, id)).exitCode).toBe(0);
  });

  it("still rejects a latest results marker that does not match metadata", async () => {
    const root = await project();
    const id = await addChange(root, "Latest marker mismatch");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    const resultsPath = join(root, "changes", id, "local-test-results.md");
    await writeFile(resultsPath, "# Human notes\n\nKeep this context.\n");
    expect((await runLocalVerify(root, config, id)).ok).toBe(true);
    const report = await readFile(resultsPath, "utf8");
    const head = (await buildContext(root, config, id)).meta.verify_results?.local_verify?.head_sha;
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    await writeFile(
      resultsPath,
      report.replace(`head_sha="${head}"`, `head_sha="${"a".repeat(40)}"`),
    );
    await expect(runLocalVerify(root, config, id)).rejects.toThrow(/SHA mismatch/);
    expect((await closeSandbox(root, id)).exitCode).toBe(0);
  });

  it("syncs recorded verify SHAs to the open sandbox HEAD", async () => {
    const root = await project();
    const id = await addChange(root, "Sandbox sync head");
    const config = await loadConfig(root);
    await advanceStage(root, config, id);
    expect((await openSandbox(root, id)).exitCode).toBe(0);
    expect((await runLocalVerify(root, config, id)).ok).toBe(true);
    const worktree = join(root, ".sdd", "sandboxes", id, "worktree");
    await writeFile(join(worktree, "sandbox-note.txt"), "after\n");
    await git(worktree, ["add", "sandbox-note.txt"]);
    await git(worktree, ["commit", "-m", "sandbox edit"]);
    const sandboxHead = await sandboxHeadSha(worktree);
    const synced = await syncChangeHead(root, config, id);
    expect(synced.headSha).toBe(sandboxHead);
    expect(synced.headSha).not.toBe(await git(root, ["rev-parse", "HEAD"]));
    expect(synced.updatedResults).toBe(1);
    expect((await closeSandbox(root, id)).exitCode).toBe(0);
  });
});
