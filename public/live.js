// Live updates over a WebSocket with automatic reconnect.
// live(url, onState, onGone): onState gets each new state, onGone fires if the event expired.
function live(path, onState, onGone) {
  let stopped = false, ws, timer, ping;
  const open = () => {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + path);
    ws.onmessage = (e) => { if (e.data !== 'pong') onState(JSON.parse(e.data)); };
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
