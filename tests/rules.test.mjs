import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as rules from '../scripts/rules.mjs';

const { BOT } = rules;
const pull = (over = {}) => ({ state: 'open', draft: false, labels: [], user: { login: BOT }, head: { sha: 'aaa', repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } }, ...over });
const review = { user: { login: BOT }, body: '## AI Code Review\nNothing to raise.', commit_id: 'aaa' };
const ready = { blocked: null, check: 'success', review, head: 'aaa', threads: [], verdicts: [{ verdict: 'approve' }] };

test('approves when nothing is open', () => assert.equal(rules.decideApproval(ready).approve, true));

for (const [name, change] of Object.entries({
  'the review is for an older commit': { head: 'bbb' },
  'there is no review': { review: null },
  'the check failed': { check: 'failure' },
  'the pull request is blocked': { blocked: 'it is a draft' },
  'the judge asks for a person': { verdicts: [{ verdict: 'needs_human' }] },
  'the judge approves but lists an open finding': { verdicts: [{ verdict: 'approve', open_findings: 'a.js:1 — breaks' }] },
  'the judge says nothing': { verdicts: [] },
  'the judge answers twice': { verdicts: [{ verdict: 'approve' }, { verdict: 'approve' }] },
  'a thread is open, whatever the judge says': { threads: [{ author: BOT, resolved: false }] },
})) test(`does not approve when ${name}`, () => {
  const result = rules.decideApproval({ ...ready, ...change });
  assert.equal(result.approve, false);
  assert.equal(result.reasons.length, 1);
});

test('a resolved thread is settled', () => assert.equal(rules.decideApproval({ ...ready, threads: [{ author: BOT, resolved: true }] }).approve, true));

test('blocks closed, draft, fork and opted-out pull requests', () => {
  assert.equal(rules.blockedReason(pull()), null);
  assert.ok(rules.blockedReason(pull({ state: 'closed' })));
  assert.ok(rules.blockedReason(pull({ draft: true })));
  assert.ok(rules.blockedReason(pull({ head: { sha: 'a', repo: { full_name: 'x/r' } } })));
  assert.ok(rules.blockedReason(pull({ head: { sha: 'a', repo: null } })));
  assert.ok(rules.blockedReason(pull({ labels: [{ name: 'no-automerge' }] })));
});

test('needs-human holds until a person starts the gate by hand', () => {
  const waiting = pull({ labels: [{ name: 'needs-human' }] });
  assert.ok(rules.blockedReason(waiting));
  assert.equal(rules.blockedReason(waiting, { manual: true }), null);
});

test('the newest run of a check decides', () => {
  const runs = [{ id: 2, name: 'test', status: 'completed', conclusion: 'success' }, { id: 1, name: 'test', status: 'completed', conclusion: 'failure' }];
  assert.equal(rules.checkState(runs, 'test'), 'success');
  assert.equal(rules.checkState([...runs, { id: 3, name: 'test', status: 'in_progress' }], 'test'), 'pending');
  assert.equal(rules.checkState(runs, 'build'), 'missing');
  assert.equal(rules.checkState([], 'none'), 'success');
});

test('only the bot can supply the review the gate reads', () => {
  assert.equal(rules.latestReview([{ ...review, user: { login: 'someone' } }]), null);
  assert.equal(rules.latestReview([review]), review);
});

test('takes back only its own approval, and only when the diff changed', () => {
  const own = { id: 7, state: 'APPROVED', user: { login: BOT }, body: rules.mark('abc123') };
  assert.equal(rules.staleApproval([own], 'abc123'), null);
  assert.equal(rules.staleApproval([own], 'def456'), 7);
  assert.equal(rules.staleApproval([{ ...own, state: 'DISMISSED' }], 'def456'), null);
  assert.equal(rules.staleApproval([{ ...own, user: { login: 'someone' } }], 'def456'), null);
});

const docs = (over = {}) => ({ pr: pull({ labels: rules.DOCS_LABELS.map((name) => ({ name })) }), files: [{ filename: 'docs/setup.md', status: 'modified' }], commits: [{ author: { login: BOT } }], ...over });

