// Martha: plain ES modules, no build step, no framework. Hash routes:
//   /  /r/:id  /r/:id/edit  /new  /import  /settings  /cookbook
// Real paths (not #hashes) so a shared /r/:id link gets a server-rendered preview card.

const app = document.getElementById("app");
let me = { user: null, googleEnabled: false };
const signedIn = () => !!me.user;
const isAdmin = () => me.user?.role === "admin";
let facetsCache = null;

// ---------- helpers ----------
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, opts = {}) {
  const init = { credentials: "same-origin", ...opts, headers: { ...(opts.headers || {}) } };
  if (opts.json !== undefined) {
    init.body = JSON.stringify(opts.json);
    init.headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, init);
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && me.user) me.user = null;
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

function toast(msg, isError = false) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.className = "show" + (isError ? " error" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ""), isError ? 6000 : 2500);
}

const fmtMin = (m) => {
  if (!m) return "";
  const h = Math.floor(m / 60), r = m % 60;
  return h ? `${h} hr${r ? ` ${r} min` : ""}` : `${r} min`;
};

const linesToList = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const isHeading = (l) => l.startsWith("## ");

function renderList(lines, ordered, cls) {
  // Lines starting with "## " become sub-headings; each run of items gets its own list.
  let html = "", items = [], step = 0;
  const flush = () => {
    if (!items.length) return;
    html += ordered
      ? `<ol class="${cls}" start="${step - items.length + 1}">${items.join("")}</ol>`
      : `<ul class="${cls}">${items.join("")}</ul>`;
    items = [];
  };
  for (const l of lines) {
    if (isHeading(l)) {
      flush();
      html += `<h4>${esc(l.slice(3))}</h4>`;
    } else {
      step++;
      items.push(`<li>${esc(l)}</li>`);
    }
  }
  flush();
  return html;
}

const sourceLink = (r) => {
  if (!r.source_url && !r.source_name) return "";
  const name = esc(r.source_name || new URL(r.source_url).hostname);
  return r.source_url
    ? `From <a href="${esc(r.source_url)}" target="_blank" rel="noopener noreferrer">${name}</a>`
    : `From ${name}`;
};

async function facets(refresh = false) {
  if (!facetsCache || refresh) facetsCache = await api("/api/facets");
  return facetsCache;
}

function setNav(name) {
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === name));
  document.querySelectorAll("[data-auth]").forEach((a) => (a.hidden = !signedIn()));
  document.getElementById("nav-settings").textContent = isAdmin() ? "Admin" : signedIn() ? "Account" : "Sign in";
}

function needLogin() {
  app.innerHTML = `<section class="narrow"><h1>Sign in</h1>${loginForm()}</section>`;
  bindLogin();
}

const SIGNIN_MESSAGES = {
  "not-invited": "That Google account hasn't been invited. Ask the person who runs this recipe box to add your email address.",
  expired: "That sign-in took too long or was interrupted. Please try again.",
  cancelled: "Sign-in was cancelled.",
  error: "Google sign-in didn't work. Please try again.",
  unavailable: "Google sign-in isn't set up yet.",
};

