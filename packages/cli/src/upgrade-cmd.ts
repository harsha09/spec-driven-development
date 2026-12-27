import { describeKept, upgradeProject } from "@structured-vibe-coding/core";
import { defineCommand } from "citty";
import { consola } from "consola";
import pc from "picocolors";
import { withProject } from "./project.js";

function upgradePositionalArgs(): string[] {
  const index = process.argv.indexOf("upgrade");
  if (index < 0) return [];
  const extras: string[] = [];
  for (const arg of process.argv.slice(index + 1)) {
    if (arg.startsWith("-")) continue;
    extras.push(arg);
  }
  return extras;
}

export const upgradeCmd = defineCommand({
  meta: {
    name: "upgrade",
    description:
      "Refresh unchanged SDD-generated workflows and templates; use --review for edited files",
  },
  args: {
    review: {
      type: "boolean",
      description:
        "Three-way merge upstream changes into customized files (never overwrites silently)",
      default: false,
    },
    "sidecar-new": {
      type: "boolean",
      description: "On merge conflicts, write <file>.new instead of editing the file in place",
      default: false,
    },
    "accept-local": {
      type: "boolean",
      description:
        "With --review: on customized pending files, keep on-disk content and advance the manifest base",
      default: false,
    },
  },
  async run({ args }) {
    const extras = upgradePositionalArgs();
    if (extras.length > 0) {
      consola.error(pc.red(`Unexpected argument(s): ${extras.join(" ")}`));
      consola.log(pc.dim("Usage: sdd upgrade [--review] [--sidecar-new] [--accept-local]"));
      process.exitCode = 2;
      return;
    }

    await withProject(async ({ root }) => {
      const review = args.review === true;
      const sidecarNew = args["sidecar-new"] === true;
      const acceptLocal = args["accept-local"] === true;

      if (sidecarNew && !review) {
        consola.error(
          pc.red(
            "`--sidecar-new` requires `--review` (writes `<file>.new` only during review merges).",
          ),
        );
        process.exitCode = 2;
        return;
      }
      if (acceptLocal && !review) {
        consola.error(pc.red("`--accept-local` requires `--review`."));
        process.exitCode = 2;
        return;
      }

      const result = await upgradeProject({
        projectRoot: root,
        review,
        sidecarNew,
        acceptLocal,
      });

      const reviewTouched = new Set(result.files.map((f) => f.path));
      const skipKeptLog = new Set([...result.refreshed, ...reviewTouched]);

      for (const path of result.refreshed) {
        consola.success(`${pc.cyan(path)} refreshed`);
      }
      for (const file of result.files) {
        if (file.action === "merged") {
          consola.success(`${pc.cyan(file.path)} merged with upstream`);
        } else if (file.action === "updated") {
          consola.success(`${pc.cyan(file.path)} updated`);
        } else if (file.action === "resolved") {
          consola.success(`${pc.cyan(file.path)} conflict resolved (manifest updated)`);
        } else if (file.action === "accepted-local") {
          consola.success(`${pc.cyan(file.path)} kept local version (manifest updated)`);
        } else if (file.action === "conflict") {
          consola.warn(`${pc.yellow(file.path)} has merge conflicts (markers left in file)`);
        } else if (file.action === "still-conflicted") {
          consola.warn(
            `${pc.yellow(file.path)} still has conflict markers — edit the file, then re-run \`sdd upgrade --review\``,
          );
        } else if (file.action === "sidecar") {
          const sidecarPath = `${file.path}.new`;
          const hint =
            file.detail ??
            `compare ${sidecarPath}, edit this file, delete the sidecar, then re-run \`sdd upgrade --review\` (or \`--accept-local\`)`;
          consola.warn(
            `${pc.yellow(file.path)} conflict — merged body written to ${pc.cyan(sidecarPath)}`,
          );
          consola.log(pc.dim(hint));
        } else if (file.action === "sidecar-exists") {
          consola.warn(
            `${pc.yellow(file.path)} ${pc.dim(file.detail ?? "sidecar .new already exists")}`,
          );
        } else if (file.action === "missing-base") {
          consola.warn(`${pc.yellow(file.path)} ${pc.dim(file.detail ?? "base snapshot missing")}`);
        }
      }
      for (const kept of result.kept) {
        if (skipKeptLog.has(kept.path)) continue;
        consola.log(pc.dim(describeKept(kept)));
      }

      const changed = result.refreshed.length > 0 || result.files.length > 0;
      if (!changed && result.ok) {
        const n = result.customizedKept;
        const label = n === 1 ? "customized file kept" : "customized files kept";
        consola.success(`SDD templates up to date (${n} ${label})`);
      }

      if (!result.ok) {
        process.exitCode = 1;
      }
    });
  },
});
