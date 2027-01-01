import { isAbsolute, join, relative, sep } from "node:path";
import {
  HUMAN_SIGNOFF_COMMAND,
  MERGE_METHODS,
  SETUP_WHY,
  advanceStage,
  approveGate,
  buildContext,
  buildRefinePlan,
  changePath,
  collectTemplateStatus,
  completeChange,
  countOutdated,
  createChange,
  describeKept,
  formatBackportPlanningLines,
  formatChangeList,
  formatChangeStatus,
  formatGateStatus,
  formatJsonSummary,
  formatTokenInventory,
  gateVerdictStatus,
  generateCodeContext,
  getActiveChangeId,
  getStage,
  installAgentIntegration,
  isHumanHardGate,
  isInitialized,
  isMergeMethod,
  listBacklogFeatures,
  listBundledWorkflowNames,
  listChangeRecords,
  listChanges,
  listWorkflowNames,
  loadConfig,
  loadInstalledAgent,
  loadWorkflow,
  mergeChange,
  missingBundledWorkflows,
  modelFromEnv,
  newChangeArtifactExamples,
  parseIntegration,
  parseSetupStep,
  parseStoryDraft,
  prepareGuide,
  readChangeMetrics,
  readSddPin,
  readSetupStatus,
  recommendWorkflow,
  recordGateVerdict,
  refreshActiveAgentContext,
  resolveChangeId,
  resolveStatusChange,
  resolveVerifyHeadSha,
  runGuide,
  runLocalVerify,
  runSetupStep,
  setActiveChange,
  skipOptionalStages,
  skipStage,
  startFeatureFromBacklog,
  startGreenfield,
  storyIdTaken,
  switchWorkflow,
  unconfirmedClarifyLine,
  workflowHasSkippableOptionalStages,
  writeAgentHandoff,
  writeRefineBrief,
} from "@structured-vibe-coding/core";
import type { Workflow } from "@structured-vibe-coding/core";
/**
 * All citty command definitions (kept out of index.ts for maintainability).
 */
import { defineCommand } from "citty";
import { consola } from "consola";
import pc from "picocolors";
import { backportCmd } from "./backport-cmd.js";
import { checkCmd } from "./check-cmd.js";
import { decisionCmd } from "./decision-cmd.js";
import { factCmd } from "./fact-cmd.js";
import { runSpeckitStyleInit, selectIntegration } from "./init-flow.js";
import { launchConfiguredAgent, reportAgentLaunch } from "./launch-agent.js";
import { mcpCmd } from "./mcp-cmd.js";
import { metricsCmd } from "./metrics-cmd.js";
import { modelsCmd } from "./models-cmd.js";
import { inspectNativeDependencies, nativeDoctorLines } from "./native-deps.js";
import { nodeDoctorDetail, nodeRequirementPhrase, nodeSupportLevel } from "./node-support.js";
import { projectRoot, withInitialized, withProject } from "./project.js";
import { costCmd, reportCmd } from "./report-cmd.js";
import { roleCmd } from "./role-cmd.js";
import { sandboxCmd } from "./sandbox-cmd.js";
import { parsePositiveInt, searchCmd } from "./search-cmd.js";
import { asStringList, noAgentArg, noAgentRequested, noRunRequested } from "./shared.js";
import { branchCmd, graphCmd, prCmd } from "./story-cmd.js";
import { enforceTaskProgress } from "./task-guard.js";
import { teamCmd } from "./team-cmd.js";
import { templatesCmd } from "./templates-cmd.js";
import { traceCmd } from "./trace-cmd.js";
import { upgradeCmd } from "./upgrade-cmd.js";
import { pinInstallCommand } from "./version-report.js";
import { SDD_VERSION } from "./version.js";

