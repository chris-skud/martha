import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createClient, type Client } from "@libsql/client/web";
import * as db from "./db.ts";
import { extractRecipe, scrapeUrl } from "./scrape.ts";
import { ADMIN_ID, COOKIE, makeSession, randomToken, readSession, safeEqual, sha256b64url, sign, unsign } from "./auth.ts";
import { authorizeUrl, exchangeCode } from "./google.ts";
import type { Role } from "./types.ts";

type Env = {
  TURSO_DATABASE_URL: string;
  TURSO_AUTH_TOKEN?: string;
  /** Break-glass admin login, and the key that signs every session cookie. */
  ADMIN_PASSWORD: string;
  /** Google OAuth client for "Sign in with Google" (Google Cloud Console → Credentials). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** The static frontend in public/. */
  ASSETS: Fetcher;
  /** Photos (images/...) and nightly backups (backups/...). */
  BUCKET: R2Bucket;
  /** Sign-in rate limits: per IP address, and across everyone. */
  LOGIN_LIMIT_IP?: RateLimit;
  LOGIN_LIMIT_ALL?: RateLimit;
};

/** Who is making the request. viaPassword = the ADMIN_PASSWORD login (no user row). */
type Me = { id: string; name: string; email: string | null; role: Role; picture: string | null; viaPassword: boolean };
type Vars = { db: Client; me: Me | null };
type C = Context<{ Bindings: Env; Variables: Vars }>;
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

function getDb(env: Env): Client {
  return createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

app.onError((err, c) => {
  const status = err instanceof HttpError ? err.status : 500;
  if (status === 500) console.error(err);
  return c.json({ error: err.message || "Server error" }, status as 400);
});

// --- who is signed in --------------------------------------------------------------
// Anyone can read. Editors (invited users) can add, edit and trash recipes.
// Admins also manage people, the trash, exports and backups.

const SESSION_COOKIE_OPTS = { httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;

app.use("*", async (c, next) => {
  if (!c.env.TURSO_DATABASE_URL) throw new HttpError(500, "TURSO_DATABASE_URL is not configured");
  const client = getDb(c.env);
  c.set("db", client);
  let me: Me | null = null;
  const session = await readSession(c.env.ADMIN_PASSWORD, getCookie(c, COOKIE));
  const who = session?.who;
  if (who === ADMIN_ID) {
    me = { id: ADMIN_ID, name: "Admin", email: null, role: "admin", picture: null, viaPassword: true };
  } else if (who) {
    await db.ensureSchema(client);
    const u = await db.getUser(client, who);
    if (u && !u.disabled_at) me = { id: u.id, name: u.name, email: u.email, role: u.role, picture: u.picture, viaPassword: false };
  }
  c.set("me", me);
  // Sliding session: an active, still-valid person gets a fresh 90 days (at most once a day).
  if (me && session?.renew && c.req.path !== "/api/logout") {
    const s = await makeSession(c.env.ADMIN_PASSWORD, session.who);
    setCookie(c, COOKIE, s.value, { ...SESSION_COOKIE_OPTS, maxAge: s.maxAge });
  }

  const isRead = c.req.method === "GET" || c.req.method === "HEAD";
  const open = ["/api/login", "/api/logout", "/bookmarklet"].includes(c.req.path);
  if (!open && !isRead && !me) return c.json({ error: "Please sign in" }, 401);
  await next();
});

function requireEditor(c: C): Me {
  const me = c.get("me");
  if (!me) throw new HttpError(401, "Please sign in");
  return me;
}
function requireAdmin(c: C): Me {
  const me = requireEditor(c);
  if (me.role !== "admin") throw new HttpError(403, "Only an admin can do that");
  return me;
}
/** The users.id to credit for a change (null for the password login, which has no user row). */
const actorId = (c: C) => {
  const me = c.get("me");
  return me && !me.viaPassword ? me.id : null;
};

app.use("/api/*", async (c, next) => {
  await db.ensureSchema(c.get("db"));
  await next();
});

app.get("/api/me", (c) =>
  c.json({ user: c.get("me"), googleEnabled: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET) }),
);

// Break-glass admin login. Rate limited per IP and overall, so the password can't be
// brute-forced; if the overall limit trips, Google sign-in still works.
app.post("/api/login", async (c) => {
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const [perIp, overall] = await Promise.all([
    c.env.LOGIN_LIMIT_IP?.limit({ key: ip }),
    c.env.LOGIN_LIMIT_ALL?.limit({ key: "all" }),
  ]);
  if (perIp?.success === false || overall?.success === false) {
    throw new HttpError(429, "Too many sign-in attempts. Wait a minute and try again.");
  }
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: "" }));
  if (!c.env.ADMIN_PASSWORD) throw new HttpError(500, "ADMIN_PASSWORD is not configured");
  if (!(await safeEqual(String(password ?? ""), c.env.ADMIN_PASSWORD))) {
    await new Promise((r) => setTimeout(r, 750));
    throw new HttpError(401, "Wrong password");
  }
  const s = await makeSession(c.env.ADMIN_PASSWORD, ADMIN_ID);
  setCookie(c, COOKIE, s.value, { ...SESSION_COOKIE_OPTS, maxAge: s.maxAge });
  return c.json({ ok: true });
});