test('docs changes stay inside the allowed files', () => {
  assert.deepEqual(rules.docsBlockedReasons(docs()), []);
  for (const filename of ['src/index.js', '.github/workflows/ci.yml', 'docs-private/a.md', 'packages/README.md'])
    assert.equal(rules.docsBlockedReasons(docs({ files: [{ filename, status: 'modified' }] })).length, 1, filename);
  assert.equal(rules.docsBlockedReasons(docs({ files: [{ filename: 'docs/a.md', status: 'removed' }] })).length, 1);
});

test('docs changes by anyone else go to a person', () => {
  assert.equal(rules.docsBlockedReasons(docs({ commits: [{ author: { login: BOT } }, { author: { login: 'someone' } }] })).length, 1);
  assert.equal(rules.docsBlockedReasons(docs({ pr: pull() })).length, 1);
});

test('merging docs is a dry run until it is set to live', () => {
  const ok = { blocked: [], check: 'success', verdicts: [{ verdict: 'verified', claims: JSON.stringify([{ file: 'a.md', claim: 'x', status: 'verified', evidence: 'a.js:1' }]) }] };
  assert.equal(rules.decideDocsMerge(ok).action, 'dry-run');
  assert.equal(rules.decideDocsMerge({ ...ok, mode: 'true' }).action, 'dry-run');
  assert.equal(rules.decideDocsMerge({ ...ok, mode: 'live' }).action, 'merge');
  assert.equal(rules.decideDocsMerge({ ...ok, mode: 'live', verdicts: [{ ...ok.verdicts[0], verdict: 'needs_human' }] }).action, 'human');
  assert.equal(rules.decideDocsMerge({ ...ok, mode: 'live', check: 'missing' }).action, 'human');
});

test('the workflow and the script allow the same docs', () => {
  const source = readFileSync(new URL('../.github/workflows/docs-sync.md', import.meta.url), 'utf8');
  const block = source.match(/allowed-files:\n((?: +- .+\n)+)/)[1];
  assert.deepEqual(block.trim().split('\n').map((l) => l.trim().slice(2).replaceAll('"', '')), rules.DOCS_ALLOWED);
});

test('docs merge needs evidence for every claim', () => {
  const claim = (status) => ({ file: 'a.md', claim: 'x', status, evidence: 'e' });
  const act = (claims) => rules.decideDocsMerge({ blocked: [], check: 'success', mode: 'live', verdicts: [{ verdict: 'verified', claims }] }).action;
  assert.equal(act(JSON.stringify([claim('verified')])), 'merge');
  for (const bad of [undefined, 'not json', '[]', JSON.stringify([claim('verified'), claim('unverifiable')])]) assert.equal(act(bad), 'human');
});

test('agent rules need their own opt-in, and low confidence goes to a person', () => {
  const change = docs({ files: [{ filename: '.claude/rules/tests.md', status: 'modified' }] });
  assert.equal(rules.docsBlockedReasons(change).length, 1);
  assert.deepEqual(rules.docsBlockedReasons({ ...change, agentRules: true }), []);
  assert.equal(rules.docsBlockedReasons(docs({ pr: { ...docs().pr, body: '| a.md | x | Low | y |' } })).length, 1);
});

test('finds the newest docs pull request that is not waiting for a person', () => {
  const at = (number, over = {}) => ({ ...docs().pr, number, title: '[docs] Sync', ...over });
  assert.equal(rules.findDocsPull([at(3), at(8), at(9, { user: { login: 'someone' } }), at(10, { title: '[docs-generate] First' })]).number, 8);
  assert.equal(rules.findDocsPull([at(3, { labels: [...docs().pr.labels, { name: 'needs-human' }] })]), null);
});

test('every label a workflow or script uses is in the setup script', () => {
  const setup = readFileSync(new URL('../scripts/create-labels.sh', import.meta.url), 'utf8');
  for (const name of ['ai-review', 'ai-reviewed', 'ai-review-failed', 'needs-human', 'no-automerge', 'bootstrap', ...rules.DOCS_LABELS]) assert.ok(setup.includes(`"${name}|`), name);
});
