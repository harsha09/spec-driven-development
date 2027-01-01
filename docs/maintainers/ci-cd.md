---
title: sdd CI and manual npm release
description: GitHub Actions for this repo only. Tests run on pull requests. The docs site rebuilds when docs changes hit main. npm publish stays manual. The test suite runs on Node 20 and Node 24. A macOS job runs the sandbox and lease tests on Node 24. Node 24 is recommended. Not long-term support for Node 20.
---

# CI/CD

GitHub Actions pipelines for continuous integration and **manual-only npm releases**. No push, merge, tag or GitHub Release ever publishes to npm.

## Runtime

- Root, core, and CLI `engines.node` are `>=20`. Node 20+ (24 recommended). `sdd doctor` warns on Node.js 20–23 and fails only below 20. Node 20–23 works but isn't recommended; Node 24 is recommended. The test suite runs on Node 20 and Node 24. This is not long-term support for Node 20. `onnxruntime-node` is not built during install: its Linux script downloads an optional GPU archive. The CPU build is already in the package.
- **CI tests** run on Node.js 20 and Node.js 24 on Ubuntu. A macOS job on Node.js 24 builds and runs the sandbox and lease tests, which read process command lines with `ps`. The docs site and the manual release workflow stay on Node.js 24.
- Actions: `actions/setup-node@v5`, `actions/checkout@v5`, `upload-artifact@v5`, `softprops/action-gh-release@v3` (release and docs use the Node 24 runtime)
- **pnpm**: `pnpm/action-setup@v4` **before** `setup-node`, with `package-manager-cache: false`  
  (`setup-node@v5` otherwise looks for `pnpm` too early and fails with “Unable to locate executable file: pnpm”)

## Local pre-commit (husky)

After `pnpm install`, a **pre-commit** hook runs `pnpm typecheck`, `pnpm lint`, and `pnpm check:forbidden-data` (the personal-data guard when `.sdd-forbidden-terms.local` or `SDD_FORBIDDEN_TERMS` is set). Config lives in repo root `.husky/pre-commit`. Skip once with `git commit --no-verify` or `HUSKY=0`.

## Workflows

| Workflow | File (repo root) | When | What |
|----------|------------------|------|------|
| **CI** | `.github/workflows/ci.yml` | PR / push to `main` | Ubuntu: build, test, typecheck, CLI smoke, npm pack dry-run. macOS: sandbox and lease tests on Node 24. No secrets, never publishes |
| **Docs site** | `.github/workflows/docs.yml` | Push to `main` affecting `docs/**` | VitePress → GitHub Pages (`gh-pages`). Never touches npm |
| **Release (manual)** | `.github/workflows/release.yml` | **Manual only** (`workflow_dispatch`) | Verify QA-passed `sha` → bump → test → **npm publish** → release commit + tag → GitHub Release |

`release.yml` is the **only** workflow that can publish to npm, and it has no `push`, tag or `release` trigger. The old `release-on-push.yml` (auto-publish on every push to `main`) was removed.

## Manual release (the only way to publish)

### Before you run it

1. QA passes the packed tarballs built from a specific commit on `main` (see "Build from a SHA" below).
2. That commit must be **`main` HEAD**. If anything landed after it, QA the new HEAD first.

### Run

**Actions → Release (manual) → Run workflow**, with the branch set to **`main`**:

| Input | Required | Meaning |
|-------|----------|---------|
| `sha` | **yes** | Full 40-character commit SHA that QA passed. Must equal `main` HEAD when you dispatch |
| `bump` | no (`auto`) | `auto` (conventional commits since the last tag), `patch`, `minor`, `major` |
| `npm_tag` | no (`latest`) | npm dist-tag |
| `dry_run` | no (`false`) | Runs the gates, bump, build, test and smoke only. No npm publish, push, tag or GitHub Release |
| `skip_publish` | no (`false`) | Skips npm publish when the bumped version is already on both packages. Still commits, tags, and creates the GitHub Release. Use this to finish a run that published and then stopped |

CLI equivalent:

