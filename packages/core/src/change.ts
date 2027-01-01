import { join } from "pathe";
import {
  type ChangeContext,
  buildContext,
  clearActiveIf,
  saveChangeMeta,
  setActiveChange,
} from "./change-context.js";
import {
  copyDir,
  ensureDir,
  listDirs,
  pathExists,
  readText,
  readYaml,
  removePath,
  writeText,
  writeYaml,
} from "./fs.js";
import { startPhase, transitionPhase } from "./metrics.js";
import { planningEntryErrors } from "./open-questions.js";
import {
  archiveDir,
  changeMetaPath,
  changePath,
  changesDir,
  displayArchivePath,
  templatesDir,
} from "./paths.js";
import {
  type ChangeMeta,
  ChangeMetaSchema,
  type Config,
  type Stage,
  type Workflow,
} from "./schemas.js";
import { changeDirName, nowIso, uniqueChangeDirName } from "./slug.js";
import { canLeaveStage, fallbackIncompleteStageId } from "./stage-gates.js";
import { syncStageItems } from "./stage-items.js";
import {
  activeStages,
  firstActiveStageId,
  getStage,
  isStageSkipped,
  loadWorkflow,
  nextStageId,
  pendingOptionalStageIds,
} from "./workflow.js";

// Re-export split modules so public API stays `from "./change.js"` / core index
export type { ChangeContext } from "./change-context.js";
export {
  buildContext,
  clearActiveIf,
  formatChangeList,
  getActiveChangeId,
  listChangeRecords,
  listChanges,
  loadChangeMeta,
  locateChangePack,
  resolveChangeId,
  resolveStatusChange,
  saveChangeMeta,
  setActiveChange,
} from "./change-context.js";
export type { ChangeStatusFilter, ListedChange } from "./change-context.js";
export {
  canLeaveStage,
  approveGate,
  fallbackIncompleteStageId,
  incompletePriorStageErrors,
  isHumanHardGate,
} from "./stage-gates.js";
export { formatStatus, formatChangeStatus, buildAgentPrompt } from "./agent-handoff.js";
export {
  incompleteArtifactReason,
  isSubstantiveArtifactContent,
  newChangeArtifactExamples,
} from "./artifacts.js";
export type { IncompleteArtifactContext, IncompleteArtifactOptions } from "./artifacts.js";

export interface CreateChangeInput {
  projectRoot: string;
  config: Config;
  title: string;
  workflowName: string;
  domain?: string;
  flags?: Record<string, boolean | string | number>;
  branch?: string;
  epic?: string;
  story?: string;
  depends?: string[];
}

export interface AdvanceResult {
  ctx: ChangeContext;
  from: string;
  to: string | null;
  completed: boolean;
  artifactsCreated: string[];
  warnings: string[];
}

async function existingChangeIds(projectRoot: string, config: Config): Promise<Set<string>> {
  const open = await listDirs(changesDir(projectRoot, config));
  const archived = await listDirs(archiveDir(projectRoot, config));
  return new Set([...open, ...archived]);
}

