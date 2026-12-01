// Overlay for /overlay/chat: my Twitch chat from the service's SSE stream. Messages arrive ready to draw
// (colours, badge and emote URLs resolved); this only lays them out, fades them and removes deleted ones.
(() => {
  const chatEl = document.getElementById("chat");
  let settings = { fontSize: 18, maxMessages: 30, fadeAfterSeconds: 0 };
  const timers = new Set();

  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  }

  function img(cls, src, label) {
    const el = document.createElement("img");
    el.className = cls;
    el.src = src;
    el.alt = label;
    el.title = label;
    return el;
  }

  function build(m, animate) {
    const el = document.createElement("div");
    el.className = "entry";
    if (!animate) el.classList.add("still");
    if (m.highlighted) el.classList.add("key");
    if (m.action) el.classList.add("action");
    el.dataset.id = m.id;
    el.style.setProperty("--name", m.color);
    if (m.replyTo) {
      const reply = document.createElement("div");
      reply.className = "reply";
      reply.textContent = "↪ " + m.replyTo;
      el.append(reply);
    }
    for (const b of m.badges) {
      const badge = img("badge", b.url, b.title);
      badge.onerror = () => badge.remove();
      el.append(badge);
    }
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = m.name;
    el.append(name, m.action ? " " : ": ");
    const text = document.createElement("span");
    text.className = "text";
    for (const p of m.parts) {
      if (p.type === "emote") {
        const e = img("emote", p.url, p.text);
        e.onerror = () => e.replaceWith(p.text); // fall back to the emote's name
        text.append(e);
      } else if (p.type === "mention") {
        const s = document.createElement("span");
        s.className = "mention";
        s.textContent = p.text;
        text.append(s);
      } else {
        text.append(p.text);
      }
    }
    el.append(text);
    return el;
  }

  /** ms until a message should fade, or Infinity when messages stay. */
  function fadeIn(m) {
    return settings.fadeAfterSeconds > 0 ? m.at + settings.fadeAfterSeconds * 1000 - Date.now() : Infinity;
  }

  function show(m, animate) {
    const left = fadeIn(m);
    if (left <= 0) return;
    const el = build(m, animate);
    chatEl.append(el);
    if (left !== Infinity) {
      later(() => {
        el.classList.add("gone");
        later(() => el.remove(), 1000);
      }, left);
    }
    while (chatEl.children.length > settings.maxMessages) chatEl.firstElementChild.remove();
  }

  function snapshot(data) {
    settings = data.settings;
    document.documentElement.style.setProperty("--fs", settings.fontSize + "px");
    for (const t of timers) clearTimeout(t);
    timers.clear();
    chatEl.replaceChildren();
    for (const m of data.messages.slice(-settings.maxMessages)) show(m, false);
  }

  // EventSource retries network errors by itself but gives up on an HTTP error (e.g. a proxy 502). Then start
  // over after a while, so an OBS source never needs a refresh.
  function connect() {
    const es = new EventSource("/api/chat/stream");
    es.addEventListener("snapshot", (e) => snapshot(JSON.parse(e.data)));
    es.addEventListener("message", (e) => show(JSON.parse(e.data), true));
    es.addEventListener("delete", (e) => {
      for (const id of JSON.parse(e.data).ids) chatEl.querySelector(`[data-id="${CSS.escape(id)}"]`)?.remove();
    });
    es.addEventListener("clear", () => chatEl.replaceChildren());
    es.addEventListener("error", () => {
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 10000);
    });
  }
  connect();
})();
