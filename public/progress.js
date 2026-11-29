// Progress overlay for /overlay/<slug>/progress (or /overlay/active/progress): checks done/total and games finished.
(() => {
  const slug = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
  const panel = document.getElementById("panel");
  const bar = document.getElementById("bar");
  const fill = document.getElementById("fill");
  const checksEl = document.getElementById("checks");
  const gamesEl = document.getElementById("games");

  /** Font size from the source's height, capped so the text still fits its width. */
  function fit() {
    if (panel.hidden) return;
    panel.style.fontSize = "100px";
    const h = panel.offsetHeight;
    const w = Math.max(checksEl.offsetWidth, gamesEl.scrollWidth) + 100; // + side padding
    const size = Math.min((innerHeight * 0.96 * 100) / h, (innerWidth * 0.98 * 100) / w);
    panel.style.fontSize = `${Math.max(4, size)}px`;
  }

  function render(p) {
    if (!p || p.gamesTotal === 0) {
      panel.hidden = true; // not connected to the room yet
      return;
    }
    const known = p.scope !== null && p.checksTotal > 0;
    bar.hidden = !known;
    if (known) {
      const pct = (100 * p.checksDone) / p.checksTotal;
      const shown = p.checksDone === p.checksTotal ? "100" : pct.toFixed(1);
      checksEl.textContent = `${shown}% (${p.checksDone}/${p.checksTotal})`;
      fill.style.width = `${pct}%`;
      bar.setAttribute("aria-valuenow", pct.toFixed(1));
    }
    gamesEl.replaceChildren(`${p.gamesDone}/${p.gamesTotal} games finished`);
    if (known && p.scope === "mine") {
      const s = document.createElement("span");
      s.className = "scope";
      s.textContent = " · checks: my slots";
      gamesEl.append(s);
    }
    panel.hidden = false;
    fit(); // text width can change with the numbers
  }

  function setColor(config) {
    if (config?.progressColor) document.documentElement.style.setProperty("--fill", config.progressColor);
  }

  function connect() {
    const es = new EventSource(`/api/profiles/${encodeURIComponent(slug)}/stream?events=0`);
    es.addEventListener("snapshot", (e) => {
      const snap = JSON.parse(e.data);
      setColor(snap.config);
      render(snap.progress);
    });
    es.addEventListener("progress", (e) => render(JSON.parse(e.data)));
    es.addEventListener("config", (e) => setColor(JSON.parse(e.data)));
    es.addEventListener("error", () => {
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 10000);
    });
  }

  addEventListener("resize", fit);
  document.fonts?.ready.then(fit);
  connect();
})();