/** Repo-relative path for command output. Falls back when the path is outside the project. */
function displayRepoPath(projectRoot: string, absolutePath: string): string {
  const rel = relative(projectRoot, absolutePath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return absolutePath;
  return rel.split(sep).join("/");
}

function reportOptionalSkipBatch(workflow: Workflow, skippedStageIds: string[]): void {
  if (!workflowHasSkippableOptionalStages(workflow)) {
    consola.info("No optional stages in this workflow.");
    return;
  }
  if (!skippedStageIds.length) {
    consola.info("No optional stages left to skip.");
    return;
  }
  consola.success(`Skipped optional stages: ${skippedStageIds.join(", ")}`);
}

import { syncCmd } from "./sync-cmd.js";

const init = defineCommand({
  meta: {
    name: "init",
    description: "Initialize SDD + ONE AI agent. Example: sdd init --here --ai grok",
  },
  args: {
    path: {
      type: "positional",
      description: 'Project directory name, or "." for current dir (same as --here)',
      required: false,
    },
    here: {
      type: "boolean",
      description: "Use current directory (do not create a subfolder)",
      default: false,
    },
    root: {
      type: "string",
      description: "Place memory, changes, domains, and archive under this relative path",
    },
    force: {
      type: "boolean",
      description: "Re-init: merge config and refresh unchanged generated defaults",
      default: false,
    },
    ai: {
      type: "string",
      description:
        "Install only this AI agent: grok | copilot | claude | ollama | kilo. Does NOT create other hosts' folders.",
      alias: "a",
    },
    integration: {
      type: "string",
      description: "Alias for --ai (Speckit-style)",
    },
    "ignore-agent-tools": {
      type: "boolean",
      description: "Do not require agent CLI on PATH (e.g. claude)",
      default: false,
    },
    "no-agent": {
      type: "boolean",
      description:
        "Set up sdd without an AI host: no host files, no AGENTS.md, never prompts (add one later with sdd agents install)",
      default: false,
    },
  },
  async run({ args }) {
    try {
      await runSpeckitStyleInit({
        path: args.path,
        here: args.here,
        root: args.root,
        force: args.force,
        ai: args.ai,
        integration: args.integration,
        ignoreAgentTools: args["ignore-agent-tools"],
        noAgent: noAgentRequested(args),
      });
    } catch (err) {
      consola.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
  },
});

const newCmd = defineCommand({
  meta: {
    name: "new",
    description: "Start a change pack, refresh handoff, and launch the AI agent from init",
  },
  args: {
    title: { type: "positional", description: "Change title", required: false },
    workflow: { type: "string", description: "Workflow pack name (skip recommend)", alias: "w" },
    domain: { type: "string", description: "Optional domain id" },
    epic: { type: "string", description: "Epic key, for example issue-37" },
    story: { type: "string", description: "Story id, for example S-001" },
    depends: { type: "string", description: "Story id this waits on (repeatable)" },
    flag: {
      type: "string",
      description: "Set flag key=value (repeatable)",
      alias: "f",
    },
    yes: {
      type: "boolean",
      description: "Accept recommended workflow without prompt",
      alias: "y",
      default: false,
    },
    "skip-optional": {
      type: "boolean",
      description: "Skip all optional clarify/brainstorm stages after create",
      default: false,
    },
    reason: {
      type: "string",
      description: "Reason when using --skip-optional (default: optional stages not needed)",
      alias: "r",
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      let title = args.title?.trim();
      if (!title) {
        if (!interactive) {
          consola.error(
            'Title is required. Pass one: sdd new "Fix login timeout" (add -w <workflow> or -y to skip the workflow prompt).',
          );
          process.exit(1);
        }
        title = await consola.prompt("Change title:", { type: "text" });
        if (!title || typeof title !== "string") {
          consola.error("Title is required");
          process.exit(1);
        }
      }

      const flags: Record<string, boolean | string | number> = {};
      const flagArg = args.flag;
      const flagList = flagArg == null ? [] : Array.isArray(flagArg) ? flagArg : [flagArg];
      for (const raw of flagList) {
        const [k, ...rest] = String(raw).split("=");
        if (!k) continue;
        const v = rest.join("=");
        if (v === "true" || v === "") flags[k] = true;
        else if (v === "false") flags[k] = false;
        else if (v && !Number.isNaN(Number(v))) flags[k] = Number(v);
        else flags[k] = v || true;
      }

      const rec = await recommendWorkflow(root, title, config, {
        preferred: args.workflow,
      });

      let workflowName = rec.name;
      if (!args.workflow && !args.yes && !interactive) {
        consola.info(
          `Non-interactive: using recommended workflow '${rec.name}' (${rec.reason}). Pass -w <workflow> or -y to choose.`,
        );
      } else if (!args.workflow && !args.yes) {
        consola.log("");
        consola.log(
          `${pc.bold("Recommended:")} ${pc.green(rec.name)} ${pc.dim(`(${rec.reason})`)}`,
        );
        if (rec.alternatives.length) {
          consola.log(`${pc.dim("Alternatives:")} ${rec.alternatives.join(", ")}`);
        }
        const choice = await consola.prompt("Use this workflow?", {
          type: "confirm",
          initial: true,
        });
        if (choice === false) {
          const names = await listWorkflowNames(root);
          const picked = await consola.prompt("Pick workflow:", {
            type: "select",
            options: names,
          });
          if (typeof picked !== "string") {
            consola.error("Cancelled");
            process.exit(1);
          }
          workflowName = picked;
        }
      } else if (!args.workflow) {
        consola.info(`Using recommended workflow: ${rec.name} (${rec.reason})`);
      }

      const dependsArg = args.depends;
      const dependsList =
        dependsArg == null ? [] : Array.isArray(dependsArg) ? dependsArg : [dependsArg];
      const parsed = parseStoryDraft({
        epic: args.epic,
        story: args.story,
        depends: dependsList.map(String),
      });
      if (!parsed.ok) {
        process.stdout.write(`${parsed.stdout}\n`);
        process.exit(1);
      }
      if (parsed.draft.story && parsed.draft.epic) {
        const taken = await storyIdTaken(root, config, parsed.draft.epic, parsed.draft.story);
        if (taken) {
          process.stdout.write(`Story ${parsed.draft.story} already exists.\n`);
          process.exit(1);
        }
      }

      const skipOptionalAtCreate = args["skip-optional"];
      const reasonArg = typeof args.reason === "string" ? args.reason.trim() : "";
      if (reasonArg && !skipOptionalAtCreate) {
        consola.warn(
          pc.yellow(
            "Ignoring -r/--reason on sdd new; pass --skip-optional to skip optional stages at create.",
          ),
        );
      }

      let optionalSkipReason = "";
      if (skipOptionalAtCreate) {
        if (!config.per_change.allow_skip) {
          consola.error("Skipping stages is disabled in .sdd/config.yaml (per_change.allow_skip).");
          process.exit(1);
        }
        optionalSkipReason = reasonArg || "optional stages not needed";
        if (config.per_change.require_reason_on_skip && !optionalSkipReason) {
          consola.error('A reason is required: sdd new --skip-optional -r "…"');
          process.exit(1);
        }
      }

      let ctx = await createChange({
        projectRoot: root,
        config,
        title,
        workflowName,
        domain: args.domain,
        flags,
        epic: parsed.draft.epic,
        story: parsed.draft.story,
        depends: parsed.draft.depends,
      });

      consola.success(`Created change ${pc.cyan(ctx.id)}`);

      if (skipOptionalAtCreate) {
        const skipped = await skipOptionalStages(root, config, ctx.id, optionalSkipReason);
        ctx = skipped.ctx;
        reportOptionalSkipBatch(ctx.workflow, skipped.skippedStageIds);
      }
      consola.log(`Workflow: ${ctx.meta.workflow}`);
      consola.log(`Stage:    ${ctx.meta.stage}`);
      consola.log(`Path:     ${ctx.displayPath}`);
      consola.log("");
      consola.log(await formatChangeStatus(ctx));
      consola.log("");

      const stage = getStage(ctx.workflow, ctx.meta, ctx.meta.stage);
      const firstArt = stage?.artifacts.find((a) => a.required) ?? stage?.artifacts[0];
      if (firstArt) {
        consola.log(pc.bold("Next steps:"));
        consola.log(`  1. Open ${pc.cyan(`${ctx.displayPath}/${firstArt.path}`)}`);
        consola.log(
          `  2. Replace the template with real sentences for stage ${pc.cyan(ctx.meta.stage)}`,
        );
        consola.log(
          `  3. Run ${pc.cyan("sdd next")}  (or ${pc.cyan("sdd agent")} to draft with AI)`,
        );
        consola.log("");
        const example = newChangeArtifactExamples(firstArt.path);
        if (example) {
          consola.log(pc.dim(`${example.label}:`));
          for (const line of example.lines) {
            consola.log(pc.dim(`  ${line}`));
          }
          consola.log("");
        }
      }

      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `new change · stage ${ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const list = defineCommand({
  meta: {
    name: "list",
    description: "List change ids, titles, and status",
  },
  args: {
    status: {
      type: "string",
      description: "Filter: in_progress, completed, blocked, or abandoned",
    },
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const rows = await listChangeRecords(root, config, args.status);
      process.stdout.write(formatChangeList(rows));
    });
  },
});

const status = defineCommand({
  meta: {
    name: "status",
    description:
      "Show the active change, or the last completed change (does not launch the AI agent)",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    list: { type: "boolean", description: "List all open changes", default: false },
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      if (args.list) {
        const ids = await listChanges(root, config);
        if (!ids.length) {
          consola.info("No open changes.");
          return;
        }
        for (const id of ids) {
          try {
            const ctx = await buildContext(root, config, id);
            const story =
              ctx.meta.epic || ctx.meta.story
                ? ` ${[ctx.meta.epic, ctx.meta.story].filter(Boolean).join(" ")}`
                : "";
            consola.log(
              `${ctx.meta.status === "in_progress" ? pc.green("●") : "○"} ${id}  ${pc.dim(ctx.meta.workflow)}  ${ctx.meta.stage}${story}`,
            );
          } catch (err) {
            consola.log(
              `${pc.red("!")} ${id}  ${pc.dim(err instanceof Error ? err.message : String(err))}`,
            );
          }
        }
        return;
      }
      const resolved = await resolveStatusChange(root, config, args.change);
      if (resolved.note) consola.info(resolved.note);
      const id = resolved.id;
      const ctx = await buildContext(root, config, id);
      consola.log(await formatChangeStatus(ctx));
      const planning = await formatBackportPlanningLines(ctx);
      if (planning.length) consola.log(planning.join("\n"));
      const metrics = await readChangeMetrics(root, config, id);
      if (metrics.phases.length) {
        consola.log(pc.bold("Phase times (local):"));
        for (const phase of metrics.phases) {
          const started = new Date(phase.startedAt).toLocaleString();
          const ended = phase.endedAt ? new Date(phase.endedAt).toLocaleString() : "in progress";
          consola.log(`  ${phase.phase}: ${started} → ${ended}`);
        }
      }
      const verifiedHead = Object.entries(ctx.meta.verify_results ?? {})
        .filter(([, result]) => result.head_sha)
        .sort((left, right) => right[1].at.localeCompare(left[1].at))[0];
      if (verifiedHead?.[1].head_sha) {
        consola.log(`Verified HEAD (${verifiedHead[0]}): ${verifiedHead[1].head_sha}`);
      }
      const currentHead = await resolveVerifyHeadSha(root, id);
      if (currentHead) consola.log(`Current HEAD: ${currentHead}`);
      consola.log("");
    });
  },
});

const next = defineCommand({
  meta: {
    name: "next",
    description: "Advance stage, then launch the AI agent for the new stage",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    force: { type: "boolean", description: "Skip gate/artifact checks", default: false },
    "allow-unchecked": {
      type: "boolean",
      description: "Continue even when tasks are unchecked",
      default: false,
    },
    strict: {
      type: "boolean",
      description: "Stop when tasks are unchecked, even if task checks are set to warn",
      default: false,
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      await enforceTaskProgress({
        root,
        config,
        changeId: id,
        action: "next",
        allowUnchecked: args["allow-unchecked"] === true,
        strict: args.strict === true,
      });
      const result = await advanceStage(root, config, id, { force: args.force });
      for (const w of result.warnings) consola.warn(w);
      if (result.to) {
        consola.success(`${result.from} → ${result.to}`);
        if (result.artifactsCreated.length) {
          consola.info(`Artifacts: ${result.artifactsCreated.join(", ")}`);
        }
      } else {
        consola.info("Already on the last stage (or no next stage).");
      }
      consola.log("");
      consola.log(await formatChangeStatus(result.ctx));
      consola.log("");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx: result.ctx,
        noAgent: noAgentRequested(args),
        event: result.to
          ? `advanced ${result.from} → ${result.to}`
          : `on last stage ${result.ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const skip = defineCommand({
  meta: {
    name: "skip",
    description: "Skip a stage (or all optional stages), then launch the AI agent",
  },
  args: {
    stage: {
      type: "positional",
      description: "Stage id to skip (omit with --optional)",
      required: false,
    },
    reason: {
      type: "string",
      description: "Why this stage is skipped",
      alias: "r",
    },
    optional: {
      type: "boolean",
      description: "Skip all remaining optional clarify/brainstorm stages",
      default: false,
    },
    change: { type: "string", description: "Change id", alias: "c" },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      const stageArg = typeof args.stage === "string" ? args.stage.trim() : "";

      if (args.optional) {
        if (stageArg) {
          consola.error("Pass either a stage id or --optional, not both.");
          process.exit(1);
        }
        if (config.per_change.require_reason_on_skip && !reason) {
          consola.error('A reason is required: sdd skip --optional -r "…"');
          process.exit(1);
        }
        const result = await skipOptionalStages(root, config, id, reason);
        reportOptionalSkipBatch(result.ctx.workflow, result.skippedStageIds);
        consola.log(await formatChangeStatus(result.ctx));
        consola.log("");
        const launch = await launchConfiguredAgent({
          projectRoot: root,
          config,
          ctx: result.ctx,
          noAgent: noAgentRequested(args),
          event:
            result.skippedStageIds.length > 0
              ? `skipped optional (${result.skippedStageIds.join(", ")}) · now ${result.ctx.meta.stage}`
              : `skip optional (none) · now ${result.ctx.meta.stage}`,
        });
        await reportAgentLaunch(launch);
        return;
      }

      if (!stageArg) {
        consola.error('Stage id is required, or use sdd skip --optional -r "…"');
        process.exit(1);
      }
      if (config.per_change.require_reason_on_skip && !reason) {
        consola.error(`A reason is required: sdd skip ${stageArg} -r "…"`);
        process.exit(1);
      }
      const ctx = await skipStage(root, config, id, stageArg, reason);
      consola.success(`Skipped stage ${stageArg}`);
      consola.log(await formatChangeStatus(ctx));
      consola.log("");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `skipped ${stageArg} · now ${ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const use = defineCommand({
  meta: {
    name: "use",
    description: "Switch workflow for this change, then launch the AI agent",
  },
  args: {
    workflow: { type: "positional", description: "Workflow name", required: true },
    reason: { type: "string", description: "Why switching", alias: "r" },
    change: { type: "string", description: "Change id", alias: "c" },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      const ctx = await switchWorkflow(root, config, id, args.workflow, args.reason);
      consola.success(`Workflow set to ${args.workflow}`);
      consola.log(await formatChangeStatus(ctx));
      consola.log("");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `workflow → ${args.workflow} · stage ${ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const gate = defineCommand({
  meta: {
    name: "gate",
    description:
      'Approve, waive, or fail a stage gate, or record a verdict pinned to a commit SHA. Example: sdd gate approve -s intent -n "scope is clear"',
  },
  args: {
    action: {
      type: "positional",
      description: "approve | waive | fail | status | record",
      required: true,
    },
    target: {
      type: "positional",
      description: "Change id for status, or gate name for record",
      required: false,
    },
    stage: { type: "string", description: "Stage id (default: current)", alias: "s" },
    note: { type: "string", description: "Note", alias: "n" },
    change: { type: "string", description: "Change id", alias: "c" },
    gate: { type: "string", description: "Gate name for record, such as review, qa, or domain" },
    verdict: { type: "string", description: "pass, fail, or pass-with-notes" },
    reviewer: { type: "string", description: "Person who gave the verdict" },
    sha: { type: "string", description: "Commit SHA the verdict was given against" },
    evidence: {
      type: "string",
      description: "Evidence link (repeatable). Repo path or http(s) URL",
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const action = args.action;
      if (action === "status") {
        const id = await resolveChangeId(root, config, args.change || args.target);
        const report = await gateVerdictStatus(root, config, id);
        process.stdout.write(`${formatGateStatus(report)}\n`);
        if (!report.ready) process.exitCode = 1;
        return;
      }
      if (action === "record") {
        const id = await resolveChangeId(root, config, args.change);
        const gateName = (args.gate || args.target || "").trim();
        const saved = await recordGateVerdict(root, config, id, {
          gate: gateName,
          reviewer: args.reviewer ?? "",
          verdict: args.verdict ?? "",
          sha: args.sha,
          evidence: asStringList(args.evidence),
        });
        process.stdout.write(`Recorded ${saved.verdict} on ${saved.gate} at ${saved.sha}.\n`);
        return;
      }
      if (action !== "approve" && action !== "waive" && action !== "fail") {
        throw new Error("action must be approve | waive | fail | status | record");
      }
      const statusMap = {
        approve: "approved",
        waive: "waived",
        fail: "failed",
      } as const;
      const past = { approve: "approved", waive: "waived", fail: "failed" } as const;
      const id = await resolveChangeId(root, config, args.change);
      const ctx = await approveGate(root, config, id, args.stage, args.note, statusMap[action]);
      const stageId = args.stage ?? ctx.meta.stage;
      const stage = getStage(ctx.workflow, ctx.meta, stageId);
      if (action === "approve" && isHumanHardGate(stage, config)) {
        consola.warn(
          `Recorded, but this stage needs a human sign-off. Run \`${HUMAN_SIGNOFF_COMMAND}\`.`,
        );
      } else {
        consola.success(`Gate ${past[action]} on ${stageId}`);
      }
      consola.log(await formatChangeStatus(ctx));
      const unconfirmed = await unconfirmedClarifyLine(ctx.path);
      if (unconfirmed) consola.warn(unconfirmed);
      consola.log("");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `gate ${action} on ${args.stage ?? ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const merge = defineCommand({
  meta: {
    name: "merge",
    description:
      "Merge the change pull request when every required gate is a fresh pass on this head",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    check: {
      type: "boolean",
      description: "Only check required gates against the current head. Do not merge.",
      default: false,
    },
    method: {
      type: "string",
      description: "Merge method passed to gh: merge, squash or rebase",
      default: "merge",
    },
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const method = String(args.method ?? "merge");
      if (!isMergeMethod(method)) {
        throw new Error(`--method must be one of ${MERGE_METHODS.join(", ")}`);
      }
      const id = await resolveChangeId(root, config, args.change);
      const result = await mergeChange({
        projectRoot: root,
        config,
        changeId: id,
        checkOnly: args.check === true,
        method,
      });
      process.stdout.write(`${result.message}\n`);
      if (!result.ok) process.exitCode = 1;
    });
  },
});

const verify = defineCommand({
  meta: {
    name: "verify",
    description: "Run local verify, then launch the AI agent with results context",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    "no-run": {
      type: "boolean",
      description: "Only write checklist/results stubs, do not run commands",
      default: false,
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      const result = await runLocalVerify(root, config, id, {
        runCommands: !noRunRequested(args),
      });
      consola.info(`Local verify for stage: ${result.stageId}`);
      for (const r of result.results) {
        const ok = r.exitCode === 0;
        consola.log(
          `  ${ok ? pc.green("✓") : pc.red("✗")} ${r.name} ${pc.dim(`(exit ${r.exitCode})`)}`,
        );
      }
      if (result.checklist.length) {
        consola.log(pc.dim("Checklist:"));
        for (const item of result.checklist) consola.log(`  - [ ] ${item}`);
      }
      if (result.evidencePath) {
        consola.info(`Evidence: ${displayRepoPath(root, result.evidencePath)}`);
      } else if (result.resultsPath) {
        consola.info(`Results: ${displayRepoPath(root, result.resultsPath)}`);
      }
      if (result.status === "pass") {
        consola.success("Verify PASS — every command ran and exited 0.");
      } else if (result.status === "fail") {
        consola.error(`Verify FAIL — ${result.reason}.`);
        consola.log(
          pc.dim(
            "Fix the failing commands and re-run sdd verify, or sdd gate approve/waive to override.",
          ),
        );
        process.exitCode = 1;
      } else {
        consola.warn(`Verify NOT RUN — ${result.reason}. Nothing was verified.`);
        consola.log(
          pc.dim(
            "Add verify.commands to this stage in .sdd/workflows/<workflow>.yaml, or complete the checklist by hand.",
          ),
        );
        consola.log(pc.dim('Example: - {name: test, run: "npm test", required: true}'));
        process.exitCode = 1;
      }
      consola.log("");
      const ctx = await buildContext(root, config, id);
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `local verify ${result.ok ? "passed" : "failed"} · stage ${result.stageId}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const complete = defineCommand({
  meta: {
    name: "complete",
    description: "Complete the change, then notify/launch the AI agent",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    "allow-unchecked": {
      type: "boolean",
      description: "Complete even when tasks or the verify checklist are unticked",
      default: false,
    },
    strict: {
      type: "boolean",
      description: "Stop when tasks or the verify checklist are unticked",
      default: false,
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      await enforceTaskProgress({
        root,
        config,
        changeId: id,
        action: "complete",
        allowUnchecked: args["allow-unchecked"] === true,
        strict: args.strict === true,
      });
      // Handoff while change still under changes/
      const before = await buildContext(root, config, id);
      await writeAgentHandoff(root, config, id);
      const { archivedTo, ctx, promoted } = await completeChange(root, config, id);
      consola.success(`Completed ${ctx.id}`);
      if (archivedTo) consola.info(`Archived to ${displayRepoPath(root, archivedTo)}`);
      if (promoted?.length) {
        consola.success(`Promoted greenfield → memory: ${promoted.join(", ")}`);
        consola.log(
          pc.dim("Next: sdd backlog list · sdd backlog start F-001  (implement backlog items)"),
        );
      }
      if (ctx.workflow.on_complete?.domain_sync === "recommend") {
        consola.log(
          pc.dim(
            "Tip: consider folding stable design notes into domains/ if this domain is anchored.",
          ),
        );
      }
      consola.log("");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx: before,
        changeId: before.id,
        noAgent: noAgentRequested(args),
        event: `change completed${archivedTo ? " and archived" : ""}${promoted?.length ? " · greenfield promoted" : ""}`,
        reuseHandoff: true,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const greenfield = defineCommand({
  meta: {
    name: "greenfield",
    description:
      "Bootstrap a new product from a one-line idea (vision → requirements → features → architecture)",
  },
  args: {
    idea: {
      type: "positional",
      description: 'One-line product idea, e.g. "Team expense tracker for remote startups"',
      required: false,
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      let idea = args.idea?.trim();
      if (!idea) {
        idea = await consola.prompt("One-line product idea:", { type: "text" });
        if (!idea || typeof idea !== "string") {
          consola.error("Idea is required");
          process.exit(1);
        }
      }

      const { ctx, visionPath } = await startGreenfield({
        projectRoot: root,
        config,
        idea,
      });

      consola.success(`Started greenfield ${pc.cyan(ctx.id)}`);
      consola.log(`Workflow: ${ctx.meta.workflow}`);
      consola.log(`Stage:    ${ctx.meta.stage}`);
      consola.log(`Path:     ${ctx.displayPath}`);
      consola.log("");
      consola.log(await formatChangeStatus(ctx));
      consola.log("");
      consola.log(pc.bold("Next steps:"));
      consola.log(
        `  1. Expand ${pc.cyan(displayRepoPath(root, visionPath))} (who, problem, MVP success)`,
      );
      consola.log(`  2. ${pc.cyan("sdd next")} through requirements → features → architecture`);
      consola.log(
        `  3. ${pc.cyan("sdd complete")} promotes vision/requirements/features/architecture → memory/`,
      );
      consola.log(`  4. ${pc.cyan("sdd backlog start F-001")} implements each backlog item`);
      consola.log("");

      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `greenfield start · stage ${ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

/**
 * Product backlog (memory/features.md after greenfield).
 * Prefer `sdd backlog …`. `sdd feature …` remains as a compatibility alias.
 */
const backlogList = defineCommand({
  meta: {
    name: "list",
    description: "List product backlog (memory/features.md or greenfield pack)",
  },
  async run() {
    await withProject(async ({ root, config }) => {
      const { path, features } = await listBacklogFeatures(root, config);
      consola.log(pc.bold("Product backlog") + pc.dim(`  ${displayRepoPath(root, path)}`));
      consola.log("");
      for (const f of features) {
        const st =
          f.status === "done" || f.status === "completed"
            ? pc.green(f.status)
            : f.status === "in_progress"
              ? pc.yellow(f.status)
              : pc.dim(f.status);
        consola.log(
          `${pc.cyan(f.id)}  ${f.name}  ${st}  ${pc.dim(f.priority)}  ${pc.dim(f.workflow)}`,
        );
        if (f.summary) consola.log(pc.dim(`       ${f.summary}`));
      }
      consola.log("");
      consola.log(pc.dim("Start one: sdd backlog start F-001"));
      consola.log(pc.dim('Everyday ad-hoc work uses sdd new "…" (not backlog).'));
    });
  },
});

const backlogStart = defineCommand({
  meta: {
    name: "start",
    description: "Start a change pack from backlog id (e.g. F-001)",
  },
  args: {
    id: {
      type: "positional",
      description: "Backlog id, e.g. F-001",
      required: true,
    },
    workflow: {
      type: "string",
      description: "Override workflow (default: from backlog row or feature pack)",
      alias: "w",
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const { ctx, feature } = await startFeatureFromBacklog({
        projectRoot: root,
        config,
        featureId: args.id,
        workflowName: args.workflow,
      });

      consola.success(`Started ${pc.cyan(feature.id)} → change ${pc.cyan(ctx.id)}`);
      consola.log(`Title:    ${ctx.meta.title}`);
      consola.log(`Workflow: ${ctx.meta.workflow}`);
      consola.log(`Stage:    ${ctx.meta.stage}`);
      consola.log(`Path:     ${ctx.displayPath}`);
      consola.log("");
      consola.log(await formatChangeStatus(ctx));
      consola.log("");
      consola.log(
        pc.dim("Backlog status set to in_progress. When done: sdd verify → sdd complete"),
      );
      consola.log("");

      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `backlog ${feature.id} start · stage ${ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const backlogSubCommands = {
  list: backlogList,
  start: backlogStart,
};

const backlog = defineCommand({
  meta: {
    name: "backlog",
    description:
      "Product backlog after greenfield (list / start F-001…). Prefer this over sdd feature.",
  },
  subCommands: backlogSubCommands,
});

/** @deprecated Prefer `sdd backlog`. Same behavior; kept for scripts. */
const feature = defineCommand({
  meta: {
    name: "feature",
    description:
      "Alias for sdd backlog (list / start). Prefer: sdd backlog list · sdd backlog start F-001",
  },
  subCommands: backlogSubCommands,
});

const workflows = defineCommand({
  meta: {
    name: "workflows",
    description:
      "List workflow packs by id and description (no agent launch). Hotfix is a tiny fix, patch is a small bug, and feature is a normal change.",
  },
  args: {
    tokens: {
      type: "boolean",
      description:
        "Print cl100k token counts for each workflow file, its artifact templates, and the active change",
      default: false,
    },
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const names = await listWorkflowNames(root);
      for (const name of names) {
        const wf = await loadWorkflow(root, name);
        consola.log(
          `${pc.cyan(name)}  ${pc.dim(wf.description ?? "")}  ${pc.dim(`(${wf.stages.length} stages)`)}`,
        );
      }
      consola.log(
        "Choose hotfix for a tiny fix, patch for a small bug, or feature for a normal change.",
      );
      const missing = await missingBundledWorkflows(root);
      if (missing.length > 0) {
        const copy = "Run `sdd init --here --force` to copy new defaults.";
        consola.log(`${pc.yellow("Not copied yet:")} ${missing.join(", ")}. ${copy}`);
      }
      if (args.tokens) {
        console.log("");
        console.log(await formatTokenInventory(root, config));
      }
    });
  },
});

const agent = defineCommand({
  meta: {
    name: "agent",
    description: "Refresh handoff and launch the configured AI agent (or --print only)",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    print: {
      type: "boolean",
      description: "Only write/print handoff — do not launch agent",
      default: false,
    },
    budget: {
      type: "string",
      description: "Token budget for the retrieved-context section",
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const budget = parsePositiveInt(args.budget);
      if (budget === null) {
        process.stderr.write("Budget must be a positive integer.\n");
        process.exit(1);
      }
      const id = await resolveChangeId(root, config, args.change);
      const ctx = await buildContext(root, config, id);
      if (args.print || noAgentRequested(args)) {
        await refreshActiveAgentContext(root);
        const path = await writeAgentHandoff(root, config, id, budget);
        const body = await import("node:fs/promises").then((fs) => fs.readFile(path, "utf8"));
        process.stdout.write(body);
        if (!body.endsWith("\n")) process.stdout.write("\n");
        consola.info(pc.dim(`Written to ${displayRepoPath(root, path)}`));
        return;
      }
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        budget,
        event: `explicit sdd agent · stage ${ctx.meta.stage}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

const agentsInstall = defineCommand({
  meta: {
    name: "install",
    description:
      "Install or switch AI agent files for ONE host. Example: sdd agents install --ai grok --force",
  },
  args: {
    target: {
      type: "string",
      description: "Alias of --ai: grok | copilot | claude | ollama | kilo",
      alias: "t",
    },
    ai: {
      type: "string",
      description: "AI agent to install: grok | copilot | claude | ollama | kilo (only this host)",
      alias: "a",
    },
    integration: {
      type: "string",
      description: "Alias for --ai",
    },
    force: {
      type: "boolean",
      description: "Overwrite stubs for the selected agent",
      default: false,
    },
  },
  async run({ args }) {
    await withInitialized(async (root) => {
      const selected = await selectIntegration({
        ai: args.ai ?? args.target,
        integration: args.integration,
      });
      const result = await installAgentIntegration({
        projectRoot: root,
        target: selected,
        force: args.force,
      });
      consola.success(`Installed AI integration: ${result.target}`);
      for (const f of result.created) consola.log(`  + ${f}`);
      for (const f of result.skipped) consola.log(pc.dim(`  = ${f} (exists, use --force)`));
      for (const f of result.removed) consola.log(pc.dim(`  - ${f} (other host, sdd-generated)`));
      for (const k of result.kept) consola.log(pc.yellow(`  = ${describeKept(k)}`));
    });
  },
});

const agentsRefresh = defineCommand({
  meta: {
    name: "refresh",
    description: "Refresh active-context + handoff and launch the AI agent",
  },
  args: {
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const path = await refreshActiveAgentContext(root, { rewriteGenerated: true });
      consola.success(path ? `Updated ${path}` : "SDD not ready");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        noAgent: noAgentRequested(args),
        event: "agents refresh",
      });
      await reportAgentLaunch(launch);
    });
  },
});

const agents = defineCommand({
  meta: {
    name: "agents",
    description: "Manage AI coding-agent integrations (copilot | claude | grok | ollama | kilo)",
  },
  subCommands: {
    install: agentsInstall,
    refresh: agentsRefresh,
  },
});

const useChange = defineCommand({
  meta: {
    name: "checkout",
    description: "Set the active change, then launch the AI agent",
  },
  args: {
    change: { type: "positional", description: "Change id", required: true },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const ctx = await buildContext(root, config, args.change);
      await setActiveChange(root, config, args.change);
      consola.success(`Active change: ${args.change}`);
      consola.log("");
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `checkout ${args.change}`,
      });
      await reportAgentLaunch(launch);
    });
  },
});

/** Normalize citty string | string[] flags. */
const contextCmd = defineCommand({
  meta: {
    name: "context",
    description:
      "Structure-aware (AST) code context for agents — symbols/slices, not full-repo dump",
  },
  args: {
    path: {
      type: "string",
      description: "Seed path (file or directory; repeatable)",
      alias: "p",
    },
    symbol: {
      type: "string",
      description: "Priority symbol name (repeatable)",
      alias: "s",
    },
    query: {
      type: "string",
      description: "Free-text focus for keyword ranking",
      alias: "q",
    },
    change: {
      type: "string",
      description: "Change id (default: active)",
      alias: "c",
    },
    out: {
      type: "string",
      description: "Write regenerable markdown path, or 'change' for changes/<id>/code-context.md",
      alias: "o",
    },
    stdout: {
      type: "boolean",
      description: "Print full markdown to stdout",
      default: false,
    },
    neighbors: {
      type: "boolean",
      description: "Include structural import neighbors within caps",
      default: false,
    },
    json: {
      type: "boolean",
      description: "Print machine-readable JSON summary to stdout",
      default: false,
    },
    "max-files": {
      type: "string",
      description: "Cap: max files to parse (default 40)",
    },
    "max-slices": {
      type: "string",
      description: "Cap: max code slices (default 20)",
    },
    "max-lines-per-slice": {
      type: "string",
      description: "Cap: max lines per slice (default 80)",
    },
    "max-tokens": {
      type: "string",
      description: "Cap: token budget (alias of --budget)",
    },
    budget: {
      type: "string",
      description: "Token budget for packed slices. Wins over --max-tokens.",
    },
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      try {
        let changeId: string | null = null;
        if (args.change) {
          try {
            changeId = await resolveChangeId(root, config, args.change);
          } catch (err) {
            consola.error(err instanceof Error ? err.message : err);
            process.exit(1);
          }
        } else {
          changeId = await getActiveChangeId(root, config);
        }

        const paths = asStringList(args.path);
        const symbols = asStringList(args.symbol);

        let writeArtifactTo: string | null = null;
        if (args.out) {
          if (args.out === "change") {
            if (!changeId) {
              consola.error(
                "No active change for --out change. Pass --change <id> or --out <path>.",
              );
              process.exit(1);
            }
            writeArtifactTo = join(changePath(root, config, changeId), "code-context.md");
          } else {
            writeArtifactTo = args.out.startsWith("/") ? args.out : join(root, args.out);
          }
        }

        const num = (v: unknown): number | undefined => {
          if (v == null || v === "") return undefined;
          const n = Number(v);
          return Number.isFinite(n) && n > 0 ? n : undefined;
        };
        const budgetArg =
          args.budget != null && args.budget !== "" ? args.budget : args["max-tokens"];
        const budget = parsePositiveInt(budgetArg);
        if (budget === null) {
          process.stderr.write("Budget must be a positive integer.\n");
          process.exit(1);
        }

        const result = await generateCodeContext({
          projectRoot: root,
          changeId,
          paths: paths.length ? paths : undefined,
          symbols: symbols.length ? symbols : undefined,
          query: args.query || undefined,
          includeNeighbors: Boolean(args.neighbors),
          writeArtifactTo,
          caps: {
            maxFiles: num(args["max-files"]),
            maxSlices: num(args["max-slices"]),
            maxLinesPerSlice: num(args["max-lines-per-slice"]),
            maxTokensApprox: budget,
          },
        });

        const wantStdout = args.stdout || (!args.out && !args.json) || (args.out && args.stdout);

        if (args.json) {
          process.stdout.write(
            formatJsonSummary(result.summary, result.gaps, result.slices, result.ok) + "\n",
          );
        } else if (wantStdout) {
          process.stdout.write(
            result.markdown.endsWith("\n") ? result.markdown : `${result.markdown}\n`,
          );
        } else if (result.artifactPath) {
          consola.success(
            `Wrote code context → ${pc.cyan(displayRepoPath(root, result.artifactPath))}`,
          );
          consola.log(
            pc.dim(
              `Files: ${result.summary.filesAnalyzed} · Symbols: ${result.summary.symbolsExtracted} · Slices: ${result.summary.slicesEmitted}${result.summary.truncated ? " · truncated" : ""}`,
            ),
          );
          if (result.gaps.length) {
            consola.log(pc.dim(`Gaps: ${result.gaps.map((g) => g.code).join(", ")}`));
          }
        } else {
          process.stdout.write(
            result.markdown.endsWith("\n") ? result.markdown : `${result.markdown}\n`,
          );
        }

        if (!result.ok) {
          process.exit(1);
        }
      } catch (err) {
        consola.error(err instanceof Error ? err.message : err);
        process.exit(1);
      }
    });
  },
});

const refine = defineCommand({
  meta: {
    name: "refine",
    description:
      "Stage-scoped refine agent: improve focus-stage artifacts, impact prior pack files (never edit constitution)",
  },
  args: {
    stage: {
      type: "positional",
      description: "Stage id to refine (default: current stage)",
      required: false,
    },
    change: { type: "string", description: "Change id", alias: "c" },
    analyze: {
      type: "boolean",
      description: "Analyze only — write quality-report.md, do not edit pack artifacts",
      default: false,
    },
    "focus-only": {
      type: "boolean",
      description: "Edit only focus-stage files (still read prior + constitution)",
      default: false,
    },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      const plan = await buildRefinePlan({
        projectRoot: root,
        config,
        changeId: id,
        stageId: args.stage,
        focusOnly: Boolean(args["focus-only"]),
        mode: args.analyze ? "analyze" : "refine",
      });
      const briefPath = await writeRefineBrief(plan, root);
      await refreshActiveAgentContext(root);
      await writeAgentHandoff(root, config, id);

      consola.success(
        `Refine brief → ${pc.cyan(displayRepoPath(root, briefPath))} (stage ${pc.bold(plan.focusStageId)}, mode ${plan.mode})`,
      );
      consola.log(
        pc.dim(`Focus artifacts: ${plan.focusArtifacts.map((a) => a.path).join(", ") || "(none)"}`),
      );
      consola.log(
        pc.dim(
          `Prior trail: ${plan.priorArtifacts.length} file(s) · constitution ${plan.constitutionExists ? "RO" : "missing"}`,
        ),
      );
      if (plan.mode === "analyze") {
        consola.info(`Report target: ${displayRepoPath(root, plan.reportPath)}`);
      }
      consola.log("");

      const ctx = await buildContext(root, config, id);
      const launch = await launchConfiguredAgent({
        projectRoot: root,
        config,
        ctx,
        noAgent: noAgentRequested(args),
        event: `${plan.mode} stage ${plan.focusStageId}`,
        kickoffInstructions: [
          `Read first: ${displayRepoPath(root, briefPath)}`,
          `Also: .sdd/protocol.md, .sdd/active-context.md`,
          plan.constitutionExists
            ? `Constitution READ-ONLY: ${displayRepoPath(root, plan.constitutionPath)}`
            : `No constitution.md (optional).`,
          plan.mode === "analyze"
            ? `Mode ANALYZE: write findings to ${displayRepoPath(root, plan.reportPath)} only — do not edit pack artifacts.`
            : `Mode REFINE: improve focus-stage artifacts; impact-scan prior pack files (fix mechanical inconsistencies; highlight judgment). Never edit constitution. Do not run sdd next.`,
          plan.focusOnly
            ? `focusOnly=true: edit only focus-stage files.`
            : `Prior pack files may be fixed for clear contradictions/term drift; scope changes → highlight for human.`,
        ].join(" "),
      });
      await reportAgentLaunch(launch);
    });
  },
});

const doctor = defineCommand({
  meta: {
    name: "doctor",
    description: "Check local setup (Node, native modules, init, AI host, active change)",
  },
  args: {
    strict: {
      type: "boolean",
      description: "Exit non-zero when the installed build does not match .sdd/sdd-pin.yaml",
      default: false,
    },
  },
  async run({ args }) {
    const root = projectRoot();
    let ok = true;
    const line = (label: string, fine: boolean, detail: string) => {
      const mark = fine ? pc.green("✓") : pc.red("✗");
      if (!fine) ok = false;
      consola.log(`  ${mark} ${pc.bold(label)}  ${pc.dim(detail)}`);
    };

    consola.log(pc.bold("sdd doctor") + pc.dim(` · ${root}`));
    consola.log("");

    const nodeLevel = nodeSupportLevel(process.versions.node);
    if (nodeLevel === "fail") ok = false;
    let nodeMark = pc.red("✗");
    if (nodeLevel === "pass") nodeMark = pc.green("✓");
    if (nodeLevel === "warn") nodeMark = pc.yellow("!");
    consola.log(
      `  ${nodeMark} ${pc.bold("Node.js")}  ${pc.dim(nodeDoctorDetail(process.versions.node))}`,
    );

    const native = nativeDoctorLines(inspectNativeDependencies());
    for (const check of native.checks) {
      line(check.label, check.ok, check.detail);
    }
    if (native.fix && native.config) {
      consola.log(`    ${pc.dim("Fix:")} ${pc.cyan(native.fix)}`);
      consola.log(
        `    ${pc.dim("Or persist the allow list, then install again:")} ${pc.cyan(native.config)}`,
      );
    }
    if (native.cpuFix) {
      consola.log(`    ${pc.dim("Linux CPU build:")} ${pc.cyan(native.cpuFix)}`);
    }

    const initialized = await isInitialized(root);
    line("SDD init", initialized, initialized ? ".sdd/config.yaml found" : "run: sdd setup");

    if (initialized) {
      const config = await loadConfig(root);
      const installed = await loadInstalledAgent(root);
      if (installed) {
        line("AI host", true, `${installed.target} (${installed.integration.label})`);
      } else {
        // No host is a valid setup (sdd init --no-agent): info, not a failure
        consola.log(
          `  ${pc.cyan("i")} ${pc.bold("AI host")}  ${pc.dim("none (no-agent setup; optional: sdd agents install --ai copilot)")}`,
        );
      }
      const active = await getActiveChangeId(root, config);
      if (active) {
        line("Active change", true, active);
        const ctx = await buildContext(root, config, active);
        line("Current stage", true, ctx.meta.stage);
        const stage = getStage(ctx.workflow, ctx.meta, ctx.meta.stage);
        const first = stage?.artifacts.find((a) => a.required) ?? stage?.artifacts[0];
        if (first) {
          line("Open next", true, `${ctx.displayPath}/${first.path}`);
        }
      } else {
        line("Active change", true, 'none — run: sdd new "My first change"');
      }

      const generated = await collectTemplateStatus(root);
      const outdated = countOutdated(generated.summary);
      if (outdated > 0) {
        const noun = outdated === 1 ? "file is" : "files are";
        consola.log(
          `  ${pc.yellow("!")} ${pc.bold("Generated files")}  ${pc.dim(`${outdated} stock-but-outdated ${noun} behind this SDD — run: sdd templates status`)}`,
        );
      } else {
        consola.log(
          `  ${pc.green("✓")} ${pc.bold("Generated files")}  ${pc.dim("none outdated — sdd templates status for detail")}`,
        );
      }
    }

    const pin = await readSddPin(root);
    if (pin.state === "ok" && pin.version === SDD_VERSION) {
      line("SDD pin", true, `${pin.version} matches .sdd/sdd-pin.yaml`);
    } else if (pin.state === "ok") {
      const detail = `installed ${SDD_VERSION}, pin ${pin.version} in .sdd/sdd-pin.yaml`;
      if (args.strict === true) line("SDD pin", false, detail);
      else consola.log(`  ${pc.yellow("!")} ${pc.bold("SDD pin")}  ${pc.dim(detail)}`);
      consola.log(
        `    ${pc.dim("Fix:")} ${pc.cyan(pinInstallCommand(pin.version, pin.packageName))}`,
      );
    } else if (pin.state === "invalid") {
      const detail = `.sdd/sdd-pin.yaml could not be read (${pin.message})`;
      if (args.strict === true) line("SDD pin", false, detail);
      else consola.log(`  ${pc.yellow("!")} ${pc.bold("SDD pin")}  ${pc.dim(detail)}`);
    }

    consola.log("");
    if (ok) {
      consola.success('Looks good. Try: sdd status  or  sdd new "…"');
    } else {
      consola.warn("Fix the ✗ items above, then re-run sdd doctor.");
      process.exitCode = 1;
    }
  },
});

const help = defineCommand({
  meta: { name: "help", description: "Show a friendly overview of common commands" },
  async run() {
    const root = projectRoot();
    consola.log(pc.bold("sdd") + " — keep short plans next to your code (with your AI)");
    consola.log(
      pc.dim(`  Needs: ${nodeRequirementPhrase()} · about 10 minutes for your first loop`),
    );
    consola.log("");
    consola.log(pc.bold("First time (learn without the AI popping up):"));
    consola.log(`  ${pc.cyan("sdd setup")}   # walk the pieces; Enter writes the three duties`);
    consola.log(`  ${pc.cyan('sdd go "I want to build this"')}`);
    consola.log(
      `  ${pc.cyan("sdd init --here --ai copilot")}   # or grok | claude | ollama | kilo`,
    );
    consola.log(`  ${pc.cyan("sdd doctor")}`);
    consola.log(`  ${pc.cyan('sdd new "Fix empty list crash" -w hotfix -y --no-agent')}`);
    consola.log(`  # open the intent.md path it prints → write a few real sentences`);
    consola.log(`  ${pc.cyan("sdd next --no-agent")}`);
    consola.log(`  ${pc.cyan("sdd complete --no-agent")}`);
    consola.log("");
    consola.log(pc.bold("Everyday:"));
    consola.log(`  ${pc.cyan("sdd status")}            where am I?`);
    consola.log(`  ${pc.cyan("sdd list")}              change ids, titles, and status`);
    consola.log(`  ${pc.cyan("sdd next")}              next step (often opens your AI)`);
    consola.log(`  ${pc.cyan("sdd verify")}            check the work`);
    consola.log(`  ${pc.cyan("sdd complete")}          mark done`);
    consola.log("");
    consola.log(pc.bold("New product:"));
    consola.log(`  ${pc.cyan('sdd greenfield "One-line product idea"')}`);
    consola.log(`  ${pc.cyan("sdd backlog list")} · ${pc.cyan("sdd backlog start F-001")}`);
    consola.log(pc.dim("  (sdd new starts free-form work; backlog start uses F-001 from memory/)"));
    consola.log("");
    consola.log(pc.bold("Tips:"));
    consola.log(`  ${pc.cyan("--no-agent")}            learn the process first, AI later`);
    consola.log(
      `  ${pc.cyan("sdd mcp sources add …")}  attach design-system / AST / org MCP for sdd to call`,
    );
    consola.log(
      `  ${pc.cyan("sdd mcp fetch")}            pull matching MCP context for current stage`,
    );
    consola.log(
      pc.dim(
        "  If next fails: open the file in the error and write real sentences (not empty template).",
      ),
    );
    consola.log("");
    consola.log(
      pc.dim("Docs: https://harsha09.github.io/spec-driven-development/tutorials/first-change/"),
    );
    consola.log(
      pc.dim(
        "npm:  https://www.npmjs.com/package/@structured-vibe-coding/cli  ·  sdd <cmd> --help",
      ),
    );
    if (await isInitialized(root)) {
      const config = await loadConfig(root);
      const active = await getActiveChangeId(root, config);
      if (active) consola.log(pc.dim(`Active change: ${active}`));
    } else {
      consola.log(pc.dim("Not set up here yet. Run: sdd setup"));
    }
  },
});

function guideText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function writeGuide(result: { exitCode: number; stdout: string }): void {
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
  }
}

async function guideWorkflow(
  root: string,
  given: string | undefined,
  interactive: boolean,
): Promise<string> {
  if (given) return given;
  if (!interactive) return "feature";
  const names = (await isInitialized(root))
    ? await listWorkflowNames(root)
    : await listBundledWorkflowNames();
  const picked = await consola.prompt("Which workflow should the roles follow?", {
    type: "select",
    options: names,
    initial: names.includes("feature") ? "feature" : names[0],
  });
  return typeof picked === "string" && picked.trim() ? picked.trim() : "feature";
}

async function guideAgents(
  args: Record<string, unknown>,
  root: string,
  interactive: boolean,
): Promise<false | Awaited<ReturnType<typeof selectIntegration>>> {
  if (noAgentRequested(args)) return false;
  const named = guideText(args.ai) ?? guideText(args.integration);
  if (!named && (!interactive || (await isInitialized(root)))) return false;
  return selectIntegration({ ai: guideText(args.ai), integration: guideText(args.integration) });
}

const SETUP_MENU = ["all", "folder", "workflow", "host", "roles", "model", "check", "start"];
const SETUP_HOSTS = ["none", "copilot", "grok", "claude", "ollama", "kilo"];
const SETUP_ROLE_CHOICES = [
  "planner, architect, and builder",
  "software team",
  "keep what is here",
];

function setupInteractive(yes: boolean): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && !yes;
}

function writeStopped(): void {
  process.stdout.write("Stopped.\n");
}

async function promptChoice(
  message: string,
  options: string[],
  initial: string,
): Promise<string | null> {
  const picked = await consola.prompt(message, { type: "select", options, initial });
  return typeof picked === "string" && picked.trim() ? picked.trim() : null;
}

function printWhy(step: NonNullable<ReturnType<typeof parseSetupStep>>): void {
  process.stdout.write(`Why: ${SETUP_WHY[step]}\n`);
}

async function chosenHost(
  args: Record<string, unknown>,
  ask: boolean,
): Promise<false | Awaited<ReturnType<typeof parseIntegration>> | null> {
  if (noAgentRequested(args)) return false;
  const named = guideText(args.ai) ?? guideText(args.integration);
  if (named) return parseIntegration(named);
  if (!ask) return false;
  const picked = await promptChoice("Which AI host?", SETUP_HOSTS, "none");
  if (!picked) return null;
  if (picked === "none") return false;
  return parseIntegration(picked);
}

function rolesChoice(label: string): "duties" | "software" | "keep" {
  if (label === "software team") return "software";
  if (label === "keep what is here") return "keep";
  return "duties";
}

type SetupWalk = { workflow: string };

function hostWasNamed(args: Record<string, unknown>): boolean {
  return Boolean(guideText(args.ai) ?? guideText(args.integration));
}

async function runSetupPiece(
  root: string,
  args: Record<string, unknown>,
  step: NonNullable<ReturnType<typeof parseSetupStep>>,
  interactive: boolean,
  workflowFlag: string | undefined,
  askRoles: boolean,
  walk: SetupWalk,
): Promise<"ok" | "stop" | "fail"> {
  if (step === "folder") {
    const status = await readSetupStatus(root);
    if (interactive && !status.folder) {
      printWhy("folder");
      const picked = await promptChoice("Set up this folder?", ["yes", "stop"], "yes");
      if (picked !== "yes") {
        writeStopped();
        return "stop";
      }
    }
    const ran = await runSetupStep(root, { step: "folder" });
    writeGuide(ran);
    return ran.exitCode === 0 ? "ok" : "fail";
  }

  if (step === "workflow") {
    const status = await readSetupStatus(root);
    if (interactive && status.roles.length === 0 && !workflowFlag) {
      printWhy("workflow");
      walk.workflow = await guideWorkflow(root, undefined, true);
    } else if (workflowFlag) {
      walk.workflow = workflowFlag;
    }
    const ran = await runSetupStep(root, { step: "workflow", workflow: walk.workflow });
    writeGuide(ran);
    return ran.exitCode === 0 ? "ok" : "fail";
  }

  if (step === "host") {
    const installed = await loadInstalledAgent(root);
    if (installed || noAgentRequested(args)) {
      const ran = await runSetupStep(root, { step: "host", host: false });
      writeGuide(ran);
      return ran.exitCode === 0 ? "ok" : "fail";
    }
    const ask = interactive && !hostWasNamed(args);
    if (ask) printWhy("host");
    const host = await chosenHost(args, ask);
    if (host === null) {
      writeStopped();
      return "stop";
    }
    const ran = await runSetupStep(root, { step: "host", host });
    writeGuide(ran);
    return ran.exitCode === 0 ? "ok" : "fail";
  }

  if (step === "roles") {
    const status = await readSetupStatus(root);
    const rolesHere = status.roles.length > 0;
    let choice: "duties" | "software" | "keep" = rolesHere ? "keep" : "duties";
    if (interactive && askRoles) {
      printWhy("roles");
      const picked = await promptChoice(
        "Which roles?",
        SETUP_ROLE_CHOICES,
        rolesHere ? "keep what is here" : "planner, architect, and builder",
      );
      if (!picked) {
        writeStopped();
        return "stop";
      }
      choice = rolesChoice(picked);
    }
    const ran = await runSetupStep(root, {
      step: "roles",
      roles: choice,
      workflow: walk.workflow,
    });
    writeGuide(ran);
    return ran.exitCode === 0 ? "ok" : "fail";
  }

  if (step === "model") {
    const status = await readSetupStatus(root);
    if (interactive && status.model === "missing") {
      printWhy("model");
      const picked = await promptChoice("Continue without a model?", ["yes", "stop"], "yes");
      if (picked !== "yes") {
        writeStopped();
        return "stop";
      }
    }
    const ran = await runSetupStep(root, { step: "model", requireModel: !interactive });
    writeGuide(ran);
    return ran.exitCode === 0 ? "ok" : "fail";
  }

  if (step === "start") {
    if (!interactive) {
      const ran = await runSetupStep(root, { step: "start" });
      writeGuide(ran);
      return ran.exitCode === 0 ? "ok" : "fail";
    }
    printWhy("start");
    const title = await consola.prompt("What do you want to build? Leave empty to stop here.", {
      type: "text",
    });
    if (typeof title !== "string" || !title.trim()) {
      const ran = await runSetupStep(root, { step: "start" });
      writeGuide(ran);
      return "ok";
    }
    const agents = await guideAgents(args, root, false);
    await runGo(root, {
      title: title.trim(),
      workflow: walk.workflow,
      agents,
      interactive: true,
    });
    return "ok";
  }

  if (interactive) printWhy("check");
  const ran = await runSetupStep(root, { step });
  writeGuide(ran);
  return ran.exitCode === 0 ? "ok" : "fail";
}

const setup = defineCommand({
  meta: {
    name: "setup",
    description: "Walk setup, or set up one piece with --step",
  },
  args: {
    workflow: {
      type: "string",
      description: "Workflow the roles follow. Default feature",
      alias: "w",
    },
    step: {
      type: "string",
      description: "One piece: folder, workflow, host, roles, model, check, or start",
    },
    yes: { type: "boolean", description: "Do not prompt", alias: "y", default: false },
    ai: { type: "string", description: "Install this AI host while setting up" },
    integration: { type: "string", description: "Alias for --ai" },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    const root = projectRoot();
    const yes = args.yes === true;
    const interactive = setupInteractive(yes);
    const workflowFlag = guideText(args.workflow);
    const named = guideText(args.step);
    const walk: SetupWalk = { workflow: workflowFlag || "feature" };
    try {
      if (named) {
        const step = parseSetupStep(named);
        if (!step) {
          process.stdout.write(
            "A setup step is not valid. Choose folder, workflow, host, roles, model, check, or start.\n",
          );
          process.exit(1);
        }
        if (!interactive && !yes && step !== "check") {
          process.stdout.write("This setup step needs a terminal. Pass --yes.\n");
          process.exit(1);
        }
        const outcome = await runSetupPiece(
          root,
          args,
          step,
          interactive,
          workflowFlag,
          true,
          walk,
        );
        if (outcome === "fail") process.exit(1);
        return;
      }
      if (!interactive) {
        const workflow = workflowFlag || "feature";
        const agents = await guideAgents(args, root, false);
        const prepared = await prepareGuide(root, { workflow, agents });
        writeGuide(prepared);
        if (prepared.exitCode !== 0) process.exit(prepared.exitCode);
        return;
      }
      const opening = await runSetupStep(root, { step: "check" });
      writeGuide(opening);
      const picked = await promptChoice("What do you want to set up?", SETUP_MENU, "all");
      if (!picked) {
        writeStopped();
        return;
      }
      if (picked === "all") {
        for (const id of [
          "folder",
          "workflow",
          "host",
          "roles",
          "model",
          "check",
          "start",
        ] as const) {
          const outcome = await runSetupPiece(root, args, id, true, workflowFlag, false, walk);
          if (outcome === "stop") return;
          if (outcome === "fail") process.exit(1);
        }
        return;
      }
      const step = parseSetupStep(picked);
      if (!step) {
        writeStopped();
        return;
      }
      const outcome = await runSetupPiece(root, args, step, true, workflowFlag, true, walk);
      if (outcome === "fail") process.exit(1);
    } catch (err) {
      consola.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
  },
});

async function runGo(
  root: string,
  input: {
    title?: string;
    answer?: string;
    acceptDefault?: boolean;
    noClarify?: boolean;
    workflow?: string;
    agents: false | Awaited<ReturnType<typeof selectIntegration>>;
    interactive: boolean;
  },
): Promise<void> {
  let title = input.title;
  let answer = input.answer;
  let acceptDefault = input.acceptDefault;
  for (;;) {
    const result = await runGuide(root, {
      title,
      answer,
      acceptDefault,
      noClarify: input.noClarify,
      workflow: input.workflow,
      agents: input.agents,
      model: modelFromEnv(process.env),
    });
    writeGuide(result);
    if (result.exitCode !== 0) process.exit(result.exitCode);
    if (!input.interactive || !result.stdout.startsWith("Question:")) return;
    const hasDefault = result.stdout.includes("\nDefault: ");
    const picked = await consola.prompt(
      hasDefault ? "Answer (Enter accepts the default):" : "Answer:",
      { type: "text" },
    );
    if (typeof picked !== "string" || (!picked.trim() && !hasDefault)) {
      process.stdout.write("Stopped.\n");
      return;
    }
    title = undefined;
    answer = picked.trim() || undefined;
    acceptDefault = answer === undefined;
  }
}

const go = defineCommand({
  meta: {
    name: "go",
    description: "Open a change and let each role ask, draft, and hand off",
  },
  args: {
    title: { type: "positional", description: "What you want to build", required: false },
    answer: { type: "string", description: "Answer the question the current role asked" },
    "accept-default": {
      type: "boolean",
      description: "Accept the proposed default of the question that is waiting",
      default: false,
    },
    "no-clarify": {
      type: "boolean",
      description: "Skip the gap check for this run. The skip is recorded",
      default: false,
    },
    workflow: {
      type: "string",
      description: "Workflow for a new change. Default feature",
      alias: "w",
    },
    yes: { type: "boolean", description: "Do not prompt", alias: "y", default: false },
    ai: { type: "string", description: "Install this AI host if this folder is not set up" },
    integration: { type: "string", description: "Alias for --ai" },
    "no-agent": noAgentArg,
  },
  async run({ args }) {
    const root = projectRoot();
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && args.yes !== true;
    try {
      let title = guideText(args.title);
      if (!title && interactive && !guideText(args.answer)) {
        const picked = await consola.prompt("What do you want to build?", { type: "text" });
        if (typeof picked !== "string" || !picked.trim()) {
          process.stdout.write("Stopped.\n");
          return;
        }
        title = picked.trim();
      }
      const workflow = guideText(args.workflow);
      const agents = await guideAgents(args, root, interactive && !title);
      await runGo(root, {
        title,
        answer: guideText(args.answer),
        acceptDefault: args["accept-default"] === true,
        noClarify: args["no-clarify"] === true || (args as { clarify?: unknown }).clarify === false,
        workflow,
        agents,
        interactive,
      });
    } catch (err) {
      consola.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
  },
});

export const commands = {
  init,
  new: newCmd,
  setup,
  go,
  greenfield,
  backlog,
  feature,
  status,
  list,
  next,
  skip,
  use,
  gate,
  merge,
  verify,
  complete,
  workflows,
  templates: templatesCmd,
  upgrade: upgradeCmd,
  agent,
  agents,
  role: roleCmd,
  sandbox: sandboxCmd,
  team: teamCmd,
  fact: factCmd,
  decision: decisionCmd,
  models: modelsCmd,
  graph: graphCmd,
  branch: branchCmd,
  pr: prCmd,
  backport: backportCmd,
  check: checkCmd,
  trace: traceCmd,
  checkout: useChange,
  context: contextCmd,
  search: searchCmd,
  mcp: mcpCmd,
  metrics: metricsCmd,
  report: reportCmd,
  cost: costCmd,
  sync: syncCmd,
  refine,
  doctor,
  help,
};
