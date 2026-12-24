# Personas and the personal-data guard

Acceptance work should use **synthetic personas**, not real customer records. SDD gives you a personas folder, a **Persona** column in acceptance templates, and an optional guard that fails when a forbidden literal appears in git-tracked files—without printing that literal.

## Personas

After `sdd init`, project personas live in `.sdd/personas/`. Each persona is one YAML file; the `id` field must match the file name (`alice.yaml` → `id: alice`).

Shipped examples use generic names only (Alice, Bob, Persona A). Copy or replace them for your product domain.

Per-change personas can live in `changes/<change-id>/personas/`. `sdd check` merges project and change personas when validating references.

### Optional schema

`sdd init` copies an example schema to `.sdd/personas/personas.schema.json`. To turn validation on, set in `.sdd/config.yaml`:

```yaml
personas:
  schema_file: personas/personas.schema.json
```

The path is relative to `.sdd/`. If `schema_file` is set and that file is missing or invalid JSON, `sdd check` fails with a clear message.

When the schema file is present, each persona YAML file is validated against it in addition to the built-in `id` requirement.

### Acceptance tables

Templates include a **Persona** column:

| Artifact | Location |
|----------|----------|
| `acceptance.md` | patch workflow |
| `local-test-plan.md` | verify stage |
| `design.md` | feature / enterprise workflows |

Reference persona ids in that column. `sdd check` fails when a name is not defined under `.sdd/personas/` or the active change's `personas/`.

## Forbidden personal data

Keep a list of strings that must never appear in committed files—real names, account ids, tokens from a customer case, and so on.

1. Create `.sdd-forbidden-terms.local` at the **repository root** (one term per line; lines starting with `#` are comments). Add `.sdd-forbidden-terms.local` to your project's `.gitignore` so the list is never committed—this repository already ignores that filename.
2. Or set `SDD_FORBIDDEN_TERMS` (comma-separated terms on non-comment lines; whole lines starting with `#` are ignored) in your environment.

Configure paths in `.sdd/config.yaml`:

```yaml
forbidden_data:
  enabled: true
  local_file: .sdd-forbidden-terms.local
  env_var: SDD_FORBIDDEN_TERMS
```

When no terms are configured, the guard is a no-op.

### What runs the guard

- **`sdd check`** — scans **git-tracked** files for forbidden literals. On a match it prints `forbidden personal data: path/to/file:line` and **never** prints the matched value.
- **Pre-commit** — in your own repo, run `sdd check` (or the forbidden-data portion) from a husky hook once SDD is initialized. **This** repository also runs `pnpm check:forbidden-data`, which reuses the same guard implementation for contributors who configure local terms.

### Off-repo real cases

Use a real customer case only as a **local** check:

1. Put the sensitive strings in `.sdd-forbidden-terms.local` (never commit).
2. Reproduce the case against a private environment or fixture **outside** the repo.
3. Commit only synthetic personas and generic acceptance rows.

If a forbidden term appears in a tracked fixture, `sdd check` and pre-commit fail with file and line only—fix or remove the data before pushing.