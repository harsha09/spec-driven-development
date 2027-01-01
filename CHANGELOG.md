# Changelog

Release notes for each version are also generated on the GitHub Releases page when a version is published. This file keeps the notes that need more than a line, such as a compatibility window.

## 0.26.0 (01/01/2027)

### Behaviour changes for existing projects

- **Open questions block planning.** A spec question marked `open`, `needs-owner-call`, or `deferred` with no reason now blocks leaving the spec and starting the plan. `sdd check` lists them, and a malformed `open-questions.yaml` is an error instead of being ignored. Specs with no Open questions section still advance as before (#207).
- **Unchecked boxes block.** Unticked tasks and verify checklist items now block `sdd next` and `sdd complete`. Use `--allow-unchecked`, or set `policy.task_checks: warn`, to override (#197).
- **Sandbox verify.** With a sandbox open, a stage that names verify commands needs a passing `sdd verify` log at the sandbox HEAD before it can complete. Stock workflows with no verify commands still complete (#209, #210).
- Unknown commands and flags now exit with code 2 (#180). The `sdd search` and `sdd workflows` defaults changed (#195).
- Gate verdicts store the head SHA. `sdd gate status` and `sdd merge` refuse a stale, failed, or missing required gate (#174).

### New

- **`plan` workflow** for planning-only changes: spec, plan, tasks and review, with a hard review gate. Workflows with no implement stage treat open task boxes as a handoff list (#206). Existing projects get `plan.yaml` from `sdd upgrade` or `sdd init --here --force`; customized files are kept.
- **Sandbox commands:** `sdd sandbox run`, `stop`, `inspect` and `prune`, and the `run_in_sandbox` role action. Each run stores its output, exit code and HEAD (#208, #209).
- `sdd templates diff` and `sdd upgrade --review` for edited defaults (#205), `sdd templates status` (#168).
- Persona-based acceptance tests and a forbidden personal-data guard (#204).
- Skip all optional clarify and brainstorm stages in one command (#203).
- A feature stage-to-file map and stage-aware artifact hints (#201).
- Plain `sdd metrics` finds sessions on its own (#166), and `sdd doctor` detects missing native modules (#172).
- `sdd go` asks clarifying questions from a gap check, capped per workflow, with proposed defaults (#167).
- Domain rulings can be recorded as linkable decision records with `sdd decision add` and `sdd decision show` (#169).
- Backport twins: `sdd backport open`, `check`, and `waive`, with a parity check against the main-line change (#175).
- Review and sign-off templates include Verdict, Severity, and SHA (#179).
- `sdd list` prints each change id, status, and title. `sdd --version` and `sdd doctor` compare the installed build with `.sdd/sdd-pin.yaml` (#197).

### Fixed

- `--no-agent` commands exit once the change is saved (#196).
- Sandbox lease locking: a stale lock is claimed safely, and prune never drops a sandbox that is still opening (#208).
- A failed human gate now names `sdd team signoff` instead of `sdd gate approve` (#171).
- A role created from a template shows as stock until the file is edited (#176).
- `sdd merge` passes an explicit merge method (`--merge` by default; `--method` can choose squash or rebase) (#177).
- Backport twins cherry-pick only the change commits, with `-x` so each twin commit names its source (#178).
- Linux x64 install no longer fails when the optional GPU archive returns 404; the CPU build stays in place (#198).
- `sdd new` and `sdd next` leave a tracked `.sdd/protocol.md` unchanged (#197).

## 0.25.0 (19/11/2026)

### Changed

- **One reply family: every reply has a `kind`.** Each prompt now asks for one JSON object with a `kind` (`draft`, `question`, `critique`, `revision`, `post`, `objection`, `agree`, `block`, `plan`, `tool`, `check`, `ask`, `done` or `plan_tree`) and offers only its own kinds. The prompts and their snapshots show the new shape. A room entry's `type` and a loop step's `step` are now `kind`. A question is `{"kind": "question", "text": "..."}` instead of a text that starts with `Question:`. The list is in [Prompts and reply kinds](docs/maintainers/prompts.md).
- `docs/examples/role-model.mjs` replies in the new shape.

### Compatibility window

- **The old reply shapes are still accepted for one minor release.** A reply with no `kind`, a room entry with `type`, and a loop step with `step` (and the older loop aliases `stop`, `act` and a bare `{"text": ...}`) are read as before, so an `SDD_ROLE_MODEL` adapter written for the old prompts keeps working. They are removed in the next minor release after this one, or later, and only if the logs show no hits. Update a model adapter to send `kind` before then.
- **Each old shape that is read is logged once per run** as a `legacy_shape` line. A role run, a loop run, a hand-off and a network owner write it to their run log. A room round, a lead plan and `sdd go` write it to `.sdd/role-runs/legacy-shapes.jsonl`.
- A reply that has a `kind` is never read as an old shape. A `kind` the prompt did not offer gets one repair try, like any other reply that is not valid.
