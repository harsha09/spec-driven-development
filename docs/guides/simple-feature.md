---
title: Build a simple feature with sdd
description: Friendly step-by-step for shipping a normal product feature with sdd — short notes, clear stages, then code and verify.
---

# Build a simple feature

You’re shipping a **real feature**, not a one-line typo. You want a short plan next to the PR — without a heavy enterprise process.

| | |
|--|--|
| **Best for** | Normal product work on an existing app |
| **You’ll get** | A folder under `changes/` + code + a local check |
| **First time with sdd?** | Do the [10-minute tutorial](../tutorials/first-change) first |

Brand-new product from a one-liner? → [Greenfield](./greenfield), then come back (or use `sdd backlog start F-001`).

---

## How stages map to files

CLI stage names and everyday words (`spec`, `plan`, …) do not always match filenames. For workflow `feature`:

| You mean | Stage id | File |
|----------|----------|------|
| Spec | `intent` | `feature.md` |
| Plan | `design` | `design.md` |
| Tasks | `tasks` | `tasks.md` |
| Implement | `implement` | *(no artifact — edit application code)* |
| Verify | `local_verify` | `local-test-plan.md` and `local-test-results.md` |

Optional stages before or after the required steps write `clarify-*.md` or `brainstorm.md` when you need them. Skip any optional stage with `sdd skip <stage> -r "…"` while you are still on an earlier stage.

When `sdd next` blocks on an empty template, the error names the **stage id** and **file** you must edit, with hints that match that file (not the hotfix wording).

Keep unresolved items in the spec under `## Open questions`, with an id, owner, and status. `sdd next` will not move from the spec into the plan while a question is `open` or `needs-owner-call`. A question deferred with a reason shows in `sdd status`. Specs that omit the section still advance. See [Open questions](../concepts/change-packs#open-questions).

Mark how sure each requirement is with `confidence: high`, `medium`, or `low` under `## Requirements`. Levels are case-insensitive. Leave the field off, or leave `confidence:` empty, when you do not need it. An inline level counts only when it is the last word. `sdd status` counts the levels. `sdd check` warns when a `low` requirement has no linked open question or follow-up. See [Requirement confidence](../concepts/change-packs#requirement-confidence).

---

## 1. One-time setup

```bash
cd your-app
sdd setup --ai copilot          # or grok | claude | ollama | kilo
sdd doctor
```

On a terminal, press Enter through `sdd setup`. It writes planner, architect, and builder when you have no roles yet, and installs the host you named with `--ai`. `sdd setup --yes --ai copilot` does that without the questions. The planner plans the feature, the architect names the modules, and the builder writes the tasks and the implementation note. `sdd go` hands each stage to the role that lists it. [Roles and duties](./roles) is the setup, including how to point those duties at this `feature` workflow. `sdd init --here --ai copilot` is the same host install when those roles are already here.

---

## 2. Start the feature

```bash
sdd new "Add CSV export for reports" -w feature -y
# or skip optional clarify/brainstorm stages at create:
sdd new "Add CSV export for reports" -w feature -y --skip-optional -r "lean path"
```

The title can also recommend a workflow if you omit `-w feature`.

---

## 3. Walk the stages

Optional stages can be skipped while you are still on intent. That does not move the stage.

```bash
sdd skip --optional -r "small change, optional stages not needed"

# replace feature.md
sdd next --no-agent
# replace design.md — see the skill pack when the note needs races, edge cases, and risks with mitigations
sdd next --no-agent
# replace tasks.md
sdd next --no-agent
# write the code
sdd next --no-agent
# on local_verify: real cases in local-test-plan.md and real results in local-test-results.md
sdd complete --no-agent
```

`sdd verify` is optional here. With no `verify.commands`, it prints NOT RUN and does not satisfy those two files.

---

## Record where your test data comes from

Do this so a later change can refresh every fixture, and no test quietly keeps old output.

In `local-test-plan.md`, under **Environment**, use the `Branch / flags / seed data:` line to list each saved fixture the cases use. For each one, write:

- the file path,
- where the data comes from (a script, a synthetic sample, or a one-time capture),
- the exact command that refreshes it.

~~~~markdown
- Branch / flags / seed data:
  - `tests/fixtures/report-sample.json`: synthetic sample; refresh with `npm run fixtures:refresh`
  - `tests/fixtures/report-large.json`: synthetic, 10k rows; refresh with `npm run fixtures:refresh -- --large`
  - `tests/fixtures/legacy-export.csv`: one-time capture, frozen; owner: QA lead; do not edit
~~~~

If a fixture cannot be rebuilt by a command, replace it with a synthetic sample, or mark it **frozen** with an owner, as in the last line. When an earlier change lands under yours, rerun every refresh command in this list before you run the tests again.

---

## Example `feature.md` (paste and edit)

```markdown
# Feature

Users need to download the current report as CSV for offline analysis.

## Users
Analysts who already can view the report in the app.

## Scope
- Export visible columns for the filtered result set
- Stream large results

## Non-goals
- PDF export
- Scheduled email of exports

## Success
Download completes for 10k rows without timeout; file opens in Excel.
```

::: warning Empty templates block you
`sdd next` wants real sentences (like above), not blank bullets. That’s intentional.
:::

---

## Handy extras

```bash
sdd refine                 # improve the current notes
sdd context --path … --symbol …   # focused code slices for the AI
sdd next --no-agent        # move stages without launching AI
```

---

## Related

- [Everyday loop](./everyday-loop)  
- [Greenfield](./greenfield)  
- [Enterprise path](./enterprise)  
- [Workflows](../reference/workflows)  