export async function createChange(input: CreateChangeInput): Promise<ChangeContext> {
  const { projectRoot, config, title, workflowName } = input;
  const workflow = await loadWorkflow(projectRoot, workflowName);
  if (!workflow.stages.length) {
    throw new Error(`Workflow ${workflowName} has no stages`);
  }

  const baseId = changeDirName(title);
  const id = uniqueChangeDirName(baseId, await existingChangeIds(projectRoot, config));
  const dir = changePath(projectRoot, config, id);
  await ensureDir(dir);

  let meta: ChangeMeta = ChangeMetaSchema.parse({
    id,
    title,
    workflow: workflowName,
    created: nowIso(),
    updated: nowIso(),
    status: "in_progress",
    stage: workflow.stages[0]!.id,
    domain: input.domain,
    branch: input.branch,
    epic: input.epic,
    story: input.story,
    depends: input.depends ?? [],
    flags: input.flags ?? {},
    overrides: {
      skip_stages: [],
      gates: {},
      extra_stages: [],
    },
    skipped: [],
    gates: {},
  });

  const startId = firstActiveStageId(workflow, meta) ?? workflow.stages[0]!.id;
  meta = { ...meta, stage: startId };
  const firstStage = getStage(workflow, meta, startId);
  if (!firstStage) {
    throw new Error(`Workflow ${workflowName} has no active stages`);
  }

  await writeYaml(changeMetaPath(projectRoot, config, id), meta);
  await startPhase(projectRoot, config, id, startId, meta.created);
  await materializeStageArtifacts(projectRoot, config, id, workflow, meta, firstStage);
  await setActiveChange(projectRoot, config, id);

  try {
    const { refreshActiveAgentContext } = await import("./agents.js");
    await refreshActiveAgentContext(projectRoot);
  } catch {
    // optional
  }

  return buildContext(projectRoot, config, id);
}

