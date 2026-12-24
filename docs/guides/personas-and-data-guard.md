# Personas and the personal-data guard

Acceptance work should use **synthetic personas**, not real customer records. SDD gives you a personas folder, a **Persona** column in acceptance templates, and an optional guard that fails when a forbidden literal appears in git-tracked files—without printing that literal.

## Personas

After `sdd init`, project personas live in `.sdd/personas/`. Each persona is one YAML file; the `id` field must match the file name (`alice.yaml` → `id: alice`).

Shipped examples use generic names only (Alice, Bob, Persona A). Copy or replace them for your product domain.

Per-change personas can live in `changes/<change-id>/personas/`. `sdd check` merges project and change personas when validating references.

### Optional schema

To enforce extra fields, add JSON Schema at `.sdd/personas.schema.json` (a copy of the bundled example is in the defaults) and set in `.sdd/config.yaml`:

```yaml
personas:
  schema_file: personas.schema.json
```

When `schema_file` is set, each persona file is validated against that schema in addition to the built-in `id` requirement.

### Acceptance tables

Templates include a **Persona** column:

| Artifact | Location |
|----------|----------|
| `acceptance.md` | patch workflow |
| `local-test-plan.md` | verify stage |
| `design.md` | feature / enterprise workflows |

Reference persona ids in that column. `sdd check` warns when a name is not defined under `.sdd/personas/` or the active change's `personas/`.

## Forbidden personal data

Keep a list of strings that must never appear in committed files—real names, account ids, tokens from a customer case, and so on.

1. Create `.sdd-forbidden-terms.local` at the repo root (already in `.gitignore`). One term per line. Lines starting with `#` are comments.
2. Or set `SDD_FORBIDDEN_TERMS` (comma or newline separated) in your environment.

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
- **Pre-commit** — this repository runs `pnpm check:forbidden-data` so the same scan runs before commit when terms are configured.

### Off-repo real cases

Use a real customer case only as a **local** check:

1. Put the sensitive strings in `.sdd-forbidden-terms.local` (never commit).
2. Reproduce the case against a private environment or fixture **outside** the repo.
3. Commit only synthetic personas and generic acceptance rows.

If a forbidden term appears in a tracked fixture, `sdd check` and pre-commit fail with file and line only—fix or remove the data before pushing.