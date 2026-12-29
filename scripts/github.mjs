// Small wrapper around the gh CLI. Uses whatever GH_TOKEN the job provides.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

export const repo = () => {
  if (!process.env.GITHUB_REPOSITORY) throw new Error('GITHUB_REPOSITORY is not set');
  return process.env.GITHUB_REPOSITORY;
};

export function gh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
}

export const get = (path) => JSON.parse(gh(['api', path]));
export const list = (path) => JSON.parse(gh(['api', '--paginate', '--slurp', path])).flat();
export const send = (method, path, body) =>
  gh(['api', '--method', method, path, '--input', '-'], JSON.stringify(body));

// Numbers end up in API paths, so accept nothing but a plain positive integer.
export function prNumber(value) {
  if (!/^[1-9]\d{0,9}$/.test(value ?? '')) throw new Error(`Not a pull request number: "${value}"`);
  return Number(value);
}

export function output(values) {
  const lines = Object.entries(values).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, ' ')}`);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function askForHuman(pr, title, reasons) {
  const base = `repos/${repo()}`;
  try {
    send('POST', `${base}/labels`, { name: 'needs-human', color: 'd93f0b', description: 'An agent stopped here for a person' });
  } catch { /* the label already exists */ }
  send('POST', `${base}/issues/${pr}/labels`, { labels: ['needs-human'] });
  send('POST', `${base}/issues/${pr}/comments`, { body: [`**${title}**`, '', ...reasons.map((r) => `- ${r}`)].join('\n') });
}
