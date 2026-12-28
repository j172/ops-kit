# Old-tests check

`scripts/checks/old-tests.mjs` lists the test files that existed at the merge base and are changed, renamed or deleted on a
branch, and stops when one has no permission. It compares commits, so changes made by a command, a script or a merge are
seen too. Run it when joining branches and before every merge.

```bash
node <ops-kit>/scripts/checks/old-tests.mjs --repo . --repo-name <name> --writer <lane> --allow <folder of permission files>
```

Exit 0: every changed old test is permitted. Exit 1: stopped. Exit 2: the check could not run. Exit 2 is never a pass.

A test file is anything under `test/`, `tests/` or `__tests__/`, or named `*.test.*` / `*.spec.*` (`--tests <regex>` to
change that). A line that the main branch (`--main`, default `origin/main`) changed the same way does not count. A
modified line counts once.

## Permission file

One JSON file per approval, kept outside this repository:

```json
{
  "repo": "toy",
  "writer": "lane-1",
  "by": "who approved",
  "until": "2030-01-02",
  "files": [{ "path": "tests/a.test.mjs", "maxChanged": 2 }]
}
```

`until` is the last day it counts (Taiwan date). `path` is exact. Two permissions for one file do not add up: the larger
valid one applies. Other keys (the ruling, where it was said) are free.

## Limits

- It counts lines; it does not read whether a changed line is the approved one. The reviewer still does.
- A test can also be weakened outside test files (the test command, a helper elsewhere). Not seen.
- It checks committed work (`--head`, default `HEAD`), not the working tree.
