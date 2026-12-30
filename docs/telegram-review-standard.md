# Telegram review cards: one standard for every project (DRAFT)

Basis: Q3197, Q3196, Q3198. Projects: mall, health, blog, the Index newsletter. Each project keeps its own code (Q3129) and runs the cases in `telegram-review-cases.json` against its own card builder. A change of the standard changes this page and the cases first.

A platform that a project does not have is left out. The newsletter differs where a mail does (section 7). Nothing else differs. A project adds a line of its own only with the owner's word.

## 1. The card

In this order (Q3296): first line `[mall]`, `[health]`, `[blog]` or `[newsletter]` + what the card is + its number; title; text per platform; tags; then the picture; the buttons on the last message. Notices start with the same label.

One tap covers every platform of the post, the Telegram channel and LINE included, on every card (also greetings and announcements), with no program run by hand as a second step. LINE rests 00:00 to 06:00 and goes in the morning.

Before the tap the card names when each button sends: `✅ → MM/DD HH:mm；⚡ → 立刻`, per platform where they differ. After the tap the first line names the real time.

## 2. Buttons

| Label | Meaning |
|---|---|
| ⚡ 立即發布 | goes out at once, any hour, outside the day's limit; LINE rests 00:00 to 06:00 |
| ✅ 排程發布 | goes out at the next slot (the label carries the time when it is fixed) |
| ⛔ 不發布 | does not go out |
| ↩️ 全平台撤回 | takes it back everywhere (asks first, section 4) |
| 🔁 重送 | sends again what did not go out (section 5) |

Callback data is each project's own.

A button whose tap will send to LINE friends says so with `（含 LINE）`, because a LINE message cannot be taken back: `⚡ 立即發布（含 LINE）`, and also `✅ 排程發布（含 LINE）` whenever ✅ will send to LINE, at the tap or at the next slot. It does so while LINE sending is switched on and the project's own daily cap for the Taiwan day is not used up (mall: two; health: its `line.daily_cap`). Otherwise the label is the plain one.

## 3. States

`status row` = one button on the first row that shows the state and only answers it. It keeps ↩️ on the second row, so ↩️ never stands where ⚡ stood.

| State | First line of the card | Buttons (row / row) |
|---|---|---|
| waiting | 待審核 | ⚡ ✅ ⛔ / ↩️ |
| approved, waiting for its slot | ✅ 已核准，預定 MM-DD HH:mm 發布 | ⚡ ⛔ / ↩️ (⛔ while nothing is out; a blog card: ↩️ only) |
| sending | ⚡ 發送中（MM-DD HH:mm） | status row 📤 發送中 / ↩️ |
| sent | ✅ 已發布（MM-DD HH:mm）, then one line per platform with the address | status row ✅ 已發布 / ↩️ |
| partly or not sent | per platform: address, or 沒有發出 + reason | 🔁 重送 per missing platform / ↩️ if anything is out |
| result unknown | per platform: 結果不明 | 🔁 重送 per platform / ↩️ |
| declined | ❌ 此篇確認不發（MM-DD HH:mm） | none |
| taken back | ↩️ 已撤回, then per platform: 已刪除, or 請手動刪除 + address | none |
| expired | ⌛ 逾時未核准，沒有發出 | none |

Only buttons that still do something stay (the status row is the one exception).

A blog card has no later ⚡: after ✅ 排程發布 the post keeps its planned time and only ↩️ stays. ⛔ 不發布 on a waiting card stops a post of which nothing is out yet.

An expired card that nobody approved is not a failed send, so it has no 🔁; the card shows the reason (the one exception to section 5, point 1). A 🔁 still showing on an older message answers with the reason and sends nothing. The card redraws itself when it expires (section 5a); a tap on an older one sends nothing and answers with the reason.

## 4. Taps

