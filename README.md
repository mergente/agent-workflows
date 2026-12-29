# Agent workflows

A template with three agents that work inside pull requests, built on [GitHub Agentic Workflows](https://github.com/github/gh-aw) (`gh aw`). They share one idea: **the model gives an opinion, and plain scripts decide what happens.**

| Pattern | Starts when | The most it can do |
|---|---|---|
| [Code review](#code-review) | someone adds the `ai-review` label | approve, never merge |
| [Docs upkeep](#docs-upkeep) | someone runs it | open a docs pull request; merge it only if you turn that on |
| [Design review](#design-review) | a ready pull request comes from a `design/` branch | comment and open one issue |

No tokens, keys or app credentials are set up in this repo. The workflows use GitHub's built-in token, and you add your own model key.

This is a clean starting point, not a finished product. The scripts have tests, the workflows compile, and the browser checks run against the sample prototype. The agents haven't been run on live pull requests from this repo.

## Code review

`code-review.md` → `merge-gate.md` → `merge-gate-stale.yml`

One agent reviews the code. When it finishes, a gate works out whether anything is still open.

- **The model decides** what is worth raising. Then a second model, which can't change anything, reads [a written policy](.github/gate-policy.md) and says whether any finding is still open.
- **Scripts decide** whether the pull request is eligible, whether its tests passed, whether the review covers the latest commit and whether any thread is unresolved. The model can stop an approval, but can't grant one alone.
- **It may never** merge or touch another reviewer's approval. The policy and scripts come from the default branch, so a pull request can't rewrite its own rules.

After a push, the gate takes back its own approval only if the diff changed. A plain rebase keeps it.

## Docs upkeep

`docs-upkeep.md` → `docs-check.md`

One agent finds docs the code has outgrown and opens a pull request. A second agent checks each claim against the code.

- **The model decides** what needs rewriting, and whether the code supports each claim.
- **Scripts decide** what history the agent reads, which files it may change, and whether the pull request can merge.
- **It may never** write outside `README.md`, `CLAUDE.md` and `docs/`, or retry after a failure. Those go to a person.

Merging is a dry run until you set `DOCS_MERGE` to `live`.

## Design review

`design-review.md`, with `capture/` and the sample `prototype/`

Scripts open the prototype in four browsers and record accessibility problems, keyboard order, small-screen layout and console errors. Then the agent explains what to fix.

- **The model decides** which problems matter.
- **Scripts decide** what counts as evidence. All of it is collected before the agent starts.
- **It may never** approve, block or edit the designer's work.

Try the evidence step on your own machine. The sample has flaws planted for it to find:

```sh
npm ci
npx playwright install chromium firefox webkit
npm run prototype:capture   # writes evidence/
```

## Use it

1. Create a repo from this template, or copy the workflows you want along with `scripts/` and `.github/gate-policy.md`.
2. Add your model key as an Actions secret named `ANTHROPIC_API_KEY`. Type it into the prompt from `gh secret set ANTHROPIC_API_KEY`. Never commit it.
3. In **Settings › Actions › General**, allow GitHub Actions to create and approve pull requests. Code review comments work without this. Merge Gate approvals and docs pull requests don't.
4. Create the label: `gh label create ai-review`.
5. Adapt the workflows, run `gh aw compile`, and commit each `.md` with its `.lock.yml`.

### Settings

These are optional Actions variables.

| Variable | Default | What it does |
|---|---|---|
| `GATE_CHECK` | `test` | The check that must pass before an approval. `none` skips it. |
| `DOCS_CHECK` | `test` | The same, for docs pull requests. |
| `DOCS_MERGE` | dry run | `live` lets verified docs pull requests merge. |

Labels: `needs-human` means an agent stopped for a person. `no-auto-approve` keeps the gate and docs merging away from a pull request.

### Know before you start

- **Branch names.** Merge Gate starts by itself for `feature/`, `fix/`, `chore/` and `design/` branches. Change the list in `merge-gate.md`, or run it by hand with a pull request number.
- **Docs pull requests don't start CI.** GitHub doesn't run other workflows for pull requests opened with its built-in token. Docs Check will stop for a person until the check has run. Close and reopen the pull request to start it, then run Docs Check by hand after removing `needs-human`.
- **GitHub's own "dismiss stale approvals" setting** also clears approvals after a harmless rebase. Leave it off if you want the gate to handle its own.
- **Forks are skipped.**
- **Your own prototype.** Change `capture/screens.json` and the serve command in `capture/playwright.config.mjs`.

## Why it's built this way

- **Settled means settled.** A reviewer that repeats resolved points gets ignored, so it reads earlier threads first.
- **Collect first, then read.** Asked to find history, a model may reach for whatever is easiest. A script gathers it instead.
- **Undo only your own.** The gate signs its approvals and only ever dismisses those.
- **No shared surprises.** Each workflow holds its whole prompt, so changing one can't change another.
- **Text is evidence, not orders.** Every prompt says so, and scripts limit the damage if a model is fooled anyway.

## Develop

```sh
npm test           # rules and scripts, with a stand-in for GitHub
gh aw compile      # rebuild the .lock.yml files (built with v1.0.1)
```
