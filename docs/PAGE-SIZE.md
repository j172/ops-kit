# Page-size check

`scripts/checks/page-size.mjs` fails when a page grew past its limit. The script is shared; the limits are a file in each repository.

```bash
# a static build folder
node scripts/checks/page-size.mjs --config page-size.json --dir out
# a site that is already running
node scripts/checks/page-size.mjs --config page-size.json --base http://127.0.0.1:3000
# start the server, check, stop it
node scripts/checks/page-size.mjs --config page-size.json --start "npx next start -p {port}" --ready /robots.txt
```

Exit 0 within limits, 1 over a limit or something missing, 2 the check could not run (bad config, server did not answer). `--json <file>` keeps every page's numbers; `GITHUB_STEP_SUMMARY` is written when set.

## Config

JSON, or a `.mjs` file whose default export is the same object (for a page list that has to be computed).

| Key | Meaning |
|---|---|
| `types`, `otherwise` | Folder check: `{ name, match, max, warn }`. The first `match` (a pattern on the path inside the folder) wins; every other page gets `otherwise`. |
| `required` | Folder check: pages a build must hold. |
| `pages` | Server check: `{ name, path, max, warn }`. |
| `every` | `{ max }` for all pages, such as a hard cap on `html`. |
| `assets` | `{ "prefix": "/_next/", "preload": true }`: count only files under the prefix, and preloaded scripts too. By default every script and stylesheet of the site's own is counted and preloads are not. |
| `baselineScripts` | Bytes of the framework's own scripts; needed for `ownScripts`. Measure it on an empty page and update it with the framework. |

Limits are bytes (`600000`) or text (`"60 KB"`, 1 KB = 1,024 bytes). `warn` only prints.

| Measure | What it is |
|---|---|
| `html`, `htmlGzip` | The HTML |
| `visible` | The HTML without the contents of its scripts |
| `noScript` | The HTML without its script elements |
| `scripts`, `css` | The named files, each gzipped on its own and added |
| `ownScripts` | `scripts` minus `baselineScripts` |
| `jsonLdOffset` | Bytes before the first JSON-LD block; a page without one fails |

A `nomodule` script and other sites' files are never counted. A named file that is not there, a missing folder, a missing required page, a page that does not answer 200 and an unknown measure name all fail.

```json
{
  "required": ["index.html"],
  "types": [{ "name": "tools", "match": "^tools/", "max": { "htmlGzip": "28 KB", "scripts": "170 KB", "css": "20 KB" } }],
  "otherwise": { "name": "everything else", "max": { "htmlGzip": "20 KB", "scripts": "195 KB", "css": "20 KB" } }
}
```

Not counted: pictures, fonts, and files that code loads later.
