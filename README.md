# Agent workflows

**These are templates. They're here to show a pattern and an approach, not to be installed as they are.** Each one needs setup and changes before it can run in your repo. [What it takes to adopt one](#what-it-takes-to-adopt-one) lists the secrets, variables, labels and settings.

There are three patterns for agents that work inside pull requests, built on [GitHub Agentic Workflows](https://github.com/github/gh-aw) (`gh aw`). They share one idea: **the model gives an opinion, and plain scripts decide what happens.**

| Pattern | Starts when | The most it can do |
|---|---|---|
| [Code review](#code-review) | someone adds the `ai-review` label | approve, never merge |
| [Docs upkeep](#docs-upkeep) | someone runs it | open a docs pull request; merge it only if you turn that on |
| [Design review](#design-review) | a ready pull request comes from a `design/` branch | comment and open one issue |

The prompts are templated from workflows used on a working engineering team, with company details taken out. The scripts around them were rewritten for this repo. The scripts have tests, the workflows compile, and the browser checks run against the sample prototype. This version hasn't been run on live pull requests, so try it on a test repo first.

## Code review

| File | What it does |
|---|---|
| `code-review.md` | Reviews the pull request against your repo's own written rules |
| `merge-gate.md` | Approves only if the review left nothing open, following [the policy](.github/gate-policy.md) |
| `merge-gate-stale.yml` | After a push, takes back the gate's approval if the code changed |

- **The model decides** what breaks a rule. Then a second model, which can't change anything, says whether any finding is still open.
- **Scripts decide** whether the pull request is eligible, whether its tests passed, whether the review covers the latest commit and whether any thread is unresolved. The model can stop an approval, but can't grant one alone.
- **It may never** merge or touch another reviewer's approval. The policy and scripts come from the default branch, so a pull request can't rewrite its own rules.

## Docs upkeep

| File | What it does |
|---|---|
| `docs-generate.md` | Run once: writes the first set of agent rules and review instructions |
| `docs-sync.md` | Finds docs and rules the code has outgrown, and opens a pull request |
| `merge-rules.md` | Moves drafted `.claude/rules/` files onto that pull request, since the agent can't write there itself |
| `docs-check.md` | Checks every claim in a Docs Sync pull request against the code |

- **The model decides** what needs rewriting, and whether the code supports each claim.
- **Scripts decide** what history the agent reads, which files it may change, and whether the pull request can merge.
- **It may never** write outside its list of allowed files. A failed check, a low-confidence change or an unproven claim goes to a person.

Merging is a dry run until you turn it on, and files that steer coding agents need a second opt-in.

## Design review

| File | What it does |
|---|---|
| `design-review.md` | Reviews a designer's prototype and lists what has to change for production |
| [`design-profile.md`](.github/design-profile.md) | Tells the agent about your backend, design system and browsers. **Fill this in.** |
| `capture/` | Opens each screen in four browsers and records the evidence |
| `prototype/` | A small sample with flaws planted for it to find |

- **The model decides** which problems matter.
- **Scripts decide** what counts as evidence. All of it is collected before the agent starts, so the agent never needs a credential.
- **It may never** approve, block or edit the designer's work.

You can try the evidence step on your own machine, with no key:

```sh
npm ci
npx playwright install chromium firefox webkit
npm run prototype:capture   # writes evidence/
```

## What it takes to adopt one

Nothing is set up in this repo: no tokens, keys or app credentials. This is what you'd add to yours.

### 1. Files

| Pattern | Copy |
|---|---|
| Code review | its three workflows, `.github/gate-policy.md`, `scripts/` |
| Docs upkeep | its four workflows, `scripts/` |
| Design review | its workflow, `.github/design-profile.md`, `capture/`, `scripts/`, and the dev dependencies and `prototype:` scripts in `package.json` |

### 2. Secrets

| Secret | Needed by | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | all three | The only one you must add. Run `gh secret set ANTHROPIC_API_KEY` and paste it at the prompt. Never commit it. |
| `GITHUB_TOKEN` | all three | Built in. GitHub creates it for each run. |
| A read-only token | design review, optional | Only if your backend or packages live in another private repo. Use it in a setup step, never in the agent's. |

The compiled `.lock.yml` files also name some `GH_AW_…` secrets. Those are optional overrides built into `gh aw`.

### 3. Labels

Create them all at once. Labels you already have are left alone.

```sh
./scripts/create-labels.sh owner/repo
```

| Label | Used by | Meaning |
|---|---|---|
| `ai-review` | code review | Starts a review. Removed when the run begins. |
| `ai-reviewed`, `ai-review-failed` | code review | How the review ended |
| `needs-human` | merge gate, docs check | An agent stopped for a person. A push clears it, so use `no-automerge` for a lasting hold. |
| `no-automerge` | merge gate, docs check | Keeps automation from approving or merging |
| `documentation`, `automation` | docs upkeep | Marks its pull requests. The scripts only touch pull requests with both. |
| `bootstrap` | docs generate | The first set of docs |

### 4. Variables

All optional. Set them under **Settings › Secrets and variables › Actions › Variables**, or with `gh variable set`.

| Variable | Default | What it does |
|---|---|---|
| `GATE_CHECK` | `test` | The CI check that must pass before an approval. `none` skips it. |
| `DOCS_CHECK` | `test` | The same, for docs pull requests |
| `DOCS_MERGE` | dry run | `live` lets a verified docs pull request merge |
| `DOCS_MERGE_RULES` | off | `true` also allows changes to files that steer coding agents, such as `CLAUDE.md` |

### 5. Repo settings

- Under **Settings › Actions › General**, allow GitHub Actions to create and approve pull requests.
- Leave GitHub's "dismiss stale approvals" off if you want the gate to handle its own. That setting also clears approvals after a harmless rebase.

### 6. Changes to make

- **Rules to review against.** Code Review only enforces what your repo has written down in `CLAUDE.md`, `.claude/rules/` or `.github/instructions/`. With none of those, it has nothing to check. Docs Generate can write a first set.
- **Branches.** The templates assume `main`. Merge Gate starts by itself for `feature/`, `fix/`, `chore/` and `design/` branches. Change the lists, or run it by hand.
- **Allowed files.** If you change `allowed-files` in `docs-sync.md`, change `DOCS_ALLOWED` in `scripts/rules.mjs` too. A test compares them.
- **A schedule.** Docs Sync only runs by hand until you add one.
- **Your prototype.** Set the screens in `capture/screens.json` and the serve command in `capture/playwright.config.mjs`.
- **Tickets.** Design Review reads GitHub issues. For another tracker, replace `scripts/tickets.mjs`.
- **Models.** Each workflow pins one in its `model:` line.

Then compile, and commit each `.md` with its `.lock.yml`:

```sh
gh extension install github/gh-aw
gh aw compile
```

### Limits to know about

- **Docs pull requests don't start CI.** GitHub doesn't run other workflows for pull requests opened with its built-in token, so Docs Check stops for a person. Close and reopen the pull request to start CI, remove `needs-human`, then run Docs Check by hand.
- **Docs pull requests expire.** They close after 7 days if nobody merges them. `gh aw` generates `agentics-maintenance.yml` to do that, and it runs daily. Remove the `expires:` lines and compile again if you don't want it.
- **Forks are skipped.**
- **Merge Gate judges the review, not the change.** It doesn't check the code against its ticket or decide whether it's tested enough.

## Why it's built this way

- **Settled means settled.** A reviewer that repeats resolved points gets ignored, so it reads earlier threads first.
- **Collect first, then read.** Asked to find history, a model may reach for whatever is easiest. A script gathers it instead.
- **Propose, then promote.** The agent drafts protected files, and a separate step puts them in place.
- **Undo only your own.** The gate signs its approvals and only ever dismisses those.
- **No shared surprises.** Each workflow holds its whole prompt, so changing one can't change another.
- **Text is evidence, not orders.** The judging prompts say so, and scripts limit the damage if a model is fooled anyway.

## Develop

```sh
npm test           # rules and scripts, with a stand-in for GitHub
gh aw compile      # rebuild the .lock.yml files (built with v1.0.1)
```

## License

[MIT](LICENSE)
