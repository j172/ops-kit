# Data-shrink check

`scripts/checks/data-shrink.mjs` stops a change that makes repository data smaller: a removed entry, a removed or emptied
field, a data file deleted or renamed away with other content. It compares the working tree with a base commit.

```bash
node <ops-kit>/scripts/checks/data-shrink.mjs --repo . --config data-shrink.json --merge-base
```

Exit 0: nothing lost. Exit 1: something lost, each path listed. Exit 2: the check could not run (bad option or config key,
unreadable config or base, a listed folder or module found on neither side, a data module that cannot be loaded).
Exit 2 is never a pass.

## Settings (JSON, in the site's own repository)

| Key | Default | Meaning |
|---|---|---|
| `base` | `origin/main` | commit or branch compared with (`--base`) |
| `mergeBase` | `false` | compare with the merge base of `base` and HEAD (`--merge-base`) |
| `dirs` | none | folders whose changed data files are compared (`--dir`) |
| `ext` | `.json` | data file ending inside `dirs` |
| `modules` | none | data modules (`.ts`, `.mjs`) whose exported values are compared (`--module`). Each must load on its own: no imports of other files |
| `alsoGone` | none | folders where a deleted file fails although changes there are not compared |
| `skip` | none | files replaced as a whole by design: changes are noted, not compared; deleting one still fails |
| `allowFile` | none | removals on purpose (`--allow-file`) |
| `requireReason` | `false` | every allow row needs `reason` and `ruling` |
| `shortened` | off | `{ "minLength": 30, "keepRatio": 0.5 }`: list texts cut to less than that share; never fails |
| `keyFields` | `$key id key slug name url` | the first one an array element has is its label |
| `identityFields` | `id slug name url` | must agree when an element is matched to one that gained `$key` |
| `labelFields` | `type kind category level tier region checkedAt accessedAt` | never tell a renamed record apart |
| `uniqueLabels` | `true` | two elements with one label are numbered, so neither hides the other |
| `falseIsEmpty` | `true` | `false` counts as no value |
| `openItemsList` | `notFound` | name of arrays listing things still to be found; an item may leave once its field is filled |
| `stripJapaneseReading` | `false` | ignore a trailing kana reading after names written with kanji |

Allow file: `{ "entries": [{ "file": "data/a.json", "entry": "rows[id=7].", "reason": "...", "ruling": "..." }] }`.
`entry` covers that path and what is under it: it ends at the end of a name or label, so `rows[id=7` allows nothing.
A row without `entry` allows the whole file to go and always needs a `reason`. `--allow-loss <text>` skips any path holding that text.

## Limits

- Array elements without a key field are labelled by position: a removal in the middle is reported at the last position.
- A changed value is no loss. An entry replaced by another in the same position is not seen; give such arrays a key field.
- A file new since the base is not checked. A base file that is not readable JSON is noted, not compared.
- It reads repository files only. Imports into a database need their own limits.
- Loading a data module runs it: use it only on the site's own code, as its tests do.
