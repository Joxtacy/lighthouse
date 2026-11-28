// Admin page: list, create, edit, enable/disable and delete profiles; live slot status by polling.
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

  const TOKEN_KEY = "ap-feed-admin-token";
  const storage = {
    get() {
      try {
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

  function renderCard(p) {
    const slotsEl = h("ul", { class: "slots", "aria-label": "Slots" }, ...renderSlots(p));
    const urlInput = h("input", { readonly: true, value: overlayUrl(p), "aria-label": `Overlay URL for ${p.name}` });
    const copyBtn = h("button", { type: "button", "data-action": "copy", onclick: () => copy(urlInput, copyBtn) }, "Copy overlay URL");
    const modeBtn = (mode, label) =>
      h("button", { type: "button", "data-action": `mode-${mode}`, "aria-pressed": String(p.mode === mode), onclick: () => setMode(p, mode) }, label);
    const el = h("li", { class: "card" + (p.enabled ? "" : " disabled") },
      h("div", { class: "card-head" },
        h("h2", {}, p.name),
        h("span", { class: "muted" }, p.slug),
        h("span", { class: "badge" + (p.enabled ? " on" : "") }, p.enabled ? "enabled" : "disabled"),
      ),
      h("p", { class: "meta" },
        `${p.server} · ${p.fontSize}px · ${p.maxEntries} entries` + (p.hasPassword ? " · password set" : "")),
      slotsEl,
      h("div", { class: "mode", role: "group", "aria-label": "Show" }, modeBtn("all", "Whole feed"), modeBtn("mine", "Only my slots")),
      h("div", { class: "url" }, urlInput, copyBtn),
      h("div", { class: "card-actions" },
        h("button", { type: "button", "data-action": "enabled", onclick: () => toggleEnabled(p) }, p.enabled ? "Disable" : "Enable"),
        h("button", { type: "button", "data-action": "edit", onclick: () => openEdit(p.slug) }, "Edit"),
        h("button", { type: "button", "data-action": "preview", onclick: () => openPreview(p) }, "Preview"),
        h("a", { href: p.overlayPath, target: "_blank", rel: "noopener" }, "Open overlay"),
        h("button", { type: "button", class: "danger", onclick: () => remove(p) }, "Delete"),
      ),
    );
    return { el, slotsEl };
  }

  /** Rebuilds a card only when its settings change; otherwise just its status chips (no focus loss). */
  function render(profiles) {
    $("empty").hidden = profiles.length > 0;
    const seen = new Set();
    const ordered = profiles.map((p) => {
      seen.add(p.slug);
      const { slotStatus, ...settings } = p;
      const key = JSON.stringify(settings);
      let card = cards.get(p.slug);
      if (!card || card.key !== key) {
        // Keep keyboard focus on the same control when a card is rebuilt.
        const focused = card && card.el.contains(document.activeElement) ? document.activeElement.dataset.action : null;
        const old = card;
        card = { ...renderCard(p), key };
        cards.set(p.slug, card);
        if (old) old.el.replaceWith(card.el);
        if (focused) card.el.querySelector(`[data-action="${focused}"]`)?.focus();
      } else {
        card.slotsEl.replaceChildren(...renderSlots(p));
      }
      return card.el;
    });
    for (const slug of [...cards.keys()]) if (!seen.has(slug)) cards.delete(slug);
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

  const slugify = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);

  function fill(p) {
    form.elements.name.value = p.name || "";
    form.elements.slug.value = p.slug || "";
    form.elements.server.value = p.server || "";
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
    $("edit-title").textContent = "New profile";
    form.elements.slug.readOnly = false;
    fill({});
    showError("");
    editDialog.showModal();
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
      slots: f.slots.value,
      password: f.password.value,
      mode: f.mode.value,
      fontSize: Number(f.fontSize.value),
      maxEntries: Number(f.maxEntries.value),
      enabled: f.enabled.checked,
    };
    try {
      if (editing) await api("PUT", `/api/profiles/${encodeURIComponent(editing)}`, body);
      else await api("POST", "/api/profiles", { ...body, slug: f.slug.value });
      editDialog.close();
      refresh();
    } catch (err) {
      showError(err.message); // validation messages from the API
    }
  });

  refresh();
  setInterval(() => {
    if (!document.hidden) refresh();
  }, POLL_MS);
})();
