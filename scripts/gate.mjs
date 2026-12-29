// Merge Gate. Usage: node scripts/gate.mjs eligible|collect|decide|stale <pr>
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { askForHuman, get, gh, list, output, prNumber, repo, send, sleep } from './github.mjs';
import { BOT, blockedReason, checkState, decideApproval, latestReview, mark, staleApproval, verdictsFrom } from './rules.mjs';

const [command, rawPr] = process.argv.slice(2);
const pr = prNumber(rawPr);
const base = `repos/${repo()}`;
const checkName = process.env.GATE_CHECK || 'test';
const manual = process.env.GATE_MANUAL === 'true';
const DATA = process.env.GATE_DATA_DIR || '/tmp/gh-aw/data';

const pull = () => get(`${base}/pulls/${pr}`);
const reviews = () => list(`${base}/pulls/${pr}/reviews?per_page=100`);
const checks = (sha) => checkState(list(`${base}/commits/${sha}/check-runs?per_page=100`).flatMap((page) => page.check_runs), checkName);

function threads() {
  const [owner, name] = repo().split('/');
  const query = `query($owner:String!,$name:String!,$pr:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){
    reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated path line originalLine comments(first:20){nodes{author{__typename login} body}}}}}}}`;
  const pages = JSON.parse(gh(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `pr=${pr}`]));
  // GraphQL drops the "[bot]" suffix that the REST API uses.
  const login = (a) => (a ? (a.__typename === 'Bot' ? `${a.login}[bot]` : a.login) : null);
  return pages.flatMap((p) => p.data.repository.pullRequest.reviewThreads.nodes).map((t) => ({
    resolved: t.isResolved, outdated: t.isOutdated, path: t.path, line: t.line ?? t.originalLine, author: login(t.comments.nodes[0]?.author),
    comments: t.comments.nodes.map((c) => ({ author: login(c.author), body: c.body })),
  }));
}

function fingerprint() {
  const diff = gh(['pr', 'diff', String(pr), '--repo', repo()]);
  if (!diff.trim()) return 'empty';
  return execFileSync('git', ['patch-id', '--stable'], { input: diff, encoding: 'utf8' }).split(' ')[0] || 'empty';
}

if (command === 'eligible') {
  const current = pull();
  const blocked = blockedReason(current, { manual });
  let check = 'not read';
  if (!blocked) {
    const deadline = Date.now() + Number(process.env.GATE_WAIT_MINUTES || 15) * 60_000;
    check = checks(current.head.sha);
    while (['missing', 'pending'].includes(check) && Date.now() < deadline) {
      await sleep(20_000);
      check = checks(current.head.sha);
    }
  }
  output({ ok: !blocked && check === 'success', reason: blocked ?? `the required check is ${check}` });
} else if (command === 'collect') {
  mkdirSync(DATA, { recursive: true });
  const save = (name, value) => writeFileSync(`${DATA}/${name}`, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  const all = threads();
  // For the reviewer: every earlier thread, whoever started it.
  save('pr-description.md', pull().body ?? '');
  save('review-threads.json', all.map(({ author, ...t }) => t));
  // For the judge: only what the reviewer said, and the replies to it.
  const latest = latestReview(reviews());
  save('summary.json', latest ? { submitted_at: latest.submitted_at, commit_id: latest.commit_id, body: latest.body } : {});
  save('threads.json', all.filter((t) => t.author === BOT).map((t) => ({ isResolved: t.resolved, isOutdated: t.outdated, path: t.path, line: t.line, finding: t.comments[0].body, replies: t.comments.slice(1) })));
  // Copied from beside this script, so the judge always reads the trusted policy.
  copyFileSync(new URL('../.github/gate-policy.md', import.meta.url), `${DATA}/gate-policy.md`);
} else if (command === 'decide') {
  // Read everything again: the pull request may have moved while the model was reading.
  const current = pull();
  const head = current.head.sha;
  const before = fingerprint();
  const result = decideApproval({
    blocked: blockedReason(current, { manual }), check: checks(head), review: latestReview(reviews()), head, threads: threads(),
    verdicts: verdictsFrom(JSON.parse(readFileSync(process.env.GH_AW_AGENT_OUTPUT, 'utf8')), 'gate_verdict'),
  });
  if (result.approve) {
    // commit_id ties the approval to the commit that was judged.
    send('POST', `${base}/pulls/${pr}/reviews`, { event: 'APPROVE', commit_id: head, body: `Merge Gate: the code review left nothing open. A person still merges.\n\n${mark(before)}` });
    console.log(`Approved #${pr} at ${head}`);
  } else {
    askForHuman(pr, 'Merge Gate stopped for a person', result.reasons);
  }
} else if (command === 'stale') {
  // GitHub can take a moment to show a push. Reading too early would compare the old diff.
  const pushed = process.env.PUSHED_SHA;
  let shown = pull().head.sha;
  for (let i = 0; pushed && shown !== pushed && i < 10; i += 1) {
    await sleep(3000);
    shown = pull().head.sha;
  }
  if (pushed && shown !== pushed) console.log('A newer push has replaced this one, or GitHub is still catching up. Checking what it shows now.');
  // New code deserves a fresh look, so the next review can start the gate again.
  if (pull().labels.some((label) => label.name === 'needs-human')) send('DELETE', `${base}/issues/${pr}/labels/needs-human`, {});
  const id = staleApproval(reviews(), fingerprint());
  if (id) {
    send('PUT', `${base}/pulls/${pr}/reviews/${id}/dismissals`, { message: 'The code changed after Merge Gate approved it.', event: 'DISMISS' });
    console.log(`Dismissed approval ${id}`);
  } else console.log('No Merge Gate approval to dismiss.');
} else {
  throw new Error(`Unknown command: ${command}`);
}
