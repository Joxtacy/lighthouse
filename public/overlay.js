// Overlay for /overlay/<slug> (or /overlay/active, following the active profile): renders the feed from the service's SSE stream.
// Events arrive normalised (names and colours resolved); this only filters and draws.
(() => {
  const slug = decodeURIComponent(location.pathname.split("/").filter(Boolean)[1] || "");
  const ALWAYS_VISIBLE = new Set(["Chat", "ServerChat", "Countdown", "TeamGoal"]);
  const HISTORY = 500;
  const REFUSED = {
    InvalidSlot: "unknown slot name",
    InvalidPassword: "wrong password",
    InvalidGame: "game mismatch",
    IncompatibleVersion: "version mismatch",
    InvalidItemsHandling: "client error",
  };

  const feedEl = document.getElementById("feed");
  const legendEl = document.getElementById("legend");

  let config = { mode: "all", maxEntries: 30, fontSize: 18 };
  let slots = [];   // legend: [{ name, color, state, slot, errors? }]
  let history = []; // events and notices ({ notice, slotName }), oldest first

  const colourOf = (slotId) => (slots.find((s) => s.slot === slotId) || {}).color || null;

  function visible(item) {
    if (item.notice) return true;
    if (ALWAYS_VISIBLE.has(item.type)) return true;
    return config.mode === "all" || item.involvedSlot != null;
  }

  function build(item, animate) {
    const el = document.createElement("div");
    el.className = "entry";
    if (!animate) el.classList.add("still");
    if (item.notice) {
      el.classList.add("system");
      el.textContent = item.notice;
      const s = slots.find((x) => x.name === item.slotName);
      if (s) el.style.setProperty("--marker", s.color);
      return el;
    }
    const marker = item.involvedSlot != null ? colourOf(item.involvedSlot) : null;
    if (marker) el.style.setProperty("--marker", marker);
    if (item.key) el.classList.add("key");
    for (const p of item.parts) {
      if (!p.c) {
        el.append(p.text);
        continue;
      }
      const span = document.createElement("span");
      span.className = "c-" + p.c;
      span.textContent = p.text;
      el.append(span);
    }
    return el;
  }

  function redraw() {
    feedEl.replaceChildren(...history.filter(visible).slice(-config.maxEntries).map((i) => build(i, false)));
  }

  function add(item) {
    history.push(item);
    if (history.length > HISTORY) history.splice(0, history.length - HISTORY);
    if (!visible(item)) return;
    feedEl.appendChild(build(item, true));
    while (feedEl.children.length > config.maxEntries) feedEl.firstElementChild.remove();
  }

  function drawLegend() {
    const chips = slots.map((s) => {
      const chip = document.createElement("span");
      chip.className = "chip" + (s.state === "online" ? " online" : "");
      chip.style.setProperty("--c", s.color);
      const dot = document.createElement("span");
      dot.className = "dot";
      chip.append(dot, s.name);
      return chip;
    });
    const mode = document.createElement("span");
    mode.className = "chip mode";
    mode.textContent = config.mode === "all" ? "Whole feed" : "My slots";
    legendEl.replaceChildren(...chips, mode);
    legendEl.hidden = slots.length === 0; // no profile (the `active` URL with none active)
  }

  function applyConfig(c) {
    config = c;
    document.documentElement.style.setProperty("--fs", c.fontSize + "px");
  }

  function refusedNotice(s) {
    const reason = (s.errors || []).map((e) => REFUSED[e] || "refused").join(", ") || "refused";
    return { notice: `${s.name}: connection refused (${reason})`, slotName: s.name };
  }

  // Notices for state changes. Only names and AP error codes reach the page, never server details.
  function applyStatus(next) {
    const prev = new Map(slots.map((s) => [s.name, s]));
    slots = next;
    drawLegend();
    for (const s of next) {
      const before = prev.get(s.name);
      if (s.state === "refused" && before?.state !== "refused") add(refusedNotice(s));
      else if (s.state === "offline" && before?.state === "online") {
        add({ notice: `${s.name} disconnected, reconnecting…`, slotName: s.name });
      }
    }
  }

  // EventSource retries network errors by itself, but gives up for good on an HTTP error (e.g. 404 after the
  // profile was deleted, or a proxy 502). Then start over after a while, so an OBS source never needs a refresh.
  function connect() {
    const es = new EventSource(`/api/profiles/${encodeURIComponent(slug)}/stream`);
    es.addEventListener("snapshot", (e) => {
      const snap = JSON.parse(e.data);
      applyConfig(snap.config);
      slots = snap.slots;
      history = snap.events.slice(-HISTORY);
      for (const s of slots) if (s.state === "refused") history.push(refusedNotice(s));
      drawLegend();
      redraw();
    });
    es.addEventListener("event", (e) => add(JSON.parse(e.data)));
    es.addEventListener("config", (e) => {
      applyConfig(JSON.parse(e.data));
      drawLegend();
      redraw();
    });
    es.addEventListener("status", (e) => applyStatus(JSON.parse(e.data).slots));
    es.addEventListener("error", () => {
      // Service unreachable: dim the dots until a new snapshot arrives.
      slots = slots.map((s) => ({ ...s, state: "offline" }));
      drawLegend();
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 10000);
    });
  }
  connect();
})();
