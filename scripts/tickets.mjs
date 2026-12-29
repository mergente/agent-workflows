// Saves the GitHub issues a pull request names. Usage: PR_TEXT="..." node scripts/tickets.mjs <file>
// Using another tracker? Replace this script and keep the output fields.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { get, repo } from './github.mjs';

const file = process.argv[2] ?? 'evidence/tickets.json';
const numbers = [...new Set([...(process.env.PR_TEXT ?? '').matchAll(/(?<![\w/&])#(\d{1,9})\b/g)].map((m) => m[1]))].slice(0, 20);
const tickets = numbers.flatMap((number) => {
  try {
    const issue = get(`repos/${repo()}/issues/${number}`);
    if (issue.pull_request) return [];
    return [{ key: `#${number}`, url: issue.html_url, summary: issue.title, status: issue.state, assignee: issue.assignee?.login ?? null, description: issue.body ?? '' }];
  } catch {
    console.warn(`Could not read #${number}`);
    return [];
  }
});
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify(tickets, null, 2));
console.log(`Saved ${tickets.length} ticket(s)`);
