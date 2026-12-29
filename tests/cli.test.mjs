// Runs the real scripts against a stand-in for the gh CLI, so no network or token is needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mark } from '../scripts/rules.mjs';

const BOT = 'github-actions[bot]';
const SHA = 'a'.repeat(40);
const diff = (word) => `diff --git a/f.txt b/f.txt\nindex 1..2 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-old\n+${word}\n`;
const patchId = (text) => execFileSync('git', ['patch-id', '--stable'], { input: text, encoding: 'utf8' }).split(' ')[0];

const world = (over = {}) => ({
  pull: { number: 5, state: 'open', draft: false, labels: [], user: { login: BOT }, head: { sha: SHA, repo: { full_name: 'o/r' } }, base: { repo: { full_name: 'o/r' } } },
  reviews: [{ id: 1, state: 'COMMENTED', user: { login: BOT }, commit_id: SHA, body: '## Code review\nNothing to raise.' }],
  threads: [], checks: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success' }],
  files: [{ filename: 'docs/a.md', status: 'modified' }], commits: [{ author: { login: BOT } }], open: [], diff: diff('new'), ...over,
});

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const w = JSON.parse(fs.readFileSync(process.env.FAKE_WORLD, 'utf8'));
const a = process.argv.slice(2);
const has = (t) => a.some((x) => x.includes(t));
const say = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
if (a[0] === 'pr' && a[1] === 'diff') say(w.diff);
if (a[0] === 'pr' || a.includes('--method')) {
  const body = a.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : null;
  fs.appendFileSync(process.env.FAKE_WORLD + '.log', JSON.stringify({ call: a.join(' '), body }) + '\\n');
  say('{}');
}
if (has('graphql')) say([{ data: { repository: { pullRequest: { reviewThreads: { nodes: w.threads } } } } }]);
if (has('/reviews?')) say([w.reviews]);
if (has('/check-runs')) say([{ check_runs: w.checks }]);
if (has('/files?')) say([w.files]);
if (has('/commits?')) say([w.commits]);
if (has('/pulls?')) say([w.open]);
if (has('/pulls/5')) say(w.pull);
console.error('unexpected gh call', a); process.exit(1);
`;

function run(script, args, state, items = [], env = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'agents-'));
  writeFileSync(path.join(dir, 'gh'), FAKE);
  chmodSync(path.join(dir, 'gh'), 0o755);
  const file = path.join(dir, 'world.json');
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(path.join(dir, 'out.json'), JSON.stringify({ items }));
  writeFileSync(`${file}.log`, '');
  const stdout = execFileSync(process.execPath, [new URL(`../scripts/${script}.mjs`, import.meta.url).pathname, ...args], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, FAKE_WORLD: file, GITHUB_REPOSITORY: 'o/r', GH_AW_AGENT_OUTPUT: path.join(dir, 'out.json'), GATE_DATA_DIR: dir, DOCS_DATA_DIR: dir, GATE_WAIT_MINUTES: '0', ...env },
  });
  return { stdout, dir, writes: readFileSync(`${file}.log`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

const approve = [{ type: 'gate_verdict', verdict: 'approve', reason: 'Nothing open.' }];
const openThread = { isResolved: false, path: 'f.txt', line: 1, comments: { nodes: [{ author: { __typename: 'Bot', login: 'github-actions' }, body: 'This breaks.' }] } };

test('gate: approves the judged commit and signs the approval', () => {
  const { writes } = run('gate', ['decide', '5'], world(), approve);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.event, 'APPROVE');
  assert.equal(writes[0].body.commit_id, SHA);
  assert.ok(writes[0].body.body.includes(mark(patchId(diff('new')))));
});

test('gate: an open thread beats an approving judge', () => {
  const { writes } = run('gate', ['decide', '5'], world({ threads: [openThread] }), approve);
  assert.ok(!writes.some((w) => w.body?.event === 'APPROVE'));
  assert.ok(writes.some((w) => w.body?.labels?.includes('needs-human')));
});

test('gate: eligibility is read from GitHub', () => {
  assert.match(run('gate', ['eligible', '5'], world()).stdout, /ok=true/);
  assert.match(run('gate', ['eligible', '5'], world({ checks: [] })).stdout, /ok=false/);
});

test('gate: collect hands the judge the review and the trusted policy', () => {
  const { dir } = run('gate', ['collect', '5'], world({ threads: [openThread] }));
  const review = JSON.parse(readFileSync(path.join(dir, 'review.json'), 'utf8'));
  assert.equal(review.threads[0].author, BOT);
  assert.ok(readFileSync(path.join(dir, 'gate-policy.md'), 'utf8').includes('Merge Gate policy'));
});

test('gate: a push that changes the code dismisses the approval, a rebase does not', () => {
  const approved = { id: 9, state: 'APPROVED', user: { login: BOT }, body: mark(patchId(diff('new'))) };
  assert.equal(run('gate', ['stale', '5'], world({ reviews: [approved] })).writes.length, 0);
  const { writes } = run('gate', ['stale', '5'], world({ reviews: [approved], diff: diff('changed') }));
  assert.equal(writes.length, 1);
  assert.match(writes[0].call, /reviews\/9\/dismissals/);
});

test('gate: rejects anything that is not a number', () => {
  assert.throws(() => run('gate', ['eligible', '5/../6'], world()));
});

test('docs: finds the pull request a run opened, and not a run with a longer number', () => {
  const open = [{ number: 8, body: 'https://github.com/o/r/actions/runs/1234' }, { number: 5, body: 'https://github.com/o/r/actions/runs/123' }];
  assert.match(run('docs', ['find', '123'], world({ open })).stdout, /^pr=5$/m);
});

const labeled = { ...world().pull, labels: [{ name: 'docs-upkeep' }] };
const verified = [{ type: 'claims_verdict', verdict: 'verified', reason: 'All supported.', head: SHA }];

test('docs: a dry run comments, live merges the checked commit', () => {
  const dry = run('docs', ['decide', '5'], world({ pull: labeled }), verified).writes;
  assert.equal(dry.length, 1);
  assert.match(dry[0].body.body, /^Dry run/);
  const live = run('docs', ['decide', '5'], world({ pull: labeled }), verified, { DOCS_MERGE: 'live' }).writes;
  assert.equal(live.length, 1);
  assert.match(live[0].call, new RegExp(`pr merge 5 .*--match-head-commit ${SHA}`));
});

test('docs: a change after the check goes to a person', () => {
  const { writes } = run('docs', ['decide', '5'], world({ pull: labeled }), [{ ...verified[0], head: 'b'.repeat(40) }], { DOCS_MERGE: 'live' });
  assert.ok(!writes.some((w) => w.call.startsWith('pr merge')));
  assert.ok(writes.some((w) => w.body?.labels?.includes('needs-human')));
});
