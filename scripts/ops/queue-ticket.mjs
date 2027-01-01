#!/usr/bin/env node
// queue-ticket: node scripts/ops/queue-ticket.mjs --queue <NEXT-....txt> --ticket <ticket.md> --job <id> [--first] [--repo <dir>] [--config <file>]
// Lints the ticket first; on any problem prints it and exits 1 WITHOUT touching the queue. On success appends
// `- [ ] ticket=<path> | job=<id>` (or inserts it before the first open line with --first). Refuses a duplicate job id.
// Exit: 0 queued, 1 lint problems or duplicate job, 2 bad args or bad config, 3 applier parser not found.
import { readFileSync, writeFileSync } from 'node:fs';
import { addToQueue, lintFile, loadConfig, loadParser } from '../lib/ticketLint.mjs';

const o = { first: false, repo: process.cwd() };
const a = process.argv.slice(2);
for (let i = 0; i < a.length; i++) {
  if (a[i] === '--first') o.first = true;
  else if (['--queue', '--ticket', '--job', '--repo', '--config'].includes(a[i])) o[a[i].slice(2)] = a[++i];
  else { console.error(`unknown argument ${a[i]}`); process.exit(2); }
}
if (!o.queue || !o.ticket || !/^[A-Za-z0-9._-]+$/.test(o.job || '')) {
  console.error('usage: node scripts/ops/queue-ticket.mjs --queue <NEXT-....txt> --ticket <ticket.md> --job <id> [--first] [--repo <dir>] [--config <file>]');
  process.exit(2);
}
let config;
try { config = loadConfig({ file: o.config, repoRoot: o.repo }); } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); }
const loaded = await loadParser({ config });
if (loaded.error) {
  console.error(loaded.error);
  process.exit(3);
}
let queue;
try { queue = readFileSync(o.queue, 'utf8'); } catch { queue = ''; }
// a ticket this queue already lists is in work: its release lines only warn, so a further job is not stopped
const listed = queue.split(/\r?\n/).some((l) => /\bticket=([^|]+?)\s*\|/.exec(l)?.[1] === o.ticket.replace(/\\/g, '/'));
const r = lintFile(o.ticket, { parser: loaded.parser, repoRoot: o.repo, config: listed ? { ...config, releaseLines: 'warn' } : config });
for (const w of r.warnings) console.log(w);
if (r.problems.length) {
  for (const p of r.problems) console.log(p);
  console.log('not queued');
  process.exit(1);
}
const res = addToQueue(queue, { ticket: o.ticket, job: o.job, first: o.first });
if (!res.ok) {
  console.log(`${o.queue}: ${res.reason}`);
  process.exit(1);
}
writeFileSync(o.queue, res.text);
console.log(`queued ${o.job} in ${o.queue}`);
