import { join } from "pathe";
import { incompleteArtifactReason } from "./artifacts.js";
import { type ChangeContext, buildContext, saveChangeMeta } from "./change-context.js";
import { pathExists, readText } from "./fs.js";
import { planningEntryErrors } from "./open-questions.js";
import { lowConfidenceAttentionWarnings } from "./requirement-confidence.js";
import { HUMAN_SIGNOFF_COMMAND, checkHumanSignoff } from "./role/signoff.js";
import { sandboxLogMatchesHead } from "./sandbox/exec.js";
import { loadReadySandbox, sandboxHeadSha } from "./sandbox/record.js";
import type { Config, Stage } from "./schemas.js";
import { nowIso } from "./slug.js";
import {
  activeStages,
  getStage,
  isStageSkipped,
  pendingOptionalStageIds,
  shouldAutoSkip,
} from "./workflow.js";

async function checkRequiredArtifacts(
  changePath: string,
  stageId: string,
  artifacts: { path: string; required?: boolean }[],
  showOptionalSkipHint = false,
): Promise<string[]> {
  const errors: string[] = [];
  for (const artifact of artifacts) {
    if (!artifact.required) continue;
    if (artifact.path.endsWith("/")) {
      const target = join(changePath, artifact.path);
      if (!(await pathExists(target))) {
        errors.push(`Missing required directory: ${artifact.path} (stage ${stageId})`);
      }
      continue;
    }
    const target = join(changePath, artifact.path);
    if (!(await pathExists(target))) {
      errors.push(
        incompleteArtifactReason({ stageId, artifactPath: artifact.path }, null, {
          showOptionalSkipHint,
        })!,
      );
      continue;
    }
    const content = await readText(target);
    const reason = incompleteArtifactReason({ stageId, artifactPath: artifact.path }, content, {
      showOptionalSkipHint,
    });
    if (reason) {
      errors.push(reason);
    }
  }
  return errors;
}

/**
 * Prior non-skipped stages with required work must be complete before leaving
 * the current stage (prevents jumping intent → tasks with empty design).
 */
export async function incompletePriorStageErrors(ctx: ChangeContext): Promise<string[]> {
  const errors: string[] = [];
  const stages = activeStages(ctx.workflow, ctx.meta);
  const currentIdx = stages.findIndex((s) => s.id === ctx.meta.stage);
  if (currentIdx <= 0) return errors;

  for (let i = 0; i < currentIdx; i++) {
    const stage = stages[i]!;
    if (isStageSkipped(ctx.meta, stage.id) || shouldAutoSkip(stage, ctx.meta)) {
      continue;
    }
    // Optional clarify/brainstorm with no required artifacts: skip prior check
    const required = stage.artifacts.filter((a) => a.required);
    if (!required.length && stage.optional) continue;

    const stageErrors = await checkRequiredArtifacts(ctx.path, stage.id, stage.artifacts);
    if (stageErrors.length) {
      errors.push(
        `Prior stage "${stage.id}" is not complete — finish it or \`sdd skip ${stage.id} -r "…"\` if optional.`,
      );
      errors.push(...stageErrors);
    }
  }
  return errors;
}

/** A hard gate that lists `human` opens on a sign-off or a waive, not on approve. */
export function isHumanHardGate(stage: Stage | undefined, config: Config): boolean {
  if (!stage) return false;
  const declared = stage.gate?.type ?? "soft";
  const effective = config.policy.gates === "hard" && declared === "soft" ? "hard" : declared;
  return effective === "hard" && (stage.gate?.approvers?.includes("human") ?? false);
}

