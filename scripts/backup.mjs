// Pull a full export from a running Martha and save it locally.
// Usage: MARTHA_URL=https://... MARTHA_PASSWORD=... node scripts/backup.mjs [outdir]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const base = process.env.MARTHA_URL?.replace(/\/$/, "");
const password = process.env.MARTHA_PASSWORD;
if (!base || !password) {
  console.error("Set MARTHA_URL and MARTHA_PASSWORD");
  process.exit(1);
}

const login = await fetch(`${base}/api/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password }),
});
if (!login.ok) throw new Error(`Login failed: ${login.status}`);
const cookie = login.headers.get("set-cookie")?.split(";")[0];

const res = await fetch(`${base}/api/export`, { headers: { cookie } });
if (!res.ok) throw new Error(`Export failed: ${res.status}`);
const data = await res.json();

const dir = process.argv[2] ?? "backups";
mkdirSync(dir, { recursive: true });
const file = join(dir, `martha-recipes-${data.exported_at.slice(0, 10)}.json`);
writeFileSync(file, JSON.stringify(data, null, 2));
console.log(`Saved ${data.recipes.length} recipes, ${data.revisions.length} revisions -> ${file}`);
