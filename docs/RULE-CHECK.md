# rule-check

`node scripts/ops/rule-check.mjs --config <file.json>` writes one table: KEPT, BROKEN or CANNOT READ per check, each with the decision it guards and its proof. It only reads. It calls no model and opens no secrets file; it runs `git grep`, `git log`, `gh` (with gh's own sign-in) and PowerShell's scheduled-task query. It does not fetch: the repositories are read as last fetched.

The config stays outside this repository. Invented example:

```json
{
  "utcOffsetHours": 0,
  "out": "rule-check-latest.md",
  "checks": [
    { "type": "releases", "rule": "D1", "log": "deploy.log", "app": "site-a", "slots": 3, "repo": "example/site-a" },
    { "type": "plan-rows", "rule": "D2", "file": "plan.md" },
    { "type": "tsv", "rule": "D3", "file": "posts-{yesterday}.tsv", "column": "approved", "match": "^yes$" },
    { "type": "outbound-name", "rule": "D4", "repos": ["../site-a"], "allowed": "example-bot/1.0", "exceptions": ["^site-a/tests/"] },
    { "type": "gh-runs", "rule": "D5", "repo": "example/site-a", "workflow": "daily.yml", "maxAgeHours": 26 },
    { "type": "windows-task", "rule": "D6", "task": "example-task", "maxAgeHours": 26 },
    { "type": "decisions", "rule": "D7", "ledger": "decisions.md", "since": "2031-01-01", "ticketDirs": ["tickets"], "repos": ["../site-a"], "noTicketNeeded": [] }
  ]
}
```

Paths are relative to the config's folder; `~/` is the home folder; `{date}` and `{yesterday}` are local dates.

| Type | Broken when |
|---|---|
| `releases` | yesterday had fewer `release ok` lines of the app in the deploy log (`PCDEPLOY_LOG` of `pc-deploy.mjs`) than `slots`, while a pull request is open, or a draft whose title names a release date (`held` changes that pattern) |
| `plan-rows` | a Markdown table row is dated after tomorrow and its `Reason…` cell is empty or missing (the date is read from the `Date` column, else the first). With `section`, only the first table under the newest heading starting with it is read |
| `tsv` | a row's `column` does not match `match`, or a name in `required` is not listed |
| `outbound-name` | committed code holds a User-Agent literal other than `allowed`, or a browser name; `exceptions` are patterns of `repo/path:line`. Names typed into a session are not seen |
| `gh-runs` | the newest run that is not skipped is older than `maxAgeHours`, or the newest finished one did not succeed |
| `windows-task` | the task did not run within `maxAgeHours`, or ended with a result other than 0 |
| `decisions` | an owner line `- YYYY-MM-DD HH:MM … \| Owner \| … **Qn**` older than `olderThanHours` (48) is named by no file in `ticketDirs` and no commit message |

Limits to know: `releases` sees only open pull requests and dated drafts as waiting work (a finished branch without one is not counted), and it reads them as they are now, not as they were yesterday. `outbound-name` also flags code that only reads a visitor's browser name (add an exception), and misses names held in a variable and unquoted header lines. `tsv` takes `maxAgeHours` for a file without a date in its name. The whole run stops starting new checks after 10 minutes.

A source that cannot be read is CANNOT READ, never KEPT. Exit: 0 all kept, 1 something broken, 3 something unreadable, 2 the run failed. After two failed runs in a row the tool stops checking and says so in `out`, until `<out>.failures` is removed.