app.post("/api/logout", (c) => {
  deleteCookie(c, COOKIE, { path: "/", secure: true });
  return c.json({ ok: true });
});

// --- Sign in with Google ---------------------------------------------------------------

const OAUTH_COOKIE = "martha_oauth";
const redirectUri = (c: C) => `${new URL(c.req.url).origin}/auth/google/callback`;
/** Only same-site paths, never "//evil.example". */
const safeNext = (v: unknown) => (typeof v === "string" && /^\/(?!\/)/.test(v) ? v : "/");

app.get("/auth/google", async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) return c.redirect("/settings?signin=unavailable");
  const state = randomToken(), nonce = randomToken(), verifier = randomToken(48);
  const next = safeNext(c.req.query("next"));
  const payload = btoa(JSON.stringify({ state, nonce, verifier, next }));
  setCookie(c, OAUTH_COOKIE, await sign(c.env.ADMIN_PASSWORD, payload), {
    ...SESSION_COOKIE_OPTS, path: "/auth/google", maxAge: 600,
  });
  return c.redirect(
    authorizeUrl({ clientId: c.env.GOOGLE_CLIENT_ID, redirectUri: redirectUri(c), state, nonce, challenge: await sha256b64url(verifier) }),
  );
});

app.get("/auth/google/callback", async (c) => {
  const fail = (reason: string) => c.redirect(`/settings?signin=${reason}`);
  const raw = await unsign(c.env.ADMIN_PASSWORD, getCookie(c, OAUTH_COOKIE));
  deleteCookie(c, OAUTH_COOKIE, { path: "/auth/google", secure: true });
  if (!raw) return fail("expired");
  const saved = JSON.parse(atob(raw)) as { state: string; nonce: string; verifier: string; next: string };
  const code = c.req.query("code");
  if (c.req.query("error")) return fail("cancelled");
  if (!code || !(await safeEqual(String(c.req.query("state")), saved.state))) return fail("expired");

  let profile;
  try {
    profile = await exchangeCode({
      code, clientId: c.env.GOOGLE_CLIENT_ID!, clientSecret: c.env.GOOGLE_CLIENT_SECRET!,
      redirectUri: redirectUri(c), verifier: saved.verifier, nonce: saved.nonce,
    });
  } catch (e) {
    console.error("google sign-in", e);
    return fail("error");
  }
  const client = c.get("db");
  await db.ensureSchema(client);
  const user = await db.userForGoogle(client, profile);
  if (!user) return fail("not-invited");
  const s = await makeSession(c.env.ADMIN_PASSWORD, user.id);
  setCookie(c, COOKIE, s.value, { ...SESSION_COOKIE_OPTS, maxAge: s.maxAge });
  return c.redirect(safeNext(saved.next));
});

// --- people (admin) ------------------------------------------------------------------------

app.get("/api/users", async (c) => {
  requireAdmin(c);
  return c.json(await db.listUsers(c.get("db")));
});