const loginForm = (message) => {
  const next = encodeURIComponent(location.pathname === "/settings" ? "/" : location.pathname + location.search);
  return `
  ${message ? `<p class="banner">${esc(message)}</p>` : ""}
  ${me.googleEnabled ? `<p><a class="button google" href="/auth/google?next=${next}">Sign in with Google</a></p>
    <p class="muted">Recipes are open to everyone. Family and friends who've been invited can sign in to add and edit them. <a href="/privacy">Privacy</a></p>` : ""}
  ${
    // The break-glass admin password is hidden from everyday sign-in: it shows only at
    // /settings?admin, or whenever Google sign-in isn't configured (so you can't be locked out).
    !me.googleEnabled || new URLSearchParams(location.search).has("admin")
      ? `<h2>Admin password</h2>
    <form id="login" class="stack">
      <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
      <button>Sign in</button>
    </form>`
      : ""
  }`;
};

function bindLogin() {
  document.getElementById("login")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/login", { method: "POST", json: { password: e.target.password.value } });
      me = await api("/api/me");
      toast("Signed in");
      route();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

// ---------- views ----------
async function viewList(params) {
  setNav("list");
  const q = params.get("q") || "", category = params.get("category") || "", tag = params.get("tag") || "";
  const by = params.get("by") || "";
  const fav = params.get("favorite") === "1";
  const [recipes, f] = await Promise.all([api(`/api/recipes?${params}`), facets(true)]);

  const chip = (key, val, label, active) => {
    const p = new URLSearchParams(params);
    active ? p.delete(key) : p.set(key, val);
    return `<a class="chip${active ? " on" : ""}" href="/?${p}">${esc(label)}</a>`;
  };

  app.innerHTML = `
    <section class="list-head">
      <form id="search" role="search">
        <input type="search" name="q" value="${esc(q)}" placeholder="Search titles, ingredients, notes…" aria-label="Search recipes">
      </form>
      <div class="chips">
        ${chip("favorite", "1", "★ Favorites", fav)}
        ${f.categories.map((c) => chip("category", c.name, c.name, c.name === category)).join("")}
      </div>
      ${f.contributors.length > 1 || by ? `<div class="chips people"><span class="muted">Added by</span>${f.contributors.map((p) => chip("by", p.id, p.name, p.id === by)).join("")}</div>` : ""}
      ${signedIn() && recipes.length ? `<p class="list-tools"><a class="button ghost small" href="/cookbook${params.toString() ? `?${params}` : ""}">Print ${params.toString() ? "these" : "all"} as a cookbook</a></p>` : ""}
      ${f.tags.length ? `<div class="chips tags">${f.tags.slice(0, 24).map((t) => chip("tag", t.name, "#" + t.name, t.name === tag)).join("")}</div>` : ""}
    </section>
    ${
      recipes.length
        ? `<section class="grid">${recipes.map(card).join("")}</section>`
        : `<p class="empty">${q || category || tag || fav || by ? "No recipes match." : `No recipes yet. ${signedIn() ? `<a href="/new">Add one</a> or <a href="/import">import one from the web</a>.` : ""}`}</p>`
    }`;
  document.getElementById("search").addEventListener("submit", (e) => {
    e.preventDefault();
    const p = new URLSearchParams(params);
    const v = e.target.q.value.trim();
    v ? p.set("q", v) : p.delete("q");
    go(`/?${p}`);
  });
}

const card = (r) => `
  <a class="card" href="/r/${r.id}">
    <div class="thumb">${r.image_url ? `<img src="${esc(r.image_url)}" alt="" loading="lazy">` : `<span>${esc(r.title[0])}</span>`}</div>
    <div class="card-body">
      <h3>${r.favorite ? '<span class="star" title="Favorite">★</span> ' : ""}${esc(r.title)}</h3>
      <p class="muted">${[r.category, fmtMin(r.total_minutes), r.source_name].filter(Boolean).map(esc).join(" · ")}</p>
      ${r.created_by_name ? `<p class="muted by">Added by ${esc(r.created_by_name)}</p>` : ""}
    </div>
  </a>`;

function recipeArticle(r, { interactive = true } = {}) {
  const meta = [
    r.servings && `<span><b>Serves</b> ${esc(r.servings)}</span>`,
    r.prep_minutes && `<span><b>Prep</b> ${fmtMin(r.prep_minutes)}</span>`,
    r.cook_minutes && `<span><b>Cook</b> ${fmtMin(r.cook_minutes)}</span>`,
    r.total_minutes && `<span><b>Total</b> ${fmtMin(r.total_minutes)}</span>`,
  ].filter(Boolean);
  return `
    <article class="recipe">
      ${r.image_url ? `<img class="hero" src="${esc(r.image_url)}" alt="">` : ""}
      <h1>${esc(r.title)}</h1>
      <p class="muted">${[r.category, r.cuisine].filter(Boolean).map(esc).join(" · ")}${r.tags.length ? ` · ${r.tags.map((t) => (interactive ? `<a href="/?tag=${encodeURIComponent(t)}">#${esc(t)}</a>` : `#${esc(t)}`)).join(" ")}` : ""}</p>
      ${r.description ? `<p class="desc">${esc(r.description)}</p>` : ""}
      ${meta.length ? `<p class="meta">${meta.join("")}</p>` : ""}
      <div class="cols">
        <section><h2>Ingredients</h2>${renderList(r.ingredients, false, "ingredients")}</section>
        <section><h2>Instructions</h2>${renderList(r.instructions, true, "steps")}</section>
      </div>
      ${r.notes ? `<section class="notes"><h2>Notes</h2><p>${esc(r.notes).replace(/\n/g, "<br>")}</p></section>` : ""}
      <p class="muted source">${[
        sourceLink(r),
        r.created_by_name &&
          `Added by ${interactive ? `<a href="/?by=${encodeURIComponent(r.created_by)}">${esc(r.created_by_name)}</a>` : esc(r.created_by_name)}`,
        interactive && r.updated_by_name && r.updated_by !== r.created_by && `Last edited by ${esc(r.updated_by_name)}`,
      ].filter(Boolean).join(" · ")}</p>
    </article>`;
}

let wakeLock = null;

async function viewRecipe(id) {
  setNav("");
  const r = await api(`/api/recipes/${id}`);
  document.title = `${r.title} · Martha`;
  app.innerHTML = `
    ${r.deleted_at ? `<p class="banner">This recipe is in the trash. ${isAdmin() ? `<button id="restore">Restore it</button>` : ""}</p>` : ""}
    <div class="actions no-print">
      <button id="wake" class="ghost" title="Keep the screen on while you cook">☀ Keep screen on</button>
      <button id="share">Share</button>
      <button id="print" class="ghost">Print</button>
      ${signedIn() ? `
        <button id="fav" class="ghost">${r.favorite ? "★ Favorite" : "☆ Favorite"}</button>
        <a class="button ghost" href="/r/${r.id}/edit">Edit</a>
        <button id="history" class="ghost">History</button>
        ${r.deleted_at ? "" : `<button id="del" class="ghost danger">Delete</button>`}` : ""}
    </div>
    ${recipeArticle(r)}
    <section id="revisions" class="no-print"></section>`;

  // Tap to cross off ingredients / mark the current step while cooking.
  app.querySelectorAll(".ingredients li").forEach((li) => li.addEventListener("click", () => li.classList.toggle("done")));
  app.querySelectorAll(".steps li").forEach((li) =>
    li.addEventListener("click", () => {
      app.querySelectorAll(".steps li.current").forEach((x) => x !== li && x.classList.remove("current"));
      li.classList.toggle("current");
    }),
  );
  document.getElementById("print").onclick = () => window.print();
  document.getElementById("share").onclick = async () => {
    const url = `${location.origin}/r/${r.id}`;
    // Phones get the native share sheet (Messages, WhatsApp, email…); desktops copy the link.
    if (navigator.share && matchMedia("(pointer: coarse)").matches) {
      try {
        return await navigator.share({ title: r.title, text: r.description || r.title, url });
      } catch (e) {
        if (e.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast("Link copied. Anyone with it can view this recipe.");
    } catch {
      prompt("Copy this link:", url);
    }
  };
  const wake = document.getElementById("wake");
  if (!("wakeLock" in navigator)) wake.hidden = true;
  wake.onclick = async () => {
    try {
      if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      } else {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => {
          wakeLock = null;
          wake.classList.remove("on");
        });
      }
      wake.classList.toggle("on", !!wakeLock);
    } catch (e) {
      toast(e.message, true);
    }
  };
  if (!signedIn()) return;

  // Never send created_by from here: only the edit form's "Added by" control changes credit.
  const save = (patch) => {
    const { created_by, ...rest } = { ...r, ...patch };
    return api(`/api/recipes/${r.id}`, { method: "PUT", json: rest });
  };
  document.getElementById("fav").onclick = async () => {
    await save({ favorite: !r.favorite });
    route();
  };
  document.getElementById("del")?.addEventListener("click", async () => {
    if (!confirm(`Move "${r.title}" to the trash? ${isAdmin() ? "You can restore it from Admin → Trash." : "An admin can restore it if you change your mind."}`)) return;
    await api(`/api/recipes/${r.id}`, { method: "DELETE" });
    toast("Moved to trash");
    go("/");
  });
  document.getElementById("restore")?.addEventListener("click", async () => {
    await api(`/api/recipes/${r.id}/restore`, { method: "POST" });
    toast("Restored");
    route();
  });
  document.getElementById("history").onclick = async () => {
    const revs = await api(`/api/recipes/${r.id}/revisions`);
    const box = document.getElementById("revisions");
    box.innerHTML = `<h2>History</h2><p class="muted">Every saved version is kept. Restoring one saves it as the newest version.</p>
      <ul class="history">${revs
        .map(
          (v, i) => `<li><span>${new Date(v.created_at).toLocaleString()} · ${esc(v.action)}${v.user_name ? ` by ${esc(v.user_name)}` : ""} · “${esc(v.snapshot.title)}”</span>
          ${i === 0 ? '<span class="muted">current</span>' : `<button class="ghost" data-rev="${i}">Restore this version</button>`}</li>`,
        )
        .join("")}</ul>`;
    box.querySelectorAll("[data-rev]").forEach((b) =>
      b.addEventListener("click", async () => {
        const snap = revs[Number(b.dataset.rev)].snapshot;
        const { created_by, updated_by, ...fields } = snap;
        await save({ ...fields, favorite: snap.favorite });
        toast("Version restored");
        route();
      }),
    );
    box.scrollIntoView({ behavior: "smooth" });
  };
}

function importNotice({ partial, guessed }) {
  if (guessed) return "This site doesn't label its recipe, so Martha sorted the lines into ingredients, steps and notes. Give them a quick check before saving.";
  if (partial) return "Only part of the recipe was found. Please fill in the rest.";
  return null;
}

async function viewEdit(id, prefill, notice) {
  setNav(id ? "" : prefill ? "import" : "new");
  if (!signedIn()) return needLogin();
  const r = id ? await api(`/api/recipes/${id}`) : { tags: [], ingredients: [], instructions: [], ...(prefill || {}) };
  const [f, people] = await Promise.all([facets(), id && isAdmin() ? api("/api/users") : null]);
  const v = (k) => esc(r[k] ?? "");
  app.innerHTML = `
    <section class="narrow">
      <h1>${id ? "Edit recipe" : prefill ? "Review import" : "New recipe"}</h1>
      ${notice ? `<p class="banner">${esc(notice)}</p>` : prefill ? `<p class="muted">Check everything below, add any notes of your own, then save.</p>` : ""}
      <form id="edit" class="stack">
        <label>Title <input name="title" required value="${v("title")}" placeholder="Mom's apple pie"></label>
        <label>Short description <textarea name="description" rows="2">${v("description")}</textarea></label>
        <div class="row">
          <label>Category <input name="category" list="cats" value="${v("category")}" placeholder="Dessert"></label>
          <label>Cuisine <input name="cuisine" value="${v("cuisine")}" placeholder="Italian"></label>
        </div>
        <datalist id="cats">${f.categories.map((c) => `<option value="${esc(c.name)}">`).join("")}</datalist>
        <label>Tags <input name="tags" value="${esc(r.tags.join(", "))}" placeholder="holiday, mom, make-ahead"></label>
        <div class="row">
          <label>Servings <input name="servings" value="${v("servings")}" placeholder="8"></label>
          <label>Prep (min) <input name="prep_minutes" type="number" min="0" value="${v("prep_minutes")}"></label>
          <label>Cook (min) <input name="cook_minutes" type="number" min="0" value="${v("cook_minutes")}"></label>
          <label>Total (min) <input name="total_minutes" type="number" min="0" value="${v("total_minutes")}"></label>
        </div>
        <label>Ingredients <small>one per line · start a line with <code>## </code> for a section like “## Crust”</small>
          <textarea name="ingredients" rows="10">${esc(r.ingredients.join("\n"))}</textarea></label>
        <label>Instructions <small>one step per line · <code>## </code> for sections</small>
          <textarea name="instructions" rows="12">${esc(r.instructions.join("\n"))}</textarea></label>
        <label>Notes <small>tips, substitutions, memories</small>
          <textarea name="notes" rows="4">${v("notes")}</textarea></label>
        <fieldset class="photo">
          <legend>Photo</legend>
          <img id="preview" src="${v("image_url")}" alt="" ${r.image_url ? "" : "hidden"}>
          <div class="row">
            <label>Image URL <input name="image_url" value="${v("image_url")}"></label>
            <label class="file">Upload a photo or scan of the recipe card <input type="file" id="upload" accept="image/*"></label>
          </div>
        </fieldset>
        <div class="row">
          <label>Source <input name="source_name" value="${v("source_name")}" placeholder="Mom"></label>
          <label>Source URL <input name="source_url" type="url" value="${v("source_url")}"></label>
        </div>
        ${people ? `<label>Added by <small>shown on the recipe and used by the "Added by" filter</small>
          <select name="created_by"><option value="">(nobody)</option>${people
            .map((p) => `<option value="${esc(p.id)}" ${p.id === r.created_by ? "selected" : ""}>${esc(p.name)}${p.disabled_at ? " (disabled)" : ""}</option>`)
            .join("")}</select></label>` : ""}
        <label class="check"><input type="checkbox" name="favorite" ${r.favorite ? "checked" : ""}> Favorite</label>
        <div class="row end">
          <a class="button ghost" href="${id ? `#/r/${id}` : "#/"}">Cancel</a>
          <button>Save recipe</button>
        </div>
      </form>
    </section>`;

  const form = document.getElementById("edit");
  const preview = document.getElementById("preview");
  form.image_url.addEventListener("input", () => {
    preview.src = form.image_url.value;
    preview.hidden = !form.image_url.value;
  });
  document.getElementById("upload").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const body = new FormData();
    body.append("file", file);
    try {
      toast("Uploading…");
      const { url } = await api("/api/images", { method: "POST", body });
      form.image_url.value = url;
      form.image_url.dispatchEvent(new Event("input"));
      toast("Photo uploaded");
    } catch (err) {
      toast(err.message, true);
    }
  });

  let dirty = false;
  form.addEventListener("input", () => (dirty = true));
  const guard = (e) => {
    if (dirty) e.preventDefault();
  };
  window.addEventListener("beforeunload", guard);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body = {
      ...Object.fromEntries(fd),
      tags: String(fd.get("tags")).split(",").map((t) => t.trim()).filter(Boolean),
      ingredients: linesToList(String(fd.get("ingredients"))),
      instructions: linesToList(String(fd.get("instructions"))),
      favorite: fd.get("favorite") === "on",
    };
    const btn = form.querySelector("button:not(.ghost)");
    btn.disabled = true;
    try {
      const saved = await api(id ? `/api/recipes/${id}` : "/api/recipes", { method: id ? "PUT" : "POST", json: body });
      dirty = false;
      window.removeEventListener("beforeunload", guard);
      toast("Saved");
      go(`/r/${saved.id}`);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  });
}

function bookmarklet() {
  const origin = location.origin;
  const code = `(()=>{const h=[...document.querySelectorAll('script[type="application/ld+json"],meta[property^="og:"],title')].map(e=>e.outerHTML).join('');const f=document.createElement('form');f.method='POST';f.action='${origin}/bookmarklet';f.target='_blank';[['html',h],['url',location.href]].forEach(([k,v])=>{const i=document.createElement('input');i.type='hidden';i.name=k;i.value=v;f.appendChild(i)});document.body.appendChild(f);f.submit();f.remove()})()`;
  return "javascript:" + encodeURIComponent(code);
}

async function viewImport(params) {
  setNav("import");
  if (!signedIn()) return needLogin();

  if (params.get("pending")) {
    const raw = localStorage.getItem("martha-pending-import");
    localStorage.removeItem("martha-pending-import");
    const data = raw ? JSON.parse(raw) : null;
    if (data?.recipe) {
      return viewEdit(null, data.recipe, importNotice(data));
    }
    toast(data?.error || "Nothing to import", true);
  }

  app.innerHTML = `
    <section class="narrow">
      <h1>Import from the web</h1>
      <p class="muted">Paste a recipe page link. Martha keeps the recipe and leaves out the ads, life story and pop-ups.</p>
      <form id="by-url" class="row">
        <input type="url" name="url" required placeholder="https://…" aria-label="Recipe URL">
        <button>Fetch recipe</button>
      </form>

      <h2>Site blocking the import?</h2>
      <p>Some big sites (Allrecipes, Serious Eats, etc.) block servers. Drag this button to your bookmarks bar,
         then click it while you're looking at a recipe:</p>
      <p><a class="button bookmarklet" href="${bookmarklet()}" onclick="event.preventDefault(); alert('Drag me to your bookmarks bar.')">+ Save to Martha</a></p>
      <p class="muted">On a phone: bookmark any page, then edit the bookmark and paste this as its address.
        <button id="copy-bm" class="ghost small">Copy bookmarklet code</button></p>

      <details>
        <summary>Or paste the page source</summary>
        <form id="by-html" class="stack">
          <p class="muted">In your browser use View Source, select all and copy, then paste here.</p>
          <input type="url" name="url" placeholder="Page URL (optional)">
          <textarea name="html" rows="6" required></textarea>
          <button>Extract recipe</button>
        </form>
      </details>
    </section>`;

  const run = async (form, json) => {
    const btn = form.querySelector("button");
    btn.disabled = true;
    btn.textContent = "Working…";
    try {
      const result = await api("/api/scrape", { method: "POST", json });
      viewEdit(null, result.recipe, importNotice(result));
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = "Try again";
    }
  };
  document.getElementById("by-url").addEventListener("submit", (e) => {
    e.preventDefault();
    run(e.target, { url: e.target.url.value });
  });
  document.getElementById("by-html").addEventListener("submit", (e) => {
    e.preventDefault();
    run(e.target, { url: e.target.url.value || undefined, html: e.target.html.value });
  });
  document.getElementById("copy-bm").onclick = async () => {
    await navigator.clipboard.writeText(decodeURIComponent(bookmarklet()));
    toast("Copied");
  };
  if (params.get("url")) {
    const f = document.getElementById("by-url");
    f.url.value = params.get("url");
    run(f, { url: f.url.value });
  }
}

async function viewSettings(params) {
  setNav("settings");
  if (!signedIn()) {
    app.innerHTML = `<section class="narrow"><h1>Sign in</h1>${loginForm(SIGNIN_MESSAGES[params.get("signin")])}</section>`;
    history.replaceState(null, "", "/settings");
    return bindLogin();
  }
  if (!isAdmin()) {
    const u = me.user;
    app.innerHTML = `
      <section class="narrow">
        <h1>Your account</h1>
        <p class="person">${u.picture ? `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer">` : ""}
          <span><b>${esc(u.name)}</b><br><span class="muted">${esc(u.email)} · editor</span></span></p>
        <p>You can add, import and edit any recipe. Recipes you add say “Added by ${esc(u.name)}”.
           If you move one to the trash by mistake, ask an admin to restore it.</p>
        <p><a href="/?by=${encodeURIComponent(u.id)}">See the recipes you've added</a></p>
        <h2>Cookbook</h2>
        <p>Print every recipe as a cookbook, or save it as a PDF. To print just some of them, filter the recipe list
          (by category, tag, favorites or who added them) and use <b>Print as cookbook</b> there.</p>
        <p><a class="button ghost" href="/cookbook">Printable cookbook / PDF</a></p>
        <button id="logout" class="ghost">Sign out</button>
      </section>`;
    return bindLogout();
  }
  const [trash, backups, people] = await Promise.all([
    api("/api/trash"),
    api("/api/backups").catch(() => []),
    api("/api/users"),
  ]);
  const u = me.user;
  app.innerHTML = `
    <section class="narrow">
      <h1>Admin</h1>
      <p class="muted">Signed in as ${esc(u.name)}${u.viaPassword ? " (admin password)" : ` · ${esc(u.email)}`}</p>

      <h2>People</h2>
      <p class="muted">Only people listed here can sign in (with Google, using this email address). Anyone can view recipes without signing in.
        Editors can add, import and edit any recipe and move recipes to the trash. Admins can also manage people, the trash and backups.</p>
      <ul class="history people-list">${people
        .map(
          (p) => `<li class="${p.disabled_at ? "disabled" : ""}">
            <span>${p.picture ? `<img src="${esc(p.picture)}" alt="" referrerpolicy="no-referrer">` : ""}<b>${esc(p.name)}</b>
              <span class="muted">${esc(p.email)} · ${p.role}${p.disabled_at ? " · disabled" : p.last_login_at ? ` · last signed in ${new Date(p.last_login_at).toLocaleDateString()}` : " · hasn't signed in yet"}</span></span>
            ${p.id === u.id ? `<span class="muted">you</span>` : `<span class="row">
              <button class="ghost small" data-role="${p.id}" data-to="${p.role === "admin" ? "editor" : "admin"}">Make ${p.role === "admin" ? "editor" : "admin"}</button>
              <button class="ghost small ${p.disabled_at ? "" : "danger"}" data-disable="${p.id}" data-to="${p.disabled_at ? "" : "1"}">${p.disabled_at ? "Re-enable" : "Disable"}</button>
            </span>`}
          </li>`,
        )
        .join("") || `<li class="muted">Nobody yet. Add yourself first so your recipes are credited to you.</li>`}</ul>
      <form id="add-person" class="row wrap">
        <label>Name <input name="name" required placeholder="Aunt Sue"></label>
        <label>Google email <input name="email" type="email" required placeholder="sue@gmail.com"></label>
        <label>Role <select name="role"><option value="editor">Editor</option><option value="admin">Admin</option></select></label>
        <button>Add person</button>
      </form>
      <p class="muted">After adding someone, send them the link to this site and tell them to use “Sign in with Google”.</p>

      <h2>Keep your recipes safe</h2>
      <p>Your recipes are protected in several ways at once, so losing one copy doesn't lose them:</p>
      <ol class="safety">
        <li><b>Every edit is kept.</b> Each recipe has a History, and deleting only moves it to the trash.</li>
        <li><b>Nightly backups.</b> A full copy is saved each night to separate storage (Cloudflare R2).</li>
        <li><b>Your own copy.</b> Download everything below and keep it somewhere else, like a USB stick, email or Google Drive.</li>
        <li><b>On paper.</b> Print the whole cookbook or save it as a PDF.</li>
      </ol>

      <h2>Download</h2>
      <div class="row wrap">
        <a class="button" href="/api/export">Download all recipes (JSON)</a>
        <a class="button ghost" href="/cookbook">Printable cookbook / PDF</a>
      </div>
      <p class="muted">The JSON file includes every recipe, the trash and all history. You can restore from it below.</p>

      <h2>Restore from a file</h2>
      <p class="muted">Adds recipes that are missing and updates ones where the file is newer. It never deletes anything.</p>
      <input type="file" id="restore-file" accept="application/json,.json">

      <h2>Nightly backups</h2>
      <div class="row wrap"><button id="backup-now" class="ghost">Back up now</button></div>
      ${
        backups.length
          ? `<ul class="history">${backups
              .slice(0, 14)
              .map((b) => `<li><a href="/api/${esc(b.key)}">${esc(b.key.replace("backups/", ""))}</a><span class="muted">${(b.size / 1024).toFixed(0)} KB</span></li>`)
              .join("")}</ul>`
          : `<p class="muted">No backups yet. The first one runs tonight, or click Back up now.</p>`
      }

      <h2>Trash</h2>
      ${
        trash.length
          ? `<ul class="history">${trash.map((r) => `<li><a href="/r/${r.id}">${esc(r.title)}</a><button class="ghost" data-restore="${r.id}">Restore</button></li>`).join("")}</ul>`
          : `<p class="muted">Trash is empty.</p>`
      }

      <h2>Sign out</h2>
      <button id="logout" class="ghost">Sign out</button>
    </section>`;

  document.getElementById("restore-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const res = await api("/api/import", { method: "POST", json: JSON.parse(await file.text()) });
      toast(`Restored: ${res.created} added, ${res.updated} updated, ${res.skipped} unchanged${res.usersAdded ? `, ${res.usersAdded} people` : ""}`);
      viewSettings(params);
    } catch (err) {
      toast(err.message, true);
    }
  });
  document.getElementById("backup-now").onclick = async () => {
    try {
      const r = await api("/api/backups", { method: "POST" });
      toast(`Backed up ${r.recipes} recipes`);
      viewSettings(params);
    } catch (err) {
      toast(err.message, true);
    }
  };
  app.querySelectorAll("[data-restore]").forEach((b) =>
    b.addEventListener("click", async () => {
      await api(`/api/recipes/${b.dataset.restore}/restore`, { method: "POST" });
      toast("Restored");
      viewSettings(params);
    }),
  );
  bindLogout();
  document.getElementById("add-person").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const p = await api("/api/users", { method: "POST", json: Object.fromEntries(new FormData(e.target)) });
      toast(`Added ${p.name}`);
      viewSettings(params);
    } catch (err) {
      toast(err.message, true);
    }
  });
  const patchPerson = async (id, patch, msg) => {
    try {
      await api(`/api/users/${id}`, { method: "PATCH", json: patch });
      toast(msg);
      viewSettings(params);
    } catch (err) {
      toast(err.message, true);
    }
  };
  app.querySelectorAll("[data-role]").forEach((b) =>
    b.addEventListener("click", () => patchPerson(b.dataset.role, { role: b.dataset.to }, `Now ${b.dataset.to === "admin" ? "an admin" : "an editor"}`)),
  );
  app.querySelectorAll("[data-disable]").forEach((b) =>
    b.addEventListener("click", () => {
      const disable = !!b.dataset.to;
      if (disable && !confirm("Disable this person? They'll be signed out right away. Their recipes stay.")) return;
      patchPerson(b.dataset.disable, { disabled: disable }, disable ? "Disabled" : "Re-enabled");
    }),
  );
}

function bindLogout() {
  document.getElementById("logout").onclick = async () => {
    await api("/api/logout", { method: "POST" });
    me = await api("/api/me");
    go("/");
  };
}

async function viewCookbook(params) {
  setNav(isAdmin() ? "settings" : "");
  const filter = new URLSearchParams();
  for (const k of ["q", "category", "tag", "by", "favorite"]) if (params.get(k)) filter.set(k, params.get(k));
  const [list, f] = await Promise.all([api(`/api/recipes?${filter}`), facets()]);
  if (!list.length) {
    app.innerHTML = `<section class="narrow"><h1>Nothing to print</h1><p>No recipes match. <a href="/">Back to recipes</a></p></section>`;
    return;
  }
  app.innerHTML = `<p class="muted no-print">Loading ${list.length} recipes…</p>`;
  const full = [];
  for (let i = 0; i < list.length; i += 8) {
    full.push(...(await Promise.all(list.slice(i, i + 8).map((r) => api(`/api/recipes/${r.id}`)))));
  }
  full.sort((a, b) => (a.category || "~").localeCompare(b.category || "~") || a.title.localeCompare(b.title));

  // Cover title describes what's in this cookbook.
  const by = f.contributors.find((p) => p.id === filter.get("by"))?.name;
  const subtitle = [
    filter.get("favorite") && "Favorites",
    filter.get("category"),
    filter.get("tag") && `#${filter.get("tag")}`,
    by && `Added by ${by}`,
    filter.get("q") && `“${filter.get("q")}”`,
  ].filter(Boolean).join(" · ");
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

  app.innerHTML = `
    <div class="actions no-print">
      <a class="button ghost" href="/${filter.toString() ? `?${filter}` : ""}">Back</a>
      <button onclick="window.print()">Print / Save as PDF</button>
    </div>
    <p class="muted no-print">In the print dialog, choose <b>Save as PDF</b> as the destination to keep a copy. Each recipe starts on a new page.</p>
    <section class="cookbook">
      <div class="cover">
        <h1>Our Family Recipes</h1>
        ${subtitle ? `<h2>${esc(subtitle)}</h2>` : ""}
        <p>${full.length} recipe${full.length === 1 ? "" : "s"} · ${date}</p>
      </div>
      <div class="toc"><h2>Contents</h2><ol>${full.map((r) => `<li>${esc(r.title)}${r.category ? ` <span class="muted">· ${esc(r.category)}</span>` : ""}</li>`).join("")}</ol></div>
      ${full.map((r) => recipeArticle(r, { interactive: false })).join("")}
    </section>`;
  document.title = `Our Family Recipes${subtitle ? ` · ${subtitle}` : ""}`;
}

