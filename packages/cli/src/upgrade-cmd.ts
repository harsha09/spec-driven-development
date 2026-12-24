import { describeKept, upgradeProject } from "@structured-vibe-coding/core";
import { defineCommand } from "citty";
import { consola } from "consola";
import pc from "picocolors";
import { withProject } from "./project.js";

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
  },
  async run({ args }) {
    await withProject(async ({ root }) => {
      const result = await upgradeProject({
        projectRoot: root,
        review: args.review === true,
        sidecarNew: args["sidecar-new"] === true,
      });
      for (const path of result.refreshed) {
        consola.success(`${pc.cyan(path)} refreshed`);
      }
      for (const file of result.files) {
        if (file.action === "merged") {
          consola.success(`${pc.cyan(file.path)} merged with upstream`);
        } else if (file.action === "updated") {
          consola.success(`${pc.cyan(file.path)} updated`);
        } else if (file.action === "conflict") {
          consola.warn(`${pc.yellow(file.path)} has merge conflicts (markers left in file)`);
        } else if (file.action === "sidecar") {
          consola.warn(
            `${pc.yellow(file.path)} conflict — merged body written to ${pc.cyan(file.detail ?? `${file.path}.new`)}`,
          );
        }
      }
      for (const kept of result.kept) {
        consola.log(pc.dim(describeKept(kept)));
      }
      if (!result.ok) {
        process.exitCode = 1;
      }
    });
  },
});