app.post("/api/users", async (c) => {
  requireAdmin(c);
  try {
    const input = db.normalizeUserInput(await c.req.json());
    return c.json(await db.createUser(c.get("db"), input as Required<typeof input>), 201);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});

app.patch("/api/users/:id", async (c) => {
  const me = requireAdmin(c);
  const id = c.req.param("id");
  const body = await c.req.json<any>();
  let patch: Parameters<typeof db.updateUser>[2];
  try {
    patch = { ...db.normalizeUserInput(body, true) };
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  if (body.disabled !== undefined) patch.disabled = !!body.disabled;
  if (id === me.id && (patch.disabled || patch.role === "editor")) {
    throw new HttpError(400, "You can't disable or demote yourself");
  }
  try {
    const u = await db.updateUser(c.get("db"), id, patch);
    if (!u) throw new HttpError(404, "No such person");
    return c.json(u);
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, e.message);
  }
});

// --- recipes ------------------------------------------------------------------

app.get("/api/recipes", async (c) => {
  const q = c.req.query();
  return c.json(
    await db.listRecipes(c.get("db"), {
      q: q.q?.trim() || undefined,
      category: q.category || undefined,
      tag: q.tag || undefined,
      by: q.by || undefined,
      favorite: q.favorite === "1",
    }),
  );
});

app.get("/api/facets", async (c) => c.json(await db.facets(c.get("db"))));

app.get("/api/recipes/:id", async (c) => {
  const r = await db.getRecipe(c.get("db"), c.req.param("id"));
  if (!r || (r.deleted_at && c.get("me")?.role !== "admin")) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

async function readInput(body: any, env: Env) {
  let input;
  try {
    input = db.normalizeInput(body);
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  // Keep our own copy of photos from other sites, so the recipe survives the site going away.
  if (input.image_url && /^https?:\/\//.test(input.image_url) && env.BUCKET) {
    input.image_url = (await copyRemoteImage(env, input.image_url)) ?? input.image_url;
  }
  return input;
}

app.post("/api/recipes", async (c) => {
  requireEditor(c);
  return c.json(await db.createRecipe(c.get("db"), await readInput(await c.req.json(), c.env), actorId(c)), 201);
});

app.put("/api/recipes/:id", async (c) => {
  const me = requireEditor(c);
  const body = await c.req.json<any>();
  // Only an admin can change who a recipe is credited to.
  let createdBy: string | null | undefined;
  if (me.role === "admin" && "created_by" in body) {
    createdBy = body.created_by ? String(body.created_by) : null;
    if (createdBy && !(await db.getUser(c.get("db"), createdBy))) throw new HttpError(400, "No such person");
  }
  const r = await db.updateRecipe(c.get("db"), c.req.param("id"), await readInput(body, c.env), actorId(c), createdBy);
  if (!r) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

// Editors can move a recipe to the trash; it's always recoverable by an admin.
app.delete("/api/recipes/:id", async (c) => {
  requireEditor(c);
  const r = await db.setDeleted(c.get("db"), c.req.param("id"), true, actorId(c));
  if (!r) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

app.post("/api/recipes/:id/restore", async (c) => {
  requireAdmin(c);
  const r = await db.setDeleted(c.get("db"), c.req.param("id"), false, actorId(c));
  if (!r) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

app.get("/api/recipes/:id/revisions", async (c) => {
  requireEditor(c);
  return c.json(await db.listRevisions(c.get("db"), c.req.param("id")));
});

app.get("/api/trash", async (c) => {
  requireAdmin(c);
  return c.json(await db.listRecipes(c.get("db"), { deleted: true }));
});

// --- import from the web --------------------------------------------------------

app.post("/api/scrape", async (c) => {
  requireEditor(c);
  const { url, html } = await c.req.json<{ url?: string; html?: string }>();
  if (html) {
    // Fallback for sites that block servers: the user pastes the page source.
    const r = extractRecipe(html, url || "https://example.invalid/");
    if (!r) throw new HttpError(422, "Couldn't find a recipe in that HTML");
    if (!url) r.recipe.source_url = null;
    return c.json(r);
  }
  try {
    return c.json(await scrapeUrl(String(url ?? "")));
  } catch (e: any) {
    throw new HttpError(422, e.message);
  }
});

// The bookmarklet posts the page's JSON-LD + meta tags from the user's own browser
// (which already got past any bot wall). Parsing is side-effect free, so no auth is
// needed here; the SPA then shows the result for review and saving.
app.post("/bookmarklet", async (c) => {
  const form = await c.req.formData();
  const html = String(form.get("html") ?? "").slice(0, 2_000_000);
  const url = String(form.get("url") ?? "");
  const result = extractRecipe(html, url) ?? { error: "Couldn't find a recipe on that page" };
  const json = JSON.stringify(result).replace(/</g, "\\u003c");
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>Martha</title><script>` +
      `localStorage.setItem("martha-pending-import", ${JSON.stringify(json)});` +
      `location.replace("/import?pending=1");</script>`,
  );
});

// --- backup / restore ---------------------------------------------------------

app.get("/api/export", async (c) => {
  requireAdmin(c);
  const data = await db.exportAll(c.get("db"));
  const day = data.exported_at.slice(0, 10);
  return c.body(JSON.stringify(data, null, 2), 200, {
    "Content-Type": "application/json",
    "Content-Disposition": `attachment; filename="martha-recipes-${day}.json"`,
  });
});

app.post("/api/import", async (c) => {
  requireAdmin(c);
  try {
    return c.json(await db.importAll(c.get("db"), await c.req.json()));
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});

app.get("/api/backups", async (c) => {
  requireAdmin(c);
  const list = await c.env.BUCKET.list({ prefix: "backups/" });
  return c.json(list.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })).reverse());
});

app.get("/api/backups/:name", async (c) => {
  requireAdmin(c);
  const obj = await c.env.BUCKET.get(`backups/${c.req.param("name")}`);
  if (!obj) throw new HttpError(404, "No such backup");
  return new Response(obj.body, {
    headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${c.req.param("name")}"` },
  });
});

async function backupToR2(env: Env) {
  const data = await db.exportAll(getDb(env));
  const key = `backups/martha-recipes-${data.exported_at.slice(0, 10)}.json`;
  await env.BUCKET.put(key, JSON.stringify(data), { httpMetadata: { contentType: "application/json" } });
  return { key, recipes: data.recipes.length };
}

app.post("/api/backups", async (c) => {
  requireAdmin(c);
  return c.json(await backupToR2(c.env));
});

// --- images -------------------------------------------------------------------

const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif",
  "image/heic": "heic",
};
const MAX_IMAGE = 15 * 1024 * 1024;

async function storeImage(env: Env, body: ArrayBuffer, type: string): Promise<string> {
  const ext = IMAGE_TYPES[type];
  if (!ext) throw new HttpError(415, `Unsupported image type ${type}`);
  if (body.byteLength > MAX_IMAGE) throw new HttpError(413, "Image is too large (15 MB max)");
  const key = `images/${crypto.randomUUID()}.${ext}`;
  await env.BUCKET.put(key, body, { httpMetadata: { contentType: type } });
  return `/${key}`;
}

async function copyRemoteImage(env: Env, url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Accept: "image/*" } });
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!res.ok || !IMAGE_TYPES[type]) return null;
    return await storeImage(env, await res.arrayBuffer(), type);
  } catch {
    return null;
  }
}

app.post("/api/images", async (c) => {
  requireEditor(c);
  const form = await c.req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "No file uploaded");
  return c.json({ url: await storeImage(c.env, await file.arrayBuffer(), file.type) }, 201);
});

