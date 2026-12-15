# ssikorski-leaderboard

A party/game-night leaderboard. The TV shows the overall board with a QR code; guests scan it to join; the first person to join is the **host** and awards points after each game.

## Run

```bash
node server.js        # Node 18+, no dependencies
```

1. Open `http://localhost:3000/` on the TV (full screen). It shows the ranked board and a QR code for the join page.
2. Everyone on the same Wi-Fi scans the QR and enters a name. **The first person in becomes the host** and gets the host panel; everyone else sees a read-only standing.
3. Host: type a game name, press **Add**, then enter each player's points and press **Save points**. The TV updates live. Games can be renamed or deleted and points edited any time. Players can be removed; **Reset** wipes the event.

Scores are the sum of points across games. State is saved to `data.json`, so a restart keeps the event.

## Options

- `PORT` – default 3000
- `PUBLIC_URL` – override the URL in the QR (e.g. `https://leaderboard.example.com`) if the auto-detected LAN address is wrong or you host it online
- `DATA_FILE` – where state is saved

Players are remembered per phone (localStorage). A player who clears their browser data loses their seat; the host can remove the old entry. Run `node test.js` for the API tests.
