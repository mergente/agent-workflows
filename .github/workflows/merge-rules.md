---
name: "Merge Rules"
description: |
  Template: companion to docs-sync and docs-generate (both same-repo). Promotes a
  staged `_claude/rules/` artifact onto an open documentation PR by
  renaming to `.claude/rules/` and pushing a commit. Two paths:

  - **slash_command** (docs-sync): reviewer comments `/merge-rules` on a
    `[docs]` PR. Promotion stays in-repo.
  - **workflow_run** (docs-generate, docs-sync): fires automatically when
    either workflow completes successfully. Reads manifest.json from the
    artifact to find the open PR by title-prefix, and pushes the rule
    files to its branch. No human comment required.

on:
  slash_command:
    name: merge-rules
    events: [pull_request_comment, pull_request_review_comment]
  workflow_run:
    workflows: ["Docs Generate", "Docs Sync"]
    types: [completed]
    branches: [main]

permissions:
  contents: read
  pull-requests: read
  issues: read
  actions: read

network: defaults

# target: "*" on push-to-pull-request-branch means safe-outputs must be
# able to fetch any PR branch at checkout time (we don't know which PR
# until pre-agent-steps resolves it). fetch: ["*"] + fetch-depth: 0
# covers that.
checkout:
  fetch: ["*"]
  fetch-depth: 0

tools:
  github:
    min-integrity: approved

safe-outputs:
  mentions: false
  push-to-pull-request-branch:
    # `target: "*"` lets the agent pass `pull_request_number` at runtime.
    # The default (`target: "triggering"`) requires a pull-request event;
    # our workflow_run path has no PR context, so we resolve the PR in
    # pre-agent-steps, write PR_NUMBER to a step output and a context file, and the agent reads it into the
    # safe-output call.
    #
    # `labels:` constrains which PRs are eligible. Both companion flows
    # (docs-generate, docs-sync) label their PRs with `documentation` +
    # `automation`, so only those PRs can receive pushes.
    target: "*"
    labels: [documentation, automation]
    allowed-files:
      - ".claude/rules/**"
    protected-files:
      policy: fallback-to-issue
      exclude:
        - .claude/
    if-no-changes: ignore
  noop:
    report-as-issue: false
  add-comment:
    # add-comment has the same triggering-event constraint — both paths
    # need to target an arbitrary PR resolved in pre-agent-steps.
    target: "*"
    max: 1

