---
title: Change packs and product memory
description: How sdd separates PR-scoped change packs from durable product memory — discovery vs delivery packs, greenfield promote, and constitution.
---

# Change packs and memory

Long wikis get ignored. Chat disappears. Reviews need something in the middle.

**`sdd` keeps two kinds of notes:**

1. **Change pack** — for *this* task or PR (short-lived, easy to review)  
2. **Memory** — for product truths that should last (keep it short)

After work finishes, copy lasting rules into `memory/constitution.md` when they truly matter. The refine command never rewrites constitution for you.

**Pack = this work. Memory = product law.**

### Why markdown (not a binary store)?

Specs can look long, but **git markdown is the right default**:

- Reviewable in PRs next to code  
- Works offline with any editor  
- Agents and humans share the same files  
- No second database to sync  

Save **tokens on product source code** with `sdd context` (local AST) or **external MCP sources** ([guide](../guides/mcp)), not by inventing a private format for intent/design.

## Open questions

A spec can carry one `Open questions` list. Each entry has an id, the question, an owner (a person or a role), an answer, and a status: `open`, `answered`, `needs-owner-call`, or `deferred`. A deferred entry needs a `reason`. An answered entry can point at a decision record with `decision: <id>`.

Edit the block in the spec, or keep the same fields in `open-questions.yaml` in the change pack:

```markdown
## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer:
  status: open
```

A spec with no `Open questions` section still works. `sdd check` lists the entries. `sdd status` shows deferred questions and their reasons. Leaving the spec, and moving into the plan, stops while any question is `open` or `needs-owner-call`, or while a deferred question has no reason. The stop names the question and its owner. If `open-questions.yaml` is present and is not valid YAML, `sdd check` and the planning gate fail with that parse error. Answers from the clarify step are written onto this same list.

## Requirement confidence

A requirement can carry `confidence: high`, `medium`, or `low`. The field is optional. Levels are case-insensitive (`High` and `HIGH` count as `high`). A spec that omits the field still works. An empty `confidence:` means unset, and a requirement with no confidence is counted as unset.

On `feature.md` and `intent.md`, put each requirement in the `Requirements` list:

```markdown
## Requirements

- id: R1
  text: Export the filtered report as CSV.
  confidence: low
  reason: Archived-row policy is not settled.
  question: Q1
  follow-up:

## Open questions

- id: Q1
  question: Does export include archived rows?
  owner: planner
  answer:
  status: deferred
  reason: Decide after the first export ships.
```

`reason` is optional. Link a `low` item to an open question (`question: Q1`), a decision (`decision: <id>`), or a `follow-up` note. A nested `- confidence: low` under a requirement belongs to that requirement. Explicit ids stay as written. `R1` and `R-1` name the same requirement, including when a plan, design, or task links that id. Requirements with no id take the next free `R1`, `R2`, … skipping reserved ids. Two identical explicit ids, including `R1` with `R-1`, make `sdd check` fail. On `requirements.md`, the same values can sit in the Confidence, Reason, and Question columns. A dedicated `confidence:` field accepts only `high`, `medium`, or `low`. The same words in requirement prose stay prose. An inline level is metadata only when it is the last word, so `, confidence: low (see Q1)` stays prose. Prose that ends in `confidence: high` is read as metadata.

`sdd status` counts requirements by confidence. `sdd check` lists each requirement and warns when a `low` item has no linked open question or follow-up. Plans and tasks that name a requirement id show that id with its confidence. A stage gate can set `low_confidence_attention: true` so leaving the stage asks a reviewer to look at the `low` items. That flag is off unless the workflow sets it.

## Layout

```text
memory/index.md            ← map (stable)
memory/constitution.md
memory/product.md          ← after greenfield (from vision)
memory/requirements.md     ← after greenfield
memory/features.md         ← product backlog; sdd backlog start F-001
memory/architecture.md
changes/<id>/              ← this PR’s specs + meta.yaml
.sdd/protocol.md           ← process rules for agents
.sdd/active-context.md
```

| | |
|--|--|
| **Packs** | Every change via `sdd new` or `sdd greenfield` / `sdd backlog start` |
| **Memory** | Durable truths only — promote after complete (greenfield auto-promotes product spine) |
| **Shared trail** | Agents and humans read the same files for *this* change |

## Two kinds of packs

| Kind | How it starts | What it produces |
|------|---------------|------------------|
| **Discovery (greenfield)** | `sdd greenfield "idea"` | Vision, requirements, `F-NNN` backlog, architecture → promoted into `memory/` on complete |
| **Delivery (feature / hotfix / …)** | `sdd new "…"` or `sdd backlog start F-001` | Specs + code for one PR-sized slice |

Greenfield does **not** implement the whole product in one pack. It writes the product spine; each backlog row becomes its own delivery pack.

## Related

- [Greenfield guide](../guides/greenfield)  
- [First change tutorial](../tutorials/first-change)  
- [Refine](../guides/refine)  
