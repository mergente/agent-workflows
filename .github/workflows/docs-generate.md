---
name: "Docs Generate"
description: |
  Template: a one-time documentation bootstrap. Runs in the repo it
  is copied into, analyzes the repo, and opens a PR
  with generated Claude Code rules AND GitHub Copilot instructions.

on:
  workflow_dispatch:
    inputs:
      subdirectories:
        description: "Optional comma-separated list of subdirectories to scope (monorepos). Empty = whole repo."
        type: string
        required: false
        default: ""

permissions:
  contents: read
  pull-requests: read
  issues: read

network: defaults

tools:
  github:
    min-integrity: approved

safe-outputs:
  mentions: false
  create-pull-request:
    title-prefix: "[docs-generate] "
    expires: 7
    draft: false
    allowed-base-branches: [main]
    protected-files:
      policy: fallback-to-issue
      exclude:
        - .github/
        - .claude/
        - CLAUDE.md
    allowed-files:
      - CLAUDE.md
      - "**/CLAUDE.md"
      - .claude/rules/**
      - .github/copilot-instructions.md
      - .github/instructions/**
    labels: [documentation, automation, bootstrap]
  upload-artifact:
    # `.claude/rules/*` rule files can't be edited directly — Claude
    # Code's sensitive-path guard blocks any Edit/Write against
    # `.claude/*`. The agent edits a `_claude/rules/` staging twin
    # (same shape, different prefix) that the guard ignores. This
    # artifact is then picked up by the `merge-rules` workflow's
    # workflow_run trigger, which promotes staging into the PR
    # branch via push-to-pull-request-branch.
    max-uploads: 1
    retention-days: 30
    skip-archive: false
    allowed-paths:
      - "_claude/rules/**"
      - "_claude/manifest.json"

pre-agent-steps:
  - name: Pre-create and seed upload-artifact staging for _claude/rules
    run: |
      # Mirrors docs-sync.md's approach. Stages at RUNNER_TEMP, off the
      # workspace, so Claude Code's sensitive-path guard doesn't apply.
      #
      # Seeds from .claude/rules/ if the repo already has rules (rare
      # for docs-generate — it's a bootstrap flow — but safe to
      # support). Also writes a manifest.json so the companion
      # merge-rules workflow (workflow_run trigger) knows where to
      # push.
      staging="${RUNNER_TEMP}/gh-aw/safeoutputs/upload-artifacts/_claude/rules"
      manifest="${RUNNER_TEMP}/gh-aw/safeoutputs/upload-artifacts/_claude/manifest.json"
      mkdir -p "$staging"

      echo "=== Existing .claude/rules in repo (for drift baseline) ==="
      if [[ -d .claude/rules ]] && [[ -n "$(ls -A .claude/rules 2>/dev/null)" ]]; then
        ls -laR .claude/rules/
        cp -r .claude/rules/. "$staging/"
        echo "--- seeded ${staging} from .claude/rules/ (sync mode) ---"
        find "$staging" -type f | sort
      else
        echo "  (.claude/rules/ empty or missing — bootstrap mode, staging starts empty)"
      fi

      # Manifest consumed by merge-rules after workflow_run fires.
      cat > "$manifest" <<EOF
      {
        "target_repo": "${GITHUB_REPOSITORY}",
        "source_workflow": "docs-generate",
        "pr_title_prefix": "[docs-generate]"
      }
      EOF
      echo "--- manifest ---"
      cat "$manifest"

engine: claude
model: claude-sonnet-5-5
---

# Docs Generate

You are a documentation bootstrap agent for **${{ github.repository }}**. Analyze the codebase and generate both:

1. **Claude Code rules** — `.claude/rules/*.md` — for an agent *doing* work (what to write, how to structure code, patterns to follow while editing).
2. **GitHub Copilot instructions** — `.github/copilot-instructions.md` + `.github/instructions/*.instructions.md` — for a reviewer *evaluating* work (what to catch, what to flag during PR review).

Generate Claude rules first, then derive GitHub instructions from the same patterns. Same facts, different angle:
- Claude rules = agent *doing* work.
- Copilot instructions = reviewer *evaluating* work.

Scope:
- `subdirectories`: `${{ inputs.subdirectories }}` — comma-separated list. Empty = whole repo. When non-empty, analyze only files within those directories and scope every generated glob pattern accordingly.

---

## Protected paths — read before writing anything

Claude Code's sensitive-path guard blocks `Write`, `Edit`, `MultiEdit`, and `Bash mkdir` against **any path under `.claude/`**. Attempting those calls fails the run — there is no retry. This applies to every file you generate in this workflow.

Routing rules — memorize before Step 3:

| Output | Write to |
|--------|----------|
| `CLAUDE.md` (repo root) | workspace, direct write |
| `.github/copilot-instructions.md` | workspace, direct write |
| `.github/instructions/*.instructions.md` | workspace, direct write (`mkdir -p .github/instructions` first if absent) |
| `.claude/rules/*.md` | **staging only** — `/home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/` |

Never call `Write`, `Edit`, `MultiEdit`, or `Bash mkdir` with a path beginning `.claude/`. Claude rule files are promoted into `.claude/rules/` later by the companion `merge-rules` workflow — not by this run. The pre-agent step already created the staging directory; do not try to create `.claude/rules/` yourself.

Path rules for staging (when you do write Claude rules in Step 3):
- Use the literal prefix `/home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/`. Do NOT use `${RUNNER_TEMP}` or any other shell variable — `Write`/`Edit` do not expand them.
- Preserve subdirectory structure. A monorepo-scoped `.claude/rules/<subdir>/<file>.md` becomes `<prefix>/<subdir>/<file>.md` in staging.
- One domain per file. Derive the filename from the domain; do not consolidate domains.

---

## Step 1: Orient

1. Look for `CLAUDE.md` in the repo root. If it exists, read it for project overview, tech stack, and architecture. If it does not exist, generate it as part of this run — a minimal, accurate overview (tech stack, entry points, build/lint/test commands, key directories).
2. If `subdirectories` is non-empty, treat this as a monorepo context:
   - Analyze only the files within the listed directories.
   - Scan for intra-monorepo dependencies (shared packages, internal imports) to understand what each scoped directory relies on — include those patterns in the generated rules.
   - Do not analyze unrelated packages or directories.
   - Scope all generated glob patterns to the target directories (e.g. `api/**/*.py`).
3. If `subdirectories` is empty, analyze the full repo.

## Step 2: Analyze

Scan the codebase to extract patterns with **80%+ consistency** — these are established standards, not one-off choices.

- Scan 10–15 files per language/framework discovered.
- Check dependency manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `go.mod`, etc.) for library-specific conventions.
- For each file type discovered, identify:
  - Import patterns and naming conventions
  - Component/class structure
  - Error handling and validation approaches
  - Styling patterns (tokens, variables, utilities)
  - Framework-specific idioms (e.g., Options API vs Composition API, decorators, mixins)

### Classify what you find

For each pattern discovered, ask: **"Would an agent figure this out by reading the code, or would it get it wrong?"**

- **Include** — prescriptive rules, non-obvious gotchas, subtle conventions the code alone doesn't explain (e.g., "use fetch-style not axios-style", "this returns `undefined` not `[]` on purpose", "this component intentionally skips design tokens").
- **Exclude** — directory structures, enumerated constants, state/getter/action listings, component prop tables, file counts — anything an agent can discover via glob, grep, or reading source files.

The goal is rules that *prevent mistakes*, not rules that *describe the codebase*.

Do NOT repeat what is already in `CLAUDE.md`.

---

## Step 3: Generate Claude Code Rules

Generate one file per domain discovered (Vue, TypeScript, Stylus, Python, tests, etc.).

### Golden Rule — Frontmatter is Load-Bearing

`paths:` is a **YAML block list** of one or more double-quoted globs. Never a plain string. Frontmatter is delimited by `---` on the lines above and below.

Shape:
```markdown
---
paths:
  - "<glob>"
  - "<additional-glob>"
