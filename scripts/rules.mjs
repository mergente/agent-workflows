// Every decision a script makes, as plain functions with no network calls, so each can be tested.

export const BOT = 'github-actions[bot]';
export const REVIEW_HEADING = '## Code review';
export const DOCS_LABEL = 'docs-upkeep';
// Keep in step with allowed-files in .github/workflows/docs-upkeep.md. A test compares the two.
export const DOCS_ALLOWED = ['README.md', 'CLAUDE.md', 'docs/**'];

const MARK = /<!-- merge-gate:([0-9a-f]+|empty) -->/;
export const mark = (fingerprint) => `<!-- merge-gate:${fingerprint} -->`;

const hasLabel = (pr, name) => pr.labels.some((label) => label.name === name);

// The newest run of a named check decides, so a re-run replaces an older failure.
export function checkState(runs, name) {
  if (name === 'none') return 'success';
  const newest = runs.filter((run) => run.name === name).sort((a, b) => b.id - a.id)[0];
  if (!newest) return 'missing';
  return newest.status === 'completed' ? newest.conclusion : 'pending';
}

export function blockedReason(pr, { manual = false } = {}) {
  if (pr.state !== 'open') return 'it is not open';
  if (pr.draft) return 'it is a draft';
  if (pr.head.repo?.full_name !== pr.base.repo.full_name) return 'it comes from a fork';
  if (hasLabel(pr, 'no-auto-approve')) return 'it has the no-auto-approve label';
  if (!manual && hasLabel(pr, 'needs-human')) return 'it is already waiting for a person';
  return null;
}

export function latestReview(reviews) {
  return reviews.filter((r) => r.user?.login === BOT && r.body?.trimStart().startsWith(REVIEW_HEADING)).at(-1) ?? null;
}

// The model's verdict is one input. It can stop an approval, but can't grant one alone.
export function decideApproval({ blocked, check, review, head, threads, verdicts }) {
  const reasons = [];
  if (blocked) reasons.push(`This pull request can't be approved automatically: ${blocked}.`);
  if (check !== 'success') reasons.push(`The required check is ${check}.`);
  if (!review) reasons.push('There is no code review to judge.');
  else if (review.commit_id !== head) reasons.push('The review is for an older commit.');
  const open = threads.filter((t) => t.author === BOT && !t.resolved);
  if (open.length) reasons.push(`${open.length} review thread(s) are still open.`);
  if (verdicts.length !== 1) reasons.push('The judge did not give exactly one verdict.');
  else if (verdicts[0].verdict !== 'approve') reasons.push(`The judge asked for a person: ${verdicts[0].reason || 'no reason given'}`);
  return { approve: reasons.length === 0, reasons };
}

// Returns the gate's own approval if the diff has changed since. Never returns anyone else's.
export function staleApproval(reviews, fingerprint) {
  const own = reviews.filter((r) => r.user?.login === BOT && MARK.test(r.body ?? '')).at(-1);
  if (!own || own.state !== 'APPROVED') return null;
  return own.body.match(MARK)[1] === fingerprint ? null : own.id;
}

export const isAllowedDoc = (path) =>
  DOCS_ALLOWED.some((rule) => (rule.endsWith('/**') ? path.startsWith(rule.slice(0, -2)) : path === rule));

export function docsBlockedReasons({ pr, files, commits }) {
  const reasons = [];
  const blocked = blockedReason(pr);
  if (blocked) reasons.push(`It can't merge automatically: ${blocked}.`);
  if (pr.user.login !== BOT || !hasLabel(pr, DOCS_LABEL)) reasons.push('Docs Upkeep did not open it.');
  if (commits.some((c) => c.author?.login !== BOT)) reasons.push('Someone else has added commits.');
  if (!files.length) reasons.push('It changes no files.');
  for (const file of files) {
    if (!isAllowedDoc(file.filename)) reasons.push(`\`${file.filename}\` is outside the allowed files.`);
    if (['removed', 'renamed'].includes(file.status)) reasons.push(`\`${file.filename}\` was ${file.status}.`);
  }
  return reasons;
}

// Dry run unless someone has set DOCS_MERGE to exactly "live".
export function decideDocsMerge({ blocked, check, verdicts, mode }) {
  const reasons = [...blocked];
  if (verdicts.length !== 1) reasons.push('The claim check did not give exactly one verdict.');
  else if (verdicts[0].verdict !== 'verified') reasons.push(`A claim could not be confirmed: ${verdicts[0].reason || 'no reason given'}`);
  if (check !== 'success') reasons.push(`The required check is ${check}.`);
  if (reasons.length) return { action: 'human', reasons };
  return { action: mode === 'live' ? 'merge' : 'dry-run', reasons };
}

export function verdictsFrom(agentOutput, type) {
  return (agentOutput.items ?? []).filter((item) => item.type === type);
}
