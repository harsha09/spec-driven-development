import { formatBackportStatusLines } from "./backport.js";
import type { ChangeContext } from "./change-context.js";
import { formatOpenQuestionStatusLines } from "./open-questions.js";
import { changesPathRel, guidancePaths } from "./paths.js";
import { formatRequirementStatusLines } from "./requirement-confidence.js";
import type { Config } from "./schemas.js";
import { type SearchRuntime, buildRetrievedInner } from "./search/index.js";
import { formatTaskProgressLines } from "./task-progress.js";
import { getStage, isStageSkipped, shouldAutoSkip } from "./workflow.js";

export function formatStatus(ctx: ChangeContext): string {
  const lines: string[] = [];
  lines.push(`Change: ${ctx.meta.title}`);
  lines.push(`ID:     ${ctx.id}`);
  lines.push(`Status: ${ctx.meta.status}`);
  lines.push(`Workflow: ${ctx.meta.workflow}`);
  lines.push(`Path: ${ctx.displayPath}`);
  if (ctx.meta.epic) lines.push(`Epic: ${ctx.meta.epic}`);
  if (ctx.meta.story) {
    const depends = ctx.meta.depends?.length ? ctx.meta.depends.join(", ") : "none";
    lines.push(`Story: ${ctx.meta.story}`);
    lines.push(`Depends: ${depends}`);
  }
  lines.push("");
  lines.push("Stages:");
  for (const stage of ctx.stages) {
    const skipped = isStageSkipped(ctx.meta, stage.id) || shouldAutoSkip(stage, ctx.meta);
    let mark = " ";
    if (skipped) mark = "·";
    else if (stage.id === ctx.meta.stage) mark = "●";
    else {
      const order = ctx.active.map((s) => s.id);
      const cur = order.indexOf(ctx.meta.stage);
      const idx = order.indexOf(stage.id);
      if (idx >= 0 && cur >= 0 && idx < cur) mark = "✓";
    }
    const gate = ctx.meta.gates?.[stage.id];
    const gateInfo = gate ? ` [${gate.status}]` : "";
    const skipInfo = skipped ? " (skipped)" : "";
    lines.push(
      `  [${mark}] ${stage.id}${stage.title ? ` — ${stage.title}` : ""}${gateInfo}${skipInfo}`,
    );
  }
  if (ctx.meta.overrides?.skip_stages?.length) {
    lines.push("");
    lines.push(`Overrides: skip=${ctx.meta.overrides.skip_stages.join(", ")}`);
  }
  if (ctx.meta.task_progress) {
    lines.push("");
    lines.push(...formatTaskProgressLines(ctx.meta.task_progress));
  }
  lines.push(...formatBackportStatusLines(ctx.meta));
  return lines.join("\n");
}

/** Status text plus open questions and requirement confidence counts from the spec. */
export async function formatChangeStatus(ctx: ChangeContext): Promise<string> {
  const extra = [
    ...(await formatOpenQuestionStatusLines(ctx.path)),
    ...(await formatRequirementStatusLines(ctx.path)),
  ];
  return extra.length ? `${formatStatus(ctx)}\n${extra.join("\n")}` : formatStatus(ctx);
}

