# Fetching official sources that have no RSS

These rules apply to every data fetcher in mall, health and the j172.tw (Index) tools.

## Order of steps

0. **Look for a native feed first.** Check the page's `<link rel="alternate">` and try `/feed`, `/rss.xml`, `/atom.xml` and `/index.xml`. If a feed exists, use it and write no fetcher.
1. **Check RSSHub's route for that domain, as a reference only.** Look in [DIYgod/RSSHub](https://github.com/DIYgod/RSSHub) under `lib/routes/<domain>/` to see which URL, JSON endpoint, HTML structure and paging the site uses.
2. **Write our own fetcher.**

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
