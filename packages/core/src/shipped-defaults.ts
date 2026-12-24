import { join } from "pathe";
import { parse as parseYaml } from "yaml";
import { defaultTeamsDir, defaultTemplatesDir, defaultWorkflowsDir } from "./defaults.js";
import { listDirs, listFiles, pathExists, readText } from "./fs.js";
import { contentHash } from "./generated.js";
import { listTeamTemplates } from "./role/team.js";

async function defaultFiles(sourceDir: string, relativeDir = ""): Promise<string[]> {
  if (!(await pathExists(sourceDir))) return [];
  const files = (await listFiles(join(sourceDir, relativeDir))).map((file) =>
    [relativeDir, file].filter(Boolean).join("/"),
  );
  const nested = await Promise.all(
    (await listDirs(join(sourceDir, relativeDir))).map((dir) =>
      defaultFiles(sourceDir, [relativeDir, dir].filter(Boolean).join("/")),
    ),
  );
  return [...files, ...nested.flat()].sort();
}

async function readTeamTemplateName(projectRoot: string): Promise<string | null> {
  const teamPath = join(projectRoot, ".sdd", "team.yaml");
  if (!(await pathExists(teamPath))) return null;
  try {
    const raw = parseYaml(await readText(teamPath)) as { template?: unknown };
    return typeof raw?.template === "string" && raw.template.trim() ? raw.template.trim() : null;
  } catch {
    return null;
  }
}

export interface ShippedDefault {
  path: string;
  content: string;
  hash: string;
}

async function mapTree(sourceDir: string, prefix: string): Promise<Map<string, ShippedDefault>> {
  const map = new Map<string, ShippedDefault>();
  for (const relative of await defaultFiles(sourceDir)) {
    const content = await readText(join(sourceDir, relative));
    const path = `${prefix}/${relative}`;
    map.set(path, { path, content, hash: contentHash(content) });
  }
  return map;
}

/** Currently installed SDD defaults for workflows, templates, and known role files. */
export async function loadShippedDefaults(
  projectRoot: string,
): Promise<Map<string, ShippedDefault>> {
  const map = new Map<string, ShippedDefault>([
    ...(await mapTree(defaultWorkflowsDir(), ".sdd/workflows")),
    ...(await mapTree(defaultTemplatesDir(), ".sdd/templates")),
  ]);

  const preferred = await readTeamTemplateName(projectRoot);
  if (preferred) {
    const dir = join(defaultTeamsDir(), preferred, "roles");
    if (await pathExists(dir)) {
      for (const file of (await listFiles(dir)).filter((name) => name.endsWith(".md")).sort()) {
        const name = file.slice(0, -".md".length);
        const content = await readText(join(dir, file));
        const path = `.sdd/roles/${name}.md`;
        map.set(path, { path, content, hash: contentHash(content) });
      }
    }
  }
  for (const template of await listTeamTemplates()) {
    const dir = join(defaultTeamsDir(), template, "roles");
    if (!(await pathExists(dir))) continue;
    for (const file of (await listFiles(dir)).filter((name) => name.endsWith(".md"))) {
      const name = file.slice(0, -".md".length);
      const path = `.sdd/roles/${name}.md`;
      if (map.has(path)) continue;
      const content = await readText(join(dir, file));
      map.set(path, { path, content, hash: contentHash(content) });
    }
  }
  return map;
}
