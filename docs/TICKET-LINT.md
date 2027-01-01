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
| `concretePathExecutors` | regular expressions on the `Executor:` value; those executors may list only concrete files, never a directory prefix, and no binary file (see `binaryExtensions`) | none |
| `binaryExtensions` | file extensions (leading dot and case ignored) a concrete-path executor may not list | none |
| `requireStatus` | the ticket needs a `Status:` line | false |
| `rulingPattern` | regular expression (patterns are JSON-escaped in the config file); the ticket text must match it at least once (for example `\\bQ\\d{3,4}[a-z]?\\b` = cites an owner ruling number) | off |
| `exception` | `{ pattern }`: a Warroom-approved exception line; see below | off |
| `ticketDirs` | `--overlap`: folders holding tickets (`*` = every folder at that level) | `.scratch/*/issues` |
| `closedStatusPattern` | `--overlap`: a `Status:` line matching this (case-insensitive) is closed; add your own words for closed | `\\b(?:closed\|done\|merged\|cancell?ed)\\b` |
| `overlapExempt` | `--overlap`: paths that never count, such as generated files | none |
| `loopLines` | `warn` or `error` for the `Due:`, `Stop when:` and `Then:` lines (see below) | warn |
| `namePattern` | regular expression (case-sensitive) for who a `Then:` step may name | a word of two or more capitals, `Warroom`, `owner`, `author`, `executor` |
| `releaseLines` | `error` or `warn` for the release lines (see below) | error |

## What it checks

Problems (the ticket is not queued): the applier's own parse error; missing `Executor:`, a motivation line (Goal, Do, Why, Scope, Evidence or Task), a Done-when / Acceptance / Tests line, a May-change section, or `Max turns:`; `Max turns` above the cap; a May-change entry that is prose, a parenthetical or a note instead of a bare path; more than `maxEntries` entries; a glob (only a directory prefix ending in `/` is allowed); an absolute or `..` path; a forbidden path; a directory prefix for a concrete-path executor; a new path outside `newFileRoots`; a Done-when without the configured full-suite command; a test named in Done-when that is neither listed in May change nor an existing file. Also, when configured: a missing `Status:` line, no ruling number cited, a binary file for a concrete-path executor. Warnings (advice only): the scope hint.

## Due, Stop when, Then: a ticket that cannot run in circles

Every ticket, report tickets too, carries three lines:

```text
Due: 2026-12-31 18:00 TW
Stop when: the same failure twice = change the method; three failed attempts = stop and report what was tried, what blocks, who decides
Then: pass -> SA2 merges; fail -> back to the author; late -> SA is told
```

`Then:` names the next step after pass, after fail and when late, each with who does or hears it. The steps may also be list lines under `Then:`, one each.

With `loopLines: "warn"` (the default) a miss is a warning that starts `warning: loop:`, so it can be counted; the ticket is still queued. After three days of counting, set `"error"` in the repo's config. Rollback: set it back to `"warn"`. Tickets already queued or closed are not touched.

A ticket is closed only with one of three end states: `Status: done <full SHA>`, `Status: blocked (what is missing, who decides)` or `Status: stopped at limit (what was tried)`. A closed ticket without one is warned (never refused, whatever `loopLines` says). `blocked` and `stopped at limit` never count as passed.

In the report of a finished ticket, every "passed" names the full SHA it was run on. A new commit makes the older "passed" void.

## Release lines: finished work does not wait

Finished, reviewed work joins the next release. Three line-level checks, on patch and report tickets:

| Rule | Fails | Passes |
|---|---|---|
| A go-live date is only the latest time | `Aim: live 2027-01-04.` | `Latest: live 2027-01-04.` |
| No release time of its own | `Live 2027-01-02 with the 16:00 release.` | `After the yes: next free release.` |
| A look before release is not a condition nobody asked for | `Screenshots go to Warroom for the owner BEFORE the release.` | `Screenshot to Warroom after release.` |

The third rule passes when the same line names the ruling where the owner asked (`rulingPattern`, else `Q` and a number), or the subject needs the owner's tap (death, arrest, illness, apology, safety, privacy, money). The first two skip `Due:`, `Source:` and `Base:` lines, references to a release that already has its slot (`after the 20:00 release`), and a time written as a hand-in deadline (`before 01-02 09:31`). `live by 01-04` and `before sign-up opens 01-04` are latest dates and pass. Past facts (`went live 01-01`, `deploy log from 09:31`) pass too.

**Tickets in work are not stopped.** The linter runs only when a ticket is linted or queued; nothing re-reads a queued ticket. `queue-ticket` tells the two apart by the queue file: a ticket path it already lists (a further job for the same ticket) is in work, and its release lines only warn. A ticket the queue does not list is new and is refused. `ticket-lint` run by hand knows no queue and reports every hit.

The checks read words, not intent. They miss a time written without "release", "live" or "deploy", and they accept any ruling number on a look-first line. `releaseLines: "warn"` is the rollback: the hits become warnings that start `warning: release:`.

## A far date needs its reason

A date is the earliest day the work can be done, not a day with reserve. A ticket fails when a line with `live`, `due`, `latest` or `aim` carries a date more than two days after the ticket's own date and the ticket has no `Why not earlier:` line. Give a fact there: whom or what it waits for, or measured hours.

The own date is the first full `YYYY-MM-DD` in the first three lines; a ticket without one is not checked. Table rows, quoted text, `History:`, `Source:` and `Base:` lines, sections headed "History" and past facts do not count. One `Why not earlier:` line covers the whole ticket, and its content is not judged. `releaseLines` sets the severity, as above.

## Exception line (waives only the May-change cap)

With `exception.pattern` set, a ticket whose first three lines (the title header, never the body) match the pattern is allowed more than `maxEntries` entries, but only when the pattern's **first capture group (the file count) equals the real number of May-change entries** and is above the cap. Every other rule still applies. Proposed format, to be confirmed by Warroom: `| Q2008 exception: 6 files accepted by Warroom 12-17 (one coupled change)` with pattern `\\|\\s*Q2008 exception:\\s*(\\d+) files? accepted by Warroom (\\d{2}-\\d{2})\\b`. `queue-ticket` refuses a failing ticket, so an exception line is the only way past the cap.

## Overlap between open tickets

```bash
node scripts/ops/ticket-lint.mjs --overlap [--repo <dir>] [--config <file>]
```

Run it before dispatching. It compares the May-change lists of all open tickets and prints one `OVERLAP` line for each pair that lists the same path, or a path inside the other's directory or glob: the later ticket waits until the earlier pull request is merged. `package.json` and `package-lock.json` count as one. Exit 0 none, 1 overlap, 2 bad arguments or config. It needs no applier. It reads `May change: a, b`, and a `May change` heading or label followed by list lines; a sentence starting `Nothing`, `No` or `Not` after the list is ignored. A ticket with no `Status:` line counts as open. Open tickets whose list holds no readable path are counted and named, since they are not compared. A bare file name (`x.ts`) does not match a full path, so write full paths.

## Tests

`node --test --import tsx tests/ticketLint.test.ts` needs no applier: it writes a small stub parser. Set `TICKET_PARSER_MODULE` to also run the parity test against the real applier.
