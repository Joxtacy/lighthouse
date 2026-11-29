// Run timer overlay for /overlay/<slug>/timer (or /overlay/active/timer, following the active profile). Renders elapsed time locally from server timestamps
// (corrected for clock offset); the server only sends a message when the timer's state changes.
(() => {
  const slug = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
  const FIT = 0.94; // share of the source the text may fill
  const DEFAULT_COLORS = { idle: "#8fa3ad", running: "#8fd694", paused: "#8fa3ad", finished: "#8fc9f0" };

  const box = document.getElementById("timer");
  const mainEl = document.getElementById("main");
  const fracEl = document.getElementById("frac");
  const byEl = document.getElementById("by");

  let timer = { state: "idle", startedAt: null, pausedAt: null, pausedMs: 0, finishedAt: null, finishedBy: null };
  let colors = DEFAULT_COLORS;
  let offset = 0; // server clock − local clock, ms
  let shown = "";
  let frame = 0;

  function elapsed() {
    if (timer.startedAt == null) return 0;
    const end =
      timer.state === "finished" ? timer.finishedAt : timer.state === "paused" ? timer.pausedAt : Date.now() + offset;
    return Math.max(0, end - timer.startedAt - timer.pausedMs);
  }

  function format(ms) {
    const cs = Math.floor(ms / 10); // hundredths
    const s = Math.floor(cs / 100);
    const pad = (n) => String(n).padStart(2, "0");
    return [`${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`, `.${pad(cs % 100)}`];
  }

  /** Scales the text to fill the browser source; measured at 100px, so it's one layout pass. */
  function fit() {
    box.style.fontSize = "100px";
    const w = Math.max(...[...box.children].filter((c) => !c.hidden).map((c) => c.scrollWidth));
    const h = box.scrollHeight;
    const scale = Math.min((innerWidth * FIT) / w, (innerHeight * FIT) / h);
    box.style.fontSize = `${Math.max(1, 100 * scale)}px`;
  }

  function render() {
    const [main, frac] = format(elapsed());
    if (main + frac !== shown) {
      const refit = main.length !== mainEl.textContent.length; // hours gained a digit
      mainEl.textContent = main;
      fracEl.textContent = frac;
      shown = main + frac;
      if (refit) fit();
    }
  }

  function tick() {
    render();
    frame = timer.state === "running" ? requestAnimationFrame(tick) : 0;
  }

  function apply(t, serverTime) {
    timer = t;
    if (typeof serverTime === "number") offset = serverTime - Date.now();
    box.style.setProperty("--c", colors[t.state] || DEFAULT_COLORS[t.state]);
    const by = t.state === "finished" && t.finishedBy ? t.finishedBy : "";
    if (byEl.textContent !== by || byEl.hidden !== !by) {
      byEl.textContent = by;
      byEl.hidden = !by;
      fit();
    }
    cancelAnimationFrame(frame);
    tick();
  }

  function connect() {
    const es = new EventSource(`/api/profiles/${encodeURIComponent(slug)}/stream?events=0`);
    es.addEventListener("snapshot", (e) => {
      const snap = JSON.parse(e.data);
      colors = { ...DEFAULT_COLORS, ...snap.config.timerColors };
      // No timer: the `active` URL with no active profile. Hidden, but still laid out so fit() can measure.
      box.style.visibility = snap.timer ? "" : "hidden";
      if (snap.timer) apply(snap.timer, snap.serverTime);
    });
    es.addEventListener("timer", (e) => {
      const t = JSON.parse(e.data);
      apply(t, t.serverTime);
    });
    es.addEventListener("config", (e) => {
      colors = { ...DEFAULT_COLORS, ...JSON.parse(e.data).timerColors };
      apply(timer);
    });
    // Same recovery as the feed overlay: EventSource gives up for good on an HTTP error.
    es.addEventListener("error", () => {
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 10000);
    });
  }

  addEventListener("resize", fit);
  document.fonts?.ready.then(fit);
  fit();
  render();
  connect();
})();
