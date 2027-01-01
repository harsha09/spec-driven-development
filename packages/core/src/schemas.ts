import "./zod-v3-messages.js";
import { z } from "zod";

export const GateSchema = z.object({
  type: z.enum(["none", "soft", "hard"]).default("soft"),
  mode: z.enum(["none", "human_approval", "checklist"]).default("checklist"),
  checklist: z.array(z.string()).default([]),
  /** Role names, or human for a person listed on the team. */
  approvers: z.array(z.string().trim().min(1)).optional(),
  overridable: z.boolean().default(true),
});

export const ArtifactDefSchema = z.object({
  id: z.string(),
  path: z.string(),
  template: z.string().optional(),
  required: z.boolean().default(true),
});

export const VerifyCommandSchema = z.object({
  name: z.string(),
  run: z.string(),
  required: z.boolean().default(false),
});

export const StageSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  summary: z.string().optional(),
  /**
   * standard — normal work stage
   * brainstorm — optional multi-approach exploration (before design)
   * clarify — optional Q&A before leaving a major stage
   */
  kind: z.enum(["standard", "brainstorm", "clarify"]).default("standard"),
  /** When true, stage is optional (skippable); agents may skip if not needed */
  optional: z.boolean().default(false),
  /** Role that produces this stage. */
  owner: z.string().trim().min(1).optional(),
  /** Roles who work with the owner on this stage. */
  collaborates: z.array(z.string().trim().min(1)).optional(),
  /**
   * One item per matching file when the stage starts.
   * A directory, a slash, and one star in the file name: tasks/T-*.md
   */
  items_from: z
    .string()
    .regex(/^(?!.*\.\.)[A-Za-z0-9._-]+\/[A-Za-z0-9._-]*\*[A-Za-z0-9._-]*$/)
    .optional(),
  artifacts: z.array(ArtifactDefSchema).default([]),
  gate: GateSchema.prefault({}),
  skippable: z.boolean().default(true),
  skip_when: z
    .object({
      flags: z.array(z.string()).optional(),
    })
    .optional(),
  verify: z
    .object({
      commands: z.array(VerifyCommandSchema).default([]),
      evidence_dir: z.string().optional(),
    })
    .optional(),
  agent_context: z
    .object({
      include: z.array(z.string()).default([]),
      instructions: z.string().optional(),
    })
    .optional(),
});

export const WorkflowSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  version: z.number().default(1),
  stages: z.array(StageSchema).min(1),
  /** Gap check limits. `max_questions` caps the questions asked in one change. */
  clarify: z.object({ max_questions: z.number().int().min(0).max(5).optional() }).optional(),
  recommendation: z
    .object({
      when: z
        .object({
          labels: z.array(z.string()).optional(),
          keywords: z.array(z.string()).optional(),
          max_complexity: z.enum(["low", "medium", "high"]).optional(),
          min_complexity: z.enum(["low", "medium", "high"]).optional(),
        })
        .optional(),
      priority: z.number().default(0),
    })
    .optional(),
  on_complete: z
    .object({
      archive: z.boolean().default(false),
      domain_sync: z.enum(["never", "recommend", "require"]).default("never"),
    })
    .optional(),
  /**
   * Gates that need a fresh pass on the current commit before `sdd merge`.
   * Names such as review, qa, or domain. Omitted means this change type has none.
   */
  required_gates: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    )
    .optional(),
});