async function materializeStageArtifacts(
  projectRoot: string,
  config: Config,
  changeId: string,
  workflow: Workflow,
  meta: ChangeMeta,
  stage: Stage,
): Promise<string[]> {
  const created: string[] = [];
  const dir = changePath(projectRoot, config, changeId);
  const tdir = templatesDir(projectRoot);

  for (const artifact of stage.artifacts) {
    const target = join(dir, artifact.path);
    if (await pathExists(target)) continue;

    if (artifact.path.endsWith("/")) {
      await ensureDir(target);
      created.push(artifact.path);
      continue;
    }

    let content = defaultArtifactContent(artifact.id, meta, stage, workflow);
    if (artifact.template) {
      const templatePath = join(tdir, artifact.template.replace(/^templates\//, ""));
      const candidates = [
        join(tdir, artifact.template),
        templatePath,
        join(tdir, `${artifact.id}.md`),
      ];
      for (const c of candidates) {
        if (await pathExists(c)) {
          content = interpolate(await readText(c), meta, stage, workflow, {
            idea: String(meta.flags?.idea ?? meta.title ?? ""),
          });
          break;
        }
      }
    } else {
      const fallback = join(tdir, `${artifact.id}.md`);
      if (await pathExists(fallback)) {
        content = interpolate(await readText(fallback), meta, stage, workflow, {
          idea: String(meta.flags?.idea ?? meta.title ?? ""),
        });
      }
    }

    await writeText(target, content);
    created.push(artifact.path);
  }

  if (stage.items_from) {
    await syncStageItems(dir, stage);
    created.push("items.yaml");
  }

  return created;
}

function interpolate(
  template: string,
  meta: ChangeMeta,
  stage: Stage,
  workflow: Workflow,
  extra?: { idea?: string },
): string {
  const idea =
    extra?.idea || String(meta.flags?.idea ?? "") || meta.title.replace(/^Greenfield:\s*/i, "");
  return template
    .replaceAll("{{title}}", meta.title)
    .replaceAll("{{id}}", meta.id)
    .replaceAll("{{workflow}}", workflow.name)
    .replaceAll("{{stage}}", stage.id)
    .replaceAll("{{stage_title}}", stage.title ?? stage.id)
    .replaceAll("{{date}}", meta.created.slice(0, 10))
    .replaceAll("{{idea}}", idea);
}

function defaultArtifactContent(
  artifactId: string,
  meta: ChangeMeta,
  stage: Stage,
  workflow: Workflow,
): string {
  return `# ${artifactId}

> Change: **${meta.title}** (\`${meta.id}\`)
> Workflow: \`${workflow.name}\` · Stage: \`${stage.id}\`

## Summary

<!-- Write the intent / content for this artifact -->

## Notes

-
`;
}

export async function advanceStage(
  projectRoot: string,
  config: Config,
  changeId: string,
  opts?: { force?: boolean },
): Promise<AdvanceResult> {
  const ctx = await buildContext(projectRoot, config, changeId);
  const warnings: string[] = [];

  if (ctx.meta.status === "completed") {
    throw new Error("Change is already completed.");
  }

  // Fall back if pointer jumped past incomplete work (e.g. design stub, already on tasks)
  if (!opts?.force) {
    const fallback = await fallbackIncompleteStageId(ctx);
    if (fallback && fallback !== ctx.meta.stage) {
      const from = ctx.meta.stage;
      const at = nowIso();
      await transitionPhase(
        projectRoot,
        config,
        changeId,
        from,
        fallback,
        at,
        ctx.meta.updated ?? ctx.meta.created,
      );
      ctx.meta.stage = fallback;
      await saveChangeMeta(projectRoot, config, ctx.meta);
      const stage = getStage(ctx.workflow, ctx.meta, fallback)!;
      const artifactsCreated = await materializeStageArtifacts(
        projectRoot,
        config,
        changeId,
        ctx.workflow,
        ctx.meta,
        stage,
      );
      try {
        const { refreshActiveAgentContext } = await import("./agents.js");
        await refreshActiveAgentContext(projectRoot);
      } catch {
        // optional
      }
      const updated = await buildContext(projectRoot, config, changeId);
      return {
        ctx: updated,
        from,
        to: fallback,
        completed: false,
        artifactsCreated,
        warnings: [
          ...warnings,
          `Fell back to incomplete stage "${fallback}" (required work not done). Finish it before advancing.`,
        ],
      };
    }
  }

  const check = await canLeaveStage(ctx, config, projectRoot);
  warnings.push(...check.warnings);
  if (!check.ok && !opts?.force) {
    throw new Error(check.errors.join("\n"));
  }

  const from = ctx.meta.stage;
  const next = nextStageId(ctx.workflow, ctx.meta);

  if (!next) {
    return {
      ctx,
      from,
      to: null,
      completed: false,
      artifactsCreated: [],
      warnings: [...warnings, "No further stages. Run `sdd complete` when ready."],
    };
  }

  const at = nowIso();
  await transitionPhase(
    projectRoot,
    config,
    changeId,
    from,
    next,
    at,
    ctx.meta.updated ?? ctx.meta.created,
  );
  ctx.meta.stage = next;
  await saveChangeMeta(projectRoot, config, ctx.meta);

  const stage = getStage(ctx.workflow, ctx.meta, next)!;
  const artifactsCreated = await materializeStageArtifacts(
    projectRoot,
    config,
    changeId,
    ctx.workflow,
    ctx.meta,
    stage,
  );

  try {
    const { refreshActiveAgentContext } = await import("./agents.js");
    await refreshActiveAgentContext(projectRoot);
  } catch {
    // optional
  }

  const updated = await buildContext(projectRoot, config, changeId);
  return {
    ctx: updated,
    from,
    to: next,
    completed: false,
    artifactsCreated,
    warnings,
  };
}

export async function skipStage(
  projectRoot: string,
  config: Config,
  changeId: string,
  stageId: string,
  reason: string,
): Promise<ChangeContext> {
  if (!config.per_change.allow_skip) {
    throw new Error("Skipping stages is disabled in .sdd/config.yaml (per_change.allow_skip).");
  }
  if (config.per_change.require_reason_on_skip && !reason.trim()) {
    throw new Error("A reason is required to skip a stage.");
  }

  const ctx = await buildContext(projectRoot, config, changeId);
  const stage = getStage(ctx.workflow, ctx.meta, stageId);
  if (!stage) {
    throw new Error(`Stage "${stageId}" not found in workflow ${ctx.meta.workflow}`);
  }
  if (!stage.skippable) {
    throw new Error(`Stage "${stageId}" is not skippable.`);
  }

  const skip_stages = new Set(ctx.meta.overrides.skip_stages ?? []);
  skip_stages.add(stageId);
  ctx.meta.overrides.skip_stages = [...skip_stages];
  ctx.meta.skipped = [...(ctx.meta.skipped ?? []), { stage: stageId, reason, at: nowIso() }];

  if (ctx.meta.stage === stageId) {
    const blocked = await planningEntryErrors(ctx);
    if (blocked.length) {
      throw new Error(blocked.join("\n"));
    }
    const next = nextStageId(ctx.workflow, ctx.meta);
    if (next) {
      const at = nowIso();
      await transitionPhase(
        projectRoot,
        config,
        changeId,
        stageId,
        next,
        at,
        ctx.meta.updated ?? ctx.meta.created,
      );
      ctx.meta.stage = next;
      const nextStage = getStage(ctx.workflow, ctx.meta, next);
      if (nextStage) {
        await materializeStageArtifacts(
          projectRoot,
          config,
          changeId,
          ctx.workflow,
          ctx.meta,
          nextStage,
        );
      }
    }
  }

  await saveChangeMeta(projectRoot, config, ctx.meta);
  return buildContext(projectRoot, config, changeId);
}

export interface SkipOptionalResult {
  ctx: ChangeContext;
  skippedStageIds: string[];
}

/**
 * Skip every skippable optional stage (clarify / brainstorm) not already skipped.
 * Records one audit entry per stage with the same reason.
 */
export async function skipOptionalStages(
  projectRoot: string,
  config: Config,
  changeId: string,
  reason: string,
): Promise<SkipOptionalResult> {
  if (!config.per_change.allow_skip) {
    throw new Error("Skipping stages is disabled in .sdd/config.yaml (per_change.allow_skip).");
  }
  if (config.per_change.require_reason_on_skip && !reason.trim()) {
    throw new Error("A reason is required to skip a stage.");
  }

  const ctx = await buildContext(projectRoot, config, changeId);
  const stageIds = pendingOptionalStageIds(ctx.workflow, ctx.meta);
  if (!stageIds.length) {
    return { ctx, skippedStageIds: [] };
  }

  const skip_stages = new Set(ctx.meta.overrides.skip_stages ?? []);
  const skipped = [...(ctx.meta.skipped ?? [])];
  const at = nowIso();
  for (const stageId of stageIds) {
    skip_stages.add(stageId);
    skipped.push({ stage: stageId, reason, at });
  }
  ctx.meta.overrides.skip_stages = [...skip_stages];
  ctx.meta.skipped = skipped;

  const fromStage = ctx.meta.stage;
  if (isStageSkipped(ctx.meta, fromStage)) {
    const blocked = await planningEntryErrors(ctx);
    if (blocked.length) {
      throw new Error(blocked.join("\n"));
    }
    const next = nextStageId(ctx.workflow, ctx.meta);
    if (next) {
      const transitionAt = nowIso();
      await transitionPhase(
        projectRoot,
        config,
        changeId,
        fromStage,
        next,
        transitionAt,
        ctx.meta.updated ?? ctx.meta.created,
      );
      ctx.meta.stage = next;
      const nextStage = getStage(ctx.workflow, ctx.meta, next);
      if (nextStage) {
        await materializeStageArtifacts(
          projectRoot,
          config,
          changeId,
          ctx.workflow,
          ctx.meta,
          nextStage,
        );
      }
    }
  }

  await saveChangeMeta(projectRoot, config, ctx.meta);
  const updated = await buildContext(projectRoot, config, changeId);
  return { ctx: updated, skippedStageIds: stageIds };
}

export async function switchWorkflow(
  projectRoot: string,
  config: Config,
  changeId: string,
  workflowName: string,
  reason?: string,
): Promise<ChangeContext> {
  const ctx = await buildContext(projectRoot, config, changeId);
  const workflow = await loadWorkflow(projectRoot, workflowName);

  if (config.allowed_workflows?.length && !config.allowed_workflows.includes(workflowName)) {
    throw new Error(
      `Workflow "${workflowName}" is not in allowed_workflows: ${config.allowed_workflows.join(", ")}`,
    );
  }

  const previousStage = ctx.meta.stage;
  ctx.meta.workflow = workflowName;
  const hasStage = workflow.stages.some((s) => s.id === ctx.meta.stage);
  if (!hasStage) {
    ctx.meta.stage = workflow.stages[0]!.id;
  }
  if (ctx.meta.stage !== previousStage) {
    const at = nowIso();
    await transitionPhase(
      projectRoot,
      config,
      changeId,
      previousStage,
      ctx.meta.stage,
      at,
      ctx.meta.updated ?? ctx.meta.created,
    );
  }
  if (reason) {
    ctx.meta.flags = {
      ...ctx.meta.flags,
      workflow_switch_reason: reason,
    };
  }

  await saveChangeMeta(projectRoot, config, ctx.meta);
  const stage = getStage(workflow, ctx.meta, ctx.meta.stage);
  if (stage) {
    await materializeStageArtifacts(projectRoot, config, changeId, workflow, ctx.meta, stage);
  }
  return buildContext(projectRoot, config, changeId);
}

export async function completeChange(
  projectRoot: string,
  config: Config,
  changeId: string,
): Promise<{ archivedTo: string | null; ctx: ChangeContext; promoted?: string[] }> {
  const ctx = await buildContext(projectRoot, config, changeId);
  const next = nextStageId(ctx.workflow, ctx.meta);
  if (next) {
    const active = activeStages(ctx.workflow, ctx.meta);
    const last = active[active.length - 1];
    if (last && ctx.meta.stage !== last.id) {
      throw new Error(
        `Cannot complete: still on stage "${ctx.meta.stage}". Finish remaining stages or skip them. Next: ${next}`,
      );
    }
  }

  const check = await canLeaveStage(ctx, config, projectRoot);
  if (!check.ok) {
    throw new Error(check.errors.join("\n"));
  }

  const { backportCompletionErrors } = await import("./backport.js");
  const backportErrors = backportCompletionErrors(ctx.meta);
  if (backportErrors.length) {
    throw new Error(backportErrors.join("\n"));
  }

  await transitionPhase(
    projectRoot,
    config,
    changeId,
    ctx.meta.stage,
    null,
    nowIso(),
    ctx.meta.updated ?? ctx.meta.created,
  );
  ctx.meta.status = "completed";
  ctx.meta.completed_at = nowIso();
  await saveChangeMeta(projectRoot, config, ctx.meta);

  let promoted: string[] | undefined;
  if (ctx.meta.workflow === "greenfield" || ctx.meta.flags?.greenfield === true) {
    try {
      const { promoteGreenfieldToMemory } = await import("./greenfield.js");
      promoted = await promoteGreenfieldToMemory(projectRoot, config, changeId);
    } catch {
      // non-fatal
    }
  }

  await clearActiveIf(projectRoot, config, changeId);

  let archivedTo: string | null = null;
  const shouldArchive =
    config.persistence.archive_on_complete && ctx.workflow.on_complete?.archive !== false;

  if (shouldArchive) {
    const dest = join(archiveDir(projectRoot, config), changeId);
    if (await pathExists(dest)) {
      throw new Error(`Archive already exists for change: ${changeId}`);
    }
    await ensureDir(archiveDir(projectRoot, config));
    await copyDir(ctx.path, dest);
    await removePath(ctx.path);
    archivedTo = dest;
  }

  if (archivedTo) {
    const meta = ChangeMetaSchema.parse(await readYaml(join(archivedTo, "meta.yaml")));
    return {
      archivedTo,
      promoted,
      ctx: {
        id: changeId,
        path: archivedTo,
        displayPath: displayArchivePath(config, changeId),
        meta,
        workflow: ctx.workflow,
        stages: ctx.stages,
        active: ctx.active,
      },
    };
  }

  return {
    archivedTo,
    promoted,
    ctx: await buildContext(projectRoot, config, changeId),
  };
}
