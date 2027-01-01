---
title: Customize sdd workflows
description: Shorten or extend one sdd change with skip and use, or ship your own workflow YAML under .sdd/workflows, without forking the CLI.
---

# Customize workflows

> Change process shape without forking the engine.

One fixed pipeline is either too heavy or too light. YAML packs in `.sdd/workflows/` plus per-change `skip` / `use` keep hotfixes short and let enterprise keep ARB when needed.

## This change only

```bash
sdd skip clarify_intent -r "scope clear"
sdd use feature -r "grew past hotfix"
```

## Project defaults

`.sdd/config.yaml` holds paths, `archive_on_complete`, and recommend settings. `policy.trace_checks` is `warn` or `strict` for spec-to-test gaps. `trace.tag`, `trace.allow`, and `trace.languages` set the test tag, the ids that may have no test, and the TypeScript, Rust, and Python file conventions.

Ship your own pack by copying a default workflow and editing stages and artifacts.

A stage can set `owner`, `collaborates`, and `items_from`. A gate can set `approvers`. `items_from` is one directory and one star in the file name, such as `tasks/T-*.md`. See [Built-in workflows](../reference/workflows) for the software-team example.

## Related

- [Layout reference](../reference/layout)  
- [First change tutorial](../tutorials/first-change)  
