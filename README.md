# Martha 🥧

A personal recipe box. Mom's recipes, plus anything you grab from the web without the ads and life stories.

- **Cloudflare Worker** (Hono) serves the API and the static frontend (`public/`, plain JS, no build step)
- **Turso** (libSQL) holds the recipes
- **Cloudflare R2** holds photos and recipe-card scans, plus nightly backups

## Why your recipes won't get lost

1. **History**: every save keeps a full snapshot (`recipe_revisions`). Delete only moves a recipe to the trash. Any version can be restored from the recipe's *History* button.
2. **Nightly backup**: a cron job writes the whole collection as JSON to R2 (`backups/martha-recipes-YYYY-MM-DD.json`). This storage is separate from Turso.
3. **Your own copy**: *Keep safe → Download all recipes* gives you one JSON file with everything, including trash and history. Put it in Google Drive, email or on a USB stick. *Restore from a file* reads it back and never deletes anything. You can also run `npm run backup` (see below) from cron on your laptop.
4. **Paper**: *Keep safe → Printable cookbook* prints every recipe, one per page, or saves them as a PDF.
5. **Imported photos are copied into R2**, so a recipe still has its picture after the original site disappears.
6. Turso also does point-in-time restore on its side.

The JSON format is plain and documented in `src/types.ts`, so you can read it without this app.

## Importing from the web

Most recipe sites embed a schema.org `Recipe` block (JSON-LD) for Google. Martha reads that and ignores everything else on the page. This is also the main strategy of libraries like `recipe-scrapers`. See `src/scrape.ts`.

- **Import → paste a URL.** This works for most sites.
- **The bookmarklet** (on the Import page) is for sites that block servers. It runs in your browser on the recipe page and sends only the recipe data to Martha.
- **Paste page source** is the last resort.

You always review the result before it's saved.

## Deploy

```sh
npm install

# 1. Database (Turso)
brew trust libsql/sqld && brew install tursodatabase/tap/turso   # or: curl -sSfL https://get.tur.so/install.sh | bash
turso auth login
turso db create martha
turso db show martha --url          # -> libsql://martha-<you>.turso.io
turso db tokens create martha       # -> long token

# 2. Cloudflare
npx wrangler login
npx wrangler r2 bucket create martha          # R2 must be enabled once in the dashboard
npx wrangler secret put TURSO_DATABASE_URL    # paste the libsql:// URL
npx wrangler secret put TURSO_AUTH_TOKEN      # paste the token
npx wrangler secret put ADMIN_PASSWORD        # pick a good one
npm run deploy
```

Tables are created automatically on the first request. Open the URL wrangler prints, go to **Keep safe**, and sign in.

## Family & friends (accounts)

Anyone can view recipes. Signing in is **invite-only**: people sign in with Google, and only
email addresses you've added under **Admin → People** get in. Nobody can sign themselves up.

- **Editors** can add, import and edit any recipe, and move recipes to the trash.
- **Admins** can also manage people, restore from the trash, export and back up, and change who a recipe is credited to.
- Recipes show **Added by …**, the recipe list can be filtered by who added them, and History shows who made each change.
- Disabling someone signs them out immediately; their recipes stay.
- The `ADMIN_PASSWORD` login still works as a break-glass admin (rate limited to 5 tries/min per IP).
  It's hidden from the normal sign-in page: go to **/settings?admin** to use it. It also appears
  automatically if Google sign-in isn't configured. You need it to restore a backup into an empty database,
  since an empty database has no People to sign in as.

One-time Google setup:
1. In [Google Cloud Console](https://console.cloud.google.com/), create a project, then **Google Auth Platform → Branding** (app name, your email) and **Audience → External → Publish app**.
   Only the basic `openid email profile` scopes are used, so Google doesn't need to review the app.
2. **Clients → Create client → Web application**. Authorized redirect URI:
   `https://martha.<you>.workers.dev/auth/google/callback` (plus `http://localhost:8787/auth/google/callback` for local dev).
3. `npx wrangler secret put GOOGLE_CLIENT_ID` and `npx wrangler secret put GOOGLE_CLIENT_SECRET`.
4. Sign in with the admin password, add yourself under **People** as an admin, then sign in with Google.

## Sharing

Anyone can **view** recipes without signing in. Only you, with the password, can add, edit or delete them.
Each recipe has a **Share** button: on a phone it opens the share sheet, on a computer it copies the link.
Share links (`/r/<id>`) are rendered with the recipe's title, description and photo, so they show a
preview card in Messages, WhatsApp, Slack, email and so on. Pages are marked `noindex`, so recipes
reach people through links you share rather than through Google search.

To use your own domain, add a custom domain to the `martha` Worker in the Cloudflare dashboard.

## Local development

```sh
cp .dev.vars.example .dev.vars
# a local libSQL server, either:
docker run -d --name martha-sqld -p 8080:8080 ghcr.io/tursodatabase/libsql-server:latest
#   or: npm run db:local   (needs the turso CLI)
npm run dev        # http://localhost:8787
npm test           # scraper + database tests (Node 23+)
npm run typecheck
```

## Off-site backup from your laptop

```sh
MARTHA_URL=https://martha.<you>.workers.dev MARTHA_PASSWORD=... npm run backup
```

This writes `backups/martha-recipes-<date>.json`. Run it from cron or launchd for a copy that lives outside Cloudflare.
