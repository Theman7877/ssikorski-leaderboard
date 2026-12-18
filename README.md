# ssikorski-leaderboard

A party/game-night leaderboard. The TV shows the overall board with a QR code; guests scan it to join (or just watch); the first person to join is the **host** and awards points after each game.

Runs on Cloudflare Workers: static pages plus one Durable Object per event for realtime sync (the same pattern as Friendly Feud).

## How it works

1. Open the site. **Start a leaderboard** begins a new game: **Start it on this TV** makes that screen the big board with a QR code, and **I'm the host, on this device** (a computer or phone) makes you the host straight away, with an *Invite players & TV* section that has a copy-able link, a QR code and a link to open the TV board. **Add a leaderboard** puts a TV on a game that's already running: enter its 6-character code (or paste its link) and press **Show it on this TV**.
   The TV goes to `/<code>/tv`: a ranked board with each game's points plus a total, and a QR code.
2. Guests scan the QR, which is just `yoursite.com/<code>` (6 characters). They can **join** with a name, or tap **Just watch the leaderboard** for a live read-only view. **The first person to join becomes the host** and gets the host panel.
3. Host: type a game name and press **Add**, then enter each player's points and **Save points**. The TV updates live. Games can be renamed or deleted and points edited any time.
4. **Reorder and describe games:** drag a game's ⠿ handle to reorder the list (works with mouse and touch; there are also **Up** and **Down** buttons inside each game). The numbers on the TV and phones follow this order. Each game can have an optional **description** (rules, where to meet, what to bring), shown under the game's name in the phone legend. The TV shows numbers only.
5. **Brackets:** open a game and tap **Create bracket** for a single-elimination bracket of everyone on the board (random seeding, byes when the count isn't a power of two). Tap a name to mark the match winner, tap again to undo; winners advance automatically. Phones and watchers see the bracket under the leaderboard. Removing a player deletes the brackets they were in; **Re-shuffle** restarts one. Brackets don't award points by themselves; enter points as usual.
6. **Saved games:** every game you add is remembered in that browser's own storage (free, no server involved). Next time, tap a name under "Saved games" to fill in its name and description; × forgets one. Renaming a game or editing its description updates its saved copy. Start times aren't saved. It's per device: a different browser or phone has its own list.
7. **Game times (optional):** Each game can also have an approximate duration in minutes (shown as "7:00 PM · ~30 min"). In the host panel, Player points and Bracket are collapsible sections inside each game. when adding a game, the host can set a start time, or set or clear it later inside the expanded game. The TV shows a **Next up** bar with a live countdown, each game's time under its number in the table, and a **Schedule** list on the right (past games are dimmed). Phones show the same countdown with the game's name. For five minutes after a start time it says the game is starting now, then moves on to the next one. Times are clock times in the viewer's time zone; a time that passed more than 12 hours ago is taken as tomorrow. A scheduled game also keeps the event from auto-ending until 24 hours after its start time.
8. Host can also **add a player** by name with no phone needed. If that person later joins with the same name, they are linked to the existing entry and keep their points. Players can be removed.

## Event lifecycle

| Stage | When | What |
|---|---|---|
| Live | from creation | people join, host awards points |
| Ended | host presses **End event now**, or **24 hours with no activity** (joins, games and point changes count), or 72 hours total | read-only "Final results", QR and joining closed |
| Deleted | **7 days after it ended** | link shows "expired" |

**Deleting:** the host panel has **Delete this leaderboard**, and the start page's "in progress" card has one too. It erases everything immediately (unlike ending, which keeps the results for a week). The host or the device that started the leaderboard can delete it; other players cannot.

The start page and the host/player pages use the full width on computers (two columns) and a single column on phones.

Ended boards stay viewable at the same links. There is no public list of events, so only people with the link can open them. Timing runs on Durable Object alarms, so nothing has to be running in between.

An event nobody ever joins is deleted after an hour (`EMPTY_MINUTES`), so accidental clicks clean up after themselves. New events are limited to 10 per minute per IP address (Workers rate limiting binding in `wrangler.jsonc`).

## Develop

```bash
npm install
npm run dev      # http://localhost:8787
npm test         # starts a local Worker with tiny timeouts and checks the API + lifecycle
```

## Deploy to Cloudflare

- **From GitHub (recommended):** Cloudflare dashboard → *Workers & Pages → Create → Import a repository*, pick this repo, build command empty, deploy command `npx wrangler deploy`. Every push to `main` redeploys.
- **From your computer:** `npx wrangler login` then `npm run deploy`.

Then add your domain: the Worker's *Settings → Domains & Routes → Add → Custom domain*. If the domain is attached to an older static Pages project for this repo, remove it there first.

## Settings

Edit `vars` in `wrangler.jsonc`: `IDLE_HOURS` (24), `MAX_HOURS` (72), `RETAIN_DAYS` (7). Optional `PUBLIC_URL` overrides the origin used in the QR code (it normally uses the address the TV opened).

Players are remembered per phone (localStorage). A player who clears browser data loses their seat; the host can remove the old entry.