```bash
gh workflow run release.yml --repo harsha09/spec-driven-development --ref main \
  -f sha=<40-char QA-passed sha> -f bump=auto
```

### What it checks, then does

```text
dispatched from main?                         else fail
sha is 40-char hex and exists?                else fail
git merge-base --is-ancestor sha origin/main  else fail ("not on main")
sha == origin/main HEAD?                      else fail ("main has moved", lists the extra commits)
        ↓
git checkout --detach <sha>   (exactly that commit)
        ↓
bump root + core + cli versions together (auto from commits since last tag, or forced)
rewrite CLI **X.Y.Z** and @structured-vibe-coding/cli@X.Y.Z in README.md and docs/tutorials/first-change.md
        ↓
build + typecheck + test + CLI smoke
        ↓
if both packages already have this version, patch-bump until one is free
if only one package has it, keep the version and publish the other
re-check origin/main is still <sha>           else fail, nothing published
        ↓
npm publish @structured-vibe-coding/core, then @structured-vibe-coding/cli
        ↓
wait up to about 15 minutes with backoff for npm view; if the version is still hidden, warn that npm is still processing and continue
        ↓
commit chore(release): vX.Y.Z [skip release] with the package.json files and those two docs, tag vX.Y.Z, push (fast-forward)
        ↓
GitHub Release vX.Y.Z (generated notes)
```

**Why `sha` must equal `main` HEAD.** It is the simplest rule that guarantees the published code is exactly what QA tested, and that the release commit fast-forwards `main`. If `main` moved after QA (even only by docs), QA the new HEAD and dispatch with that SHA. The run also stops before publishing if `main` moves during the run.

**Why there is no GitHub Release trigger.** The workflow creates the GitHub Release itself. A `release: published` trigger would be a second publishing path that skips the `sha` gate (anyone drafting a release in the UI would publish whatever the tag points at).

### How the bump type is chosen (`bump: auto`)

From commit subjects **since the last git tag**:

| Commits contain | Bump |
|-----------------|------|
| `BREAKING CHANGE` or `feat!:` / `fix!:` | **major** |
| `feat:` / `feat(scope):` | **minor** |
| anything else (fix, chore, docs, …) | **patch** |

### “There are no new packages that should be published”

Both packages already have this version. `scripts/ensure-unpublished-version.mjs` patch-bumps until one package is free. When only one package has the version, the publish script skips that package and publishes the other. After a successful publish, `npm view` is retried for up to about 15 minutes with backoff, because the registry can accept a version and still hide it from `npm view`. If the version is still hidden after that wait, the script warns that npm is still processing and the workflow continues to the release commit, tag, and GitHub Release. A publish that itself failed still stops the job.

If a previous run published the version and then stopped before the commit, tag, or GitHub Release, dispatch again with the same QA-passed `sha` and `skip_publish: true`. The bump recreates that version. The run checks that both packages already show it on npm, skips publish, and finishes the commit, tag, and GitHub Release.

### Build from a SHA without publishing (QA / pinned consumers)

```bash
git worktree add --detach /tmp/sdd-$SHA $SHA && cd /tmp/sdd-$SHA
pnpm install --frozen-lockfile
node scripts/bump-version.mjs --set "0.0.0-sha.$(git rev-parse --short=12 HEAD)"   # local only
pnpm build
(cd packages/core && pnpm pack --pack-destination /tmp/sdd-pack)
(cd packages/cli  && pnpm pack --pack-destination /tmp/sdd-pack)
npm i -g --prefix "$PREFIX" /tmp/sdd-pack/*-core-*.tgz /tmp/sdd-pack/*-cli-*.tgz   # both in one command
```

The packed cli pins core at the exact same version, so install both tarballs together. The unique `-sha.` version means a cli-only install fails loudly instead of pulling a different core from npm.

### Local version scripts

```bash
pnpm version:bump    # auto from commits since last tag
pnpm version:patch
pnpm version:minor
pnpm version:major
node scripts/bump-version.mjs --set 1.0.0
```