export async function buildAgentPrompt(
  ctx: ChangeContext,
  config: Config,
  projectRoot: string,
  budget?: number,
  runtime?: SearchRuntime,
): Promise<string> {
  const stage = getStage(ctx.workflow, ctx.meta, ctx.meta.stage);
  const parts: string[] = [];
  parts.push(`# SDD Agent Handoff`);
  parts.push("");
  parts.push(`You are implementing a change under Structured Vibe Coding (local SDD).`);
  parts.push("");
  parts.push(`## Change`);
  parts.push(`- Title: ${ctx.meta.title}`);
  parts.push(`- ID: ${ctx.id}`);
  if (ctx.meta.epic && ctx.meta.story) {
    const depends = ctx.meta.depends?.length ? ctx.meta.depends.join(", ") : "none";
    parts.push(`Epic ${ctx.meta.epic} story ${ctx.meta.story}. Depends: ${depends}.`);
  }
  parts.push(`- Workflow: ${ctx.meta.workflow}`);
  parts.push(`- Change path: ${ctx.displayPath}`);
  if (stage?.owner) parts.push(`- Owner: ${stage.owner}`);
  if (stage?.collaborates?.length) parts.push(`- Works with: ${stage.collaborates.join(", ")}`);
  if (stage?.gate?.approvers?.length) {
    parts.push(`- Approvers: ${stage.gate.approvers.join(", ")}`);
  }
  parts.push("");

  const paths = guidancePaths(config);
  parts.push(`## Constraints`);
  parts.push(`- Follow artifacts in the change directory as source of truth.`);
  parts.push(`- Honor \`${paths.constitution}\` when present (non-negotiables).`);
  parts.push(`- Do not skip ARB/decision constraints if present.`);
  parts.push(`- Local development only — verify on this machine.`);
  parts.push(`- Prefer small, reviewable commits.`);
  parts.push("");

  parts.push(`## Artifacts to read`);
  parts.push(`- Documentation map (if present): \`${paths.memoryIndex}\``);
  parts.push(`- Memory: \`${paths.memory}/\``);
  for (const s of ctx.stages) {
    for (const a of s.artifacts) {
      parts.push(`- ${ctx.displayPath}/${a.path}`);
    }
  }
  parts.push("");

  parts.push(`## Stage`);
  parts.push(`- Current stage: ${ctx.meta.stage}${stage?.title ? ` (${stage.title})` : ""}`);
  parts.push("");

  if (stage?.summary) {
    parts.push(`## Stage goal`);
    parts.push(stage.summary);
    parts.push("");
  }

  if (stage?.agent_context?.instructions) {
    parts.push(`## Instructions`);
    parts.push(stage.agent_context.instructions);
    parts.push("");
  }

  parts.push(`## Current stage artifacts`);
  if (stage) {
    for (const a of stage.artifacts) {
      parts.push(`- ${a.path}${a.required ? " (required)" : ""}`);
    }
  }
  parts.push("");

  // Structure-aware product code context pointer (implement / local_verify only).
  // Local AST: sdd context. External engines: .sdd/mcp.yaml sources (auto-fetched below when configured).
  const stageId = ctx.meta.stage;
  if (stageId === "implement" || stageId === "local_verify") {
    parts.push(`## Code context (product code)`);
    parts.push("");
    parts.push(`Process context above is not enough for product code structure.`);
    parts.push(`When you need symbols, callers, or package-boundary context:`);
    parts.push(
      `1. Run: \`sdd context\` (optional: \`--path …\`, \`--symbol …\`, \`--out change\`)`,
    );
    parts.push(
      `2. If present, read: \`${changesPathRel(config)}/${ctx.id}/code-context.md\` (regenerate if stale)`,
    );
    parts.push(
      `3. Org libraries / remote AST: \`.sdd/mcp.yaml\` sources via \`sdd mcp sources\` / \`sdd mcp fetch\``,
    );
    parts.push(`Do not dump unbounded source into the prompt; prefer sliced / MCP output.`);
    parts.push("");
  }

  // Pull from project-configured external MCP sources (design system, AST, API catalog, …)
  try {
    const { loadMcpConfig } = await import("./mcp/sources.js");
    const { gatherMcpContextForChange, formatMcpContextForHandoff } = await import(
      "./mcp/gather.js"
    );
    const mcpCfg = await loadMcpConfig(projectRoot);
    if (mcpCfg.auto_fetch_on_handoff && mcpCfg.sources.length) {
      const fetched = await gatherMcpContextForChange(projectRoot, ctx);
      const block = formatMcpContextForHandoff(fetched.filter((r) => r.ok || r.error));
      if (block) {
        parts.push(block);
      }
    } else if (mcpCfg.sources.length === 0) {
      parts.push(`## External MCP sources`);
      parts.push("");
      parts.push(`No sources in \`.sdd/mcp.yaml\` yet. To attach org libraries / AST engines:`);
      parts.push(`\`sdd mcp sources add --help\` · docs: Configure MCP sources`);
      parts.push("");
    }
  } catch (err) {
    // Non-fatal: handoff still useful without MCP
    const msg = err instanceof Error ? err.message : String(err);
    parts.push(`## External MCP sources`);
    parts.push("");
    parts.push(`_MCP auto-fetch skipped (non-fatal): ${msg}_`);
    parts.push("");
  }

  const inner = await buildRetrievedInner(
    projectRoot,
    config,
    ctx.meta.title,
    ctx.meta.stage,
    budget,
    runtime,
    ctx.displayPath,
  );
  parts.push("## Retrieved context");
  parts.push("");
  parts.push("<!-- retrieved-context:start -->");
  parts.push(inner);
  parts.push("<!-- retrieved-context:end -->");
  parts.push("");

  parts.push(
    `When done with this stage, the human will run \`sdd next\` or \`sdd verify\` / \`sdd complete\`.`,
  );

  return parts.join("\n");
}
