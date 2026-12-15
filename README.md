# ssikorski-leaderboard

A party/game-night leaderboard. The TV shows the overall board with a QR code; guests scan it to join (or just watch); the first person to join is the **host** and awards points after each game.

## Run

```bash
node server.js        # Node 18+, no dependencies
```

1. Open `http://localhost:3000/` on the TV and press **Start a new event**. The TV goes to `/e/<code>`: a ranked board with each game's points plus a total, and a QR code.
2. Guests on the same Wi-Fi scan the QR. They can **join** with a name, or tap **Just watch the leaderboard** for a live read-only view. **The first person to join becomes the host** and gets the host panel.
3. Host: type a game name and press **Add**, then enter each player's points and **Save points**. The TV updates live. Games can be renamed or deleted and points edited any time.
4. Host can also **add a player** by name with no phone needed. If that person later joins with the same name, they are linked to the existing entry and keep their points. Players can be removed.

## Event lifecycle

| Stage | When | What |
|---|---|---|
| Live | from creation | people join, host awards points |
| Ended | host presses **End event now**, or **6 hours with no activity** (joins, games and point changes count), or 24 hours total | read-only "Final results", QR and joining closed |
| Deleted | **7 days after it ended** | link shows "expired" |

Ended boards stay viewable at the same `/e/<code>` link. There is no public list of events, so only people with the link can open them.

## Options (environment variables)

- `PORT` – default 3000
- `PUBLIC_URL` – override the URL in the QR (e.g. `https://leaderboard.example.com`) if the auto-detected LAN address is wrong or you host it online
- `IDLE_HOURS` (6), `MAX_HOURS` (24), `RETAIN_DAYS` (7) – lifecycle timings
- `DATA_FILE` – where state is saved (default `data.json`, so a restart keeps events)

Players are remembered per phone (localStorage). A player who clears browser data loses their seat; the host can remove the old entry. Run `node test.js` for the API and lifecycle tests.