/** Artifact + gate + verify checks before leaving the current stage. */
export async function canLeaveStage(
  ctx: ChangeContext,
  config: Config,
  projectRoot?: string,
): Promise<{ ok: boolean; errors: string[]; warnings: string[] }> {
  const stage = getStage(ctx.workflow, ctx.meta, ctx.meta.stage);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!stage) {
    return { ok: false, errors: [`Unknown stage: ${ctx.meta.stage}`], warnings };
  }

  // Never leave an incomplete prior stage (e.g. landed on tasks with empty design)
  errors.push(...(await incompletePriorStageErrors(ctx)));

  // Shared planning entry: open questions block leaving the spec and entering the plan.
  errors.push(...(await planningEntryErrors(ctx)));

  const showOptionalSkipHint = pendingOptionalStageIds(ctx.workflow, ctx.meta).length > 0;
  errors.push(
    ...(await checkRequiredArtifacts(ctx.path, stage.id, stage.artifacts, showOptionalSkipHint)),
  );

  const declared = stage.gate?.type ?? "soft";
  let effectiveGate = declared;
  if (config.policy.gates === "hard" && declared === "soft") {
    effectiveGate = "hard";
  }

  const gateState = ctx.meta.gates?.[stage.id];
  if (isHumanHardGate(stage, config)) {
    if (gateState?.status === "failed") {
      errors.push(
        `Hard gate on stage "${stage.id}" is not approved. Run \`${HUMAN_SIGNOFF_COMMAND}\` or complete the checklist.`,
      );
    } else if (gateState?.status !== "waived") {
      if (!projectRoot) {
        errors.push(
          `Cannot leave stage "${stage.id}": the project root is required to check a human sign-off.`,
        );
      } else {
        const signed = await checkHumanSignoff(projectRoot, ctx.path, stage.id);
        if (!signed.ok) errors.push(signed.message);
      }
    }
  } else if (effectiveGate === "hard") {
    if (!gateState || (gateState.status !== "approved" && gateState.status !== "waived")) {
      errors.push(
        `Hard gate on stage "${stage.id}" is not approved. Run \`sdd gate approve\` or complete the checklist.`,
      );
    }
  } else if (effectiveGate === "soft" && stage.gate?.checklist?.length) {
    if (!gateState || gateState.status === "pending") {
      const checklist = stage.gate.checklist.join("; ");
      warnings.push(
        [
          `Soft gate checklist not signed off on "${stage.id}".`,
          `Checklist: ${checklist}.`,
          `Sign off with: sdd gate approve -s ${stage.id} -n "<note>".`,
          "This warning can be ignored.",
        ].join(" "),
      );
    }
  }

  // Empty verify.commands stay NOT RUN. A sandbox log is required only when
  // the stage actually names commands that verify can run and record.
  const verifyCommands = stage.verify?.commands ?? [];
  if (projectRoot && verifyCommands.length > 0) {
    const sandbox = await loadReadySandbox(projectRoot, ctx.id);
    if (!("error" in sandbox) && !("missing" in sandbox)) {
      const matched = await sandboxLogMatchesHead(projectRoot, ctx.id);
      if (!matched) {
        errors.push(
          `Stage "${stage.id}" has no sandbox log for the current HEAD. Run \`sdd verify\` in the open sandbox.`,
        );
      }
    }
  }

  const requiredCmds = stage.verify?.commands?.filter((c) => c.required) ?? [];
  if (requiredCmds.length) {
    // Gate on the required commands only: each must have run and exited 0 in the
    // last verify. Optional failures make `sdd verify` fail but do not block here.
    const lastRun = ctx.meta.verify_results?.[stage.id];
    let verifyOk = requiredCmds.every((c) =>
      lastRun?.results?.some((r) => r.name === c.name && r.exitCode === 0),
    );
    if (verifyOk && projectRoot && lastRun?.head_sha) {
      const sandbox = await loadReadySandbox(projectRoot, ctx.id);
      if (!("error" in sandbox) && !("missing" in sandbox)) {
        const head = await sandboxHeadSha(sandbox.worktree);
        if (!head || lastRun.head_sha !== head) verifyOk = false;
      }
    }
    const humanOverride = gateState?.status === "waived" || gateState?.status === "approved";
    if (!verifyOk && !humanOverride) {
      errors.push(
        `Required local verify commands have not passed for "${stage.id}". Run \`sdd verify\` (or \`sdd gate approve/waive\` with a note).`,
      );
    } else if (!verifyOk && humanOverride) {
      warnings.push(
        `Stage "${stage.id}" gate signed off without a successful required verify run.`,
      );
    }
  }

  warnings.push(...(await lowConfidenceAttentionWarnings(ctx, stage)));

  // Optional stages: remind agent/human they can skip
  if (stage.optional || stage.kind === "clarify" || stage.kind === "brainstorm") {
    warnings.push(
      `Stage "${stage.id}" is optional (${stage.kind ?? "optional"}). Skip with: sdd skip ${stage.id} -r "not needed"`,
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * If meta.stage points past incomplete required work, return the earliest
 * incomplete stage id to fall back to (e.g. design).
 */
export async function fallbackIncompleteStageId(ctx: ChangeContext): Promise<string | null> {
  const stages = activeStages(ctx.workflow, ctx.meta);
  for (const stage of stages) {
    if (stage.id === ctx.meta.stage) break;
    if (isStageSkipped(ctx.meta, stage.id) || shouldAutoSkip(stage, ctx.meta)) {
      continue;
    }
    const required = stage.artifacts.filter((a) => a.required);
    if (!required.length && stage.optional) continue;
    const errs = await checkRequiredArtifacts(ctx.path, stage.id, stage.artifacts);
    if (errs.length) return stage.id;
  }
  return null;
}

export async function approveGate(
  projectRoot: string,
  config: Config,
  changeId: string,
  stageId: string | undefined,
  note?: string,
  status: "approved" | "waived" | "failed" = "approved",
): Promise<ChangeContext> {
  const ctx = await buildContext(projectRoot, config, changeId);
  const id = stageId ?? ctx.meta.stage;
  ctx.meta.gates = {
    ...ctx.meta.gates,
    [id]: { status, note, at: nowIso() },
  };
  await saveChangeMeta(projectRoot, config, ctx.meta);
  return buildContext(projectRoot, config, changeId);
}
