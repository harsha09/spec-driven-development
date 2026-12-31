/**
 * Integration tests against the built CLI binary (node dist/index.js).
 * Requires `pnpm build` in packages/cli (CI builds before test).
 */
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { nodeDoctorDetail, nodeRequirementPhrase, nodeSupportLevel } from "../node-support.js";

const temps: string[] = [];
const here = dirname(fileURLToPath(import.meta.url));
const sddBin = join(here, "../../dist/index.js");

async function exists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

type RunSddOpts = { stdin?: "ignore" | "pipe"; env?: Record<string, string> };

function runSddOpts(extra: Record<string, string> | RunSddOpts): RunSddOpts {
  if ("stdin" in extra || "env" in extra) return extra as RunSddOpts;
  return { env: extra as Record<string, string> };
}

function runSdd(
  cwd: string,
  args: string[],
  extra: Record<string, string> | RunSddOpts = {},
): { status: number | null; stdout: string; stderr: string } {
  const opts = runSddOpts(extra);
  // Vitest injects NO_COLOR + FORCE_COLOR together; that silences consola in children.
  // Use a minimal env so CLI output is capturable (status/help use consola).
  const r = spawnSync(process.execPath, [sddBin, ...args], {
    cwd,
    encoding: "utf8",
    stdio: opts.stdin === "ignore" ? ["ignore", "pipe", "pipe"] : undefined,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      USER: process.env.USER,
      LANG: process.env.LANG,
      CI: "1",
      ...opts.env,
    },
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

beforeAll(async () => {
  if (!(await exists(sddBin))) {
    throw new Error(
      `CLI dist missing at ${sddBin}. Run: pnpm --filter @structured-vibe-coding/cli build`,
    );
  }
});

afterEach(async () => {
  while (temps.length) {
    const d = temps.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("CLI integration", () => {
  it("sdd status with an empty .active does not adopt another pack (#11)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-no-active-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Other pack", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    await writeFile(join(root, "changes/.active"), "\n");

    const status = runSdd(root, ["status"]);
    const out = status.stderr + status.stdout;
    expect(status.status, out).toBe(1);
    expect(out).toContain("No active change. Pass --change <id> or run `sdd new`.");
    expect(out).not.toContain(root);

    const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const selected = runSdd(root, ["status", "--change", id]);
    const selectedOut = selected.stderr + selected.stdout;
    expect(selected.status, selectedOut).toBe(0);
    expect(selectedOut).toContain(`Path: changes/${id}`);
    expect(selectedOut).not.toContain(root);
  });

  it("init --root namespaces project data and warns before merging existing memory", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-layout-root-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--root", ".sdd", "--no-agent"]).status).toBe(0);

    const config = await readFile(join(root, ".sdd/config.yaml"), "utf8");
    expect(config).toContain("memory_path: .sdd/memory");
    expect(config).toContain("changes_path: .sdd/changes");
    expect(config).toContain("domains_path: .sdd/domains");
    expect(config).toContain("archive_path: .sdd/archive");
    expect(await exists(join(root, ".sdd/changes/.gitkeep"))).toBe(true);
    expect(await exists(join(root, "changes"))).toBe(false);
    expect(await exists(join(root, "memory"))).toBe(false);

    const created = runSdd(root, [
      "new",
      "Namespaced path change",
      "-w",
      "hotfix",
      "-y",
      "--no-agent",
    ]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    expect(created.stdout + created.stderr).toContain(".sdd/changes/");

    const brownfield = await mkdtemp(join(tmpdir(), "sdd-cli-memory-warning-"));
    temps.push(brownfield);
    await mkdir(join(brownfield, "memory"));
    await writeFile(join(brownfield, "memory/PRD.md"), "# Product\n");
    const initialized = runSdd(brownfield, ["init", "--here", "--no-agent"]);
    expect(initialized.status, initialized.stderr + initialized.stdout).toBe(0);
    expect(initialized.stdout + initialized.stderr).toContain(
      "Existing memory/ content will be preserved",
    );
    expect(await readFile(join(brownfield, "memory/PRD.md"), "utf8")).toBe("# Product\n");
  });

  it("sdd sync updates local verify references and never invokes remote services", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-sync-"));
    temps.push(root);
    const fakeBin = join(root, "fake-bin");
    const fakeGit = join(fakeBin, "git");
    await mkdir(fakeBin);
    await mkdir(join(root, ".git"));
    const oldSha = "a".repeat(40);
    const newSha = "b".repeat(40);
    await writeFile(fakeGit, `#!/bin/sh\nprintf '%s\\n' '${oldSha}'\n`);
    await chmod(fakeGit, 0o755);
    const env = { PATH: `${fakeBin}:${process.env.PATH ?? ""}` };

    expect(runSdd(root, ["init", "--here", "--no-agent"], env).status).toBe(0);
    await writeFile(
      join(root, ".sdd/workflows/sync-test.yaml"),
      `name: sync-test
version: 1
stages:
  - id: implement
    artifacts: []
  - id: local_verify
    artifacts: []
    verify:
      commands:
        - name: smoke
          run: "true"
          required: true
`,
    );
    const created = runSdd(
      root,
      ["new", "Sync CLI test", "-w", "sync-test", "-y", "--no-agent"],
      env,
    );
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    expect(runSdd(root, ["next", "--no-agent"], env).status).toBe(0);
    expect(runSdd(root, ["verify", "--no-agent"], env).status).toBe(0);

    await writeFile(fakeGit, `#!/bin/sh\nprintf '%s\\n' '${newSha}'\n`);
    const stale = runSdd(root, ["verify", "--no-agent"], env);
    expect(stale.status).toBe(1);
    expect(stale.stdout + stale.stderr).toMatch(/stale SHA/i);

    const synced = runSdd(root, ["sync", changeId], env);
    expect(synced.status, synced.stderr + synced.stdout).toBe(0);
    expect(synced.stdout + synced.stderr).toContain(newSha);
    expect(synced.stdout + synced.stderr).toContain("Updated verification records: 1");
    const status = runSdd(root, ["status"], env);
    expect(status.status, status.stderr + status.stdout).toBe(0);
    expect(status.stdout + status.stderr).toContain(`Verified HEAD (local_verify): ${newSha}`);
    const verified = runSdd(root, ["verify", "--no-agent"], env);
    expect(verified.status, verified.stderr + verified.stdout).toBe(0);
    expect(verified.stdout + verified.stderr).toContain("Verify PASS");
  });

  it("imports session usage idempotently and shows local phase times", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-metrics-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const created = runSdd(root, ["new", "Metrics CLI test", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const changePath = join(root, "changes", changeId);
    const metricsPath = join(changePath, "metrics.json");
    const phase = JSON.parse(await readFile(metricsPath, "utf8")).phases[0];
    const logPath = join(root, "session.jsonl");
    const row = {
      type: "assistant",
      timestamp: phase.startedAt,
      requestId: "cli-request-1",
      message: {
        usage: {
          input_tokens: 12,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 1,
          output_tokens: 8,
        },
        content: [{ type: "text", text: "PRIVATE SESSION TEXT" }],
      },
    };
    await writeFile(logPath, `${JSON.stringify(row)}\n`);

    const first = runSdd(root, ["metrics", "import", logPath]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expect(first.stdout + first.stderr).toContain("Imported 1 measured request");
    const second = runSdd(root, ["metrics", "import", logPath, "--change", changeId]);
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(second.stdout + second.stderr).toContain("Duplicates: 1");

    const status = runSdd(root, ["status"]);
    expect(status.status, status.stderr + status.stdout).toBe(0);
    expect(status.stdout + status.stderr).toMatch(/Phase times \(local\):[\s\S]*intent:/);
    const stored = await readFile(metricsPath, "utf8");
    expect(stored).not.toContain("PRIVATE SESSION TEXT");
    expect(stored).not.toContain(logPath);
    expect(JSON.parse(stored).requests).toHaveLength(1);
  });

  it("sdd metrics with no arguments discovers session logs and is idempotent", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-metrics-auto-"));
    const home = await mkdtemp(join(tmpdir(), "sdd-cli-metrics-home-"));
    temps.push(root, home);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Auto metrics", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const metricsPath = join(root, "changes", changeId, "metrics.json");

    const none = runSdd(root, ["metrics"], { HOME: home });
    expect(none.status, none.stderr + none.stdout).toBe(0);
    const noneText = none.stdout + none.stderr;
    expect(noneText).toContain("No agent session logs found");
    expect(noneText).toContain("~/.claude/projects/");
    expect(noneText).toContain("~/.codex/sessions/");
    expect(noneText).toContain("~/.grok/sessions/");
    expect(noneText).toContain("sdd metrics import <path>");

    const realRoot = await realpath(root);
    const logDir = join(home, ".claude", "projects", realRoot.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(logDir, { recursive: true });
    const row = {
      type: "assistant",
      timestamp: new Date(Date.now() + 5000).toISOString(),
      requestId: "auto-request-1",
      cwd: realRoot,
      message: {
        usage: {
          input_tokens: 11,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 5,
        },
        content: [{ type: "text", text: "PRIVATE SESSION TEXT" }],
      },
    };
    await writeFile(join(logDir, "session-1.jsonl"), `${JSON.stringify(row)}\n`);

    const first = runSdd(root, ["metrics"], { HOME: home });
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expect(first.stdout + first.stderr).toContain("Imported 1 new request");
    const afterFirst = await readFile(metricsPath, "utf8");
    const second = runSdd(root, ["metrics", "--change", changeId], { HOME: home });
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(second.stdout + second.stderr).toContain("no new usage");
    expect(await readFile(metricsPath, "utf8")).toBe(afterFirst);
    expect(afterFirst).not.toContain("PRIVATE SESSION TEXT");
    expect(JSON.parse(afterFirst).requests).toHaveLength(1);
  });

  it("imports a Grok usage.json per model and warns when usage is incomplete", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-grok-usage-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Grok usage", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const metricsPath = join(root, "changes", changeId, "metrics.json");
    const startedAt = JSON.parse(await readFile(metricsPath, "utf8")).phases[0].startedAt as string;
    const sessionDir = join(root, "grok-session");
    await mkdir(sessionDir);
    const usagePath = join(sessionDir, "usage.json");
    await writeFile(
      usagePath,
      JSON.stringify({
        sessionId: "sess",
        session: { usageIsIncomplete: true, inputTokens: 999999, prompt: "PRIVATE PROMPT CONTENT" },
        turns: [
          {
            turnNumber: 1,
            endedAt: "1999-01-01T00:00:00.000Z",
            modelUsage: {
              "grok-4": {
                inputTokens: 100,
                cachedReadTokens: 40,
                cacheCreationTokens: 10,
                outputTokens: 7,
              },
            },
          },
        ],
      }),
    );
    await writeFile(
      join(sessionDir, "events.jsonl"),
      `${JSON.stringify({
        type: "turn_started",
        turn_number: 1,
        ts: startedAt,
        text: "PRIVATE PROMPT CONTENT",
      })}\n`,
    );

    const imported = runSdd(root, ["metrics", "import", sessionDir, "--change", changeId]);
    expect(imported.status, imported.stderr + imported.stdout).toBe(0);
    expect(imported.stdout + imported.stderr).toContain("Imported 1 measured request");
    expect(imported.stdout + imported.stderr).toContain(
      "Grok usage is incomplete; recorded tokens may under-count.",
    );
    const stored = JSON.parse(await readFile(metricsPath, "utf8")) as {
      requests: Array<{ model?: string; inputTokens: number; requestId: string }>;
    };
    expect(stored.requests).toEqual([
      expect.objectContaining({
        provider: "grok",
        model: "grok-4",
        requestId: "sess:1:grok-4",
        inputTokens: 50,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        outputTokens: 7,
      }),
    ]);
    const raw = await readFile(metricsPath, "utf8");
    expect(raw).not.toContain("PRIVATE PROMPT CONTENT");
    expect(raw).not.toContain(usagePath);
    expect(raw).not.toContain("999999");
  });

  it("sdd init --here --ai grok sets up agents without separate agents install", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-grok-"));
    temps.push(root);

    // Pollute with stale multi-host leftovers (old SDD / mistaken install)
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(root, ".github/agents"), { recursive: true });
    await writeFile(join(root, ".github/agents/sdd.agent.md"), "stale\n");
    await mkdir(join(root, ".claude/agents"), { recursive: true });
    await writeFile(join(root, ".claude/agents/sdd.md"), "stale\n");
    await mkdir(join(root, ".idea"), { recursive: true });
    await writeFile(join(root, ".idea/sdd-agent-notes.md"), "stale\n");

    const r = runSdd(root, ["init", "--here", "--ai", "grok"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(await exists(join(root, ".sdd/config.yaml"))).toBe(true);
    expect(await exists(join(root, ".sdd/protocol.md"))).toBe(true);
    expect(await exists(join(root, ".grok/rules/sdd.md"))).toBe(true);
    expect(await exists(join(root, "AGENTS.md"))).toBe(true);
    expect(await exists(join(root, "memory/index.md"))).toBe(true);
    // Unmarked leftovers were not generated by this sdd: never deleted, only reported (#4)
    expect(await readFile(join(root, ".github/agents/sdd.agent.md"), "utf8")).toBe("stale\n");
    expect(await readFile(join(root, ".claude/agents/sdd.md"), "utf8")).toBe("stale\n");
    expect(await readFile(join(root, ".idea/sdd-agent-notes.md"), "utf8")).toBe("stale\n");
    expect(r.stdout).toContain("Kept existing files");

    const snap = JSON.parse(await readFile(join(root, ".sdd/agents.json"), "utf8"));
    expect(snap.ai).toBe("grok");
  });

  it("sdd init --here --ai kilo --ignore-agent-tools sets up kilo host only", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-kilo-"));
    temps.push(root);

    // Seed other hosts with sdd-generated (marked, unedited) files to ensure a clean switch
    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);
    expect(runSdd(root, ["agents", "install", "--ai", "grok", "--force"]).status).toBe(0);
    expect(await exists(join(root, ".grok/rules/sdd.md"))).toBe(true);
    expect(runSdd(root, ["agents", "install", "--ai", "copilot", "--force"]).status).toBe(0);
    expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(true);

    const r = runSdd(root, ["init", "--here", "--force", "--ai", "kilo", "--ignore-agent-tools"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(await exists(join(root, ".sdd/config.yaml"))).toBe(true);
    expect(await exists(join(root, ".sdd/protocol.md"))).toBe(true);
    expect(await exists(join(root, ".kilo/sdd.md"))).toBe(true);
    expect(await exists(join(root, "AGENTS.md"))).toBe(true);
    expect(await exists(join(root, ".sdd/agents.json"))).toBe(true);
    // Other hosts' sdd-generated files removed
    expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(false);
    expect(await exists(join(root, ".grok/rules/sdd.md"))).toBe(false);

    const snap = JSON.parse(await readFile(join(root, ".sdd/agents.json"), "utf8"));
    expect(snap.ai).toBe("kilo");
  });

  it.each([[[]], [["--force"]]])(
    "sdd init %j leaves a brownfield repo's files byte-identical (#4)",
    async (extra) => {
      const root = await mkdtemp(join(tmpdir(), "sdd-cli-brownfield-"));
      temps.push(root);
      const { mkdir, writeFile } = await import("node:fs/promises");
      const files: Record<string, string> = {
        "AGENTS.md": "# Our agent rules\n",
        ".claude/agents/reviewer.md": "my claude reviewer\n",
        ".kilo/config.md": "kilo cfg\n",
        "memory/PRD.md": "# PRD\n",
        "memory/index.md": "# Our map\n",
      };
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(dirname(join(root, rel)), { recursive: true });
        await writeFile(join(root, rel), body);
      }

      const r = runSdd(root, ["init", "--here", "--ai", "copilot", ...extra]);
      expect(r.status, r.stderr + r.stdout).toBe(0);
      for (const [rel, body] of Object.entries(files)) {
        expect(await readFile(join(root, rel), "utf8"), rel).toBe(body);
      }
      expect(r.stdout).toContain("AGENTS.md (not generated by sdd");
      expect(r.stdout).toContain("Your AGENTS.md was left unchanged");
      expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(true);
    },
  );

  it("sdd init --force on a host switch lists removed files; bad paths fail clearly", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-removed-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--ai", "kilo", "--ignore-agent-tools"]).status).toBe(0);
    const sw = runSdd(root, ["init", "--here", "--force", "--ai", "copilot"]);
    expect(sw.status, sw.stderr + sw.stdout).toBe(0);
    expect(sw.stdout).toContain("Removed (other AI hosts' sdd-generated files");
    expect(sw.stdout).toContain("- .kilo/sdd.md");

    // A directory where AGENTS.md goes: clear error, exit 1, nothing written
    const bad = await mkdtemp(join(tmpdir(), "sdd-cli-eisdir-"));
    temps.push(bad);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(bad, "AGENTS.md"));
    const r = runSdd(bad, ["init", "--here", "--ai", "copilot"]);
    const out = r.stderr + r.stdout;
    expect(r.status, out).toBe(1);
    expect(out).toContain("Cannot write AGENTS.md: it is a directory");
    expect(out).toContain("Nothing was written");
    expect(await exists(join(bad, ".sdd"))).toBe(false);
  });

  it("sdd init --here --ai copilot then new/status/next/refresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-flow-"));
    temps.push(root);

    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);
    expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(true);

    // --no-agent: CI has no TTY agent; still writes handoff
    const created = runSdd(root, [
      "new",
      "CLI integration hotfix typo",
      "-y",
      "-w",
      "hotfix",
      "--no-agent",
    ]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    expect(await exists(join(root, ".sdd/handoff.md"))).toBe(true);

    const { readdir } = await import("node:fs/promises");
    const changes = join(root, "changes");
    const kids = (await readdir(changes)).filter((n) => !n.startsWith("."));
    expect(kids.length).toBeGreaterThanOrEqual(1);
    const changePath = join(changes, kids[0]!);
    expect(await exists(join(changePath, "meta.yaml"))).toBe(true);
    expect(await exists(join(changePath, "intent.md"))).toBe(true);

    // Bare status: inspect only — must not launch / handoff-kickoff the agent
    const handoffPath = join(root, ".sdd/handoff.md");
    const handoffBefore = await readFile(handoffPath, "utf8");
    const status = runSdd(root, ["status"]);
    expect(status.status, status.stderr + status.stdout).toBe(0);
    const statusOut = status.stderr + status.stdout;
    expect(statusOut).not.toMatch(/Handoff:|Starting |Started |Copilot Chat|Skipped \(--no-agent/i);
    expect(statusOut).toMatch(/Change:|Status:|Workflow:/i);
    // launchConfiguredAgent rewrites handoff; status must not touch it
    expect(await readFile(handoffPath, "utf8")).toBe(handoffBefore);

    const statusList = runSdd(root, ["status", "--list"]);
    expect(statusList.status, statusList.stderr + statusList.stdout).toBe(0);
    const listOut = statusList.stderr + statusList.stdout;
    expect(listOut).not.toMatch(/Handoff:|Starting |Started |Copilot Chat|Skipped \(--no-agent/i);
    expect(listOut).toMatch(/hotfix|intent/i);
    expect(await readFile(handoffPath, "utf8")).toBe(handoffBefore);

    // Ensure intent content for leave checks (must be substantive, not a stub)
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(
        join(changePath, "intent.md"),
        [
          "# Intent",
          "",
          "Fix a CLI integration regression so bare status does not launch the agent.",
          "Success: sdd status prints stage progress without handoff or agent spawn.",
          "",
        ].join("\n"),
        "utf8",
      ),
    );

    const next = runSdd(root, ["next", "--no-agent"]);
    expect(next.status, next.stderr + next.stdout).toBe(0);
    // handoff rewritten after process commands that still call launchConfiguredAgent
    expect(await exists(handoffPath)).toBe(true);
    const nextOut = next.stderr + next.stdout;
    // next still goes through launchConfiguredAgent; with --no-agent it reports skip / handoff
    expect(nextOut).toMatch(/Handoff:|Skipped \(--no-agent/i);

    const refresh = runSdd(root, ["agents", "refresh", "--no-agent"]);
    expect(refresh.status, refresh.stderr + refresh.stdout).toBe(0);
    expect(await exists(join(root, ".sdd/active-context.md"))).toBe(true);
    const active = await readFile(join(root, ".sdd/active-context.md"), "utf8");
    expect(active).toMatch(/CLI integration|protocol|implement/i);
    const handoff = await readFile(join(root, ".sdd/handoff.md"), "utf8");
    expect(handoff.length).toBeGreaterThan(50);
  });

  it("sdd skip --optional and sdd new --skip-optional record one audit line per stage (#186)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-skip-optional-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const created = runSdd(root, [
      "new",
      "Todo CSV export",
      "-w",
      "feature",
      "-y",
      "--skip-optional",
      "-r",
      "lean path",
      "--no-agent",
    ]);
    const createdOut = created.stderr + created.stdout;
    expect(created.status, createdOut).toBe(0);
    expect(createdOut).toMatch(/Skipped optional stages:/);
    const createdIdx = createdOut.indexOf("Created change");
    const skippedIdx = createdOut.indexOf("Skipped optional stages");
    expect(createdIdx).toBeGreaterThanOrEqual(0);
    expect(skippedIdx).toBeGreaterThan(createdIdx);

    const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const meta = await readFile(join(root, "changes", id, "meta.yaml"), "utf8");
    expect(meta).toContain("clarify_intent");
    expect(meta).toContain("clarify_tasks");
    expect(meta).toMatch(/lean path/g);

    const second = await mkdtemp(join(tmpdir(), "sdd-cli-skip-optional-2-"));
    temps.push(second);
    expect(runSdd(second, ["init", "--here", "--no-agent"]).status).toBe(0);
    expect(
      runSdd(second, ["new", "Second feature", "-w", "feature", "-y", "--no-agent"]).status,
    ).toBe(0);
    const skipped = runSdd(second, ["skip", "--optional", "-r", "batch", "--no-agent"]);
    const skippedOut = skipped.stderr + skipped.stdout;
    expect(skipped.status, skippedOut).toBe(0);
    expect(skippedOut).toMatch(/Skipped optional stages: clarify_intent/);
    const id2 = (await readdir(join(second, "changes"))).find((name) => !name.startsWith("."))!;
    const meta2 = await readFile(join(second, "changes", id2, "meta.yaml"), "utf8");
    const reasonCount = (meta2.match(/batch/g) ?? []).length;
    expect(reasonCount).toBeGreaterThanOrEqual(4);
  });

  it("sdd new --skip-optional DX: preflight, warnings, and empty workflows", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-skip-optional-dx-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const configPath = join(root, ".sdd/config.yaml");
    const configText = (await readFile(configPath, "utf8")).replace(
      /^(\s*)allow_skip: true$/m,
      "$1allow_skip: false",
    );
    await writeFile(configPath, configText);

    const blocked = runSdd(root, [
      "new",
      "Blocked",
      "-w",
      "feature",
      "-y",
      "--skip-optional",
      "--no-agent",
    ]);
    const blockedOut = blocked.stderr + blocked.stdout;
    expect(blocked.status, blockedOut).toBe(1);
    expect(blockedOut).toMatch(/allow_skip/);
    expect((await readdir(join(root, "changes"))).filter((n) => !n.startsWith("."))).toHaveLength(
      0,
    );

    await writeFile(
      configPath,
      configText.replace(/^(\s*)allow_skip: false$/m, "$1allow_skip: true"),
    );
    const ok = runSdd(root, ["new", "After unblock", "-w", "feature", "-y", "--no-agent"]);
    expect(ok.status, ok.stderr + ok.stdout).toBe(0);

    const warned = runSdd(root, [
      "new",
      "Warn on reason",
      "-w",
      "feature",
      "-y",
      "-r",
      "orphan reason",
      "--no-agent",
    ]);
    const warnedOut = warned.stderr + warned.stdout;
    expect(warned.status, warnedOut).toBe(0);
    expect(warnedOut).toMatch(/Ignoring -r/);

    const hotfix = runSdd(root, [
      "new",
      "Tiny fix",
      "-w",
      "hotfix",
      "-y",
      "--skip-optional",
      "--no-agent",
    ]);
    const hotfixOut = hotfix.stderr + hotfix.stdout;
    expect(hotfix.status, hotfixOut).toBe(0);
    expect(hotfixOut).toMatch(/No optional stages in this workflow/);

    const noHint = runSdd(root, [
      "new",
      "No skip hint",
      "-w",
      "feature",
      "-y",
      "--skip-optional",
      "-r",
      "all optional gone",
      "--no-agent",
    ]);
    const noHintOut = noHint.stderr + noHint.stdout;
    expect(noHint.status, noHintOut).toBe(0);
    const blockedNext = runSdd(root, ["next", "--no-agent"]);
    const blockedNextOut = blockedNext.stderr + blockedNext.stdout;
    expect(blockedNext.status, blockedNextOut).toBe(1);
    expect(blockedNextOut).toMatch(/feature\.md/);
    expect(blockedNextOut).not.toMatch(/skip --optional/);
  });

  it("sdd new without a TTY does not prompt (#9)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-new-notty-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const missing = runSdd(root, ["new"], { stdin: "ignore" });
    const missingOut = missing.stderr + missing.stdout;
    expect(missing.status, missingOut).toBe(1);
    expect(missingOut).toMatch(/Title is required/);
    expect(missingOut).toMatch(/sdd new/);
    expect(missingOut).not.toMatch(/uv_tty_init|TTY initialization failed/i);

    const created = runSdd(root, ["new", "Fix login timeout"], { stdin: "ignore" });
    const createdOut = created.stderr + created.stdout;
    expect(created.status, createdOut).toBe(0);
    expect(createdOut).toMatch(/Non-interactive: using recommended workflow/i);
    expect(createdOut).toMatch(/Created change/i);
    expect(createdOut).toMatch(/Path:\s+changes\//);
    expect(createdOut).not.toContain(root);
    expect(createdOut).toContain("Handoff: .sdd/handoff.md");
    expect(createdOut).not.toMatch(/uv_tty_init|TTY initialization failed/i);
  });

  it("sdd status --help does not claim agent launch", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-status-help-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);

    const help = runSdd(root, ["status", "--help"]);
    expect(help.status, help.stderr + help.stdout).toBe(0);
    const out = help.stderr + help.stdout;
    // Must not advertise status as launching the agent (negative phrases ok)
    expect(out).not.toMatch(/status \+ agent|refresh handoff, launch AI agent/i);
    expect(out).not.toMatch(/(?<!does not )launch(es)? (the )?AI agent/i);
    expect(out).toMatch(/does not launch|active change status/i);
  });

  it("sdd verify exits 1 with NOT RUN when nothing ran (issue #12)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-verify-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);
    const created = runSdd(root, ["new", "Verify typo hotfix", "-y", "-w", "hotfix", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);

    // Wrong stage (intent has no verify step): NOT RUN, exit 1, nothing recorded
    const wrong = runSdd(root, ["verify"]);
    const wrongOut = wrong.stderr + wrong.stdout;
    expect(wrong.status, wrongOut).toBe(1);
    expect(wrongOut).toMatch(/NOT RUN/);
    expect(wrongOut).toMatch(/local_verify/);
    expect(wrongOut).not.toMatch(/PASS/);

    const { readdir, writeFile } = await import("node:fs/promises");
    const changes = join(root, "changes");
    const kid = (await readdir(changes)).find((n) => !n.startsWith("."));
    const changePath = join(changes, kid!);
    expect(await exists(join(changePath, "local-test-results.md"))).toBe(false);
    await writeFile(
      join(changePath, "intent.md"),
      "# Intent\n\nFix a typo in the README heading so the product name is spelled correctly.\nSuccess: heading reads correctly; no other changes.\n",
      "utf8",
    );
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);

    // local_verify with `commands: []`: zero commands executed → NOT RUN, exit 1
    const none = runSdd(root, ["verify"]);
    const noneOut = none.stderr + none.stdout;
    expect(none.status, noneOut).toBe(1);
    expect(noneOut).toMatch(/NOT RUN/);
    expect(noneOut).toMatch(/no verify commands configured/);
    const md = await readFile(join(changePath, "local-test-results.md"), "utf8");
    expect(md).toContain("Overall: NOT RUN");

    // --no-run is also NOT RUN
    const noRun = runSdd(root, ["verify", "--no-run"]);
    expect(noRun.status, noRun.stderr + noRun.stdout).toBe(1);

    // The verify report leaves the checklist unticked. Tick it so this test
    // still shows that empty verify.commands do not block completion.
    const reported = await readFile(join(changePath, "local-test-results.md"), "utf8");
    await writeFile(join(changePath, "local-test-results.md"), reported.replace("- [ ]", "- [x]"));

    // No required commands → the gate does not block completion
    const done = runSdd(root, ["complete", "--no-agent"]);
    expect(done.status, done.stderr + done.stdout).toBe(0);
  });

  it("sdd verify --no-run does not execute commands (#19)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-norun-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(root, ".sdd/workflows/vt.yaml"),
      `name: vt
description: no-run repro
version: 1
stages:
  - id: local_verify
    artifacts: []
    gate: { type: soft }
    verify:
      commands:
        - name: marker
          run: "touch ran.flag"
          required: true
`,
      "utf8",
    );
    const created = runSdd(root, ["new", "No run repro", "-y", "-w", "vt", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const skipped = runSdd(root, ["verify", "--no-run", "--no-agent"]);
    const skippedOut = skipped.stderr + skipped.stdout;
    expect(skipped.status, skippedOut).toBe(1);
    expect(skippedOut).toMatch(/NOT RUN/);
    expect(skippedOut).toMatch(/--no-run/);
    expect(skippedOut).not.toMatch(/Verify PASS/);
    expect(await exists(join(root, "ran.flag"))).toBe(false);
  });

  it("sdd init --ai copilot then sdd agents install --ai claude switches host", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-late-"));
    temps.push(root);

    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);
    expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(true);

    const install = runSdd(root, ["agents", "install", "--ai", "claude", "--force"]);
    expect(install.status, install.stderr + install.stdout).toBe(0);
    expect(await exists(join(root, ".claude/agents/sdd.md"))).toBe(true);
    expect(await exists(join(root, ".sdd/protocol.md"))).toBe(true);
  });

  it("sdd init --ai copilot then sdd agents install --ai kilo --force switches to kilo", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-kilo-switch-"));
    temps.push(root);

    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);
    expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(true);

    const install = runSdd(root, ["agents", "install", "--ai", "kilo", "--force"]);
    expect(install.status, install.stderr + install.stdout).toBe(0);
    expect(await exists(join(root, ".kilo/sdd.md"))).toBe(true);
    expect(await exists(join(root, ".sdd/protocol.md"))).toBe(true);
    expect(await exists(join(root, ".github/agents/sdd.agent.md"))).toBe(false);
    const snap = JSON.parse(await readFile(join(root, ".sdd/agents.json"), "utf8"));
    expect(snap.ai).toBe("kilo");
  });

  it("sdd init --here --no-agent installs no AI host; doctor passes (#5)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-noagent-"));
    temps.push(root);

    const r = runSdd(root, ["init", "--here", "--no-agent"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).not.toContain("Choose your AI");
    expect(await exists(join(root, ".sdd/config.yaml"))).toBe(true);
    expect(await exists(join(root, ".sdd/protocol.md"))).toBe(true);
    expect(await exists(join(root, ".sdd/active-context.md"))).toBe(true);
    for (const p of [
      "AGENTS.md",
      ".sdd/agents.json",
      ".github",
      ".claude",
      ".grok",
      ".kilo",
      ".ollama",
    ]) {
      expect(await exists(join(root, p)), p).toBe(false);
    }

    const doctor = runSdd(root, ["doctor"]);
    const nodeLevel = nodeSupportLevel(process.versions.node);
    expect(doctor.stdout).toContain(nodeDoctorDetail(process.versions.node));
    expect(doctor.stdout).toContain("Native modules");
    expect(doctor.stdout).toContain("better-sqlite3, onnxruntime-node");
    expect(doctor.stdout).not.toContain("--allow-scripts");
    expect(doctor.stdout).toContain("AI host");
    expect(doctor.stdout).toContain("none (no-agent setup");
    expect(doctor.status, doctor.stdout + doctor.stderr).toBe(nodeLevel === "fail" ? 1 : 0);

    const help = runSdd(root, ["help"]);
    expect(help.status, help.stdout + help.stderr).toBe(0);
    expect(help.stdout).toContain(nodeRequirementPhrase());

    const created = runSdd(root, ["new", "No agent change", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    expect(created.stdout).toContain("No AI host configured");
    expect(await exists(join(root, "AGENTS.md"))).toBe(false);
  });

  it("re-running init --no-agent adds missing ignore lines and leaves config alone (#45)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-noagent-reinit-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const configPath = join(root, ".sdd/config.yaml");
    const workflowPath = join(root, ".sdd/workflows/feature.yaml");
    const ignorePath = join(root, ".sdd/.gitignore");
    const configBefore = await readFile(configPath, "utf8");
    const workflowBefore = await readFile(workflowPath, "utf8");
    await writeFile(ignorePath, "extra\n");
    const again = runSdd(root, ["init", "--here", "--no-agent"]);
    expect(again.status, again.stderr + again.stdout).toBe(0);
    expect(again.stdout).toContain("Added missing ignore lines.");
    const ignore = await readFile(ignorePath, "utf8");
    expect(ignore).toContain("role-runs/");
    expect(ignore.startsWith("extra\n")).toBe(true);
    expect(await readFile(configPath, "utf8")).toBe(configBefore);
    expect(await readFile(workflowPath, "utf8")).toBe(workflowBefore);
    const third = runSdd(root, ["init", "--here", "--no-agent"]);
    expect(third.status, third.stderr + third.stdout).toBe(0);
    expect(third.stdout).toContain("Ignore lines are already present.");
    expect(await readFile(ignorePath, "utf8")).toBe(ignore);
  });

  it("names missing bundled workflows and adopts a matching unmarked file (#36)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-missing-workflows-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const wfDir = join(root, ".sdd/workflows");
    for (const name of await readdir(wfDir)) {
      if (name !== "patch.yaml") await rm(join(wfDir, name));
    }
    await rm(join(root, ".sdd/.generated.json"));
    const patchPath = join(wfDir, "patch.yaml");
    const patchBefore = await readFile(patchPath, "utf8");

    const listed = runSdd(root, ["workflows"]);
    expect(listed.status, listed.stderr + listed.stdout).toBe(0);
    expect(listed.stdout).toContain("patch");
    expect(listed.stdout).toContain("Not copied yet:");
    expect(listed.stdout).toContain("feature");
    expect(listed.stdout).toContain("sdd init --here --force");

    const blocked = runSdd(root, ["new", "probe", "-w", "feature", "-y", "--no-agent"]);
    const blockedOut = blocked.stderr + blocked.stdout;
    expect(blocked.status, blockedOut).not.toBe(0);
    expect(blockedOut).toContain('Workflow "feature" is not available. Available: patch');
    expect(blockedOut).toContain("This CLI ships feature");
    expect(blockedOut).toContain("sdd init --here --force");

    const forced = runSdd(root, ["init", "--here", "--force", "--no-agent"]);
    expect(forced.status, forced.stderr + forced.stdout).toBe(0);
    expect(await readFile(patchPath, "utf8")).toBe(patchBefore);
    expect(await exists(join(wfDir, "feature.yaml"))).toBe(true);
    expect(forced.stdout + forced.stderr).not.toContain(
      ".sdd/workflows/patch.yaml (not generated by sdd — left untouched)",
    );
    const manifest = JSON.parse(await readFile(join(root, ".sdd/.generated.json"), "utf8")) as {
      files: Record<string, string>;
    };
    expect(manifest.files[".sdd/workflows/patch.yaml"]).toBeTruthy();

    const custom = `${patchBefore}\n# team edit\n`;
    await writeFile(patchPath, custom);
    manifest.files = Object.fromEntries(
      Object.entries(manifest.files).filter(([path]) => path !== ".sdd/workflows/patch.yaml"),
    );
    await writeFile(join(root, ".sdd/.generated.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const again = runSdd(root, ["init", "--here", "--force", "--no-agent"]);
    const againOut = again.stderr + again.stdout;
    expect(again.status, againOut).toBe(0);
    expect(await readFile(patchPath, "utf8")).toBe(custom);
    expect(againOut).toContain(".sdd/workflows/patch.yaml (not generated by sdd — left untouched)");

    const started = runSdd(root, ["new", "probe", "-w", "feature", "-y", "--no-agent"]);
    expect(started.status, started.stderr + started.stdout).toBe(0);
  });

  it("explains a string verify.commands entry without a JSON dump (#183)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-verify-shape-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const workflowPath = join(root, ".sdd/workflows/feature.yaml");
    const text = await readFile(workflowPath, "utf8");
    const broken = text.replace("      commands: []", '      commands:\n        - "npm test"');
    expect(broken).not.toBe(text);
    await writeFile(workflowPath, broken);

    const created = runSdd(root, [
      "new",
      "Broken verify entry",
      "-w",
      "feature",
      "-y",
      "--no-agent",
    ]);
    const out = created.stderr + created.stdout;
    expect(created.status, out).not.toBe(0);
    expect(out).toContain(
      '.sdd/workflows/feature.yaml: stage "local_verify" verify.commands[0] must be an object with name, run, required (e.g. - {name: test, run: "npm test", required: true})',
    );
    expect(out).not.toContain("invalid_type");
    expect(out).not.toContain('"expected"');
  });

  it("tells you how to sign a soft gate and that the warning can be ignored (#188)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-soft-gate-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Unsigned checklist", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changes = join(root, "changes");
    const kid = (await readdir(changes)).find((name) => !name.startsWith("."));
    await writeFile(
      join(changes, kid!, "intent.md"),
      "# Intent\n\nFix a typo in the heading so the product name is spelled correctly.\nSuccess: the heading reads correctly and nothing else changes.\n",
      "utf8",
    );
    const next = runSdd(root, ["next", "--no-agent"]);
    const out = next.stderr + next.stdout;
    expect(next.status, out).toBe(0);
    expect(out).toContain(
      'Soft gate checklist not signed off on "intent". Checklist: Problem and expected fix are clear. Sign off with: sdd gate approve -s intent -n "<note>". This warning can be ignored.',
    );

    const help = runSdd(root, ["gate", "--help"]);
    const helpOut = help.stdout + help.stderr;
    expect(help.status, helpOut).toBe(0);
    expect(helpOut).toContain('sdd gate approve -s intent -n "scope is clear"');
  });

  it("hides workflow token counts unless --tokens is set (#189)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-workflows-tokens-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const listed = runSdd(root, ["workflows"]);
    const out = listed.stdout + listed.stderr;
    expect(listed.status, out).toBe(0);
    expect(out).toContain("hotfix");
    expect(out).toContain("Tiny local fix");
    expect(out).toContain("feature");
    expect(out).toContain(
      "Choose hotfix for a tiny fix, patch for a small bug, or feature for a normal change.",
    );
    expect(out).not.toContain("Tokens (cl100k)");
    expect(out.split("\n").filter((line) => line.trim()).length).toBeLessThan(20);

    const tokens = runSdd(root, ["workflows", "--tokens"]);
    const tokenOut = tokens.stdout + tokens.stderr;
    expect(tokens.status, tokenOut).toBe(0);
    expect(tokenOut).toContain("Tokens (cl100k):");
    expect(tokenOut).toContain("hotfix  workflow");

    const help = runSdd(root, ["workflows", "--help"]);
    const helpOut = help.stdout + help.stderr;
    expect(help.status, helpOut).toBe(0);
    expect(helpOut).toContain("--tokens");
    expect(helpOut).toContain("cl100k");
    expect(helpOut).toContain("Hotfix is a tiny fix");
    expect(helpOut).toContain("feature is a normal change");
  });

  it("completes a planning-only change on the plan workflow (#194)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-plan-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const listed = runSdd(root, ["workflows"]);
    expect(listed.status, listed.stderr + listed.stdout).toBe(0);
    expect(listed.stdout).toContain("plan");
    expect(listed.stdout).toContain("Planning only");

    const created = runSdd(root, [
      "new",
      "planning-only export handoff",
      "-w",
      "plan",
      "-y",
      "--no-agent",
    ]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const changePath = join(root, "changes", changeId);
    const meat =
      "# Note\n\nThis planning-only change records scope, approach, tasks, and a review verdict with enough detail that the artifact is not an empty template stub.\n";

    await writeFile(
      join(changePath, "feature.md"),
      `${meat}\n## Scope\n\nWrite the spec and stop.\n`,
    );
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);
    await writeFile(
      join(changePath, "design.md"),
      `${meat}\n## Approach\n\nHand the task list over.\n`,
    );
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);
    await writeFile(
      join(changePath, "tasks.md"),
      `${meat}\n## Breakdown\n\n- [ ] Write the handoff\n`,
    );
    const leftTasks = runSdd(root, ["next", "--no-agent"]);
    expect(leftTasks.status, leftTasks.stderr + leftTasks.stdout).toBe(0);
    expect(leftTasks.stderr + leftTasks.stdout).not.toContain("tasks are unchecked");

    const skip = runSdd(root, ["skip", "implement", "-r", "planning only"]);
    expect(skip.status).not.toBe(0);
    expect(skip.stderr + skip.stdout).toMatch(/not found/);

    await writeFile(join(changePath, "review.md"), `${meat}\n## Verdict\n\naccept\n`);
    const blocked = runSdd(root, ["complete", "--no-agent"]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr + blocked.stdout).toMatch(/Hard gate|gate approve/i);

    expect(
      runSdd(root, ["gate", "approve", "-s", "review", "-n", "task list approved"]).status,
    ).toBe(0);
    const done = runSdd(root, ["complete", "--no-agent"]);
    expect(done.status, done.stderr + done.stdout).toBe(0);
    expect(await readFile(join(changePath, "meta.yaml"), "utf8")).toContain("status: completed");
  });

  it("installs a team template and creates a role from one (#59)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-team-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const init = runSdd(root, ["team", "init", "--template", "research"]);
    expect(init.status, init.stderr + init.stdout).toBe(0);
    expect(await exists(join(root, ".sdd/roles/researcher.md"))).toBe(true);
    const shown = runSdd(root, ["team", "show"]);
    expect(shown.status, shown.stderr + shown.stdout).toBe(0);
    expect(shown.stdout).toContain("researcher");
    expect(shown.stdout).toContain("rooms.commit: true");
    const created = runSdd(root, ["role", "create", "notes", "--template", "research/researcher"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const role = await readFile(join(root, ".sdd/roles/notes.md"), "utf8");
    expect(role).toContain("name: notes");
    expect(role).toContain("treat the notes as an accepted spec");
    const again = runSdd(root, ["team", "init", "--template", "research"]);
    expect(again.status).not.toBe(0);
    expect(again.stdout + again.stderr).toContain("Nothing was written");
  });

  it("init --force preserves custom config paths and lists edited workflows/templates (#15)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-force-preserve-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);

    const configPath = join(root, ".sdd/config.yaml");
    const config = (await readFile(configPath, "utf8"))
      .replace(/^changes_path: changes$/m, "changes_path: .sdd/changes")
      .replace(/^(\s*)allow_skip: true$/m, "$1allow_skip: false");
    await writeFile(configPath, config);
    const workflowPath = join(root, ".sdd/workflows/patch.yaml");
    const templatePath = join(root, ".sdd/templates/intent.md");
    const workflow = `${await readFile(workflowPath, "utf8")}\n# Team workflow note\n`;
    const template = `${await readFile(templatePath, "utf8")}\nTeam-specific intent prompt.\n`;
    await writeFile(workflowPath, workflow);
    await writeFile(templatePath, template);

    const forced = runSdd(root, ["init", "--here", "--no-agent", "--force"]);
    expect(forced.status, forced.stderr + forced.stdout).toBe(0);
    const out = forced.stdout + forced.stderr;
    expect(out).toContain(".sdd/workflows/patch.yaml (generated by sdd, then edited — kept)");
    expect(out).toContain(".sdd/templates/intent.md (generated by sdd, then edited — kept)");
    expect(await readFile(configPath, "utf8")).toContain("changes_path: .sdd/changes");
    expect(await readFile(configPath, "utf8")).toContain("allow_skip: false");
    expect(await readFile(workflowPath, "utf8")).toBe(workflow);
    expect(await readFile(templatePath, "utf8")).toBe(template);
    expect(await exists(join(root, ".sdd/changes/.gitkeep"))).toBe(true);
  });

  it("sdd init --no-agent with --ai is rejected (#5)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-noagent-ai-"));
    temps.push(root);
    const r = runSdd(root, ["init", "--here", "--no-agent", "--ai", "copilot"]);
    expect(r.status).toBe(1);
    expect(r.stderr + r.stdout).toContain("--no-agent cannot be combined with --ai");
    expect(await exists(join(root, ".sdd/config.yaml"))).toBe(false);
  });

  it("--no-agent on process commands is honoured (citty parses it as agent=false) (#5)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-noagent-flag-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--ai", "grok"]).status).toBe(0);
    const r = runSdd(root, ["new", "Flag check", "-w", "hotfix", "-y", "--no-agent"]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("Skipped (--no-agent or SDD_NO_AGENT)");
  });

  it("rejects IDE names for --ai", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-ide-"));
    temps.push(root);
    const r = runSdd(root, ["init", "--here", "--ai", "vscode"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/IDE/i);
  });

  it("sdd greenfield + backlog list/start (feature alias still works)", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-gf-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--ai", "copilot"]).status).toBe(0);

    const gf = runSdd(root, ["greenfield", "Shared shopping list for roommates", "--no-agent"]);
    const gfOut = gf.stderr + gf.stdout;
    expect(gf.status, gfOut).toBe(0);
    expect(gfOut).toMatch(/greenfield|vision/i);
    expect(gfOut).toMatch(/backlog start/i);
    expect(gfOut).toMatch(/Path:\s+changes\//);
    expect(gfOut).not.toContain(root);
    expect(await exists(join(root, ".sdd/workflows/greenfield.yaml"))).toBe(true);

    const { readdir, writeFile } = await import("node:fs/promises");
    const kids = (await readdir(join(root, "changes"))).filter((n) => !n.startsWith("."));
    expect(kids.length).toBe(1);
    const changePath = join(root, "changes", kids[0]!);
    const vision = await readFile(join(changePath, "vision.md"), "utf8");
    expect(vision).toContain("Shared shopping list for roommates");
    expect(vision).not.toContain("{{idea}}");

    // Promote a backlog into memory and start F-001 via preferred command
    await writeFile(
      join(root, "memory/features.md"),
      [
        "# Feature backlog",
        "",
        "## F-001: Add item",
        "",
        "- **Status:** planned",
        "- **Priority:** must",
        "- **Workflow:** hotfix",
        "- **Summary:** User adds a grocery item to the shared list with a name.",
        "- **Requirements:** R-001",
        "- **Notes:**",
        "",
      ].join("\n"),
      "utf8",
    );

    const list = runSdd(root, ["backlog", "list"]);
    const listOut = list.stderr + list.stdout;
    expect(list.status, listOut).toBe(0);
    expect(listOut).toMatch(/F-001/);
    expect(listOut).toMatch(/sdd new/i);
    expect(listOut).toContain("memory/features.md");
    expect(listOut).not.toContain(root);

    const start = runSdd(root, ["backlog", "start", "F-001", "--no-agent"]);
    const startOut = start.stderr + start.stdout;
    expect(start.status, startOut).toBe(0);
    expect(startOut).toMatch(/F-001|Started/i);
    expect(startOut).toMatch(/Path:\s+changes\//);
    expect(startOut).not.toContain(root);

    const backlogFile = await readFile(join(root, "memory/features.md"), "utf8");
    expect(backlogFile).toMatch(/\*\*Status:\*\*\s*in_progress/i);

    // Compatibility: sdd feature list still works
    const aliasList = runSdd(root, ["feature", "list"]);
    expect(aliasList.status, aliasList.stderr + aliasList.stdout).toBe(0);
    expect(aliasList.stdout + aliasList.stderr).toMatch(/F-001/);
  });

  it("prints Metrics are disabled and writes nothing when metrics are off", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-report-off-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Disabled report", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const metricsPath = join(root, "changes", changeId, "metrics.json");
    const pricesPath = join(root, ".sdd/prices.yaml");
    const before = await readFile(metricsPath);
    const configPath = join(root, ".sdd/config.yaml");
    const config = await readFile(configPath, "utf8");
    expect(config).toContain("enabled: true");
    await writeFile(configPath, config.replace("enabled: true", "enabled: false"));
    await rm(pricesPath);

    for (const args of [
      ["report"],
      ["report", "--all"],
      ["cost"],
      ["report", "--change", changeId],
    ]) {
      const result = runSdd(root, args);
      const out = `${result.stdout}\n${result.stderr}`;
      expect(result.status, out).toBe(0);
      expect(result.stdout.trim()).toBe("Metrics are disabled");
      expect(out).not.toContain("No active change");
      expect(out).not.toContain("prices.yaml is missing");
    }
    await writeFile(join(root, "changes/.active"), "\n");
    for (const args of [["report"], ["report", "--all"], ["cost"]]) {
      const result = runSdd(root, args);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout.trim()).toBe("Metrics are disabled");
    }
    expect(await exists(pricesPath)).toBe(false);
    expect(await readFile(metricsPath)).toEqual(before);
  });

  it("sorts sdd report --all and rejects --all with --change", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-report-all-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const writeMetrics = async (id: string, startedAt: string | null) => {
      const dir = join(root, "changes", id);
      await mkdir(dir, { recursive: true });
      if (!startedAt) return;
      await writeFile(
        join(dir, "metrics.json"),
        JSON.stringify({
          version: 1,
          phases: [{ phase: "intent", startedAt, endedAt: startedAt }],
          requests: [],
        }),
      );
    };
    await writeMetrics("change-c", "2026-01-03T00:00:00.000Z");
    await writeMetrics("change-b", "2026-01-02T00:00:00.000Z");
    await writeMetrics("change-a", "2026-01-02T00:00:00.000Z");
    await writeMetrics("change-d", null);

    const listed = runSdd(root, ["report", "--all"]);
    const listedOut = listed.stdout;
    expect(listed.status, listed.stderr + listed.stdout).toBe(0);
    const positions = ["change-a", "change-b", "change-c"].map((id) =>
      listedOut.indexOf(`Change: ${id}`),
    );
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect(positions[0]).toBeLessThan(positions[1]!);
    expect(positions[1]).toBeLessThan(positions[2]!);
    expect(listedOut).not.toContain("change-d");

    const pricesPath = join(root, ".sdd/prices.yaml");
    const pricesBefore = await readFile(pricesPath);
    const both = runSdd(root, ["report", "--all", "--change", "change-a"]);
    expect(both.status).toBe(1);
    expect(both.stdout + both.stderr).toContain("Use either --change or --all, not both.");
    expect(await readFile(pricesPath)).toEqual(pricesBefore);
    expect(await readFile(join(root, "changes", "change-a", "metrics.json"))).toBeTruthy();

    const empty = await mkdtemp(join(tmpdir(), "sdd-cli-report-empty-"));
    temps.push(empty);
    expect(runSdd(empty, ["init", "--here", "--no-agent"]).status).toBe(0);
    const none = runSdd(empty, ["report", "--all"]);
    expect(none.status, none.stderr + none.stdout).toBe(0);
    expect(none.stdout).toContain("No change metrics found.");
  });

  it("prints the same cost text from sdd cost and sdd report", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-cost-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const changeId = "costed";
    await mkdir(join(root, "changes", changeId), { recursive: true });
    await writeFile(join(root, "changes/.active"), `${changeId}\n`);
    await writeFile(
      join(root, "changes", changeId, "metrics.json"),
      JSON.stringify({
        version: 1,
        phases: [
          {
            phase: "intent",
            startedAt: "2026-01-01T00:00:00.000Z",
            endedAt: "2026-01-01T00:10:00.000Z",
          },
        ],
        requests: [
          {
            provider: "claude-code",
            requestId: "cost-1",
            phase: "intent",
            startedAt: "2026-01-01T00:00:00.000Z",
            inputTokens: 1_000_000,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            outputTokens: null,
            measured: true,
          },
        ],
      }),
    );
    const report = runSdd(root, ["report"]);
    const cost = runSdd(root, ["cost", "--change", changeId]);
    expect(report.status, report.stderr + report.stdout).toBe(0);
    expect(cost.status, cost.stderr + cost.stdout).toBe(0);
    expect(cost.stdout).toBe(report.stdout);
    expect(report.stdout).toContain("3.0000");
    expect(report.stdout).toContain("252.00");
    expect(report.stdout).not.toContain(root);

    const pricesPath = join(root, ".sdd/prices.yaml");
    const metricsPath = join(root, "changes", changeId, "metrics.json");
    const pricesBefore = await readFile(pricesPath);
    const metricsBefore = await readFile(metricsPath);
    await writeFile(pricesPath, "not: prices\n");
    const invalid = runSdd(root, ["report"]);
    expect(invalid.status).toBe(1);
    expect(invalid.stdout + invalid.stderr).toContain("prices.yaml is invalid");
    expect(invalid.stdout + invalid.stderr).not.toContain("source  phase");
    expect(await readFile(metricsPath)).toEqual(metricsBefore);
    await writeFile(pricesPath, pricesBefore);
  });

  it("reports one measured import and estimates only an unmeasured handoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-report-import-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Report import", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const metricsPath = join(root, "changes", changeId, "metrics.json");
    const handoff = join(root, ".sdd/handoff.md");
    await rm(handoff, { force: true });

    const missing = runSdd(root, ["report"]);
    expect(missing.status, missing.stderr + missing.stdout).toBe(0);
    expect(missing.stdout).toContain("No estimate: .sdd/handoff.md is missing.");
    expect(missing.stdout).not.toContain(root);

    await writeFile(handoff, "abcd😀");
    const estimated = runSdd(root, ["report"]);
    expect(estimated.status, estimated.stderr + estimated.stdout).toBe(0);
    expect(estimated.stdout).toContain("estimated (handoff code points / 4)");
    expect(estimated.stdout).toContain("default  n/a  1  1  n/a");

    await chmod(handoff, 0o000);
    const unreadable = runSdd(root, ["report"]);
    expect(unreadable.status).toBe(1);
    expect(unreadable.stdout + unreadable.stderr).toContain("Could not read .sdd/handoff.md.");
    expect(unreadable.stdout + unreadable.stderr).not.toContain(root);
    await chmod(handoff, 0o644);

    const phase = JSON.parse(await readFile(metricsPath, "utf8")).phases[0];
    const logPath = join(root, "session.jsonl");
    const row = {
      type: "assistant",
      timestamp: phase.startedAt,
      requestId: "report-request-1",
      message: {
        usage: { input_tokens: 12, output_tokens: 8 },
        content: [{ type: "text", text: "PRIVATE PROMPT CONTENT" }],
      },
    };
    await writeFile(logPath, `${JSON.stringify(row)}\n`);
    expect(runSdd(root, ["metrics", "import", logPath]).status).toBe(0);
    expect(runSdd(root, ["metrics", "import", logPath]).status).toBe(0);
    const reported = runSdd(root, ["report"]);
    expect(reported.status, reported.stderr + reported.stdout).toBe(0);
    expect(reported.stdout).toContain("measured  total  all  all  1  12");
    expect(reported.stdout).not.toContain("PRIVATE PROMPT CONTENT");
    expect(reported.stdout).not.toContain(logPath);
    expect(reported.stdout).not.toContain("estimated");
    const stored = await readFile(metricsPath, "utf8");
    expect(stored).not.toContain("PRIVATE PROMPT CONTENT");
    expect(stored).not.toContain(logPath);
    expect(JSON.parse(stored).requests).toHaveLength(1);
  });

  it("pins gate verdicts to the head SHA and blocks a stale merge", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-gates-"));
    temps.push(root);
    const head = "a".repeat(40);
    const next = "b".repeat(40);
    const headFile = join(root, "head-sha");
    const ghLog = join(root, "gh-args");
    const fakeBin = join(root, "fake-bin");
    await mkdir(fakeBin);
    await writeFile(
      join(fakeBin, "git"),
      '#!/bin/sh\nif [ "$1" = "rev-parse" ]; then\n  cat "$SDD_HEAD_FILE"\n  exit 0\nfi\necho unexpected >&2\nexit 1\n',
      "utf8",
    );
    await writeFile(
      join(fakeBin, "gh"),
      "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$SDD_GH_LOG\"\nprintf 'merged\\n'\nexit 0\n",
      "utf8",
    );
    await chmod(join(fakeBin, "git"), 0o755);
    await chmod(join(fakeBin, "gh"), 0o755);
    await writeFile(headFile, `${head}\n`, "utf8");
    const env = {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      SDD_HEAD_FILE: headFile,
      SDD_GH_LOG: ghLog,
    };

    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    await writeFile(
      join(root, ".sdd/workflows/gated.yaml"),
      [
        "name: gated",
        "version: 1",
        "stages:",
        "  - id: intent",
        "    gate:",
        "      type: none",
        "required_gates:",
        "  - review",
        "  - qa",
        "",
      ].join("\n"),
      "utf8",
    );
    const created = runSdd(root, ["new", "Pin the gates", "-w", "gated", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    await mkdir(join(root, ".git"));
    const changeId = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;

    const missingSha = runSdd(
      root,
      [
        "gate",
        "record",
        "review",
        "--verdict",
        "pass",
        "--reviewer",
        "Ada Lovelace",
        "--evidence",
        "evidence/qa.log",
      ],
      env,
    );
    expect(missingSha.status, missingSha.stderr + missingSha.stdout).toBe(1);
    expect(missingSha.stderr + missingSha.stdout).toContain("A pass verdict needs the commit SHA.");

    const record = (gate: string) =>
      runSdd(
        root,
        [
          "gate",
          "record",
          gate,
          "--verdict",
          "pass",
          "--reviewer",
          "Ada Lovelace",
          "--sha",
          head,
          "--evidence",
          "evidence/qa.log",
        ],
        env,
      );
    expect(record("review").status).toBe(0);
    expect(record("qa").status).toBe(0);
    const fresh = runSdd(root, ["gate", "status", changeId], env);
    expect(fresh.status, fresh.stderr + fresh.stdout).toBe(0);
    expect(fresh.stdout).toContain(`review fresh pass ${head}`);
    expect(fresh.stdout).toContain("ready");
    expect(fresh.stdout).not.toContain(root);

    await writeFile(headFile, `${next}\n`, "utf8");
    const stale = runSdd(root, ["gate", "status"], env);
    expect(stale.status, stale.stderr + stale.stdout).toBe(1);
    expect(stale.stdout).toContain(`review stale pass ${head}`);
    expect(stale.stdout).toContain(`qa stale pass ${head}`);
    const blocked = runSdd(root, ["merge", "--check"], env);
    expect(blocked.status, blocked.stderr + blocked.stdout).toBe(1);
    expect(blocked.stdout).toContain("Merge blocked: review stale, qa stale.");
    expect(await exists(ghLog)).toBe(false);

    await writeFile(headFile, `${head}\n`, "utf8");
    const metaPath = join(root, "changes", changeId, "meta.yaml");
    await writeFile(
      metaPath,
      `${await readFile(metaPath, "utf8")}pr:\n  number: 12\n  url: https://example.com/pull/12\n`,
      "utf8",
    );
    const merged = runSdd(root, ["merge"], env);
    expect(merged.status, merged.stderr + merged.stdout).toBe(0);
    expect(merged.stdout).toContain("merged");
    expect(await readFile(ghLog, "utf8")).toContain(
      `pr merge 12 --merge --match-head-commit ${head}`,
    );
    const bad = runSdd(root, ["merge", "--method", "ff"], env);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr + bad.stdout).toContain("--method must be one of merge, squash, rebase");
  });

  describe("sdd go gap check", () => {
    async function gapModel(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), "sdd-cli-gap-model-"));
      temps.push(dir);
      const script = join(dir, "model.mjs");
      await writeFile(
        script,
        [
          'let raw = "";',
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", (c) => { raw += c; });',
          'process.stdin.on("end", () => {',
          '  const prompt = JSON.parse(raw).prompt ?? "";',
          '  if (prompt.includes("You check one request for gaps.")) {',
          '    process.stdout.write(JSON.stringify({ questions: [{ gap: "scope", question: "Which file is the typo in?", proposed: "README.md" }] }));',
          "  } else {",
          '    process.stdout.write(JSON.stringify({ kind: "draft", text: "Fix the typo." }));',
          "  }",
          "});",
          "",
        ].join("\n"),
      );
      return `node ${script}`;
    }

    it("asks a targeted question with a default, then accepts it without a terminal", async () => {
      const root = await mkdtemp(join(tmpdir(), "sdd-cli-gap-"));
      temps.push(root);
      const env = { SDD_ROLE_MODEL: await gapModel() };
      const first = runSdd(root, ["go", "Fix a typo", "-w", "hotfix", "--no-agent", "-y"], env);
      const text = first.stdout + first.stderr;
      expect(first.status, text).toBe(0);
      expect(text).toContain("Question:");
      expect(text).toContain("Clarify (scope, 1 of 1):");
      expect(text).toContain("Which file is the typo in?");
      expect(text).toContain("Default: README.md");

      const second = runSdd(root, ["go", "--accept-default", "--no-agent", "-y"], env);
      expect(second.status, second.stdout + second.stderr).toBe(0);
      expect(second.stdout + second.stderr).not.toContain("Which file is the typo in?");
      const changeId = (await readdir(join(root, "changes"))).find((n) => !n.startsWith("."))!;
      const stored = await readFile(join(root, "changes", changeId, "clarify.yaml"), "utf8");
      expect(stored).toContain("status: confirmed");
      expect(stored).toContain("answer: README.md");
    });

    it("--no-clarify asks nothing and records the skip", async () => {
      const root = await mkdtemp(join(tmpdir(), "sdd-cli-noclarify-"));
      temps.push(root);
      const env = { SDD_ROLE_MODEL: await gapModel() };
      const run = runSdd(
        root,
        ["go", "Fix a typo", "-w", "hotfix", "--no-clarify", "--no-agent", "-y"],
        env,
      );
      expect(run.stdout + run.stderr).not.toContain("Question:");
      const changeId = (await readdir(join(root, "changes"))).find((n) => !n.startsWith("."))!;
      const stored = await readFile(join(root, "changes", changeId, "clarify.yaml"), "utf8");
      expect(stored).toContain("--no-clarify");
    });
  });

  it("does not report an unqualified success when approving a human gate", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-human-gate-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Add export", "-w", "team-software", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);

    const approved = runSdd(root, ["gate", "approve", "--no-agent"]);
    const approvedOut = approved.stdout + approved.stderr;
    expect(approved.status, approvedOut).toBe(0);
    expect(approvedOut).toContain("Recorded, but this stage needs a human sign-off");
    expect(approvedOut).toContain('sdd team signoff --note "…"');
    expect(approvedOut).not.toContain("Gate approved");

    const failed = runSdd(root, ["gate", "fail", "--no-agent"]);
    const failedOut = failed.stdout + failed.stderr;
    expect(failed.status, failedOut).toBe(0);
    expect(failedOut).toContain("Gate failed on");
    expect(failedOut).not.toContain("faild");

    const blocked = runSdd(root, ["next", "--no-agent"]);
    const blockedOut = blocked.stdout + blocked.stderr;
    expect(blocked.status, blockedOut).toBe(1);
    expect(blockedOut).toContain("sdd team signoff");
    expect(blockedOut).not.toContain("sdd gate approve");

    const other = await mkdtemp(join(tmpdir(), "sdd-cli-plain-gate-"));
    temps.push(other);
    expect(runSdd(other, ["init", "--here", "--no-agent"]).status).toBe(0);
    expect(runSdd(other, ["new", "Hotfix", "-w", "hotfix", "-y", "--no-agent"]).status).toBe(0);
    const plain = runSdd(other, ["gate", "approve", "--no-agent"]);
    const plainOut = plain.stdout + plain.stderr;
    expect(plain.status, plainOut).toBe(0);
    expect(plainOut).toContain("Gate approved on");
  });

  it("rejects an unknown flag and names an unknown command", async () => {
    const flag = runSdd(process.cwd(), ["next", "--chnage", "x"]);
    expect(flag.status).toBe(2);
    expect(flag.stderr).toContain('Unknown flag "--chnage"');
    const cmd = runSdd(process.cwd(), ["stauts"]);
    expect(cmd.status).toBe(2);
    expect(cmd.stderr).toContain('Unknown command "stauts"');
  });

  it("blocks open tasks and an unticked verify checklist unless overridden", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-unchecked-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["new", "Add a note field", "-w", "feature", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const changeDir = join(root, "changes", id);
    await writeFile(
      join(changeDir, "feature.md"),
      "# Feature\n\nPeople need a note field on the record. Out of scope: attachments. Success: the note saves and shows on reload.\n",
    );
    expect(runSdd(root, ["skip", "clarify_intent", "-r", "clear", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["skip", "brainstorm", "-r", "one way", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);
    await writeFile(
      join(changeDir, "design.md"),
      "# Design\n\nStore the note as a string on the record and render it under the title. Risk: a very long note. Cap the field at 500 characters.\n",
    );
    expect(runSdd(root, ["skip", "clarify_design", "-r", "clear", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["skip", "clarify_tasks", "-r", "clear", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);

    const tasksPath = join(changeDir, "tasks.md");
    const openTasks = [
      "# Tasks",
      "",
      "- [ ] Add the note field to the record form",
      "- [ ] Save the note with the record",
      "- [ ] Show the saved note after reload",
      "",
    ].join("\n");
    await writeFile(tasksPath, openTasks);
    const blocked = runSdd(root, ["next", "--no-agent"]);
    const blockedOut = blocked.stderr + blocked.stdout;
    expect(blocked.status, blockedOut).toBe(1);
    expect(blockedOut).toContain("3 of 3 tasks are unchecked");
    expect(blockedOut).toContain("--allow-unchecked");

    await writeFile(tasksPath, openTasks.replaceAll("- [ ]", "- [x]"));
    const moved = runSdd(root, ["next", "--no-agent"]);
    expect(moved.status, moved.stderr + moved.stdout).toBe(0);
    expect(moved.stderr + moved.stdout).not.toContain("tasks are unchecked");

    await writeFile(tasksPath, (await readFile(tasksPath, "utf8")).replace("- [x]", "- [ ]"));
    const blockedImplement = runSdd(root, ["next", "--no-agent"]);
    expect(blockedImplement.status, blockedImplement.stderr + blockedImplement.stdout).toBe(1);
    expect(blockedImplement.stderr + blockedImplement.stdout).toContain(
      "1 of 3 tasks are unchecked",
    );

    const allowed = runSdd(root, ["next", "--allow-unchecked", "--no-agent"]);
    const allowedOut = allowed.stderr + allowed.stdout;
    expect(allowed.status, allowedOut).toBe(0);
    expect(allowedOut).toContain("Continuing because --allow-unchecked was set.");
    expect(allowedOut).toContain("1 of 3 tasks are unchecked");

    const early = runSdd(root, ["complete", "--no-agent"]);
    const earlyOut = early.stderr + early.stdout;
    expect(early.status, earlyOut).toBe(1);
    expect(earlyOut).toContain("tasks are unchecked");
    expect(earlyOut).toContain("verify checklist");
    expect(earlyOut).toContain("Happy path verified locally");

    await writeFile(tasksPath, (await readFile(tasksPath, "utf8")).replaceAll("- [ ]", "- [x]"));
    await writeFile(
      join(changeDir, "local-test-plan.md"),
      "# Local test plan\n\nOpen a record, type a note, reload, and confirm the note is still there.\n",
    );
    await writeFile(
      join(changeDir, "local-test-results.md"),
      [
        "# Local test results",
        "",
        "Reloaded the record and the note was still there.",
        "",
        "- [x] Happy path verified locally",
        "- [x] Key edge cases covered or waived with notes",
        "",
      ].join("\n"),
    );
    const done = runSdd(root, ["complete", "--no-agent"]);
    expect(done.status, done.stderr + done.stdout).toBe(0);

    const status = runSdd(root, ["status"]);
    const statusOut = status.stderr + status.stdout;
    expect(status.status, statusOut).toBe(0);
    expect(statusOut).toContain(`Showing last completed change ${id}`);
    expect(statusOut).toContain("Status: completed");
    expect(statusOut).toContain("sdd list");
    expect(statusOut).toContain("0 unchecked");

    const listed = runSdd(root, ["list"]);
    expect(listed.status, listed.stderr + listed.stdout).toBe(0);
    expect(listed.stdout).toContain(`${id}  completed  Add a note field`);
    const filtered = runSdd(root, ["list", "--status", "in_progress"]);
    expect(filtered.stdout).toContain("No changes.");
    const bad = runSdd(root, ["list", "--status", "nope"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr + bad.stdout).toContain("--status must be one of");

    const report = runSdd(root, ["report"]);
    const reportOut = report.stderr + report.stdout;
    expect(report.status, reportOut).toBe(0);
    expect(reportOut).toContain(`Showing last completed change ${id}`);
    expect(reportOut).toContain("Tasks:");
    expect(reportOut).toContain("Verify checklist:");
  });

  it("warns instead of blocking when task checks are set to warn", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-task-warn-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const configPath = join(root, ".sdd/config.yaml");
    const config = await readFile(configPath, "utf8");
    expect(config).toContain("task_checks: strict");
    await writeFile(configPath, config.replace("task_checks: strict", "task_checks: warn"));
    expect(runSdd(root, ["new", "Warn on tasks", "-w", "feature", "-y", "--no-agent"]).status).toBe(
      0,
    );
    const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    const changeDir = join(root, "changes", id);
    await writeFile(
      join(changeDir, "feature.md"),
      "# Feature\n\nPeople need a note field on the record. Success: the note saves and shows on reload.\n",
    );
    expect(runSdd(root, ["skip", "clarify_intent", "-r", "clear", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["skip", "brainstorm", "-r", "one way", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);
    await writeFile(
      join(changeDir, "design.md"),
      "# Design\n\nStore the note as a string on the record. Cap the field at 500 characters so a long note cannot fill the page.\n",
    );
    expect(runSdd(root, ["skip", "clarify_design", "-r", "clear", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["skip", "clarify_tasks", "-r", "clear", "--no-agent"]).status).toBe(0);
    expect(runSdd(root, ["next", "--no-agent"]).status).toBe(0);
    await writeFile(
      join(changeDir, "tasks.md"),
      [
        "# Tasks",
        "",
        "- [ ] Add the note field to the record form",
        "- [ ] Save the note with the record",
        "- [ ] Show the saved note after reload",
        "",
      ].join("\n"),
    );
    const warned = runSdd(root, ["next", "--no-agent"]);
    const warnedOut = warned.stderr + warned.stdout;
    expect(warned.status, warnedOut).toBe(0);
    expect(warnedOut).toContain("3 of 3 tasks are unchecked");
    const strict = runSdd(root, ["next", "--strict", "--no-agent"]);
    expect(strict.status, strict.stderr + strict.stdout).toBe(1);
  });

  it("does not rewrite a tracked protocol.md on new or next", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-protocol-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    await mkdir(join(root, ".sdd/roles"), { recursive: true });
    await writeFile(join(root, ".sdd/roles/qa.md"), "not a role\n");
    const protocolPath = join(root, ".sdd/protocol.md");
    const before = await readFile(protocolPath, "utf8");
    const git = (args: string[]) =>
      spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Dev",
          GIT_AUTHOR_EMAIL: "dev@example.com",
          GIT_COMMITTER_NAME: "Dev",
          GIT_COMMITTER_EMAIL: "dev@example.com",
        },
      });
    expect(git(["init"]).status).toBe(0);
    expect(git(["add", "-A"]).status).toBe(0);
    expect(git(["commit", "-m", "start"]).status).toBe(0);

    const created = runSdd(root, ["new", "Leave the playbook", "-w", "hotfix", "-y", "--no-agent"]);
    expect(created.status, created.stderr + created.stdout).toBe(0);
    expect(await readFile(protocolPath, "utf8")).toBe(before);
    const id = (await readdir(join(root, "changes"))).find((name) => !name.startsWith("."))!;
    await writeFile(
      join(root, "changes", id, "intent.md"),
      "# Intent\n\nThe heading is wrong. Change that heading and leave the rest of the page alone.\n",
    );
    const moved = runSdd(root, ["next", "--no-agent"]);
    expect(moved.status, moved.stderr + moved.stdout).toBe(0);
    expect(await readFile(protocolPath, "utf8")).toBe(before);
    const porcelain = git(["status", "--porcelain"]).stdout;
    expect(porcelain).not.toContain("protocol.md");
  });

  it("compares the installed build with .sdd/sdd-pin.yaml", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-pin-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const plain = runSdd(root, ["--version"]);
    expect(plain.status).toBe(0);
    const installed = plain.stdout.trim();
    expect(installed).not.toContain("sdd-pin.yaml");

    await writeFile(join(root, ".sdd/sdd-pin.yaml"), `version: ${installed}\n`);
    const match = runSdd(root, ["--version"]);
    expect(match.stdout.trim()).toBe(installed);
    const matched = runSdd(root, ["doctor"]);
    expect(matched.stdout).toContain(`${installed} matches .sdd/sdd-pin.yaml`);

    await writeFile(join(root, ".sdd/sdd-pin.yaml"), "version: 0.0.1\n");
    const differed = runSdd(root, ["--version"]);
    expect(differed.status).toBe(0);
    expect(differed.stdout).toContain(installed);
    expect(differed.stdout).toContain(
      "Pinned build 0.0.1 in .sdd/sdd-pin.yaml does not match this install.",
    );
    expect(differed.stdout).toContain("npm install -g @structured-vibe-coding/cli@0.0.1");

    const warned = runSdd(root, ["doctor"]);
    const warnedOut = warned.stdout + warned.stderr;
    expect(warnedOut).toContain("installed");
    expect(warnedOut).toContain("pin 0.0.1");
    expect(warnedOut).toContain("npm install -g @structured-vibe-coding/cli@0.0.1");
    const nodeLevel = nodeSupportLevel(process.versions.node);
    expect(warned.status, warnedOut).toBe(nodeLevel === "fail" ? 1 : 0);

    const strict = runSdd(root, ["doctor", "--strict"]);
    expect(strict.status).toBe(1);
    expect(strict.stdout + strict.stderr).toContain(
      "npm install -g @structured-vibe-coding/cli@0.0.1",
    );
  });

  it("templates diff and upgrade report no upstream drift on a fresh init", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-templates-diff-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const diff = runSdd(root, ["templates", "diff"]);
    expect(diff.status).toBe(0);
    expect(diff.stdout).toContain("No upstream template changes");
    const upgrade = runSdd(root, ["upgrade"]);
    expect(upgrade.status).toBe(0);
    expect(upgrade.stdout + upgrade.stderr).toMatch(/up to date/i);
  });

  it("upgrade rejects unexpected positional arguments", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-upgrade-extra-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const out = runSdd(root, ["upgrade", "nope"]);
    expect(out.status).toBe(2);
    expect(out.stdout + out.stderr).toMatch(/Unexpected argument/i);
  });

  it("upgrade --sidecar-new without --review exits non-zero", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-upgrade-sidecar-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const out = runSdd(root, ["upgrade", "--sidecar-new"]);
    expect(out.status).toBe(2);
    expect(out.stdout + out.stderr).toMatch(/requires.*--review/i);
  });

  it("templates diff rejects invalid paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-templates-diff-bad-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const out = runSdd(root, ["templates", "diff", "intnt.md"]);
    expect(out.status).toBe(1);
    expect(out.stderr + out.stdout).toMatch(/Unknown template path/i);
    expect(out.stderr).toMatch(/Closest tracked paths|Did you mean/i);
  });

  it("templates diff path --json returns JSON when there are no upstream changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-templates-diff-json-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const out = runSdd(root, ["templates", "diff", ".sdd/templates/intent.md", "--json"]);
    expect(out.status).toBe(0);
    const parsed = JSON.parse(out.stdout) as { version: number; files: unknown[] };
    expect(parsed.version).toBe(1);
    expect(parsed.files).toEqual([]);
    expect(out.stdout).not.toContain("No upstream changes for that path");
  });

  it("names --label when a role is created without one", async () => {
    const root = await mkdtemp(join(tmpdir(), "sdd-cli-role-label-"));
    temps.push(root);
    expect(runSdd(root, ["init", "--here", "--no-agent"]).status).toBe(0);
    const created = runSdd(root, ["role", "create", "analyst", "--job", "Write the reading"]);
    expect(created.status).not.toBe(0);
    expect(created.stdout).toContain("A role needs a label. Pass --label.");
  });
});
