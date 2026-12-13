import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createClient, type Client } from "@libsql/client/web";
import * as db from "./db.ts";
import { extractRecipe, scrapeUrl } from "./scrape.ts";
import { COOKIE, makeSession, safeEqual, verifySession } from "./auth.ts";

type Env = {
  TURSO_DATABASE_URL: string;
  TURSO_AUTH_TOKEN?: string;
  ADMIN_PASSWORD: string;
  /** The static frontend in public/. */
  ASSETS: Fetcher;
  /** Photos (images/...) and nightly backups (backups/...). */
  BUCKET: R2Bucket;
};

type Vars = { db: Client; authed: boolean };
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

// --- auth -----------------------------------------------------------------

// Reading is open to anyone with a link; adding, editing and deleting need the password.
app.use("*", async (c, next) => {
  c.set("authed", await verifySession(c.env.ADMIN_PASSWORD, getCookie(c, COOKIE)));
  const isRead = c.req.method === "GET" || c.req.method === "HEAD";
  const open = c.req.path === "/api/login" || c.req.path === "/bookmarklet";
  if (!open && !isRead && !c.get("authed")) {
    return c.json({ error: "Please sign in" }, 401);
  }
  await next();
});

app.get("/api/me", (c) => c.json({ authed: c.get("authed") }));

app.post("/api/login", async (c) => {
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: "" }));
  if (!c.env.ADMIN_PASSWORD) throw new HttpError(500, "ADMIN_PASSWORD is not configured");
  if (!(await safeEqual(String(password ?? ""), c.env.ADMIN_PASSWORD))) {
    await new Promise((r) => setTimeout(r, 750)); // slow down guessing
    throw new HttpError(401, "Wrong password");
  }
  const s = await makeSession(c.env.ADMIN_PASSWORD);
  setCookie(c, COOKIE, s.value, { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: s.maxAge });
  return c.json({ ok: true });
});

app.post("/api/logout", (c) => {
  deleteCookie(c, COOKIE, { path: "/", secure: true });
  return c.json({ ok: true });
});

// --- database ---------------------------------------------------------------

app.use("/api/*", async (c, next) => {
  if (!c.env.TURSO_DATABASE_URL) throw new HttpError(500, "TURSO_DATABASE_URL is not configured");
  const client = getDb(c.env);
  await db.ensureSchema(client);
  c.set("db", client);
  await next();
});

// --- recipes ------------------------------------------------------------------

app.get("/api/recipes", async (c) => {
  const q = c.req.query();
  return c.json(
    await db.listRecipes(c.get("db"), {
      q: q.q?.trim() || undefined,
      category: q.category || undefined,
      tag: q.tag || undefined,
      favorite: q.favorite === "1",
    }),
  );
});

app.get("/api/facets", async (c) => c.json(await db.facets(c.get("db"))));

app.get("/api/recipes/:id", async (c) => {
  const r = await db.getRecipe(c.get("db"), c.req.param("id"));
  if (!r || (r.deleted_at && !c.get("authed"))) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

async function readInput(c: { req: { json: () => Promise<any> } }, env: Env) {
  let input;
  try {
    input = db.normalizeInput(await c.req.json());
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
  // Keep our own copy of photos from other sites, so the recipe survives the site going away.
  if (input.image_url && /^https?:\/\//.test(input.image_url) && env.BUCKET) {
    input.image_url = (await copyRemoteImage(env, input.image_url)) ?? input.image_url;
  }
  return input;
}

app.post("/api/recipes", async (c) => c.json(await db.createRecipe(c.get("db"), await readInput(c, c.env)), 201));

app.put("/api/recipes/:id", async (c) => {
  const r = await db.updateRecipe(c.get("db"), c.req.param("id"), await readInput(c, c.env));
  if (!r) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

app.delete("/api/recipes/:id", async (c) => {
  const r = await db.setDeleted(c.get("db"), c.req.param("id"), true);
  if (!r) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

app.post("/api/recipes/:id/restore", async (c) => {
  const r = await db.setDeleted(c.get("db"), c.req.param("id"), false);
  if (!r) throw new HttpError(404, "Recipe not found");
  return c.json(r);
});

app.get("/api/recipes/:id/revisions", async (c) => {
  if (!c.get("authed")) throw new HttpError(401, "Please sign in");
  return c.json(await db.listRevisions(c.get("db"), c.req.param("id")));
});

app.get("/api/trash", async (c) => {
  if (!c.get("authed")) throw new HttpError(401, "Please sign in");
  return c.json(await db.listRecipes(c.get("db"), { deleted: true }));
});

// --- import from the web --------------------------------------------------------

app.post("/api/scrape", async (c) => {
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
  if (!c.get("authed")) throw new HttpError(401, "Please sign in");
  const data = await db.exportAll(c.get("db"));
  const day = data.exported_at.slice(0, 10);
  return c.body(JSON.stringify(data, null, 2), 200, {
    "Content-Type": "application/json",
    "Content-Disposition": `attachment; filename="martha-recipes-${day}.json"`,
  });
});

app.post("/api/import", async (c) => {
  try {
    return c.json(await db.importAll(c.get("db"), await c.req.json()));
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});

app.get("/api/backups", async (c) => {
  if (!c.get("authed")) throw new HttpError(401, "Please sign in");
  const list = await c.env.BUCKET.list({ prefix: "backups/" });
  return c.json(list.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })).reverse());
});

app.get("/api/backups/:name", async (c) => {
  if (!c.get("authed")) throw new HttpError(401, "Please sign in");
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

app.post("/api/backups", async (c) => c.json(await backupToR2(c.env)));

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
    const client = getDb(c.env);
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
  const image = r.image_url ? new URL(r.image_url, url.origin).toString() : null;
  const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const tags = [
    ["og:type", "article"],
    ["og:site_name", "Martha"],
    ["og:title", r.title],
    ["og:description", desc.slice(0, 300)],
    ["og:url", pageUrl],
    ...(image ? [["og:image", image]] : []),
  ]
    .map(([p, v]) => `<meta property="${p}" content="${attr(v)}">`)
    .concat(
      `<meta name="description" content="${attr(desc.slice(0, 300))}">`,
      `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}">`,
      `<link rel="canonical" href="${attr(pageUrl)}">`,
    )
    .join("");

  const res = new HTMLRewriter()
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
