#!/usr/bin/env node
// ticket-lint: node scripts/ops/ticket-lint.mjs [--repo <dir>] [--config <file>] <ticket.md> [...]
// One output line per problem: `<file>: <problem>`. Exit 0 clean, 1 problems, 2 bad args or bad config, 3 applier parser not found.
// Config: --config, else <repo>/.ticket-lint.json, else generic defaults (docs/TICKET-LINT.md).
// --overlap [--repo <dir>] [--config <file>]: compare the May-change lists of all open tickets; no parser needed. Exit 1 = overlap.
// Parser = the applier's own parseTicket (env TICKET_PARSER_MODULE or config.parserModule); never a copy.
import { lintFile, loadConfig, loadParser } from '../lib/ticketLint.mjs';
import { findOverlaps, loadTickets } from '../lib/ticketOverlap.mjs';

const args = process.argv.slice(2);
let repo = process.cwd();
let configFile;
const files = [];
let overlap = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--repo') repo = args[++i];
  else if (args[i] === '--config') configFile = args[++i];
  else if (args[i] === '--overlap') overlap = true;
  else files.push(args[i]);
}
if (overlap ? files.length || !repo : !files.length || !repo) {
  console.error('usage: node scripts/ops/ticket-lint.mjs [--repo <dir>] [--config <file>] <ticket.md> [...] | --overlap [--repo <dir>] [--config <file>]');
  process.exit(2);
}
let config;
try { config = loadConfig({ file: configFile, repoRoot: repo }); } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); }
if (overlap) {
  const tickets = loadTickets(repo, config);
  const hits = findOverlaps(tickets, config.overlapExempt);
  const unread = tickets.filter((x) => !x.paths.length).map((x) => x.id);
  for (const h of hits) console.log(`OVERLAP ${h.a} <-> ${h.b}: ${h.pathA} vs ${h.pathB}`);
  if (unread.length) console.log(`${unread.length} open ticket(s) with a May change list but no readable path (not compared): ${unread.join(', ')}`);
  console.log(hits.length ? `${hits.length} overlap(s): order the later ticket after the earlier PR is merged.` : 'no overlaps among open tickets with a May change list.');
  process.exit(hits.length ? 1 : 0);
}
const loaded = await loadParser({ config });
if (loaded.error) {
  console.error(loaded.error);
  process.exit(3);
}
let bad = false;
for (const f of files) {
  const r = lintFile(f, { parser: loaded.parser, repoRoot: repo, config });
  for (const w of r.warnings) console.log(w);
  for (const p of r.problems) console.log(p);
  if (r.problems.length) bad = true;
  else console.log(`${f}: clean`);
}
process.exit(bad ? 1 : 0);
