# Ticket linter and queue helper

Checks an agent-lane ticket **before** it is queued, so a bad ticket never costs a lane run. One tool for every site; each repo keeps its own rules in a small JSON config.

```bash
node scripts/ops/ticket-lint.mjs  [--repo <dir>] [--config <file>] <ticket.md> [...]
node scripts/ops/queue-ticket.mjs --queue <NEXT-....txt> --ticket <ticket.md> --job <id> [--first] [--repo <dir>] [--config <file>]
```

`ticket-lint` prints one `<file>: <problem>` line per problem (`<file>: clean` when none) and exits 0 clean, 1 problems, 2 bad arguments or bad config, 3 applier parser not found. `queue-ticket` lints first, never touches the queue file on a problem, then appends `- [ ] ticket=<path> | job=<id>` (or inserts before the first open line with `--first`) and refuses a job id already in the queue. Line endings of the queue file are kept (an empty file starts with CRLF).

## The parser is the applier's, never a copy

The May-change parser is imported from the applier module, set with the environment variable `TICKET_PARSER_MODULE` (a `file://` URL) or `parserModule` in the config; the environment wins. It must export `parseTicket(text)` and `matchesEntry(test, entry)`. If it cannot be imported, both tools print `applier parser not found` and exit 3. There is no fallback copy, so the linter can never disagree with what the applier will accept.

## Config

Loaded from `--config`, else `<repo>/.ticket-lint.json`, else the generic defaults. Arrays replace the default, they are not merged. A bad config exits 2 with one line. See [ticket-lint.example.json](ticket-lint.example.json).

| Key | Meaning | Default |
|---|---|---|
| `parserModule` | `file://` URL of the applier (overridden by the environment variable) | none |
| `runnerTurnCap` | highest allowed `Max turns:` | 40 |
| `maxEntries` | most May-change entries in one ticket | 5 |
| `turnsPerEntry` | scope hint: a warning when entries x this is above `Max turns:` | 8 |
| `newFileRoots` | a path that does not exist must sit under one of these top folders | tests scripts src docs public data |
| `forbidden` | regular expressions (case-insensitive) a May-change path must not match | `.env`, credentials, `.git` |
| `fullSuite` | `{ pattern, command, ruling }`: Done-when must match `pattern`; `null` turns the rule off | off |
| `concretePathExecutors` | regular expressions on the `Executor:` value; those executors may list only concrete files, never a directory prefix | none |

## What it checks

Problems (the ticket is not queued): the applier's own parse error; missing `Executor:`, a motivation line (Goal, Do, Why, Scope, Evidence or Task), a Done-when / Acceptance / Tests line, a May-change section, or `Max turns:`; `Max turns` above the cap; a May-change entry that is prose, a parenthetical or a note instead of a bare path; more than `maxEntries` entries; a glob (only a directory prefix ending in `/` is allowed); an absolute or `..` path; a forbidden path; a directory prefix for a concrete-path executor; a new path outside `newFileRoots`; a Done-when without the configured full-suite command; a test named in Done-when that is neither listed in May change nor an existing file. Warnings (advice only): the scope hint.

## Tests

`node --test --import tsx tests/ticketLint.test.ts` needs no applier: it writes a small stub parser. Set `TICKET_PARSER_MODULE` to also run the parity test against the real applier.