1. **5-second guard.** A tap within 5 seconds after a decision changes nothing. Toast: `目前狀態：<decision>（MM-DD HH:mm）`. The time is the stored decision time, on the server.
2. A tap on a decided card gets its answer on the same card.
3. **Take-back always asks:** `確定撤回？已發出：…；尚未發出：…（先暫停不發）` with `[確認撤回]` `[保留]`. No time window for tapping ↩️. The first tap **holds** the platforms not sent yet. `確認撤回` reads the state again and takes back; `保留` releases the hold and changes nothing else. **Nothing is released automatically.** An unanswered question keeps the unsent platforms held; after 10 minutes the card says `還沒確認：未發出的平台先不發` and keeps `[確認撤回]` `[保留]`. A post whose date runs out while held ends as expired with the reason, and the daily report names it. Platforms already sent stay up until 確認. The hold is stored, never only in memory, so it survives a restart.
4. After 確認 it lists per platform: gone, or delete by hand + address. LINE once sent cannot be recalled. A platform whose result is unknown counts as possibly out: it is named with 請查看.
5. **A platform that is being sent to right now** is named 正在發送中, and is deleted as soon as it is out. The answer never says cancelled while a post can still appear.

## 5. Resend

1. Every message that says something did not go out has 🔁 重送.
2. A tap looks first (stored post id, public page or interface). Already there: `已經在線上` + address, nothing is sent.
3. Provably missing: send once, write the result and the address into the same message, remove the button.
4. Unknown and the page cannot be read: the button asks `可能已貼出，仍要重送？` and needs a second tap.
5. Atomic claim: two taps or two jobs never send twice. Expired item: nothing is sent, the reason is shown. Limits and quiet time as for 立即發布.
6. Only the owner's chat. No token, no command, nothing to paste.

## 5a. A card always arrives and stays true

1. When Telegram cannot fetch the picture, the card still arrives as text with its buttons and says `（圖片抓不到，沒有圖）`. One picture never stops a card for good.
2. A card already in the chat stops saying `（含 LINE）` once LINE's daily cap is used up.
3. A card that has expired redraws itself; it does not wait for the next tap.

## 6. Bots and rules

mall and health use their own bots; every blog card and notice uses the blog bot (Q3144). Each project keeps its own quiet time as the owner set it; LINE rests 00:00 to 06:00 in all. In news and editorial posts, deaths, illness, arrest and apologies always need the tap (what a project posts automatically by the owner's word stays so). A changed text needs a new tap. Cards that publish nothing (token cards, travel-advisory cards) are outside this standard.

## 7. The newsletter card

**The newsletter card is a mail, not a Telegram message** (the Worker holds no bot token). The mail links to a review page: the buttons are on that page, the state is read there, nothing in the mail is edited. Every action (✅, ⚡, ⛔, ↩️ 取消寄送, 🔁 重送) is a button plus a confirm question; opening a link alone does nothing (mail scanners follow links). So 🔁 asks even when the mail is provably missing, and twice when the result is unknown. A failure mail carries `[newsletter]` and a link to the page with 🔁; already sent answers `已經寄出`. The 10-minute `還沒確認` of section 4 shows on the page only; no extra mail.

A mail that is out cannot be taken back, and a mail has no hashtags. Words, button order, `[newsletter]` and 🔁 重送 are the same as above.

- The card has no tags, and it says `寄出後無法收回`.
- The lower button reads `↩️ 取消寄送`, not `↩️ 全平台撤回`. It cancels only mail still queued; once the mail service has accepted a mail it cannot be stopped. From then on the button is gone, and a tap on an older card answers that the mail is being sent or has been sent.
- Sections 3 and 4 apply with this button: there is nothing to delete and no list of places to delete by hand.
- ⚡ 立即發布 means sent within 5 minutes.
- Until a test mail of exactly this content has been sent, a tap on ✅ or ⚡ sends nothing and says why.
- While sending and after sending only the status row stays.
- No answer in 48 hours = not sent.

## 8. Exceptions the owner already decided

These stay until the owner says otherwise. A case's button rows ignore a button listed here.

- health's greeting card: one tap, no ⚡, keeps 取消 (health Q2704).
- health's social card keeps its own order of picture and text (health H2-17).
- A reopen button a project already has on a declined or taken-back card stays (health Q3136).
