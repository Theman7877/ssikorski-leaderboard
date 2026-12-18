// Live updates over a WebSocket with automatic reconnect.
// live(url, onState, onGone): onState gets each new state, onGone fires if the event expired.
function live(path, onState, onGone) {
  let stopped = false, ws, timer, ping;
  const open = () => {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + path);
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      const st = JSON.parse(e.data);
      if (st.gone) { stopped = true; ws.close(); return onGone(); } // deleted or expired
      if (st.serverNow) clockOffset = st.serverNow - Date.now();
      onState(st);
    };
    ws.onopen = () => { clearInterval(ping); ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 30000); };
    ws.onclose = (e) => {
      clearInterval(ping);
      if (stopped) return;
      if (e.code === 4000) { stopped = true; return onGone(); }
      // If the event was deleted while we were disconnected, stop retrying.
      fetch(path.replace(/\/ws$/, '/state')).then((r) => (r.status === 404 ? (stopped = true, onGone()) : (timer = setTimeout(open, 2000))), () => (timer = setTimeout(open, 2000)));
    };
  };
  open();
  return () => { stopped = true; clearTimeout(timer); clearInterval(ping); ws && ws.close(); };
}

// ---- game schedule helpers (shared by the TV board and phones)
let clockOffset = 0; // server time minus this device's clock
const nowMs = () => Date.now() + clockOffset;
function fmtClock(ts) { // compact, e.g. 7:30p
  const d = new Date(ts);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}${h >= 12 ? 'p' : 'a'}`;
}
// Start time plus the rough length, e.g. "7:00 PM · ~30 min".
const fmtSpan = (g) => fmtFull(g.startsAt) + (g.duration ? ` · ~${g.duration} min` : '');
const fmtFull = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function fmtCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}
// What to count down to: a game that just started ("now", for 5 minutes), else the nearest upcoming one.
function nextGame(state) {
  if (!state || state.ended) return null;
  const now = nowMs();
  const timed = state.games.map((g, i) => ({ g, n: i + 1 })).filter((x) => x.g.startsAt);
  const justStarted = timed.filter((x) => x.g.startsAt <= now && now - x.g.startsAt < 5 * 60000).pop();
  if (justStarted) return { ...justStarted, now: true, ms: 0 };
  const upcoming = timed.filter((x) => x.g.startsAt > now).sort((a, b) => a.g.startsAt - b.g.startsAt)[0];
  return upcoming ? { ...upcoming, now: false, ms: upcoming.g.startsAt - now } : null;
}
