#!/usr/bin/env bash
# Create every label these workflows use. Safe to run again: a label that already
# exists is left alone, so your own colors and descriptions survive.
#
# Usage:
#   ./create-labels.sh                 # current repo (gh CLI default)
#   ./create-labels.sh owner/repo      # explicit target
#
# Requires: gh CLI authenticated with `repo` scope.

set -euo pipefail

repo_flag=()
if [[ $# -gt 0 ]]; then
  repo_flag=(--repo "$1")
fi

# name | color (hex, no #) | description
labels=(
  "ai-review|0E8A16|Trigger AI code review on this PR (auto-removed on activation)"
  "ai-reviewed|C2E0C6|AI code review completed successfully"
  "ai-review-failed|B60205|AI code review run failed — see Actions logs"
  "needs-human|D93F0B|An agent stopped here; a person needs to look"
  "no-automerge|5319E7|Keep automation from approving or merging this PR"
  "documentation|0075CA|Improvements or additions to documentation"
  "automation|BFD4F2|Opened by a workflow"
  "bootstrap|FEF2C0|First set of generated docs and agent rules"
)

# Snapshot existing labels once so we don't re-query per name. Filter exactly
# (grep -Fx) to avoid prefix collisions like `ai-review` vs `ai-reviewed`.
existing="$(gh label list --limit 200 --json name -q '.[].name' ${repo_flag[@]+"${repo_flag[@]}"})"

for entry in "${labels[@]}"; do
  IFS='|' read -r name color desc <<< "$entry"
  if grep -Fxq -- "$name" <<<"$existing"; then
    echo "label '$name' already exists — leaving it alone"
    continue
  fi
  gh label create "$name" \
    --color "$color" \
    --description "$desc" \
    ${repo_flag[@]+"${repo_flag[@]}"}
done

echo "All labels are ready."