// ---------- router ----------
function go(url, replace = false) {
  history[replace ? "replaceState" : "pushState"](null, "", url);
  route();
}

// Same-origin links are handled in the page; images, downloads and the API are left alone.
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href]");
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (a.target || a.hasAttribute("download") || a.href.startsWith("javascript:")) return;
  const url = new URL(a.href);
  if (url.origin !== location.origin || /^\/(api|images|bookmarklet|auth|privacy)\b/.test(url.pathname)) return;
  e.preventDefault();
  go(url.pathname + url.search);
});

async function route() {
  // Old-style #/r/... links keep working.
  if (location.hash.startsWith("#/")) return go(location.hash.slice(1), true);
  const path = location.pathname;
  const params = new URLSearchParams(location.search);
  const parts = path.split("/").filter(Boolean);
  document.title = "Martha · Recipes";
  if (wakeLock) wakeLock.release();
  try {
    if (parts[0] === "r" && parts[2] === "edit") await viewEdit(parts[1]);
    else if (parts[0] === "r" && parts[1]) await viewRecipe(parts[1]);
    else if (parts[0] === "new") await viewEdit(null);
    else if (parts[0] === "import") await viewImport(params);
    else if (parts[0] === "settings") await viewSettings(params);
    else if (parts[0] === "cookbook") await viewCookbook(params);
    else await viewList(params);
  } catch (err) {
    app.innerHTML = `<section class="narrow"><h1>Something went wrong</h1><p>${esc(err.message)}</p><p><a href="/">Back to recipes</a></p></section>`;
  }
  window.scrollTo(0, 0);
}

window.addEventListener("popstate", route);

// Installed-app support: offline copies of recipes you've viewed (see /sw.js).
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("service worker", e));
}
window.addEventListener("offline", () => toast("You're offline. Recipes you've opened before still work."));
window.addEventListener("online", () => toast("Back online"));
api("/api/me")
  .then((m) => (me = m))
  .catch(() => {})
  .finally(route);
