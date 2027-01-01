# `@structured-vibe-coding/cli`

**sdd** (**Structured Vibe Coding**) — local **Spec-Driven Development CLI** for you and your **AI coding agent**.

Keep intent, design, and verify notes **in git**, not only in chat. Hotfix, greenfield product spine, or enterprise ARB — same CLI.

**npm:** https://www.npmjs.com/package/@structured-vibe-coding/cli  
**Docs:** https://harsha09.github.io/spec-driven-development/  
**Start:** https://harsha09.github.io/spec-driven-development/tutorials/first-change/

## Install

```bash
npm install -g --allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core @structured-vibe-coding/cli
# or
npx @structured-vibe-coding/cli --help
```

Current npm skips dependency install scripts unless you allow them. `better-sqlite3` and `onnxruntime-node` need those scripts. `@structured-vibe-coding/core` also runs a postinstall (`ensure-onnx-cpu`) that keeps the CPU fallback. On Linux x64 the `onnxruntime-node` script also tries an optional GPU archive. A 404 from that archive does not stop this install; the CPU build is already in the package. `sdd doctor` loads both and, when one is missing or not built, prints:

```bash
npm install -g --allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core @structured-vibe-coding/cli
```

If doctor still reports `onnxruntime-node` missing, reinstall the CPU build:

```bash
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install -g --allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core @structured-vibe-coding/cli
```

To allow them for later global installs, then install again:

```bash
npm config set allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core --location=user
```

Binary: **`sdd`**

## Quick start

```bash
cd my-app
sdd setup --ai copilot          # or grok | claude | ollama | kilo
# press Enter through the pieces
sdd go "Add expense CSV export"
# answer each question, then the next role drafts its stage
```

`sdd setup --yes --ai copilot` writes the host and the three duties without the questions. `sdd setup --step model` comes back to one piece.

`sdd init --here --ai copilot` then `sdd new "…" -w feature -y` is the same host when you want to walk the stages yourself.

Setup writes three roles when the folder has none. The planner plans, the architect names the modules, and the builder builds the change pack. Each one follows the stages of the workflow you name, and `sdd go` hands the next stage to the next role. What they are, why that helps, and how to set up a software team: https://harsha09.github.io/spec-driven-development/guides/roles/

**New product:**

```bash
sdd greenfield "Team expense tracker for remote startups"
sdd backlog list && sdd backlog start F-001
```

## External MCP sources (sdd as client)

Attach org design systems, libraries, or AST engines so **sdd pulls context** at the right stage:

```bash
sdd mcp sources add \
  --id design-system \
  --command npx --arg -y --arg @acme/design-system-mcp \
  --stages design,implement \
  --tool search_components \
  --tool-arg query={{query}}

sdd mcp sources list
sdd mcp fetch --query "primary button"
```

See: https://harsha09.github.io/spec-driven-development/guides/mcp/

## Name a team (optional)

The quick start does not need this.

```bash
sdd team init --template software
sdd team show
sdd role room
sdd role room post "The list stays empty when the query is blank."
```

`sdd role room` prints the active change. `sdd role room <change-id>` prints that change. `sdd role room --stage <stage>` and `sdd role room --stage=<stage>` print that stage. On `post`, `--change` and `--stage` select the file. A bot run can read, search, run one allowlisted check, write, and commit on its own branch. The check result is `changes/<id>/evidence/<sha>.json`. Push and merge stay with a person.

https://harsha09.github.io/spec-driven-development/reference/cli/

## Docs

| Topic | Link |
|-------|------|
| Start in 10 minutes | https://harsha09.github.io/spec-driven-development/tutorials/first-change/ |
| MCP sources | https://harsha09.github.io/spec-driven-development/guides/mcp/ |
| Simple feature | https://harsha09.github.io/spec-driven-development/guides/simple-feature/ |
| CLI | https://harsha09.github.io/spec-driven-development/reference/cli/ |
| Roles and duties | https://harsha09.github.io/spec-driven-development/guides/roles/ |

## License

MIT