app.get("/images/:key", async (c) => {
  const obj = await c.env.BUCKET.get(`images/${c.req.param("key")}`);
  if (!obj) return c.notFound();
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

// --- shared links -----------------------------------------------------------------
// /r/:id is the app page with the recipe's title, description and photo baked into the
// <head>, so a link pasted into Messages, WhatsApp, Slack or email shows a preview card.

app.get("/r/:id/edit", (c) => c.env.ASSETS.fetch(new URL("/", c.req.url)));
app.get("/r/:id", async (c) => {
  const page = await c.env.ASSETS.fetch(new URL("/", c.req.url));
  let r = null;
  try {
    const client = c.get("db");
    await db.ensureSchema(client);
    r = await db.getRecipe(client, c.req.param("id"));
  } catch (e) {
    console.error("preview lookup failed", e);
  }
  if (!r || r.deleted_at) return page;

  const url = new URL(c.req.url);
  const pageUrl = `${url.origin}/r/${r.id}`;
  const desc =
    r.description ||
    [r.category, r.servings && `Serves ${r.servings}`, r.ingredients.filter((l) => !l.startsWith("## ")).slice(0, 4).join(", ")]
      .filter(Boolean)
      .join(" · ");
  // Recipes without a photo use the Martha pie icon on their preview card.
  const image = new URL(r.image_url || "/icon-512.png", url.origin).toString();
  const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const tags = [
    ["og:type", "article"],
    ["og:site_name", "Martha"],
    ["og:title", r.title],
    ["og:description", desc.slice(0, 300)],
    ["og:url", pageUrl],
    ["og:image", image],
  ]
    .map(([p, v]) => `<meta property="${p}" content="${attr(v)}">`)
    .concat(
      `<meta name="description" content="${attr(desc.slice(0, 300))}">`,
      `<meta name="twitter:card" content="${r.image_url ? "summary_large_image" : "summary"}">`,
      `<link rel="canonical" href="${attr(pageUrl)}">`,
    )
    .join("");

  const res = new HTMLRewriter()
    // Drop the page's generic site-wide preview tags so these recipe-specific ones win.
    .on('meta[property^="og:"]', { element: (el) => void el.remove() })
    .on("title", { element: (el) => void el.setInnerContent(`${r.title} · Martha`) })
    .on("head", { element: (el) => void el.append(tags, { html: true }) })
    .transform(page);
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "public, max-age=60");
  return new Response(res.body, { status: 200, headers });
});

export default {
  fetch: app.fetch,
  // Nightly cron (see wrangler.jsonc): full JSON snapshot to R2, one file per day.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(backupToR2(env).then((r) => console.log("backup ok", r)));
  },
} satisfies ExportedHandler<Env>;