pre-agent-steps:
  - name: Resolve PR context and download rule artifact
    id: resolve
    env:
      GH_TOKEN: ${{ github.token }}
      EVENT_NAME: ${{ github.event_name }}
      # slash_command path
      SLASH_PR_NUMBER: ${{ github.event.pull_request.number || github.event.issue.number }}
      # workflow_run path
      WORKFLOW_RUN_ID: ${{ github.event.workflow_run.id }}
      WORKFLOW_RUN_CONCLUSION: ${{ github.event.workflow_run.conclusion }}
      WORKFLOW_RUN_HEAD_SHA: ${{ github.event.workflow_run.head_sha }}
    run: |
      set -euo pipefail
      mkdir -p .rule-staging

      # Shared context, written once by emit() as step outputs (for later steps)
      # and as $context (for the agent, whose container mounts /tmp/gh-aw):
      #   pr_number              — the PR to push onto
      #   source_run_id          — the run that produced the artifact
      #   already_promoted=1     — idempotency short-circuit
      #   no_artifact=1          — no rule changes to promote
      #   head_sha               — the PR head commit the checkout must land on
      # Nothing goes through GITHUB_ENV: run_id is parsed out of a PR body.
      context=/tmp/gh-aw/merge-rules/context.json
      mkdir -p "$(dirname "$context")"

      # emit <pr_number> <source_run_id> <no_artifact> <already_promoted> [head_sha]
      emit() {
        local pr="$1" rid="$2" sha="${5:-}"
        # Refuse anything that isn't a plain number, or a full commit SHA.
        if [[ -n "$pr" && ! "$pr" =~ ^[0-9]+$ ]] || [[ -n "$rid" && ! "$rid" =~ ^[0-9]+$ ]]; then
          echo "::error::PR number or source run ID isn't numeric — refusing to proceed"
          exit 1
        fi
        if [[ -n "$sha" && ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
          echo "::error::PR head isn't a commit SHA — refusing to proceed"
          exit 1
        fi
        {
          echo "pr_number=$pr"
          echo "source_run_id=$rid"
          echo "no_artifact=$3"
          echo "already_promoted=$4"
          echo "head_sha=$sha"
        } >> "$GITHUB_OUTPUT"
        jq -n --arg pr "$pr" --arg rid "$rid" --arg na "$3" --arg ap "$4" --arg sha "$sha" \
          '{pr_number: $pr, source_run_id: $rid, no_artifact: $na, already_promoted: $ap, head_sha: $sha}' > "$context"
      }

      case "$EVENT_NAME" in
        issue_comment|pull_request_review_comment)
          # ------------------------------------ slash_command path (docs-sync)
          PR_NUMBER="$SLASH_PR_NUMBER"
          pr_body="$(gh pr view "$PR_NUMBER" --json body --jq '.body')"
          run_id="$(echo "$pr_body" | grep -oE 'actions/runs/[0-9]+' | head -1 | cut -d/ -f3)"
          if [[ -z "$run_id" ]]; then
            echo "::warning::could not locate source run ID in PR #${PR_NUMBER} body — nothing to promote"
            emit "" "" 1 0
            exit 0
          fi
          ;;
        workflow_run)
          # ------------------------------------- workflow_run path (docs-generate)
          if [[ "$WORKFLOW_RUN_CONCLUSION" != "success" ]]; then
            echo "docs-generate run concluded as '$WORKFLOW_RUN_CONCLUSION' — nothing to promote"
            emit "" "" 1 0
            exit 0
          fi
          run_id="$WORKFLOW_RUN_ID"
          ;;
        *)
          echo "::warning::unexpected event '$EVENT_NAME' — refusing to proceed"
          emit "" "" 1 0
          exit 0
          ;;
      esac

      echo "source run: $run_id"

      # Download the artifact. Missing artifact means the source run
      # proposed no rule changes — exit cleanly.
      if ! gh run download "$run_id" \
          --name safe-outputs-upload-artifacts \
          --dir .rule-staging 2>/dev/null; then
        echo "no safe-outputs-upload-artifacts artifact on run $run_id — nothing to promote"
        emit "" "" 1 0
        exit 0
      fi

      echo "=== artifact contents ==="
      find .rule-staging -type f | sort

      # workflow_run path: resolve the PR via docs-generate's title-prefix
      # and the source run URL embedded in the PR body.
      if [[ "$EVENT_NAME" == "workflow_run" ]]; then
        manifest=".rule-staging/_claude/manifest.json"
        pr_title_prefix="[docs-generate]"
        if [[ -f "$manifest" ]]; then
          pr_title_prefix="$(jq -r '.pr_title_prefix // "[docs-generate]"' "$manifest")"
        fi

        run_url="https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}"
        PR_NUMBER="$(gh pr list \
                      --state open --limit 30 \
                      --search "${pr_title_prefix} in:title" \
                      --json number,body \
                      --jq ".[] | select(.body | contains(\"${run_url}\")) | .number" \
                    | head -1)"

        if [[ -z "$PR_NUMBER" ]]; then
          echo "::warning::no open PR matches run ${run_id} — nothing to promote"
          emit "" "" 1 0
          exit 0
        fi
      fi

      # Both IDs are required from here on.
      if ! [[ "$PR_NUMBER" =~ ^[0-9]+$ && "$run_id" =~ ^[0-9]+$ ]]; then
        echo "::error::PR number or source run ID isn't numeric — refusing to proceed"
        exit 1
      fi

      # Only an open, same-repo PR carrying both Docs labels gets checked out. The
      # push-to-pull-request-branch label rule only applies at push time, so without
      # this a /merge-rules comment would check out any PR's code, a fork's included.
      pr_info="$(gh pr view "$PR_NUMBER" --json isCrossRepository,labels,headRefOid,state)"
      if ! jq -e '.isCrossRepository == false and .state == "OPEN"
                  and ([.labels[].name] | index("documentation") != null and index("automation") != null)' \
             <<<"$pr_info" > /dev/null; then
        echo "::warning::PR #${PR_NUMBER} isn't an open same-repo PR with the documentation and automation labels — nothing to promote"
        emit "" "" 1 0
        exit 0
      fi
      head_sha="$(jq -r '.headRefOid' <<<"$pr_info")"

      # Idempotency: skip if the PR branch already has a promote commit.
      already_promoted=0
      if gh pr view "$PR_NUMBER" --json commits \
           --jq '.commits[].messageHeadline' \
         | grep -q '^merge-rules: promote '; then
        echo "PR branch already has a promote commit — nothing to do"
        already_promoted=1
      fi
      emit "$PR_NUMBER" "$run_id" 0 "$already_promoted" "$head_sha"

  - name: Check out the PR branch and apply rule changes
    id: checkout
    if: steps.resolve.outputs.already_promoted != '1' && steps.resolve.outputs.no_artifact != '1'
    env:
      GH_TOKEN: ${{ github.token }}
      PR_NUMBER: ${{ steps.resolve.outputs.pr_number }}
      HEAD_SHA: ${{ steps.resolve.outputs.head_sha }}
    run: |
      set -euo pipefail

      if [[ ! -d .rule-staging/_claude/rules ]]; then
        echo "::warning::artifact present but no _claude/rules/ inside — skipping"
        echo "no_artifact=1" >> "$GITHUB_OUTPUT"
        context=/tmp/gh-aw/merge-rules/context.json
        jq '.no_artifact = "1"' "$context" > "$context.tmp" && mv "$context.tmp" "$context"
        exit 0
      fi

      gh pr checkout "$PR_NUMBER"
      # The PR must still be on the head the resolve step vetted.
      if [[ "$(git rev-parse HEAD)" != "$HEAD_SHA" ]]; then
        echo "::error::PR #${PR_NUMBER} head moved after it was checked — refusing to promote"
        exit 1
      fi

      # Mirror staging into the real .claude/rules/ location.
      mkdir -p .claude/rules
      rsync -a --delete .rule-staging/_claude/rules/ .claude/rules/
      rm -rf .rule-staging

  - name: Verify diff scope before agent pushes
    if: steps.resolve.outputs.already_promoted != '1' && steps.resolve.outputs.no_artifact != '1' && steps.checkout.outputs.no_artifact != '1'
    run: |
      set -euo pipefail
      # Stage only .claude/rules/ paths. Earlier steps (e.g. "Restore
      # agent config folders from base branch") can leave phantom
      # modifications elsewhere in the working tree relative to the PR
      # branch tip; scoping the add path ignores them. The grep below
      # is defense-in-depth — a scoped `git add -A <path>` should never
      # surface anything outside that path, but if it ever does, the
      # scope check catches it.
      git add -A .claude/rules/
      unexpected="$(git diff --cached --name-only | grep -v '^\.claude/rules/' || true)"
      if [[ -n "$unexpected" ]]; then
        echo "::error::unexpected files staged — refusing to promote:"
        echo "$unexpected"
        exit 1
      fi
      echo "scope check passed — only .claude/rules/ changes staged"

engine: claude
model: claude-sonnet-5-5
---

# Merge Rules

You are promoting `.claude/rules/*.md` changes from a source run's artifact onto an open documentation PR. The hard work has already been done in pre-agent-steps:

- The artifact was downloaded
- The PR was located in this repo
- The PR branch is checked out
- The staged rule files have been rsynced into `.claude/rules/`
- A scope check has confirmed no unexpected files are pending

Start by reading `/tmp/gh-aw/merge-rules/context.json` (with `cat` or the Read tool). The pre-agent steps wrote it, and every field is a string:
- `pr_number` — the PR number to push onto (empty if there is no PR)
- `source_run_id` — the run that produced the artifact
- `already_promoted` — `"1"` if the PR already has a promote commit
- `no_artifact` — `"1"` if there are no rule changes to promote

If the file is missing, treat it as `no_artifact` with an empty `pr_number`.

## If there is nothing to do

Every `add-comment` call in this section needs `item_number: <pr_number>` because the safe-output is configured with `target: "*"`. Skip the call entirely if `pr_number` is empty (nothing useful to comment on).

If `already_promoted` is `"1"`: the PR branch already has a `merge-rules: promote` commit. Call `add-comment` (with `item_number`) noting that the promotion already ran, then stop. Do not push.

If `no_artifact` is `"1"`: the source run did not attach a rule artifact (either no rule changes were needed, or the run generated none). Call `add-comment` (with `item_number`) noting that nothing was promoted, then stop. Do not push.

## If there is work to do

Call `push-to-pull-request-branch` once. Because the safe-output is configured with `target: "*"`, you **must** include `pull_request_number: <pr_number>` in the tool arguments — the workflow_run event has no implicit PR context and the push will fail without it.

Use a commit message of exactly this form:

```
merge-rules: promote .claude/rules/ from run <run-id>
```

Replace `<run-id>` with `source_run_id`. The `merge-rules:` prefix is load-bearing — future runs detect it and exit early to avoid double-promoting.

Then call `add-comment` once with `item_number: <pr_number>` (same reason — `target: "*"` requires an explicit target), a short confirmation, and a list of the rule files updated.

## Do not

- Invent a run ID if `source_run_id` is empty — exit via the "nothing to do" path instead.
- Make changes outside `.claude/rules/**`. The scope check already refuses this; don't try to work around it.
- Call `push-to-pull-request-branch` more than once. Only one push per invocation.