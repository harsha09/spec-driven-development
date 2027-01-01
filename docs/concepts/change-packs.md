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

## Requirement ids

Give each requirement a stable id (`R-1`) and each acceptance case an id (`AC-1`). Tests name those ids with `req: R-1`, or list them in the change pack `trace.yaml`. `sdd trace` prints the matrix. `sdd check` reports a requirement with no test and a test that names an id the spec does not declare. A spec with no ids is unchanged. See [Spec-to-test traceability](../reference/cli#spec-to-test-traceability).

A spec with no `Open questions` section still works. `sdd check` lists the entries. `sdd status` shows deferred questions and their reasons. Leaving the spec, and moving into the plan, stops while any question is `open` or `needs-owner-call`, or while a deferred question has no reason. The stop names the question and its owner. If `open-questions.yaml` is present and is not valid YAML, `sdd check` and the planning gate fail with that parse error. Answers from the clarify step are written onto this same list.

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
