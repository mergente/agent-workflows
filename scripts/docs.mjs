// Docs Check. Usage: node scripts/docs.mjs find | diff <pr> | decide <pr>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { askForHuman, get, gh, list, output, prNumber, repo, send } from './github.mjs';
import { checkState, decideDocsMerge, docsBlockedReasons, findDocsPull, verdictsFrom } from './rules.mjs';

const [command, arg] = process.argv.slice(2);
const base = `repos/${repo()}`;
const DATA = process.env.DOCS_DATA_DIR || '/tmp/gh-aw/data';

const facts = (pr) => ({
  pr: get(`${base}/pulls/${pr}`),
  files: list(`${base}/pulls/${pr}/files?per_page=100`),
  commits: list(`${base}/pulls/${pr}/commits?per_page=100`),
});

if (command === 'find') {
  output({ pr: findDocsPull(list(`${base}/pulls?state=open&per_page=100`))?.number ?? '' });
} else if (command === 'diff') {
  mkdirSync(DATA, { recursive: true });
  const pr = prNumber(arg);
  const current = get(`${base}/pulls/${pr}`);
  writeFileSync(`${DATA}/head.txt`, current.head.sha);
  writeFileSync(`${DATA}/pr-body.md`, current.body ?? '');
  writeFileSync(`${DATA}/pr.diff`, gh(['pr', 'diff', String(pr), '--repo', repo()]));
} else if (command === 'decide') {
  const pr = prNumber(arg);
  const now = facts(pr);
  const head = now.pr.head.sha;
  const blocked = docsBlockedReasons({ ...now, agentRules: process.env.DOCS_MERGE_RULES === 'true' });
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
