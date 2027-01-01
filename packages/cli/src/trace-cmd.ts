import { resolveChangeId, runTraceCommand } from "@structured-vibe-coding/core";
import { defineCommand } from "citty";
import { withProject } from "./project.js";

export const traceCmd = defineCommand({
  meta: {
    name: "trace",
    description: "Print the requirement to test matrix for the active change",
  },
  args: {
    change: { type: "string", description: "Change id", alias: "c" },
    json: { type: "boolean", description: "Print the matrix as JSON", default: false },
  },
  async run({ args }) {
    await withProject(async ({ root, config }) => {
      const id = await resolveChangeId(root, config, args.change);
      const result = await runTraceCommand(root, config, id, args.json === true);
      if (result.stdout.length > 0) {
        process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
      }
      if (result.exitCode !== 0) process.exit(result.exitCode);
    });
  },
});