export const ConfigSchema = z.object({
  version: z.number().default(1),
  metrics: z
    .object({
      enabled: z.boolean().default(true),
      exclude: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
  memory_path: z.string().default("memory"),
  changes_path: z.string().default("changes"),
  archive_path: z.string().default("archive"),
  domains_path: z.string().default("domains"),
  default_workflow: z.string().default("recommend"),
  allowed_workflows: z.array(z.string()).optional(),
  per_change: z
    .object({
      allow_skip: z.boolean().default(true),
      allow_gate_override: z.enum(["true", "false", "soft_only"]).default("soft_only"),
      allow_custom_stages: z.boolean().default(true),
      require_reason_on_skip: z.boolean().default(true),
    })
    .prefault({}),
  persistence: z
    .object({
      default: z.enum(["change_only", "domain_sync"]).default("change_only"),
      archive_on_complete: z.boolean().default(false),
      domain_sync: z
        .object({
          mode: z.enum(["never", "recommend", "require"]).default("never"),
          anchored_domains: z.array(z.string()).default([]),
        })
        .prefault({}),
    })
    .prefault({}),
  policy: z
    .object({
      gates: z.enum(["soft", "hard"]).default("soft"),
      /**
       * strict: `sdd next` / `sdd complete` stop on unchecked tasks or an unticked
       * verify checklist unless `--allow-unchecked` is set.
       * warn: print the same counts and continue.
       */
      task_checks: z.enum(["strict", "warn"]).default("strict"),
      /**
       * strict: `sdd check` and `sdd merge` stop on spec-to-test gaps.
       * warn: print the same gaps and continue. Default warn so a spec with
       * no requirement ids, and a project that has not opted in, stay quiet.
       */
      trace_checks: z.enum(["strict", "warn"]).default("warn"),
    })
    .prefault({}),
  jenkins: z
    .object({
      url: z.string(),
      token_env: z.string(),
      user_env: z.string().optional(),
    })
    .optional(),
  jfrog: z
    .object({
      url: z.string(),
      token_env: z.string(),
    })
    .optional(),
  /**
   * Optional scan of git-tracked files for literals listed in a local, uncommitted
   * file or in an env var. Matches are reported by path and line only.
   */
  forbidden_data: z
    .object({
      enabled: z.boolean().default(true),
      local_file: z.string().default(".sdd-forbidden-terms.local"),
      env_var: z.string().default("SDD_FORBIDDEN_TERMS"),
    })
    .prefault({}),
  /** Synthetic personas for acceptance cases (under `.sdd/<project_dir>`). */
  personas: z
    .object({
      project_dir: z.string().default("personas"),
      /** Project-relative to `.sdd/`, for example `personas.schema.json`. */
      schema_file: z.string().optional(),
    })
    .prefault({}),
  /**
   * Spec-to-test traceability. Requirement ids that may have no test, the
   * comment tag tests use, and per-language test file conventions.
   */
  trace: z
    .object({
      allow: z.array(z.string().trim().min(1)).default([]),
      tag: z.string().trim().min(1).default("req:"),
      languages: z
        .record(
          z.string(),
          z.object({
            extensions: z.array(z.string()).default([]),
            dirs: z.array(z.string()).default([]),
            name_includes: z.array(z.string()).default([]),
            name_prefixes: z.array(z.string()).default([]),
            name_suffixes: z.array(z.string()).default([]),
          }),
        )
        .default({}),
    })
    .prefault({}),
});

export const ChangeMetaSchema = z.object({
  id: z.string(),
  title: z.string(),
  workflow: z.string(),
  created: z.string(),
  updated: z.string().optional(),
  status: z.enum(["in_progress", "blocked", "completed", "abandoned"]).default("in_progress"),
  stage: z.string(),
  branch: z.string().optional(),
  /** Epic key such as issue-37. Stories in one epic share a dependency graph. */
  epic: z.string().optional(),
  /** Story id such as S-001. */
  story: z.string().optional(),
  depends: z.array(z.string()).optional(),
  domain: z.string().optional(),
  flags: z.record(z.string(), z.union([z.boolean(), z.string(), z.number()])).default({}),
  overrides: z
    .object({
      skip_stages: z.array(z.string()).default([]),
      gates: z.record(z.string(), z.enum(["none", "soft", "hard"])).default({}),
      extra_stages: z.array(StageSchema).default([]),
    })
    .prefault({}),
  skipped: z
    .array(
      z.object({
        stage: z.string(),
        reason: z.string(),
        at: z.string(),
      }),
    )
    .default([]),
  gates: z
    .record(
      z.string(),
      z.object({
        status: z.enum(["pending", "approved", "failed", "waived"]),
        note: z.string().optional(),
        at: z.string().optional(),
      }),
    )
    .default({}),
  /** Results from `sdd verify` keyed by stage id */
  verify_results: z
    .record(
      z.string(),
      z.object({
        ok: z.boolean(),
        /** pass | fail | not_run (absent in metas written before 0.17.3) */
        status: z.enum(["pass", "fail", "not_run"]).optional(),
        head_sha: z
          .string()
          .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
          .optional(),
        at: z.string(),
        results: z
          .array(
            z.object({
              name: z.string(),
              exitCode: z.number().nullable(),
            }),
          )
          .default([]),
      }),
    )
    .default({}),
  pr: z
    .object({
      number: z.number().optional(),
      url: z.string().optional(),
    })
    .optional(),
  /** Release branches that need a twin pull request for this change. */
  backport_targets: z.array(z.string().min(1)).default([]),
  /** Paths whose main vs twin patch may differ intentionally (path + reason). */
  backport_allowed_differences: z
    .array(
      z.object({
        path: z.string().min(1),
        reason: z.string().min(1),
      }),
    )
    .default([]),
  /** One record per backport target after `sdd backport open`. */
  backports: z
    .array(
      z.object({
        target: z.string().min(1),
        branch: z.string().min(1),
        base_sha: z.string().optional(),
        /** The branch the change was made against (for example origin/main). Its own commits start here. */
        base_ref: z.string().optional(),
        head_sha: z.string().optional(),
        merged: z.boolean().default(false),
        pr: z
          .object({
            number: z.number().optional(),
            url: z.string().optional(),
          })
          .optional(),
        waived: z
          .object({
            reason: z.string().min(1),
            at: z.string(),
          })
          .optional(),
        parity_ok: z.boolean().optional(),
        parity_checked_at: z.string().optional(),
      }),
    )
    .default([]),
  completed_at: z.string().optional(),
  /** Counts from the last `sdd next` or `sdd complete` check. */
  task_progress: z
    .object({
      tasks_checked: z.number().int().nonnegative(),
      tasks_unchecked: z.number().int().nonnegative(),
      checklist_ticked: z.number().int().nonnegative(),
      checklist_unticked: z.number().int().nonnegative(),
      recorded_at: z.string(),
    })
    .optional(),
});

export type Gate = z.infer<typeof GateSchema>;
export type ArtifactDef = z.infer<typeof ArtifactDefSchema>;
export type Stage = z.infer<typeof StageSchema>;
export type Workflow = z.infer<typeof WorkflowSchema>;
export type Config = z.infer<typeof ConfigSchema>;
export type ChangeMeta = z.infer<typeof ChangeMetaSchema>;
export type Complexity = "low" | "medium" | "high";