The bump also rewrites the exact `CLI **X.Y.Z**` and `@structured-vibe-coding/cli@X.Y.Z` strings in `README.md` and `docs/tutorials/first-change.md`, so the released-version test still matches `packages/cli/package.json`. Other version mentions stay as they are. The release commit includes those two doc files with the three `package.json` files.

---

## One-time setup

1. **npm scope**  
   Packages are `@structured-vibe-coding/core` and `@structured-vibe-coding/cli`. Own that org/scope on npm, or rename packages.

2. **Secret `NPM_TOKEN`** (you already added this)  
   - Use a **Granular Access Token** (recommended in 2026+) with **Read and write** permission for Packages.  
   - Limit it to the `@structured-vibe-coding` packages you maintain (or "All packages you maintain").  
   - Classic tokens that bypass 2FA are being restricted for direct publishing.  
   - Repo → Settings → Secrets and variables → Actions → `NPM_TOKEN`

3. **Workflow permissions**  
   Repo → Settings → Actions → General → **Workflow permissions**:  
   - Allow **Read and write** permissions (so the bot can push the release commit + tags)

4. **Publishing**  
   Only by running **Release (manual)** with a QA-passed `sha` (see above). Pushing to `main` never publishes.

---

## Docs site (GitHub Pages)

Public site: `https://harsha09.github.io/spec-driven-development/`

**Pages setting:** Deploy from branch **`gh-pages`** / **`/` (root)**.  
Do **not** use `main` + `/docs` (raw Markdown via Jekyll — broken nav and theme).

Workflow `.github/workflows/docs.yml` builds VitePress and publishes to **`gh-pages`**.

Local: `pnpm docs:dev` · `pnpm docs:build`

## CI (every PR)

No secrets. Quality gate only. Ubuntu runs build, typecheck, the full test suite, CLI smoke, and npm pack dry-run on Node 20 and Node 24. macOS runs Node 24, reuses the pnpm cache, builds, and runs the sandbox and lease tests so the `ps` holder listing is covered. Does **not** publish npm.

---

## Install after a successful release

```bash
npm install -g --allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core @structured-vibe-coding/cli
sdd --help
sdd doctor
```

Current npm skips dependency install scripts unless you allow them. `better-sqlite3` and `onnxruntime-node` need those scripts. `@structured-vibe-coding/core` also runs a postinstall (`ensure-onnx-cpu`) that keeps the CPU fallback. To allow them for later global installs, then install again:

```bash
npm config set allow-scripts=better-sqlite3,onnxruntime-node,@structured-vibe-coding/core --location=user
```

---

## Troubleshooting

| Issue | Fix |
|-------|-----|
| Release run fails "main has moved" | Something landed on `main` after the QA'd commit. QA the new HEAD and dispatch with that SHA |
| Release run fails "not on main" | The `sha` is from a branch or was rebased away. Use a commit on `main` |
| Cannot push release commit | Enable **Read and write** workflow permissions |
| `403` or `E404` npm publish | Token lacks write permission for the `@structured-vibe-coding` scope **or** you are using a classic npm token that bypasses 2FA (npm is restricting these for publishing). Create a **Granular Access Token** with "Read and write" for Packages (scoped to packages you maintain), store it as the `NPM_TOKEN` secret, and re-run. See the script output for the exact npm guidance link. |
| Version already on both packages | The workflow patch-bumps until one package is free, or dispatch with a higher `bump`. To finish the commit, tag, and GitHub Release for a version that is already on npm, dispatch with `skip_publish` |
| `npm view` misses a version that just published | The publish script waits up to about 15 minutes with backoff and then warns that npm is still processing. The release commit, tag, and GitHub Release still run. A version already on one package is skipped and the other package still publishes |

---

## Related

- [`scripts/bump-version.mjs`](https://github.com/harsha09/spec-driven-development/blob/main/scripts/bump-version.mjs) — shared bump logic, including the README and first-change version strings  
- [Product roadmap](https://github.com/harsha09/spec-driven-development/blob/main/ROADMAP.md) — P0–P3 priorities, meaning/non-goals for implementers (not CI-specific)  

