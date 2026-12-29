// Docs Upkeep. Usage: node scripts/docs.mjs collect <days> | find <run-id> | diff <pr> | decide <pr>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { askForHuman, get, gh, list, output, prNumber, repo, send } from './github.mjs';
import { checkState, decideDocsMerge, docsBlockedReasons, verdictsFrom } from './rules.mjs';

const [command, arg] = process.argv.slice(2);
const base = `repos/${repo()}`;
const DATA = process.env.DOCS_DATA_DIR || '/tmp/gh-aw/data';

const facts = (pr) => ({
  pr: get(`${base}/pulls/${pr}`),
  files: list(`${base}/pulls/${pr}/files?per_page=100`),
  commits: list(`${base}/pulls/${pr}/commits?per_page=100`),
});

if (command === 'collect') {
  // The script gathers history so the model only has to read it, and can't quietly swap in something easier.
  const days = Math.min(Math.max(Number.parseInt(arg, 10) || 7, 1), 90);
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const merged = JSON.parse(gh(['pr', 'list', '--repo', repo(), '--state', 'merged', '--search', `merged:>=${since}`, '--limit', '50', '--json', 'number,title,body,mergedAt,files']));
  const missing = [];
  const changes = merged.map((pr) => {
    try {
      const comments = list(`${base}/pulls/${pr.number}/comments?per_page=100`);
      return { ...pr, files: pr.files.map((f) => f.path), reviewComments: comments.map((c) => ({ path: c.path, author: c.user?.login, body: c.body })) };
    } catch {
      missing.push(pr.number);
      return { ...pr, files: pr.files.map((f) => f.path), reviewComments: null };
    }
  });
  mkdirSync(DATA, { recursive: true });
  writeFileSync(`${DATA}/changes.json`, JSON.stringify({ since, limitReached: merged.length === 50, commentsMissingFor: missing, changes }, null, 2));
  output({ count: changes.length });
} else if (command === 'find') {
  if (!/^\d+$/.test(arg ?? '')) throw new Error('Not a run ID');
  // gh-aw links the run in the body of every pull request it opens.
  const link = new RegExp(`/${repo().replace(/[.]/g, '\\.')}/actions/runs/${arg}(?!\\d)`);
  const found = list(`${base}/pulls?state=open&per_page=100`).find((pr) => link.test(pr.body ?? ''));
  output({ pr: found?.number ?? '' });
} else if (command === 'diff') {
  mkdirSync(DATA, { recursive: true });
  const pr = prNumber(arg);
  writeFileSync(`${DATA}/head.txt`, get(`${base}/pulls/${pr}`).head.sha);
  writeFileSync(`${DATA}/docs.diff`, gh(['pr', 'diff', String(pr), '--repo', repo()]));
} else if (command === 'decide') {
  const pr = prNumber(arg);
  const now = facts(pr);
  const head = now.pr.head.sha;
  const blocked = docsBlockedReasons(now);
  const runs = list(`${base}/commits/${head}/check-runs?per_page=100`).flatMap((page) => page.check_runs);
  const verdicts = verdictsFrom(JSON.parse(readFileSync(process.env.GH_AW_AGENT_OUTPUT, 'utf8')), 'claims_verdict');
  if (verdicts[0]?.head?.trim() !== head) blocked.push('It changed after the claims were checked.');
  const result = decideDocsMerge({
    blocked, check: checkState(runs, process.env.DOCS_CHECK || 'test'), mode: process.env.DOCS_MERGE, verdicts,
  });
  if (result.action === 'merge') gh(['pr', 'merge', String(pr), '--repo', repo(), '--squash', '--match-head-commit', head]);
  else if (result.action === 'dry-run') send('POST', `${base}/issues/${pr}/comments`, { body: 'Dry run: every claim checked out, so this would merge. Set the `DOCS_MERGE` variable to `live` to turn merging on.' });
  else askForHuman(pr, 'Docs Check stopped for a person', result.reasons);
  console.log(result);
} else {
  throw new Error(`Unknown command: ${command}`);
}
