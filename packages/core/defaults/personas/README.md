# Personas

Synthetic people or accounts for acceptance cases. Reference them by `id` in the **Persona** column of acceptance and test tables.

Each file is one persona (`alice.yaml`, `bob.yaml`, …). The `id` field must match the file name without the extension.

Optional validation: use the bundled `personas.schema.json` in this folder and set `personas.schema_file: personas/personas.schema.json` in `.sdd/config.yaml` (path relative to `.sdd/`).

Per-change personas can live in `changes/<change-id>/personas/` and are merged with these project personas for checks.

Keep real customer data out of this folder. Use a local forbidden-values list (see `docs/guides/personas-and-data-guard.md`) for off-repo checks.