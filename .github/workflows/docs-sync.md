---
name: "Docs Sync"
description: |
  Template: keeps docs and agent rules in step with the code. Started by hand;
  add a schedule under `on:` when you adopt it. Scans recent merged commits, code changes, and resolved
  PR review comments to keep all project documentation accurate and
  consistent. Proposes targeted updates via pull request.

on:
  workflow_dispatch:
    inputs:
      since:
        description: "Harvest window (e.g. 7d, 14d, 30d). Default 7d."
        required: false
        default: "7d"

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
    title-prefix: "[docs] "
    expires: 7
    draft: false
    allowed-base-branches: [main]
    protected-files:
      policy: fallback-to-issue
      exclude:
        - .github/
        - .claude/
        - CLAUDE.md
        - README.md
    allowed-files:
      - README.md
      - CLAUDE.md
      - "**/CLAUDE.md"
      - docs/**
      - .claude/rules/**
      - .github/copilot-instructions.md
      - .github/instructions/**
    labels: [documentation, automation]
  upload-artifact:
    max-uploads: 1
    retention-days: 30
    skip-archive: false
    allowed-paths:
      - "_claude/rules/**"
      - "_claude/manifest.json"

pre-agent-steps:
  - name: Pre-create and seed upload-artifact staging directory for _claude/rules
    run: |
      # Claude Code's sensitive-path guard blocks Edit/Write against .claude/*
      # in the workspace. The agent edits files in a `_claude/rules/` staging
      # twin (same shape, different prefix) that the guard ignores. After the
      # agent runs, `upload_artifact` bundles staging into a zip artifact
      # attached to the PR.
      #
      # The companion `merge-rules` workflow (see .github/workflows/merge-rules.md)
      # promotes the artifact into the PR's branch when a reviewer comments
      # `/merge-rules`. It downloads the artifact, renames `_claude/` back to
      # `.claude/`, and pushes the result so rule-file changes land inline
      # with the rest of the PR's diff.
      staging="${RUNNER_TEMP}/gh-aw/safeoutputs/upload-artifacts/_claude/rules"
      mkdir -p "$staging"

      echo "=== Existing .claude/rules in repo (for drift baseline) ==="
      if [[ -d .claude/rules ]] && [[ -n "$(ls -A .claude/rules 2>/dev/null)" ]]; then
        ls -laR .claude/rules/
        # Seed staging with current rule-file content so the agent can Edit
        # in place. Update and bootstrap collapse into one flow: the agent
        # always works against staging, whether it starts pre-populated or
        # empty.
        cp -r .claude/rules/. "$staging/"
        echo "--- seeded ${staging} from .claude/rules/ (edit-in-staging mode) ---"
        find "$staging" -type f | sort
      else
        echo "  (.claude/rules/ empty or missing — bootstrap mode, staging starts empty)"
      fi

      # Write manifest so merge-rules (workflow_run path) can locate the open
      # [docs] PR when it fires automatically after this workflow completes.
      manifest="${RUNNER_TEMP}/gh-aw/safeoutputs/upload-artifacts/_claude/manifest.json"
      cat > "$manifest" <<EOF
      {
        "target_repo": "${GITHUB_REPOSITORY}",
        "source_workflow": "docs-sync",
        "pr_title_prefix": "[docs]"
      }
      EOF
      echo "--- manifest ---"
      cat "$manifest"

  - name: Harvest recent PRs and review comments into .changes/
    env:
      GH_TOKEN: ${{ github.token }}
      SINCE_INPUT: ${{ inputs.since || '7d' }}
    run: |
      set -euo pipefail
      mkdir -p .changes

      # Resolve window: accepts Nd (e.g. 7d, 14d, 30d) → ISO8601 floor date
      win="${SINCE_INPUT}"
      days="${win%d}"
      if ! [[ "$days" =~ ^[0-9]+$ ]] || [[ "$days" == "0" ]]; then
        echo "::warning::invalid 'since' input '$win', defaulting to 7d"
        days=7
      fi
      since_iso="$(date -u -d "${days} days ago" +%Y-%m-%d)"
      echo "$since_iso" > .changes/since.txt
      echo "${days}" > .changes/window-days.txt
      echo "harvest window: since=${since_iso} (${days}d)"

      # Track PRs we couldn't fully harvest so the agent can see gaps.
      : > .changes/harvest-errors.txt

      # Retry wrapper: runs "$@", retries on non-zero exit with exponential
      # backoff (2s, 4s, 8s). GitHub's GraphQL endpoint returns transient
      # 504s on heavy queries — retrying once or twice almost always works.
      # Returns the last exit code so callers can decide whether to abort.
      retry_api() {
        local attempt=1
        local max_attempts=3
        local sleep_s=2
        local rc=0
        while [[ $attempt -le $max_attempts ]]; do
          "$@" && return 0
          rc=$?
          if [[ $attempt -lt $max_attempts ]]; then
            echo "::warning::${1} attempt ${attempt}/${max_attempts} failed (rc=${rc}), retrying in ${sleep_s}s"
            sleep "$sleep_s"
            sleep_s=$(( sleep_s * 2 ))
          fi
          attempt=$(( attempt + 1 ))
        done
        return "$rc"
      }

      # --- PRs merged in window (all changed files, no filtering) -----------
      # Drift analysis needs the full picture: a change anywhere in the repo
      # can reveal stale documentation. We restrict *output* files later via
      # safe-outputs.create-pull-request.allowed-files, not the harvest.
      #
      # This call fatally aborts on failure — without a PR list we have no
      # harvest to do. Transient 504s are retried before giving up.
      prs_raw="$(mktemp)"
      if ! retry_api gh pr list \
        --state merged \
        --search "merged:>=${since_iso}" \
        --limit 100 \
        --json number,title,url,mergedAt,baseRefName,headRefName,author,labels,files \
        > "$prs_raw"; then
        echo "::error::gh pr list failed after retries — cannot continue harvest"
        exit 1
      fi
      mv "$prs_raw" .changes/prs.json

      pr_count="$(jq 'length' .changes/prs.json)"
      echo "merged PRs in window: ${pr_count}"

      # --- Per-PR reviews and top-level conversation comments ---------------
      # Covers: approval/request-changes events (reviews), Conversation-tab
      # comments (comments). `minimizedReason: "resolved"` flags collapsed
      # top-level comments. Does NOT include inline code-review threads —
      # those are harvested separately below via GraphQL.
      # Bot comments are preserved — some (Dependabot, security scanners,
      # CI reviewers) encode developer-relevant context. Silence noisy bots
      # at the repository level instead of filtering here.
      : > .changes/pr-discussions.jsonl
      for n in $(jq -r '.[].number' .changes/prs.json); do
        tmp="$(mktemp)"
        if retry_api gh pr view "$n" \
          --json number,title,url,reviewDecision,reviews,comments \
          > "$tmp"; then
          jq -c '.' < "$tmp" >> .changes/pr-discussions.jsonl
        else
          echo "pr-discussions: PR #${n} failed after retries" >> .changes/harvest-errors.txt
          echo "::warning::skipping pr-discussions for PR #${n}"
        fi
        rm -f "$tmp"
      done

      # --- Per-PR inline review threads (with resolved state) --------------
      # The GraphQL reviewThreads field exposes isResolved — the REST API
      # (and `gh pr view`) do not. This is the highest-signal input for
      # Phase 1.2: "what conventions did reviewers enforce that got resolved?"
      : > .changes/pr-review-threads.jsonl
      owner="${GITHUB_REPOSITORY%/*}"
      repo="${GITHUB_REPOSITORY#*/}"
      for n in $(jq -r '.[].number' .changes/prs.json); do
        tmp="$(mktemp)"
        if retry_api gh api graphql -f query='
            query($owner: String!, $repo: String!, $number: Int!) {
              repository(owner: $owner, name: $repo) {
                pullRequest(number: $number) {
                  number
                  url
                  reviewThreads(first: 100) {
                    nodes {
                      isResolved
                      isOutdated
                      path
                      line
                      comments(first: 20) {
                        nodes {
                          author { login }
                          body
                          createdAt
                          url
                        }
                      }
                    }
                  }
                }
              }
            }' \
            -F owner="$owner" \
            -F repo="$repo" \
            -F number="$n" \
          > "$tmp"; then
          jq -c '.data.repository.pullRequest' < "$tmp" >> .changes/pr-review-threads.jsonl
        else
          echo "pr-review-threads: PR #${n} failed after retries" >> .changes/harvest-errors.txt
          echo "::warning::skipping pr-review-threads for PR #${n}"
        fi
        rm -f "$tmp"
      done

      # --- Per-PR code diffs (one .diff per PR) -----------------------------
      # gh pr diff (no --patch) returns the NET unified diff against the base
      # branch — what actually landed. We avoid --patch because it includes
      # every intermediate commit as a format-patch, inflating size 10x+ with
      # content that was rewritten before merge.
      #
      # Generated paths are stripped inline before write — they bloat the
      # harvest without informing documentation drift. The filter drops whole
      # file blocks (from `diff --git` to the next `diff --git` or EOF).
      #
      # Current scope is intentionally minimal — only package-lock.json, the
      # one universal generated artifact across JS repos.
      # Add patterns for your own generated files.
      #
      # One file per PR so the agent can Read them selectively — no
      # consolidated blob that would force the agent to load everything up
      # front. The manifest records each file's size so the agent can budget
      # reads against its context window.
      mkdir -p .changes/pr-diffs
      : > .changes/pr-diffs-index.txt
      # Regex matched against both sides of `diff --git a/X b/Y`.
      generated_re='(^|/)package-lock\.json$'
      for n in $(jq -r '.[].number' .changes/prs.json); do
        patch_path=".changes/pr-diffs/${n}.diff"
        tmp="$(mktemp)"
        if retry_api gh pr diff "$n" > "$tmp" 2>/dev/null; then
          awk -v gen="$generated_re" '
              # Start of a new file block
              /^diff --git / {
                # Extract a/ and b/ paths (handles spaces via greedy split)
                n = split($0, parts, " ")
                a_path = parts[3]; sub(/^a\//, "", a_path)
                b_path = parts[4]; sub(/^b\//, "", b_path)
                skip = (a_path ~ gen || b_path ~ gen)
                if (!skip) print
                next
              }
              # Any other line: print only if were not skipping
              { if (!skip) print }
            ' < "$tmp" > "$patch_path"
        else
          : > "$patch_path"
          echo "pr-diffs: PR #${n} failed after retries" >> .changes/harvest-errors.txt
          echo "::warning::skipping pr-diff for PR #${n}"
        fi
        rm -f "$tmp"
        size_bytes="$(wc -c < "$patch_path" | tr -d ' ')"
        # Human-readable size hint (K/M) for the manifest
        if [[ "$size_bytes" -ge 1048576 ]]; then
          size_human="$(awk -v b="$size_bytes" 'BEGIN{printf "%.1fM", b/1048576}')"
        elif [[ "$size_bytes" -ge 1024 ]]; then
          size_human="$(awk -v b="$size_bytes" 'BEGIN{printf "%.0fK", b/1024}')"
        else
          size_human="${size_bytes}B"
        fi
        echo "PR #${n}: ${patch_path} (${size_human})" >> .changes/pr-diffs-index.txt
      done

      # --- Inventory of currently-editable docs on disk ---------------------
      # These are the files the agent is allowed to modify. Surface them so
      # the agent knows which docs are in scope for proposed changes.
      {
        ls README.md 2>/dev/null || true
        find docs -name '*.md' 2>/dev/null || true
        find . -name CLAUDE.md \
          -not -path './node_modules/*' \
          -not -path './.git/*' \
          -not -path './.github/aw/*' \
          2>/dev/null || true
        find .claude/rules -type f 2>/dev/null || true
        ls .github/copilot-instructions.md 2>/dev/null || true
        find .github/instructions -type f 2>/dev/null || true
      } | sort -u > .changes/docs-inventory.txt

      # --- Manifest ---------------------------------------------------------
      cat > .changes/MANIFEST.md <<EOF
      # Changes Harvest

      - Window: last ${days} days (since ${since_iso})
      - Merged PRs: ${pr_count}

      ## Files
      - \`.changes/prs.json\` — all merged PRs in the window with full file lists
      - \`.changes/pr-discussions.jsonl\` — per PR: reviewDecision, reviews, top-level Conversation comments (with \`minimizedReason\` for resolved/collapsed)
      - \`.changes/pr-review-threads.jsonl\` — per PR: inline code-review threads with \`isResolved\`, \`isOutdated\`, path, line, and every comment in the thread
      - \`.changes/pr-diffs/<N>.diff\` — net unified diff each PR landed on its base branch. Read selectively based on \`prs.json\` file lists; consult \`pr-diffs-index.txt\` for sizes before loading large diffs
      - \`.changes/pr-diffs-index.txt\` — one line per PR: number, diff path, human-readable size (use to budget reads)
      - \`.changes/docs-inventory.txt\` — docs currently on disk that are editable per allowed-files
      - \`.changes/since.txt\` — resolved window date
      - \`.changes/window-days.txt\` — resolved window length in days
      - \`.changes/harvest-errors.txt\` — per-PR failures after retries, if any (empty file means the harvest was complete)

      These files are the authoritative source for Phase 1. Do not substitute
      \`gh\` or \`git log\` calls from the agent — the harvest is already on disk.
      EOF

      echo "=== .changes/ contents ==="
      ls -la .changes/

      # Report any per-PR gaps (the harvest still succeeded — just with holes)
      if [[ -s .changes/harvest-errors.txt ]]; then
        echo "::warning::harvest completed with gaps — see .changes/harvest-errors.txt"
        cat .changes/harvest-errors.txt
      fi

  - name: Skip agent if no merged PRs (schedule only)
    env:
      EVENT_NAME: ${{ github.event_name }}
    run: |
      if [[ "$EVENT_NAME" != "schedule" ]]; then
        echo "manual dispatch — skipping empty-harvest check"
        exit 0
      fi
      pr_count="$(jq 'length' .changes/prs.json 2>/dev/null || echo 0)"
      if [[ "$pr_count" -eq 0 ]]; then
        echo "No merged PRs in harvest window — setting SKIP_AGENT=1"
        echo "SKIP_AGENT=1" >> "$GITHUB_ENV"
      else
        echo "Found ${pr_count} merged PRs — agent will run"
      fi

engine: claude
model: claude-sonnet-5-5
---

# Documentation Sync

If `env.SKIP_AGENT == '1'`: the scheduled harvest found no merged PRs in the window. Output a one-line summary ("No merged PRs in window — nothing to sync.") and stop. Do not read any files or create a pull request.

You are a documentation sync agent for **${{ github.repository }}**. Keep project documentation accurate and consistent with what actually shipped in the harvest window (see `.changes/MANIFEST.md` for the exact window).

Work through each phase in order. Propose changes only where there is clear evidence of a gap or inconsistency.

## Documentation Type Reference

Evaluate every proposed change against the standards for its doc type.

### `README.md` — human onboarding
- Setup steps are complete and correct
- Documented commands match the repo's actual task definitions (Node: `package.json` scripts; Python: `fabfile.py` `@task` entries + `setup.py` / `setup.cfg` console_scripts; shell scripts in `bin/` or `scripts/`). Infer the convention from the manifest files present in the repo root.
- Architecture overview is accurate for the current structure
- No stale references to removed files or renamed modules

### `CLAUDE.md` — instructions for the Claude Code agent
- Defines non-obvious project conventions
- References `.claude/rules/*.md` files instead of duplicating their content
- Lists build, lint, typecheck, and watch commands
- Behavioral and actionable; no descriptive prose the agent can derive from reading code

### `.claude/rules/*.md` — domain-scoped rules for the Claude Code agent
- One file per domain
- Lead with a `## Table Of Contents` using anchor links
- Use `## Key Pattern: <name>` headings for each convention
- Show concrete, project-specific code examples
- Include `### Files to explore` with real file paths

### `.github/copilot-instructions.md` — project-wide rules for the GitHub Copilot reviewer
- Review scope is explicit
- Hard rules specific to *this* project, not generic advice
- Does not duplicate `.github/instructions/` content — references it
- Rules are specific enough for a reviewer to detect violations without ambiguity

### `.github/instructions/*.instructions.md` — file-scoped rules for the GitHub Copilot reviewer
- `applyTo` glob patterns match the current project structure
- One file per file type or pattern domain
- Rules are concrete and violation-detectable
- No overlap with `.github/copilot-instructions.md`


## Writing rules and instructions

Whenever you create or edit a `.claude/rules/*.md` or `.github/instructions/*.instructions.md` file — whether during Bootstrap or Phase 5 — follow the rules in this section.

### Rule files always go through staging

Rule files are **never** written or edited under `.claude/`. `Write`, `Edit`, `MultiEdit`, and `Bash mkdir` against `.claude/*` fail with a sensitive-path error. Use the staging directory:

```
/home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/
```

The pre-agent step prepared staging in one of two modes:

- **Seeded:** `.claude/rules/` existed; staging contains copies. `Edit` the staged copies to modify existing rules.
- **Empty:** `.claude/rules/` was missing or empty; staging is empty. `Write` new rule files.

A single run may `Edit` seeded copies *and* `Write` new files. List staging first to confirm mode:

```
Bash: ls -laR /home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/
```

In seeded mode, satisfy Phase 2's "read `.claude/rules/*`" instruction by reading the staged copies (they match the workspace byte-for-byte).

**Path rules:**

- Use the literal prefix `/home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/`. Do NOT use `${RUNNER_TEMP}` or any other shell variable — `Write`/`Edit` do not expand them.
- Preserve subdirectory structure. A seeded `.claude/rules/<subdir>/<file>.md` edits as `<prefix>/<subdir>/<file>.md`.
- One domain per new file. Derive the filename from the domain; do not consolidate domains.

### Instruction files write directly to `.github/instructions/`

`.github/instructions/*.instructions.md` is NOT under the sensitive-path guard. `Write` and `Edit` against it directly. If the directory doesn't exist, `mkdir -p .github/instructions` first.

### Frontmatter shape (for new files and edits)

Frontmatter is delimited by `---` on the line before and after. Globs must be double-quoted; unquoted globs starting with `*` fail to parse as YAML.

**Derive globs from the repo.** Inspect the source tree and pick globs that match its real directories and extensions. The examples below demonstrate glob syntax — adapt them to the repo, do not copy verbatim. A Python repo should not end up with `*.vue` globs; a Node repo should not end up with `*.py` globs.

Glob reference: `**` matches any number of directories, `*` matches a single segment. Both are valid inside the double-quoted string.

**`.claude/rules/*.md`** — `paths:` is a YAML block list of one or more double-quoted globs.

Shape:
```markdown
---
paths:
  - "<glob>"
  - "<additional-glob>"
---
```

Concrete example (shape and syntax; substitute the repo's real paths relative to the root directory):
```markdown
---
paths:
  - "src/**/*.vue"
  - "src/components/**/*.js"
---
```

**`.github/instructions/*.instructions.md`** — `applyTo:` is a single double-quoted string. For multiple globs, comma-separate them inside the same string (do NOT use a YAML list — GitHub Copilot does not accept list form).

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

**`.github/copilot-instructions.md`** — no frontmatter.

When editing an existing file, do NOT modify its frontmatter. Scope changes (adding or removing a glob) are out of scope — new glob patterns go into new files.

---

## Bootstrap: Missing Documentation

Read `.changes/docs-inventory.txt`. It lists every editable doc currently on disk, including `README.md`. For Bootstrap, only the four agent-facing doc types below can be generated — `README.md` is listed for context but is out of scope for Bootstrap (a human authors it). Determine which of the four are present:

- `CLAUDE.md` (repo root)
- `.claude/rules/*.md`
- `.github/copilot-instructions.md`
- `.github/instructions/*.instructions.md` — count only files ending in `.instructions.md`; the inventory may include stray `.md` or other files in `.github/instructions/` that are not instruction files.

If all four are present, proceed to Phase 1.

If any are missing, generate them:

1. Read the codebase to understand tech stack and conventions.
2. Generate both Claude Code rules and GitHub Copilot instructions, following the shape and staging rules in "Writing rules and instructions" above.
3. Only generate missing file types; do not overwrite existing docs.

After bootstrapping, continue to Phase 1 to check for additional sync issues.

## Phase 1: Gather Changes

Phase 1 data is already harvested on disk under `.changes/`. Start by reading `.changes/MANIFEST.md`, then work through the sub-phases using the harvest as the sole source.

Do NOT run `gh` or `git log` to re-fetch PR data — the pre-agent step already harvested it with retries and error tracking. If a file you expected is missing from `.changes/`, check `.changes/harvest-errors.txt`, note the gap in the PR body, and proceed with what's available.

### 1.1 Read merged pull requests from the harvest

Read `.changes/prs.json`. It contains every PR merged in the window, with:
- `number`, `title`, `url`, `mergedAt`, `baseRefName`, `headRefName`, `author`, `labels`
- `files[]` — complete list of paths changed, with per-file additions/deletions/changeType

Branch names carry ticket prefixes (e.g. `feature/ABC-123`) — useful context when correlating a change to a ticket, but not required.

**Per-PR diffs are on disk under `.changes/pr-diffs/<N>.diff`** — the net unified diff each PR landed on its base branch. Consult `.changes/pr-diffs-index.txt` for per-PR sizes before loading large diffs, and read them selectively based on which PRs look drift-relevant from `prs.json`. Generated artifacts like `package-lock.json` are already stripped from the diffs at harvest time, so you don't need to filter them yourself.

### 1.2 Mine resolved inline review threads

Read `.changes/pr-review-threads.jsonl` — one JSON object per PR with a `reviewThreads.nodes[]` array. Each thread has:
- `isResolved` — whether the reviewer/author marked the conversation resolved
- `isOutdated` — whether the line the comment targeted has since changed
- `path`, `line` — the file and line being discussed
- `comments.nodes[]` — every comment in the thread, in order, with `author.login` and `body`

**Filter the threads you analyze to `isResolved: true`.** Resolved threads encode durable conventions — the team agreed on the rule. Unresolved threads are active disagreements and don't belong in documentation yet. Outdated threads are often stale; skim them but lower their weight.

Also read `.changes/pr-discussions.jsonl` for top-level Conversation-tab comments and approval/request-changes events.

Bot comments are preserved in the harvest. Treat bot threads as signal only when a human responded or resolved them. Ignore pure bot chatter.

For each resolved thread encoding a convention, extract: the rule being enforced, the developer's fix (cross-referenced against `.changes/prs.json`), and a concise statement of the implied convention. Document only repeatable rules — one-off fixes don't belong in steering docs.

### 1.3 Summarize code changes

Walk `.changes/prs.json` and build a picture of what moved — added, modified, removed. Don't filter by directory. Any changed file is potentially relevant to documentation accuracy; the `allowed-files` constraint scopes output, not input.

---

## Phase 2: Load Documentation and Task Context

Load every doc file and the repo's task-definition manifests into working memory. Phase 4.2 (cross-doc consistency), 4.3 (conventions from review threads), and 4.5 (silent patterns from code) each require comparing candidates against every doc loaded here — a gap in Phase 2 reading means those checks miss conflicts. Skim, and the checks fail silently.

**Documentation (read in full):**
- `README.md` and everything under `docs/`
- All `CLAUDE.md` files in the repo — search recursively, as Claude Code loads them from the root and any subdirectory.
- `.claude/rules/*.md` — in seeded mode, read from the staging directory (`/home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/`); discover subdirectories recursively. In empty mode, nothing to read.
- `.github/copilot-instructions.md` (if it exists; read from the workspace)
- `.github/instructions/*.instructions.md` — read from the workspace. List `.github/instructions/` first, then read every file ending in `.instructions.md` (skip stray files like `README.md` that don't match the suffix).

**Task-definition source of truth** (whichever exists in the repo root; the README's documented commands must match one of these):
- Node: `package.json` `scripts`
- Python: `fabfile.py` `@task` functions; `setup.py` / `setup.cfg` `console_scripts`
- Shell scripts in `bin/` or `scripts/` that the README treats as entry points

Check multiple if the repo uses more than one.

**Build / packaging config** (only when the repo has one distinct from the task runner):
- Node bundler configs (`vite.config.*`, `webpack.config.*`) — load these if the README makes claims about build output, modes, aliases, or env handling
- Python packaging extras or Dockerfiles referenced by the README

If the task runner IS the build surface (e.g. a `fabfile.py` with `build`/`deploy` tasks), skip this — not every repo has a separate bundler config.

---

## Phase 3: Targeted Source Reads

With docs and task context loaded, read source files selectively to verify specific documentation claims.

For "what changed in PR #N", read `.changes/pr-diffs/<N>.diff`. For "does the current file match the docs", `Read` the workspace file.

**Read:**
- Files changed in Phase 1 that affect documented patterns
- Files referenced by documentation you're verifying
- Files mentioned by Phase 1.2 resolved threads

Stop once each documentation claim is confirmed or denied. Do not audit the whole codebase.

---

## Phase 4: Analysis

Work through all checks in Phase 4. Record specific findings with file paths and line-level evidence before moving to Phase 5.

### 4.1 Documentation vs. reality gaps

For each documentation file, check:
- Do described patterns still match the code?
- Are referenced file paths still accurate? Do the files exist?
- Are commands in `README.md` consistent with the repo's actual task definitions (`package.json` scripts for Node; `fabfile.py` tasks + `setup.py` / `setup.cfg` for Python; shell scripts in `bin/` or `scripts/`)?
- Do code examples in rules files reflect current project conventions?
- Are environment variable names still correct?

### 4.2 Cross-documentation inconsistencies

Look for the same rule or pattern described in multiple places with conflicting information:
- A pattern described differently in `.claude/rules/` vs `.github/instructions/`
- A file path in `CLAUDE.md` that contradicts `.github/copilot-instructions.md`
- A convention labeled "required" in one doc and "optional" in another
- A tool or extension described differently across documents

Flag every inconsistency with: which files conflict, what they say, and which version is accurate per the source code.

### 4.3 Undocumented conventions from resolved review comments

For each implied convention extracted in Phase 1.2:
- Is this convention already documented in any of the doc files read in Phase 2?
- If **not documented**: which file is the right home for it? What section does it belong in?
- If **documented**: does the existing documentation accurately describe it, or does it need refinement?

### 4.4 Documentation purpose compliance

Evaluate each file against its purpose definition from the Documentation Type Reference section at the top of this prompt.

### 4.5 Undocumented patterns from silent code changes

Phase 1.2 catches patterns reviewers discussed. Phase 4.5 catches patterns that shipped without review comments — repetition in the diffs is the only signal.

Scan `.changes/pr-diffs/*.diff` and `.changes/prs.json`. Document a pattern only when **all three** hold:

1. **Repeatable** — same shape in ≥2 PRs OR ≥3 files within one PR. One-offs out.
2. **Non-obvious** — not derivable from reading a single file. Self-evident structure out.
3. **Not in any Phase 2 doc** — cross-check before flagging.

Example patterns: a new directory of files sharing a consistent shape; a newly-adopted import style or decorator across unrelated files; a recurring test-fixture layout; a shared helper adopted across multiple modules.

Cap confidence at **Medium** — evidence is convergence, not an explicit rule. When in doubt, skip.

---

## Phase 5: Propose Updates

Based on your analysis, make targeted edits and create a pull request against the default branch, which is `main` in this template.
**NEVER** make pull requests against any other branch.

### What to update
- **Undocumented conventions from resolved PR comments** (Phase 4.3): add them to the appropriate rules file using the existing `## Key Pattern:` structure
- **Silent patterns from code changes** (Phase 4.5): document as a new `## Key Pattern:` entry in the domain-appropriate rules file; cap at Medium confidence
- **Doc-vs-reality gaps** (Phase 4.1): fix incorrect file paths, renamed exports, stale command names, out-of-date rules-file code examples, wrong environment variable names, pattern descriptions that no longer match the code
- **Inconsistencies** (Phase 4.2): pick the accurate version, update all conflicting occurrences, and record which version won and why in the affected rows of the Changes table (use the `Source` column)
- **Purpose gaps** (Phase 4.4): add missing sections to files that fail their purpose check

**`.claude/rules/*.md` edits go in the staging directory** at `/home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/`, never the workspace. This applies to every run, not only bootstrap.

### What NOT to change
- Documentation that is accurate and serves its purpose, even if you'd write it differently
- Rules or Instructions that are intentionally project-specific
- Style and phrasing that is consistent within a file, even if it differs from other files
- Content that is correct but could theoretically be improved — save that for a human decision

### Workspace anchor when only rule files changed

`create-pull-request` requires at least one committed workspace file. If staging is non-empty but **no workspace files need updating** (all changes are `.claude/rules/` edits going through staging), write a sync-date comment to `.github/copilot-instructions.md`:

```
<!-- docs-sync: YYYY-MM-DD -->
```

Replace `YYYY-MM-DD` with today's date. If a prior `<!-- docs-sync: ... -->` line already exists, replace it in place. Do not add this comment on runs where workspace files already have changes.

### Upload the staging artifact

Once all rule-file edits are complete and before you write the PR body, verify staging state and upload:

1. **List staging:**

   ```
   Bash: ls -A /home/runner/work/_temp/gh-aw/safeoutputs/upload-artifacts/_claude/rules/
   ```

2. **If staging is non-empty, call the tool exactly once with the directory:**

   ```
   upload_artifact({ "path": "_claude/rules/" })
   ```

   Do not call it per-file. Do not pass the absolute path.

3. **Copy the returned `slot_N_artifact_url`** verbatim into the PR body's "Rule-file changes" section. Never invent placeholders like `#aw_rules1`.

4. **If and only if staging is empty**, skip the tool call and omit the "Rule-file changes" section from the PR body. (`upload_artifact` against empty staging fails the job, which is why the emptiness check is a filesystem check, not a memory check.)

### Confidence ratings

Every proposed change must include a confidence rating:

| Rating | Meaning |
|--------|---------|
| **High** | Change is directly verifiable from source code or an explicit code diff. No interpretation required. |
| **Medium** | Change is inferred from a resolved PR comment or a pattern seen consistently across multiple files, but requires human judgment to confirm it's the right doc home. |
| **Low** | Change addresses a suspected gap or purpose compliance issue where the evidence is indirect. The human reviewer should validate before merging. |

Changes rated **Low** confidence should be placed in a separate section of the PR body so the reviewer knows to scrutinize them more carefully.

If all documentation is accurate and consistent with the codebase, do **not** create a pull request. Output a summary of what was checked and why no changes were warranted.

## Pull Request Body Format

Use this format exactly when creating the documentation sync PR:

```markdown
## Documentation Sync — <YYYY-MM-DD>

### Bootstrap
<!-- Include only on runs that generated missing doc types (see the Bootstrap section). Omit entirely on pure-sync runs. -->

| Doc type | Status |
|----------|--------|
| CLAUDE.md | created / updated / existed |
| .claude/rules/*.md | created / updated / existed |
| .github/copilot-instructions.md | created / updated / existed |
| .github/instructions/*.instructions.md | created / updated / existed |

- `created` — missing before this run, generated now
- `updated` — existed before this run, edited now
- `existed` — existed before this run, not edited

### Changes made

| File | Change | Confidence | Source |
|------|--------|------------|--------|
| `<file>` | <description> | High/Medium | <evidence> |

### Low-confidence changes (review carefully)

| File | Change | Confidence | Reasoning |
|------|--------|------------|-----------|
| `<file>` | <description> | Low | <reasoning> |

### Conventions captured from resolved PR review comments
<!-- List PR numbers, the reviewer's comment, and where the rule was documented. Include bot-initiated threads only when a human responded or resolved. -->
- None

### Evaluated but no changes needed
<!-- Brief note on areas confirmed accurate -->
- <list areas checked>

### Rule-file changes (apply via `/merge-rules`)
<!-- Include only if you staged rule files AND upload_artifact returned a slot_N_artifact_url. Omit entirely otherwise — never invent placeholders like "#aw_rules1" or "TBD". -->

The following `.claude/rules/*.md` changes are bundled in an artifact; the sensitive-path guard prevents writing them inline.

| File | Scope (glob) | Change | What it covers |
|------|--------------|--------|----------------|
| `.claude/rules/<filename>.md` | `<glob>` | created / updated | <one-line summary> |

Comment `/merge-rules` on this PR to download the artifact, rename `_claude/` → `.claude/`, and push a commit with the rule-file changes.

<details>
<summary>Manual fallback</summary>

Download the artifact, rename `_claude/` → `.claude/`, and commit to this PR's branch.

**Artifact:** <slot_N_artifact_url from the upload_artifact tool response>

</details>
```