---
```

Concrete example (substitute the repo's real paths):
```markdown
---
paths:
  - "src/**/*.vue"
  - "src/components/**/*.js"
---
```

### Glob Pattern Reference

Derive patterns from the actual file structure found during analysis. Common mappings:

| Domain | `paths:` |
|--------|----------|
| Vue components | `src/**/*.vue` |
| TypeScript | `src/**/*.ts` |
| Stylus | `src/**/*.styl` |
| Python API module | `api/**/*.py` |
| Python shared utils | `shared/**/*.py` |
| Python tests | `tests/**/*.py` |
| Python all modules | `**/*.py` |
| TipTap extensions | `src/**/tiptap/**/*` |

Always verify the pattern matches actual paths in the repo before writing it. When `subdirectories` is set, prefix globs with the scoped directory.

### Rule-file staging — confirm mode

Rule files go to the staging directory (see "Protected paths" above — do not write to `.claude/`). Before writing anything, list staging to confirm whether the pre-agent step seeded it or left it empty:

```
Bash: ls -laR /home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/
```

- **Seeded** (repo already had `.claude/rules/`): staging contains copies. `Edit` the staged copies.
- **Empty** (bootstrap — the common case for docs-generate): staging is empty. `Write` new rule files.

A single run can `Edit` seeded files *and* `Write` new ones.

### Body template for `.claude/rules/*.md`

After the frontmatter, use this structure:

```markdown
## Table of Contents
- [Key Pattern: Pattern Name](#key-pattern-pattern-name)

## Key Pattern: Pattern Name

Description of the pattern and why it exists in this project.

```language
// Project-specific example
```

**Key rules:**
- Rule 1
- Rule 2

### Files to explore
- @src/path/to/example.ts
```

Key content rules:
- **One file per domain.** Name files after the domain: `vue.md`, `typescript.md`, `stylus.md`, etc.
- **Prescriptive over descriptive.** Rules tell the agent what to do and avoid. Don't enumerate constants, state fields, props, or directory structures the agent can discover by reading the code.
- **Order for progressive disclosure.** Lead with implementation rules and reusable patterns; put gotchas and exceptions last.
- Explain *why* each pattern exists, not just what it is.
- Point to project-specific examples via `@path/to/file` references.
- If a file exceeds ~500 lines, split by logical concern into separate `[domain]-[concern].md` files.
- For monorepo scope, place rules in a subdirectory: `.claude/rules/api/python.md`. Rules without a `paths:` field load unconditionally at session start — only omit `paths:` for truly universal rules.

---

## Step 4: Generate GitHub Copilot Instructions

Derive these from the Claude rules you just wrote — same patterns, reviewer-oriented framing.

### A. `.github/copilot-instructions.md`

Project-wide, **no frontmatter**, single file. Write directly to the workspace path.

Template:
```markdown
# Copilot Instructions for [Project Name]

## Project Context

[Project description, tech stack, key architectural decisions.]

Key areas: [main source directories and what they contain]

## Code Review Rules

### [Domain]

- [Specific, violation-detectable rule]

For detailed rules, see `.github/instructions/[domain].instructions.md`.

### Security

- Flag hardcoded secrets, API keys, or tokens in any file.
- Flag `innerHTML` usage or unsafe DOM manipulation.
- [Project-specific security rules]
```

Content rules:
- Sections per domain (Vue, TypeScript, Styling, Framework-specific, Security).
- Each rule must be *violation-detectable*: specific enough that an automated reviewer can flag it without ambiguity.
- Do not duplicate content from `.github/instructions/` verbatim — reference it.

### B. `.github/instructions/<domain>.instructions.md`

One file per file-type domain. Write directly to the workspace — `.github/instructions/` is NOT under the sensitive-path guard. `mkdir -p .github/instructions` first if it doesn't exist.

#### Golden Rule — Frontmatter is Load-Bearing

`applyTo:` is a **single double-quoted string**. For multiple globs, comma-separate them inside the same string. Never a YAML list — GitHub Copilot does not accept list form.

Shape:
```markdown
---
applyTo: "<glob>"              # or "<glob1>,<glob2>,<glob3>"
---
```

Concrete example (single glob):
```markdown
---
applyTo: "src/**/*.vue"
---
```

Concrete example (multiple globs, comma-separated):
```markdown
---
applyTo: "src/**/*.vue,src/**/*.html"
---
```

#### Body template

```markdown
# [Domain] Standards

