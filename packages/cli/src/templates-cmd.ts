import {
  TemplateDiffPathError,
  collectTemplateDiffs,
  collectTemplateStatus,
  formatTemplateDiffReport,
} from "@structured-vibe-coding/core";
import { defineCommand } from "citty";
import { consola } from "consola";
import pc from "picocolors";
import { withProject } from "./project.js";

function printPathSuggestions(paths: string[] | undefined): void {
  if (!paths?.length) return;
  process.stderr.write(`Closest tracked paths:\n`);
  for (const path of paths) {
    process.stderr.write(`  ${path}\n`);
  }
}

const status = defineCommand({
  meta: {
    name: "status",
    description:
      "List workflow, template, and role files as stock, customized, outdated, or unknown",
  },
  args: {
    json: {
      type: "boolean",
      description: "Print machine-readable JSON",
      default: false,
    },
  },
  async run({ args }) {
    await withProject(async ({ root }) => {
      const report = await collectTemplateStatus(root);
      if (args.json) {
        process.stdout.write(`${JSON.stringify(report)}\n`);
        return;
      }
      for (const file of report.files) {
        consola.log(`${pc.cyan(file.path)}  ${file.state}`);
      }
      if (report.files.length === 0) {
        consola.log(pc.dim("No workflow, template, or role files found."));
      }
    });
  },
});

const diff = defineCommand({
  meta: {
    name: "diff",
    description:
      "Show upstream SDD changes since the recorded base, alongside local edits when customized",
  },
  args: {
    path: {
      type: "positional",
      description: "Optional project-relative path (e.g. .sdd/templates/intent.md or intent.md)",
      required: false,
    },
    json: {
      type: "boolean",
      description: "Print machine-readable JSON",
      default: false,
    },
  },
  async run({ args }) {
    await withProject(async ({ root }) => {
      const filter = args.path?.trim() || undefined;
      try {
        const report = await collectTemplateDiffs(root, filter);
        if (args.json) {
          process.stdout.write(`${JSON.stringify(report)}\n`);
          return;
        }
        if (filter && report.files.length === 0) {
          consola.log(pc.dim("No upstream changes for that path since the recorded base."));
          return;
        }
        process.stdout.write(formatTemplateDiffReport(report));
      } catch (err) {
        if (!(err instanceof TemplateDiffPathError)) throw err;
        if (args.json) {
          process.stdout.write(
            `${JSON.stringify({
              error: err.code,
              message: err.message,
              trackedPaths: err.trackedPaths ?? [],
            })}\n`,
          );
          process.exitCode = 1;
          return;
        }
        consola.error(pc.red(err.message));
        if (err.code === "unknown_path") printPathSuggestions(err.trackedPaths);
        process.exitCode = 1;
      }
    });
  },
});

export const templatesCmd = defineCommand({
  meta: {
    name: "templates",
    description: "Inspect shipped workflow, template, and role files against the manifest",
  },
  subCommands: { status, diff },
});
