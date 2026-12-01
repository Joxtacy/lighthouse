// Admin page: profiles (create, edit, enable/disable, delete) and the Twitch category per OBS scene; live status by polling.
(() => {
  const POLL_MS = 3000;
  const STATE_LABEL = { online: "online", connecting: "connecting…", offline: "offline, retrying", stopped: "stopped" };
  const REFUSED = {
    InvalidSlot: "unknown slot name",
    InvalidPassword: "wrong password",
    InvalidGame: "game mismatch",
    IncompatibleVersion: "version mismatch",
    InvalidItemsHandling: "client error",
  };

  const $ = (id) => document.getElementById(id);
  const listEl = $("profiles");
  const editDialog = $("edit-dialog");
  const form = $("edit-form");
  const previewDialog = $("preview-dialog");

  /** Small DOM builder; children are strings (as text) or nodes. */
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "style") for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
      else el.setAttribute(k, v === true ? "" : v);
    }
    el.append(...children.filter((c) => c != null));
    return el;
  }

  // ---------- API with optional admin token ----------

  const TOKEN_KEY = "lighthouse-admin-token";
  const OLD_TOKEN_KEY = "ap-feed-admin-token"; // before the rename; read once, then moved
  const storage = {
    get() {
      try {
        const old = localStorage.getItem(OLD_TOKEN_KEY);
        if (old && !localStorage.getItem(TOKEN_KEY)) localStorage.setItem(TOKEN_KEY, old);
        localStorage.removeItem(OLD_TOKEN_KEY);
        return localStorage.getItem(TOKEN_KEY) || "";
      } catch {
        return "";
      }
    },
    set(v) {
      try {
        if (v) localStorage.setItem(TOKEN_KEY, v);
        else localStorage.removeItem(TOKEN_KEY);
      } catch {}
    },
  };
  let token = storage.get();

  /** Calls the API; on 401 asks for the admin token (ADMIN_TOKEN) once and retries. */
  async function api(method, path, body, retried = false) {
    const headers = body ? { "Content-Type": "application/json" } : {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 401 && !retried) {
      const entered = prompt(token ? "The admin token was rejected. Enter the admin token:" : "This service needs its admin token (ADMIN_TOKEN):");
      if (entered === null) throw new Error("admin token required");
      token = entered.trim();
      storage.set(token);
      return api(method, path, body, true);
    }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
    return data;
  }

  // ---------- list ----------

  const cards = new Map(); // slug -> { el, key, slotsEl }

  function stateText(s) {
    if (s.state === "refused") {
      return "refused: " + ((s.errors || []).map((e) => REFUSED[e] || e).join(", ") || "unknown reason");
    }
    return STATE_LABEL[s.state] || s.state;
  }

  function renderSlots(p) {
    return p.slotStatus.map((s) =>
      h("li", { class: `slot ${s.state}`, style: { "--c": s.color } },
        h("span", { class: "dot", "aria-hidden": "true" }), s.name, " ", h("span", { class: "state" }, stateText(s))),
    );
  }

  function overlayUrl(p) {
    return location.origin + p.overlayPath;
  }

  // ---------- run timer ----------

  const TIMER_LABEL = { idle: "Not started", running: "Running", paused: "Paused", finished: "Finished" };
  const TIMER_BUTTONS = {
    idle: [["start", "Start"]],
    running: [["pause", "Pause"], ["finish", "Finish"], ["reset", "Reset"]],
    paused: [["resume", "Resume"], ["finish", "Finish"], ["reset", "Reset"]],
    finished: [["reset", "Reset"]],
  };
  const timers = new Map(); // slug -> { timer, offset, timeEl, colors }

  function elapsed(t, offset) {
    if (t.startedAt == null) return 0;
    const end = t.state === "finished" ? t.finishedAt : t.state === "paused" ? t.pausedAt : Date.now() + offset;
    return Math.max(0, end - t.startedAt - t.pausedMs);
  }

  function formatTime(ms) {
    const cs = Math.floor(ms / 10); // hundredths
    const s = Math.floor(cs / 100);
    const pad = (n) => String(n).padStart(2, "0");
    return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}.${pad(cs % 100)}`;
  }

  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  /** The part of the timer UI that changes with the timer's state (rebuilt only when the state changes). */
  function renderTimerState(p) {
    const t = p.timer;
    const timeEl = h("span", { class: "timer-time", style: { "--c": p.timerColors[t.state] } }, formatTime(t.elapsedMs));
    timers.set(p.slug, { timer: t, offset: t.serverTime - Date.now(), timeEl });
    const goals = t.goals.map((g) =>
      h("li", {}, "✓ ", g.slot, " ",
        h("span", { class: "muted" },
          g.beforeStart ? "already done at start" : "goal at " + (g.approximate ? "≈ " : "") + clock(g.at),
          g.approximate ? h("span", { class: "sr-only" }, " (approximate: noticed on reconnect)") : null)),
    );
    return [
      h("div", { class: "timer-head" },
        timeEl,
        h("span", { class: "timer-state" }, TIMER_LABEL[t.state] + (t.state === "finished" && t.finishedBy ? ` by ${t.finishedBy}` : ""))),
      h("div", { class: "timer-controls" },
        ...TIMER_BUTTONS[t.state].map(([action, label]) =>
          h("button", { type: "button", "data-action": `timer-${action}`, onclick: () => timerAction(p, action) }, label))),
      goals.length ? h("ul", { class: "goals", "aria-label": "Goals reached" }, ...goals) : null,
    ];
  }

  const FINISH_WHEN_SHORT = { all: "all my slots", any: "any of my slots", everyone: "everyone" };
  const runsOpen = new Map(); // slug -> whether "Past runs" is expanded (survives card rebuilds)
  const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

  /** Past runs, newest first: time, date, who finished it, condition, room link. */
  function renderRuns(p) {
    if (!p.runs.length) return [h("p", { class: "muted runs-empty" }, "No finished runs yet. Each finished run is saved here.")];
    const rows = p.runs.map((r) =>
      h("li", {},
        h("span", { class: "run-time" }, formatTime(r.elapsedMs)),
        h("span", { class: "run-meta" },
          when(r.startedAt),
          " · ", r.finishedBy ? `finished by ${r.finishedBy}` : "finished manually",
          " · ", FINISH_WHEN_SHORT[r.finishWhen] || r.finishWhen,
          r.roomUrl ? " · " : null,
          r.roomUrl ? h("a", { href: r.roomUrl, target: "_blank", rel: "noopener" }, "room") : null,
          !r.roomUrl && r.seedName ? h("span", { title: `seed ${r.seedName}` }, ` · seed …${r.seedName.slice(-6)}`) : null),
        h("button", { type: "button", class: "small danger", "data-action": `delete-run-${r.id}`,
          "aria-label": `Delete the ${formatTime(r.elapsedMs)} run from ${when(r.startedAt)}`, onclick: () => deleteRun(p, r) }, "Delete")),
    );
    const details = h("details", { class: "runs", open: runsOpen.get(p.slug) ?? true },
      h("summary", {}, `Past runs (${p.runs.length})`),
      h("ol", { "aria-label": "Past runs" }, ...rows));
    details.addEventListener("toggle", () => runsOpen.set(p.slug, details.open));
    return [details];
  }

  async function deleteRun(p, r) {
    if (!confirm(`Delete the ${formatTime(r.elapsedMs)} run from ${when(r.startedAt)}? This can't be undone.`)) return;
    try {
      await api("DELETE", `/api/profiles/${encodeURIComponent(p.slug)}/runs/${r.id}`);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  function renderTimer(p) {
    const stateEl = h("div", { class: "timer-state-box" }, ...renderTimerState(p));
    const runsEl = h("div", { class: "runs-box" }, ...renderRuns(p));
    const urlInput = h("input", { readonly: true, value: location.origin + p.timerOverlayPath, "aria-label": `Timer overlay URL for ${p.name}` });
    const copyBtn = h("button", { type: "button", "data-action": "copy-timer", onclick: () => copy(urlInput, copyBtn) }, "Copy timer overlay URL");
    const finishSelect = h("select", { "data-action": "timer-finish-when", "aria-label": "Finish the timer when",
      onchange: (e) => saveSettings(p, { timerFinishWhen: e.target.value }) },
      ...[["all", "all my slots reach their goal"], ["any", "any of my slots reaches its goal"], ["everyone", "everyone has reached their goal or released"]]
        .map(([v, label]) => h("option", { value: v, selected: p.timerFinishWhen === v }, label)));
    const colorInput = (state) =>
      h("label", { class: "swatch" },
        h("input", { type: "color", value: p.timerColors[state], "data-action": `timer-color-${state}`,
          onchange: (e) => saveSettings(p, { timerColors: { [state]: e.target.value } }) }),
        TIMER_LABEL[state]);
    const el = h("section", { class: "timer", "aria-label": "Run timer" },
      h("h3", {}, "Run timer"),
      stateEl,
      h("div", { class: "timer-settings" },
        h("label", {}, "Finish when ", finishSelect),
        h("div", { class: "swatches", role: "group", "aria-label": "Timer colours" }, ...["idle", "running", "paused", "finished"].map(colorInput))),
      h("div", { class: "url" }, urlInput, copyBtn),
      runsEl,
    );
    return { el, stateEl, runsEl };
  }

  // ---------- progress ----------

  function progressText(pr) {
    if (!pr || pr.gamesTotal === 0) return "Waiting for the room…";
    const games = `${pr.gamesDone}/${pr.gamesTotal} games finished`;
    if (pr.scope === null || pr.checksTotal === 0) return `${games} · checks unknown`;
    const pct = pr.checksDone === pr.checksTotal ? "100" : ((100 * pr.checksDone) / pr.checksTotal).toFixed(1);
    return `${pct}% (${pr.checksDone}/${pr.checksTotal} checks${pr.scope === "mine" ? ", my slots" : ""}) · ${games}`;
  }

  function renderProgress(p) {
    const summary = h("p", { class: "progress-summary" }, progressText(p.progress));
    const urlInput = h("input", { readonly: true, value: location.origin + p.progressOverlayPath, "aria-label": `Progress overlay URL for ${p.name}` });
    const copyBtn = h("button", { type: "button", "data-action": "copy-progress", onclick: () => copy(urlInput, copyBtn) }, "Copy progress overlay URL");
    const wakeBtn = p.roomUrl
      ? h("button", { type: "button", "data-action": "wake", onclick: () => wake(p, wakeBtn) }, "Wake room")
      : null;
    const el = h("section", { class: "progress", "aria-label": "Progress" },
      h("h3", {}, "Progress"),
      summary,
      h("div", { class: "timer-settings" },
        h("label", { class: "swatch" },
          h("input", { type: "color", value: p.progressColor, "data-action": "progress-color",
            onchange: (e) => saveSettings(p, { progressColor: e.target.value }) }),
          "Bar colour"),
        wakeBtn,
        p.roomUrl ? h("a", { href: p.roomUrl, target: "_blank", rel: "noopener" }, "Room page") : null),
      h("div", { class: "url" }, urlInput, copyBtn),
    );
    return { el, summary };
  }

  async function wake(p, btn) {
    btn.disabled = true;
    try {
      await api("POST", `/api/profiles/${encodeURIComponent(p.slug)}/wake`);
      btn.textContent = "Woken; connecting…";
    } catch (err) {
      alert(err.message);
      btn.textContent = "Wake room";
    }
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = "Wake room";
    }, 5000);
    refresh();
  }

  // Animate every visible timer locally; the API only reports state changes.
  setInterval(() => {
    for (const { timer, offset, timeEl } of timers.values()) {
      if (timer.state === "running") timeEl.textContent = formatTime(elapsed(timer, offset));
    }
  }, 100);

  async function timerAction(p, action) {
    try {
      await api("POST", `/api/profiles/${encodeURIComponent(p.slug)}/timer/${action}`);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  async function saveSettings(p, body) {
    try {
      await api("PUT", `/api/profiles/${encodeURIComponent(p.slug)}`, body);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  function renderCard(p) {
    const slotsEl = h("ul", { class: "slots", "aria-label": "Slots" }, ...renderSlots(p));
    const urlInput = h("input", { readonly: true, value: overlayUrl(p), "aria-label": `Overlay URL for ${p.name}` });
    const copyBtn = h("button", { type: "button", "data-action": "copy", onclick: () => copy(urlInput, copyBtn) }, "Copy overlay URL");
    const modeBtn = (mode, label) =>
      h("button", { type: "button", "data-action": `mode-${mode}`, "aria-pressed": String(p.mode === mode), onclick: () => setMode(p, mode) }, label);
    const timerParts = renderTimer(p);
    const progressParts = renderProgress(p);
    const el = h("li", { class: "card" + (p.enabled ? "" : " disabled") + (p.active ? " active" : "") },
      h("div", { class: "card-head" },
        h("h2", {}, p.name),
        h("span", { class: "muted" }, p.slug),
        p.active ? h("span", { class: "badge on" }, "active") : null,
        h("span", { class: "badge" + (p.enabled ? " on" : "") }, p.enabled ? "enabled" : "disabled"),
      ),
      h("p", { class: "meta" },
        `${p.roomUrl ? `room ${p.roomUrl}` : p.server} · ${p.fontSize}px · ${p.maxEntries} entries` +
          (p.hasPassword ? " · password set" : "")),
      slotsEl,
      h("div", { class: "mode", role: "group", "aria-label": "Show" }, modeBtn("all", "Whole feed"), modeBtn("mine", "Only my slots")),
      h("div", { class: "url" }, urlInput, copyBtn),
      timerParts.el,
      progressParts.el,
      h("div", { class: "card-actions" },
        p.active ? null : h("button", { type: "button", "data-action": "activate", title: "Enables this profile and disables the others",
          onclick: () => activate(p) }, "Make active"),
        h("button", { type: "button", "data-action": "enabled", onclick: () => toggleEnabled(p) }, p.enabled ? "Disable" : "Enable"),
        h("button", { type: "button", "data-action": "edit", onclick: () => openEdit(p.slug) }, "Edit"),
        h("button", { type: "button", "data-action": "duplicate", title: "A new profile with these settings, but no history or runs",
          onclick: () => openDuplicate(p.slug) }, "Duplicate"),
        h("button", { type: "button", "data-action": "preview", onclick: () => openPreview(p) }, "Preview"),
        h("a", { href: p.overlayPath, target: "_blank", rel: "noopener" }, "Open overlay"),
        h("button", { type: "button", class: "danger", onclick: () => remove(p) }, "Delete"),
      ),
    );
    return { el, slotsEl, timerStateEl: timerParts.stateEl, runsEl: timerParts.runsEl, progressEl: progressParts.summary };
  }

  /** The timer's state as it affects the UI (without the moving parts). */
  const timerKey = (t) => JSON.stringify({ ...t, serverTime: 0, elapsedMs: 0 });

  /** Rebuilds a card only when its settings change; otherwise just its status chips (no focus loss). */
  function render(profiles) {
    $("empty").hidden = profiles.length > 0;
    renderActiveBar(profiles);
    const seen = new Set();
    const ordered = profiles.map((p) => {
      seen.add(p.slug);
      const { slotStatus, timer, progress, runs, ...settings } = p;
      const runsKey = JSON.stringify(runs);
      const key = JSON.stringify(settings);
      let card = cards.get(p.slug);
      if (!card || card.key !== key) {
        // Keep keyboard focus on the same control when a card is rebuilt.
        const focused = card && card.el.contains(document.activeElement) ? document.activeElement.dataset.action : null;
        const old = card;
        card = { ...renderCard(p), key, timerKey: timerKey(timer), runsKey };
        cards.set(p.slug, card);
        if (old) old.el.replaceWith(card.el);
        if (focused) card.el.querySelector(`[data-action="${focused}"]`)?.focus();
      } else {
        card.slotsEl.replaceChildren(...renderSlots(p));
        card.progressEl.textContent = progressText(progress);
        if (card.timerKey !== timerKey(timer)) {
          const focused = card.timerStateEl.contains(document.activeElement);
          card.timerStateEl.replaceChildren(...renderTimerState(p));
          card.timerKey = timerKey(timer);
          if (focused) card.timerStateEl.querySelector("button")?.focus();
        }
        if (card.runsKey !== runsKey) {
          const focused = card.runsEl.contains(document.activeElement);
          card.runsEl.replaceChildren(...renderRuns(p));
          card.runsKey = runsKey;
          if (focused) card.runsEl.querySelector("summary")?.focus();
        }
      }
      return card.el;
    });
    for (const slug of [...cards.keys()]) if (!seen.has(slug)) (cards.delete(slug), timers.delete(slug));
    // Only touch the list's children if membership or order changed.
    const current = [...listEl.children];
    if (current.length !== ordered.length || current.some((el, i) => el !== ordered[i])) listEl.replaceChildren(...ordered);
  }

  async function refresh() {
    try {
      render(await api("GET", "/api/profiles"));
      $("load-error").hidden = true;
    } catch (err) {
      $("load-error").textContent = `Can't reach the service: ${err.message}`;
      $("load-error").hidden = false;
    }
  }

  // ---------- actions ----------

  async function copy(input, btn) {
    try {
      await navigator.clipboard.writeText(input.value); // needs a secure context (https or localhost)
    } catch {
      input.select();
      document.execCommand("copy"); // plain-http LAN fallback
    }
    const label = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = label), 1500);
  }

  async function setMode(p, mode) {
    try {
      await api("POST", `/api/profiles/${encodeURIComponent(p.slug)}/mode/${mode}`);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  async function activate(p) {
    try {
      await api("POST", `/api/profiles/${encodeURIComponent(p.slug)}/activate`);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  // The `active` overlay URLs never change; only the name shown does.
  const ACTIVE_URLS = [
    ["Feed", "/overlay/active", "copy-active-feed"],
    ["Timer", "/overlay/active/timer", "copy-active-timer"],
    ["Progress", "/overlay/active/progress", "copy-active-progress"],
  ];
  $("active-urls").replaceChildren(...ACTIVE_URLS.map(([label, path, action]) => {
    const input = h("input", { readonly: true, value: location.origin + path, "aria-label": `Active ${label.toLowerCase()} overlay URL` });
    const btn = h("button", { type: "button", "data-action": action, onclick: () => copy(input, btn) }, `Copy ${label.toLowerCase()} URL`);
    return h("div", { class: "url" }, input, btn);
  }));

  function renderActiveBar(profiles) {
    $("active-bar").hidden = profiles.length === 0;
    const active = profiles.find((p) => p.active);
    const text = active ? `Active: ${active.name}` : "No active profile";
    if ($("active-name").dataset.text === text) return;
    $("active-name").dataset.text = text;
    $("active-name").replaceChildren(...(active
      ? ["Active: ", h("strong", {}, active.name)]
      : ["No active profile. Press ", h("strong", {}, "Make active"), " on the one you're playing."]));
  }

  async function toggleEnabled(p) {
    try {
      await api("POST", `/api/profiles/${encodeURIComponent(p.slug)}/${p.enabled ? "disable" : "enable"}`);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  async function remove(p) {
    if (!confirm(`Delete "${p.name}"? Its overlay URL will stop working.`)) return;
    try {
      await api("DELETE", `/api/profiles/${encodeURIComponent(p.slug)}`);
    } catch (err) {
      alert(err.message);
    }
    refresh();
  }

  function openPreview(p) {
    $("preview-title").textContent = `Preview: ${p.name}`;
    $("preview-iframe").src = p.overlayPath;
    previewDialog.showModal();
  }
  function closePreview() {
    $("preview-iframe").src = "about:blank"; // closes the SSE stream
    previewDialog.close();
  }
  $("preview-close").addEventListener("click", closePreview);
  previewDialog.addEventListener("cancel", () => ($("preview-iframe").src = "about:blank"));

  // ---------- create / edit ----------

  let editing = null; // slug being edited, or null when creating
  let slugTouched = false;
  let carried = {}; // settings the form doesn't show, copied by Duplicate

  const slugify = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);

  function fill(p) {
    form.elements.name.value = p.name || "";
    form.elements.slug.value = p.slug || "";
    form.elements.server.value = p.server || "";
    form.elements.roomUrl.value = p.roomUrl || "";
    form.elements.slots.value = (p.slots || []).join(", ");
    form.elements.password.value = p.password || "";
    form.elements.mode.value = p.mode || "all";
    form.elements.fontSize.value = p.fontSize ?? 18;
    form.elements.maxEntries.value = p.maxEntries ?? 30;
    form.elements.enabled.checked = p.enabled ?? true;
  }

  function showError(msg) {
    $("edit-error").textContent = msg || "";
    $("edit-error").hidden = !msg;
  }

  function openCreate() {
    editing = null;
    slugTouched = false;
    carried = {};
    $("edit-title").textContent = "New profile";
    form.elements.slug.readOnly = false;
    fill({});
    showError("");
    editDialog.showModal();
  }

  /** The New profile form, filled from an existing profile. Starts disabled so it doesn't connect next to the active one. */
  async function openDuplicate(slug) {
    try {
      const p = await api("GET", `/api/profiles/${encodeURIComponent(slug)}`); // includes the password
      openCreate();
      $("edit-title").textContent = `Duplicate ${p.name}`;
      const name = `${p.name} copy`;
      fill({ ...p, name, slug: slugify(name), enabled: false });
      carried = { timerFinishWhen: p.timerFinishWhen, timerColors: p.timerColors, progressColor: p.progressColor };
    } catch (err) {
      alert(err.message);
    }
  }

  async function openEdit(slug) {
    try {
      const p = await api("GET", `/api/profiles/${encodeURIComponent(slug)}`); // includes the password
      editing = slug;
      $("edit-title").textContent = `Edit ${p.name}`;
      form.elements.slug.readOnly = true;
      fill(p);
      showError("");
      editDialog.showModal();
    } catch (err) {
      alert(err.message);
    }
  }

  form.elements.name.addEventListener("input", () => {
    if (!editing && !slugTouched) form.elements.slug.value = slugify(form.elements.name.value);
  });
  form.elements.slug.addEventListener("input", () => (slugTouched = true));
  $("cancel-btn").addEventListener("click", () => editDialog.close());
  $("new-btn").addEventListener("click", openCreate);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = form.elements;
    const body = {
      name: f.name.value,
      server: f.server.value,
      roomUrl: f.roomUrl.value.trim() || null,
      slots: f.slots.value,
      password: f.password.value,
      mode: f.mode.value,
      fontSize: Number(f.fontSize.value),
      maxEntries: Number(f.maxEntries.value),
      enabled: f.enabled.checked,
    };
    try {
      if (editing) await api("PUT", `/api/profiles/${encodeURIComponent(editing)}`, body);
      else await api("POST", "/api/profiles", { ...carried, ...body, slug: f.slug.value });
      editDialog.close();
      refresh();
    } catch (err) {
      showError(err.message); // validation messages from the API
    }
  });

  // ---------- Twitch category per OBS scene ----------

  const scenesBody = $("scenes-body");
  const categoryDialog = $("category-dialog");
  const OBS_LABEL = {
    online: "connected",
    connecting: "connecting…",
    offline: "not running or unreachable, retrying",
    "auth-failed": "wrong password (check OBS_PASSWORD)",
    kicked: "disconnected by OBS; restart the service to reconnect",
    stopped: "stopped",
    "not-configured": "not configured (set OBS_URL)",
  };
  let scenes = null; // last GET /api/scenes
  let scenesKey = "";
  let linkPoll = null; // faster polling while a Twitch link waits for approval

  const boxart = (c) => (c.boxArtUrl ? h("img", { class: "boxart", src: c.boxArtUrl, alt: "", loading: "lazy" }) : null);

  function renderObsLine(v) {
    const s = v.obs.state;
    return h("div", { class: "status-line" },
      h("span", { class: "label" }, "OBS"),
      h("span", { class: "status-dot" + (s === "online" ? " ok" : s === "auth-failed" || s === "kicked" ? " bad" : ""), "aria-hidden": "true" }),
      OBS_LABEL[s] || s,
      v.obs.currentScene ? h("span", { class: "muted" }, "· on program: ", h("strong", {}, v.obs.currentScene)) : null);
  }

  function renderTwitchLine(v) {
    const t = v.twitch;
    const parts = [h("span", { class: "label" }, "Twitch")];
    if (t.state === "not-configured") {
      parts.push(h("span", { class: "status-dot", "aria-hidden": "true" }), "not configured (set TWITCH_CLIENT_ID)");
    } else if (t.state === "linked") {
      parts.push(h("span", { class: "status-dot ok", "aria-hidden": "true" }), "linked as ", h("strong", {}, t.login),
        (t.missingScopes || []).includes("user:read:chat")
          ? h("button", { type: "button", class: "small primary", "data-action": "twitch-relink", title: "Reading chat needs one more permission",
            onclick: linkTwitch }, "Link again for chat")
          : null,
        h("button", { type: "button", class: "small", "data-action": "twitch-unlink", onclick: unlinkTwitch }, "Unlink"));
    } else if (t.state === "linking") {
      parts.push(h("span", { class: "status-dot", "aria-hidden": "true" }), "waiting for approval…",
        h("button", { type: "button", class: "small", "data-action": "twitch-cancel", onclick: unlinkTwitch }, "Cancel"));
    } else {
      parts.push(h("span", { class: "status-dot", "aria-hidden": "true" }), "not linked",
        h("button", { type: "button", class: "small primary", "data-action": "twitch-link", onclick: linkTwitch }, "Link Twitch"));
    }
    const line = h("div", { class: "status-line" }, ...parts);
    const extra = [];
    if (t.state === "linking") {
      extra.push(h("div", { class: "link-code" },
        h("span", {}, "Open ", h("a", { href: t.verificationUri, target: "_blank", rel: "noopener" }, "twitch.tv/activate"),
          " on any device, logged in as your streaming account, and enter:"),
        h("span", { class: "code", "aria-label": `Code ${t.userCode.split("").join(" ")}` }, t.userCode),
        h("span", { class: "hint" }, `The code works until ${clock(t.expiresAt)}. This page updates by itself once you approve.`)));
    }
    if (t.error) extra.push(h("div", { class: "status-error", role: "alert" }, t.error));
    return [line, ...extra];
  }

  function renderLastChange(c) {
    if (!c) return h("span", { class: "last-change" }, "No category changes yet.");
    return c.ok
      ? h("span", { class: "last-change" }, `Last change: ${c.category.name} (scene “${c.scene}”) at ${clock(c.at)}`)
      : h("span", { class: "last-change failed" }, `Couldn't set ${c.category.name} at ${clock(c.at)}: ${c.error}`);
  }

  /** What a scene is set to: nothing, a fixed category, or "Slot N's game" with what that resolves to now. */
  function targetParts(s) {
    if (s.kind === "none") return [h("span", { class: "none" }, "No category: leaves it alone")];
    if (s.kind === "category") return [boxart(s.category), s.category.name];
    const parts = [h("span", { class: "slot-tag" }, `Slot ${s.slot}'s game`)];
    if (!s.game) parts.push(h("span", { class: "none" }, "not known yet"));
    else if (!s.category) parts.push(h("span", { class: "none" }, `${s.game}: no category yet`));
    else {
      const same = s.category.name.toLowerCase() === s.game.toLowerCase();
      parts.push(boxart(s.category), h("span", {}, s.category.name, same ? null : h("span", { class: "muted" }, ` (${s.game})`)));
    }
    return parts;
  }

  /** The active profile's slots: each game and its remembered Twitch category. */
  function renderGames(v) {
    if (!v.games.length) return null; // no active profile
    const rows = v.games.map((g) => {
      const enc = encodeURIComponent(g.game || `slot-${g.slot}`);
      return h("li", { class: "scene-row" },
        h("span", { class: "scene-name" }, `Slot ${g.slot}: ${g.slotName}`,
          h("span", { class: "muted game-of" }, g.game ? ` · ${g.game}` : " · game not known yet")),
        h("span", { class: "scene-cat" },
          ...(g.category
            ? [boxart(g.category), g.category.name, g.confirmed ? null : h("span", { class: "badge", title: "Twitch's best match; confirm or change it" }, "unconfirmed")]
            : [h("span", { class: "none" }, g.game ? "no category yet" : "")])),
        h("span", { class: "scene-actions" },
          g.game && g.category && !g.confirmed
            ? h("button", { type: "button", class: "small", "data-action": `game-confirm-${enc}`, onclick: () => saveGame(g.game, g.category) }, "Confirm")
            : null,
          g.game
            ? h("button", { type: "button", class: "small", "data-action": `game-set-${enc}`,
              onclick: () => openPicker({ kind: "game", game: g.game, category: g.category }) }, g.category ? "Change" : "Set category")
            : null));
    });
    return h("div", { class: "games" },
      h("h3", {}, "Your games (active profile)"),
      h("ul", { class: "scene-list", "aria-label": "Your games" }, ...rows),
      h("p", { class: "hint" }, "Scenes set to “Slot N's game” use these. Each game's category is remembered for every future multiworld."));
  }

  function renderSceneRow(s) {
    const enc = encodeURIComponent(s.name);
    return h("li", { class: "scene-row" + (s.current ? " current" : "") + (s.live ? "" : " gone") },
      h("span", { class: "scene-name" }, s.name,
        s.current ? h("span", { class: "badge on" }, "on program") : null,
        s.live ? null : h("span", { class: "badge" }, "not in OBS now")),
      h("span", { class: "scene-cat" }, ...targetParts(s)),
      h("span", { class: "scene-actions" },
        s.live ? h("button", { type: "button", class: "small", "data-action": `scene-set-${enc}`,
          onclick: () => openPicker({ kind: "scene", name: s.name, slot: s.slot, category: s.kind === "category" ? s.category : null }) },
          s.kind === "none" ? "Set category" : "Change") : null,
        s.kind !== "none" ? h("button", { type: "button", class: "small danger", "data-action": `scene-clear-${enc}`, onclick: () => clearScene(s) }, s.live ? "Clear" : "Remove") : null),
      s.suggestion
        ? h("span", { class: "suggestion" },
          "Suggested: ", boxart(s.suggestion.category), h("strong", {}, s.suggestion.category.name), ` (your AP game ${s.suggestion.game})`,
          h("button", { type: "button", class: "small", "data-action": `scene-accept-${enc}`, onclick: () => saveScene(s.name, s.suggestion.category) }, "Accept"))
        : null);
  }

  function renderScenes(v) {
    const status = h("div", { class: "scenes-status" }, renderObsLine(v), ...renderTwitchLine(v));
    const autoBtn = h("button", { type: "button", "data-action": "scenes-auto", "aria-pressed": String(v.auto), onclick: () => sceneAction("auto/toggle") },
      v.auto ? "Auto switch: on" : "Auto switch: off");
    const applyBtn = h("button", { type: "button", "data-action": "scenes-apply", onclick: () => sceneAction("apply") }, "Apply now");
    const controls = h("div", { class: "scenes-controls" }, autoBtn, applyBtn, renderLastChange(v.lastChange));
    const list = v.scenes.length
      ? h("ul", { class: "scene-list", "aria-label": "Scenes" }, ...v.scenes.map(renderSceneRow))
      : h("p", { class: "muted" }, v.obs.state === "not-configured" ? "Set OBS_URL and OBS_PASSWORD to list OBS's scenes here." : "Scenes appear here when OBS is connected.");
    const hint = h("p", { class: "hint" },
      "When a scene with a category has been on program for 3 seconds, the Twitch category changes to match. Scenes without one leave it alone. " +
      "A scene can also follow “Slot N's game”: the game of your Nth slot in the active profile.");
    return [status, controls, list, hint, renderGames(v)];
  }

  async function refreshScenes() {
    let v;
    try {
      v = await api("GET", "/api/scenes");
    } catch {
      return; // the profile list shows "can't reach the service"
    }
    scenes = v;
    const key = JSON.stringify(v);
    if (key !== scenesKey) {
      const focused = scenesBody.contains(document.activeElement) ? document.activeElement.dataset.action : null;
      scenesBody.replaceChildren(...renderScenes(v).filter((el) => el != null));
      scenesKey = key;
      if (focused) scenesBody.querySelector(`[data-action="${CSS.escape(focused)}"]`)?.focus();
    }
    const linking = v.twitch.state === "linking";
    if (linking && !linkPoll) linkPoll = setInterval(refreshScenes, 2000);
    if (!linking && linkPoll) (clearInterval(linkPoll), (linkPoll = null));
  }

  async function linkTwitch() {
    try {
      await api("POST", "/api/twitch/link");
    } catch (err) {
      alert(err.message);
    }
    refreshScenes();
  }

  async function unlinkTwitch() {
    if (scenes?.twitch.state === "linked" && !confirm("Unlink Twitch? Categories stop changing, and the chat overlay stops, until you link again.")) return;
    try {
      await api("DELETE", "/api/twitch/link");
    } catch (err) {
      alert(err.message);
    }
    refreshScenes();
  }

  async function sceneAction(path) {
    try {
      await api("POST", `/api/scenes/${path}`);
    } catch (err) {
      alert(err.message);
    }
    refreshScenes();
  }

  async function saveScene(name, category) {
    try {
      await api("PUT", `/api/scenes/${encodeURIComponent(name)}/category`, category);
    } catch (err) {
      alert(err.message);
    }
    refreshScenes();
  }

  async function saveGame(game, category) {
    try {
      await api("PUT", `/api/games/${encodeURIComponent(game)}/category`, category);
    } catch (err) {
      alert(err.message);
    }
    refreshScenes();
  }

  async function clearScene(s) {
    try {
      await api("DELETE", `/api/scenes/${encodeURIComponent(s.name)}/category`);
    } catch (err) {
      alert(err.message);
    }
    refreshScenes();
  }

  // Category picker, for a scene ({ kind: "scene", name, slot, category }) or an AP game ({ kind: "game", game, category }).
  // Scenes can also be set to "Slot N's game". Then matches for my AP games, then a free Twitch search.
  let picker = null;
  let searchTimer = null;
  let searchSeq = 0;
  const query = $("category-query");
  const results = $("category-results");
  const pickerStatus = $("category-status");
  const slotsEl = $("category-slots");

  function optionList(cats) {
    return h("ul", { class: "cat-options" }, ...cats.map((c) =>
      h("li", {}, h("button", { type: "button", class: "cat-option", "aria-current": String(picker?.category?.id === c.id),
        onclick: () => pick(c) }, boxart(c), c.name))));
  }

  function renderSlotOptions() {
    if (picker.kind !== "scene") return [];
    // The active profile's slots; without one, the first two slots.
    const slots = scenes?.games?.length ? scenes.games : [{ slot: 1 }, { slot: 2 }];
    return [
      h("h3", {}, "Follow a slot"),
      h("ul", { class: "cat-options" }, ...slots.map((g) =>
        h("li", {}, h("button", { type: "button", class: "cat-option", "aria-current": String(picker.slot === g.slot),
          onclick: () => pickSlot(g.slot) },
          h("span", { class: "slot-tag" }, `Slot ${g.slot}'s game`),
          g.slotName ? h("span", { class: "muted" }, `now ${g.slotName}${g.game ? `: ${g.game}` : ""}`) : null)))),
      h("h3", {}, "Or a fixed Twitch category"),
    ];
  }

  function showSuggestions() {
    const games = (scenes?.games || []).filter((g) => g.matches.length && (picker.kind === "scene" || g.game === picker.game));
    pickerStatus.textContent = games.length ? "" : "Type to search Twitch's categories.";
    results.replaceChildren(...games.flatMap((g) => [h("h3", {}, `Matches for ${g.game}`), optionList(g.matches.slice(0, picker.kind === "game" ? 5 : 3))]));
  }

  async function search(q) {
    const seq = ++searchSeq;
    pickerStatus.textContent = "Searching…";
    try {
      const found = await api("GET", `/api/twitch/categories?query=${encodeURIComponent(q)}`);
      if (seq !== searchSeq) return; // a newer search is running
      pickerStatus.textContent = found.length ? `${found.length} categories` : "No categories found.";
      results.replaceChildren(optionList(found));
    } catch (err) {
      if (seq === searchSeq) pickerStatus.textContent = err.message;
    }
  }

  function openPicker(target) {
    picker = target;
    $("category-title").textContent = target.kind === "scene" ? `Category for scene “${target.name}”` : `Twitch category for ${target.game}`;
    slotsEl.replaceChildren(...renderSlotOptions());
    const linked = scenes?.twitch.state === "linked";
    query.value = "";
    query.disabled = !linked;
    if (linked) showSuggestions();
    else {
      results.replaceChildren();
      pickerStatus.textContent = "Link Twitch first: the search uses your Twitch login.";
    }
    categoryDialog.showModal();
    if (linked) query.focus();
  }

  async function pick(c) {
    const target = picker;
    categoryDialog.close();
    if (target.kind === "scene") await saveScene(target.name, c);
    else await saveGame(target.game, c);
  }

  async function pickSlot(slot) {
    const name = picker.name;
    categoryDialog.close();
    await saveScene(name, { slot });
  }

  query.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = query.value.trim();
    if (!q) {
      searchSeq++;
      showSuggestions();
      return;
    }
    searchTimer = setTimeout(() => search(q), 300);
  });
  $("category-cancel").addEventListener("click", () => categoryDialog.close());
  categoryDialog.addEventListener("close", () => {
    clearTimeout(searchTimer);
    searchSeq++;
    picker = null;
  });

  // ---------- chat overlay ----------

  const chatForm = $("chat-form");
  const CHAT_LABEL = {
    "not-configured": "not configured (set TWITCH_CLIENT_ID)",
    unlinked: "Twitch isn't linked; link it above",
    "missing-scope": "the Twitch link is from before the chat overlay; press Link again for chat above",
    connecting: "connecting…",
    online: "connected",
    offline: "disconnected, retrying",
    stopped: "stopped",
  };
  let chatFilled = false; // the form is filled once, so polling never overwrites what's being typed
  let chatKey = "";

  $("chat-url").value = location.origin + "/overlay/chat";
  $("chat-copy").addEventListener("click", () => copy($("chat-url"), $("chat-copy")));
  $("chat-preview").addEventListener("click", () => openPreview({ name: "Chat", overlayPath: "/overlay/chat" }));

  function fillChat(s) {
    const f = chatForm.elements;
    f.fontSize.value = s.fontSize;
    f.maxMessages.value = s.maxMessages;
    f.fadeAfterSeconds.value = s.fadeAfterSeconds;
    f.hideUsers.value = s.hideUsers.join(", ");
    f.hideCommands.checked = s.hideCommands;
    chatFilled = true;
  }

  function showChatError(msg) {
    $("chat-error").textContent = msg || "";
    $("chat-error").hidden = !msg;
  }

  async function refreshChat() {
    let v;
    try {
      v = await api("GET", "/api/chat");
    } catch {
      return;
    }
    if (!chatFilled) fillChat(v.settings);
    const key = JSON.stringify(v.state);
    if (key === chatKey) return;
    chatKey = key;
    const s = v.state.state;
    $("chat-status").replaceChildren(
      h("span", { class: "label" }, "Chat"),
      h("span", { class: "status-dot" + (s === "online" ? " ok" : s === "missing-scope" ? " bad" : ""), "aria-hidden": "true" }),
      CHAT_LABEL[s] || s,
      ...(v.state.error ? [h("span", { class: "muted" }, `(${v.state.error})`)] : []));
  }

  chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = chatForm.elements;
    try {
      const v = await api("PUT", "/api/chat/settings", {
        fontSize: Number(f.fontSize.value),
        maxMessages: Number(f.maxMessages.value),
        fadeAfterSeconds: Number(f.fadeAfterSeconds.value),
        hideUsers: f.hideUsers.value,
        hideCommands: f.hideCommands.checked,
      });
      fillChat(v.settings);
      showChatError("");
      const btn = chatForm.querySelector("button[type=submit]");
      btn.textContent = "Saved";
      setTimeout(() => (btn.textContent = "Save"), 1500);
    } catch (err) {
      showChatError(err.message);
    }
  });

  $("chat-clear").addEventListener("click", async () => {
    try {
      await api("POST", "/api/chat/clear");
    } catch (err) {
      alert(err.message);
    }
  });

  refresh();
  refreshScenes();
  refreshChat();
  setInterval(() => {
    if (document.hidden) return;
    refresh();
    if (!linkPoll) refreshScenes();
    refreshChat();
  }, POLL_MS);
})();
