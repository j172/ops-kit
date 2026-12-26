# Meta tokens: one setup tool for every site

`scripts/meta/meta-setup.ps1` (PowerShell 7) authorises one site's Facebook Page and Instagram, or its Threads account, in that site's Meta app and saves the values on this PC.
`scripts/meta/meta-figures.mjs` reads them back, read-only: permissions yes/no and one own post's figures per platform. No value is printed by either.

## Your table

Copy `scripts/meta/meta-sites.example.json` outside this repository, fill in your own sites and point `META_SITES` (or `-Sites`) at it. Never commit the filled table.

| Field | Meaning |
|---|---|
| `prefix` | Start of every saved name, for example `SHOP_` |
| `secretsDir`, `pageFile`, `threadsFile` | Where the values are saved; `keepOtherLines` keeps the other lines of a shared file |
| `app`, `page`, `pageId`, `ig`, `threads` | Expected app number, Page, Page id, Instagram and Threads user names. `ig` and `threads` are required; an empty `pageId` is not compared and the chosen Page's id is shown to fill in |
| `must`, `threadsMust` | Permissions without which nothing is saved |
| `useful`, `threadsUseful`, `never` | Only named: missing useful ones, and ones that should not be ticked |
| `saveAppAndDataAccess`, `saveThreadsSecret` | Extra values the site's host step wants |
| `next`, `nextThreads` | The line shown after saving |

## Run

```powershell
pwsh -File scripts/meta/meta-setup.ps1 -Site shop -Only Page
pwsh -File scripts/meta/meta-setup.ps1 -Site shop -Only Threads
node scripts/meta/meta-figures.mjs --file $HOME/.secrets/shop/meta.env --prefix SHOP_
```

Storing on a host and restarting the site stay in the site's own repository.
