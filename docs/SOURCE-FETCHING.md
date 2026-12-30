# Fetching official sources that have no RSS

These rules apply to every data fetcher in mall, health and the j172.tw (Index) tools.

## Order of steps

0. **Look for a native feed first.** Check the page's `<link rel="alternate">` and try `/feed`, `/rss.xml`, `/atom.xml` and `/index.xml`. If a feed exists, use it and write no fetcher.
0b. **No native feed, or the site refuses direct fetches: no new source through Google News** (Q3306, owner 2026-12-29; replaces Q2069b). Order: the site's own list page (page watch), its registered official X account read without sign-in, MUSE for the few that matter (no way round a refusal), else drop it.
1. **Check RSSHub's route for that domain, as a reference only.** Look in [DIYgod/RSSHub](https://github.com/DIYgod/RSSHub) under `lib/routes/<domain>/` to see which URL, JSON endpoint, HTML structure and paging the site uses.
2. **Write our own fetcher.**

## Google News RSS find step (Q2069, Q2069b): ENDING

Q3304 to Q3306 (owner 2026-12-29): the feed's own terms allow only personal, non-commercial feed readers. No new source is added this way. The feeds that still exist follow the text below only until they are switched off (health: next release; mall: in batches by 2027-01-31).

Every source site that has no RSS/Atom feed (or blocks direct fetches) is watched through a Google News RSS search feed for that one site. Mark each registered source `feed: native | gnews | none`; every `none` is switched to `gnews` with its domain.

Feed URL, by the language of the site:

| Site language | URL |
| :--- | :--- |
| Taiwan / Chinese | `https://news.google.com/rss/search?q=site:<domain>&hl=zh-TW&gl=TW&ceid=TW:zh-Hant` |
| Japanese | `https://news.google.com/rss/search?q=site:<domain>&hl=ja&gl=JP&ceid=JP:ja` |

Examples: `site:toei.co.jp`, `site:m-78.jp`, `site:tsuburaya-prod.com` (Japanese variant); a Taiwan ministry or agency domain uses the zh-TW variant.

Rules:

- **A feed item is a lead only.** Open the article on the official domain itself and cite only that page. Never cite or store `news.google.com` as a source; resolve the item to the official article URL first, and drop the item if it does not resolve to the watched domain.
- Deduplicate by the resolved official article URL.
- The same request etiquette applies to the Google feed and to the article page (see below). No login, no bypass of a challenge on the article page; a source that sits behind one is retired.
- One feed fetch per site per run; do not fan out a query per keyword.

## Never copy code

RSSHub is licensed under AGPL-3.0. Copying its code into our sites would put them under the same license, so we read it only to learn how a site works and then write our own code. The pull request says: "Referenced RSSHub route `<path>`, no code copied."

## What we do not do

- We do not deploy RSSHub (or RSS-Bridge, html2rss and the like), and we do not use the public rsshub.app instance as a production source.
- We do not use routes that need a login, cookies or an account (X, Instagram, Facebook and others).
- We never bypass a bot challenge (Cloudflare Turnstile, CAPTCHA) or a login wall. We do not use proxies, residential IPs or browser-fingerprint impersonation. A source behind such a wall is retired.

## Request etiquette

- Send an honest User-Agent, `data-research-bot/1.0`, with no personal details.
- Fetch one page at a time, at least 2 seconds apart.
- Official sources come first.