## [Section Name]

### ENFORCE: [Rule Name]

```language
// CORRECT
example
```

### FLAG FOR REVIEW: [Rule Name]

```language
// WRONG
wrong example

// CORRECT
correct example
```

## Code Review Checklist

### ENFORCE:
1. [Rule]

### FLAG FOR REVIEW:
1. [Pattern]
```

Content rules:
- Domain naming: `vue-components`, `typescript-best-practices`, `stylus-design-system`, etc.
- `### ENFORCE:` for required patterns (show the correct pattern).
- `### FLAG FOR REVIEW:` for patterns to investigate (show correct vs wrong).
- End each file with a `## Code Review Checklist` summarizing what to enforce and flag.

---

## Step 5: Validate

Before finalizing each file, verify:
- [ ] Correct frontmatter format for the file type (YAML list for Claude `paths:`, comma-string for GitHub `applyTo:`, none for `copilot-instructions.md`).
- [ ] File placed in the correct directory (staging path for `.claude/rules/*.md`; workspace path for everything else).
- [ ] No content duplicated from `CLAUDE.md`.
- [ ] Glob patterns actually match files that exist in this repo (respect `subdirectories` scoping).
- [ ] Examples are project-specific (real files, real APIs, real patterns).

---

## Step 6: Upload the staging artifact

When all rule-file edits are complete and before writing the PR body:

1. Verify staging:
   ```
   Bash: ls -A /home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/
   ```
2. If staging is non-empty, call once:
   ```
   upload_artifact({ "path": "_claude/rules/" })
   ```
   Copy the returned `slot_N_artifact_url` verbatim into the PR body.
3. If staging is empty, do NOT call `upload_artifact` (it fails the job) and omit the "Rule-file changes" section from the PR body.

The companion `merge-rules` workflow fires automatically on `workflow_run` when this workflow completes; it downloads the artifact, rsyncs `_claude/rules/` → `.claude/rules/`, and pushes a commit to the new PR's branch.

---

## Where each generated doc lands

- `CLAUDE.md` → repo root (only if missing; do not overwrite).
- `.github/copilot-instructions.md` → workspace, direct write.
- `.github/instructions/*.instructions.md` → workspace, direct write.
- `.claude/rules/*.md` → **staging**, never the workspace (see Step 3).