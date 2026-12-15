import type { Client, InStatement, Row } from "@libsql/client";
import type { Recipe, RecipeInput, User } from "./types.ts";

// Every create/update/delete/restore writes a full snapshot to recipe_revisions,
// so an accidental edit or delete can always be undone (and it's all in the export).
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    category TEXT,
    cuisine TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    servings TEXT,
    prep_minutes INTEGER,
    cook_minutes INTEGER,
    total_minutes INTEGER,
    ingredients TEXT NOT NULL DEFAULT '[]',
    instructions TEXT NOT NULL DEFAULT '[]',
    notes TEXT,
    source_name TEXT,
    source_url TEXT,
    image_url TEXT,
    favorite INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS recipe_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipe_id TEXT NOT NULL,
    action TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_revisions_recipe ON recipe_revisions(recipe_id)`,
  // Invite-only: a person can sign in only if the admin added their email here.
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('admin', 'editor')),
    google_sub TEXT UNIQUE,
    picture TEXT,
    created_at TEXT NOT NULL,
    last_login_at TEXT,
    disabled_at TEXT
  )`,
];

// Columns added after the first release. ALTER TABLE ADD COLUMN is safe on live data.
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["recipes", "created_by", "TEXT"],
  ["recipes", "updated_by", "TEXT"],
  ["recipe_revisions", "user_id", "TEXT"],
];

async function migrate(db: Client) {
  await db.batch(SCHEMA, "write");
  for (const [table, column, type] of ADDED_COLUMNS) {
    const cols = await db.execute(`PRAGMA table_info(${table})`);
    if (cols.rows.some((r) => r.name === column)) continue;
    try {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    } catch (e: any) {
      // Another instance may have added it a moment ago.
      if (!/duplicate column/i.test(String(e?.message))) throw e;
    }
  }
  await db.execute("CREATE INDEX IF NOT EXISTS idx_recipes_created_by ON recipes(created_by)");
}

const schemaReady = new WeakMap<Client, Promise<unknown>>();
export function ensureSchema(db: Client): Promise<unknown> {
  let p = schemaReady.get(db);
  if (!p) {
    p = migrate(db).catch((e) => {
      schemaReady.delete(db);
      throw e;
    });
    schemaReady.set(db, p);
  }
  return p;
}

const str = (v: unknown) => (v == null ? null : String(v));
const num = (v: unknown) => (v == null ? null : Number(v));
const jsonArr = (v: unknown): string[] => {
  try {
    const a = JSON.parse(String(v ?? "[]"));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};

function rowToRecipe(r: Row): Recipe {
  return {
    id: String(r.id),
    title: String(r.title),
    description: str(r.description),
    category: str(r.category),
    cuisine: str(r.cuisine),
    tags: jsonArr(r.tags),
    servings: str(r.servings),
    prep_minutes: num(r.prep_minutes),
    cook_minutes: num(r.cook_minutes),
    total_minutes: num(r.total_minutes),
    ingredients: jsonArr(r.ingredients),
    instructions: jsonArr(r.instructions),
    notes: str(r.notes),
    source_name: str(r.source_name),
    source_url: str(r.source_url),
    image_url: str(r.image_url),
    favorite: Number(r.favorite) === 1,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    deleted_at: str(r.deleted_at),
    created_by: str(r.created_by),
    updated_by: str(r.updated_by),
    created_by_name: str(r.created_by_name),
    updated_by_name: str(r.updated_by_name),
  };
}

const RECIPE_SELECT = `SELECT r.*, cu.name AS created_by_name, uu.name AS updated_by_name
  FROM recipes r
  LEFT JOIN users cu ON cu.id = r.created_by
  LEFT JOIN users uu ON uu.id = r.updated_by`;

const cleanStr = (v: unknown, max = 20000) => {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};
const cleanInt = (v: unknown) => {
  if (v == null || v === "") return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const cleanList = (v: unknown, max = 500) =>
  (Array.isArray(v) ? v : [])
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .slice(0, max);

/** Validate/normalize untrusted input. Throws on a missing title. */
export function normalizeInput(body: any): RecipeInput {
  const title = cleanStr(body?.title, 300);
  if (!title) throw new Error("title is required");
  return {
    title,
    description: cleanStr(body.description),
    category: cleanStr(body.category, 100),
    cuisine: cleanStr(body.cuisine, 100),
    tags: [...new Set(cleanList(body.tags, 30).map((t) => t.toLowerCase().slice(0, 50)))],
    servings: cleanStr(body.servings, 100),
    prep_minutes: cleanInt(body.prep_minutes),
    cook_minutes: cleanInt(body.cook_minutes),
    total_minutes: cleanInt(body.total_minutes),
    ingredients: cleanList(body.ingredients),
    instructions: cleanList(body.instructions),
    notes: cleanStr(body.notes),
    source_name: cleanStr(body.source_name, 200),
    source_url: cleanStr(body.source_url, 2000),
    image_url: cleanStr(body.image_url, 2000),
    favorite: !!body.favorite,
  };
}

/** Snapshots store the recipe itself, not the display names joined in from users. */
function snapshotOf(r: Recipe) {
  const { created_by_name, updated_by_name, ...rest } = r;
  return rest;
}

function revision(recipe: Recipe, action: string, actorId: string | null): InStatement {
  return {
    sql: `INSERT INTO recipe_revisions (recipe_id, action, snapshot, created_at, user_id) VALUES (?, ?, ?, ?, ?)`,
    args: [recipe.id, action, JSON.stringify(snapshotOf(recipe)), new Date().toISOString(), actorId],
  };
}

function upsertStmt(r: Recipe): InStatement {
  return {
    sql: `INSERT INTO recipes (id, title, description, category, cuisine, tags, servings,
            prep_minutes, cook_minutes, total_minutes, ingredients, instructions, notes,
            source_name, source_url, image_url, favorite, created_at, updated_at, deleted_at,
            created_by, updated_by)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            title=excluded.title, description=excluded.description, category=excluded.category,
            cuisine=excluded.cuisine, tags=excluded.tags, servings=excluded.servings,
            prep_minutes=excluded.prep_minutes, cook_minutes=excluded.cook_minutes,
            total_minutes=excluded.total_minutes, ingredients=excluded.ingredients,
            instructions=excluded.instructions, notes=excluded.notes,
            source_name=excluded.source_name, source_url=excluded.source_url,
            image_url=excluded.image_url, favorite=excluded.favorite,
            updated_at=excluded.updated_at, deleted_at=excluded.deleted_at,
            created_by=excluded.created_by, updated_by=excluded.updated_by`,
    args: [
      r.id, r.title, r.description ?? null, r.category ?? null, r.cuisine ?? null,
      JSON.stringify(r.tags), r.servings ?? null, r.prep_minutes ?? null,
      r.cook_minutes ?? null, r.total_minutes ?? null, JSON.stringify(r.ingredients),
      JSON.stringify(r.instructions), r.notes ?? null, r.source_name ?? null,
      r.source_url ?? null, r.image_url ?? null, r.favorite ? 1 : 0,
      r.created_at, r.updated_at, r.deleted_at, r.created_by ?? null, r.updated_by ?? null,
    ],
  };
}

export type ListFilter = { q?: string; category?: string; tag?: string; favorite?: boolean; deleted?: boolean; by?: string };

export async function listRecipes(db: Client, f: ListFilter = {}) {
  const where = [f.deleted ? "r.deleted_at IS NOT NULL" : "r.deleted_at IS NULL"];
  const args: string[] = [];
  if (f.q) {
    // Personal-scale collection: a LIKE scan is plenty fast and needs no FTS setup.
    where.push("(r.title LIKE ? OR r.ingredients LIKE ? OR r.tags LIKE ? OR r.notes LIKE ? OR r.description LIKE ?)");
    const like = `%${f.q.replace(/[%_]/g, "")}%`;
    args.push(like, like, like, like, like);
  }
  if (f.category) {
    where.push("r.category = ?");
    args.push(f.category);
  }
  if (f.tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(r.tags) WHERE value = ?)");
    args.push(f.tag);
  }
  if (f.by) {
    where.push("r.created_by = ?");
    args.push(f.by);
  }
  if (f.favorite) where.push("r.favorite = 1");
  const rs = await db.execute({
    sql: `${RECIPE_SELECT} WHERE ${where.join(" AND ")} ORDER BY r.favorite DESC, r.title COLLATE NOCASE`,
    args,
  });
  return rs.rows.map(rowToRecipe).map(({ ingredients, instructions, notes, ...summary }) => summary);
}

export async function getRecipe(db: Client, id: string): Promise<Recipe | null> {
  const rs = await db.execute({ sql: `${RECIPE_SELECT} WHERE r.id = ?`, args: [id] });
  return rs.rows[0] ? rowToRecipe(rs.rows[0]) : null;
}

export async function createRecipe(db: Client, input: RecipeInput, actorId: string | null): Promise<Recipe> {
  const now = new Date().toISOString();
  const r: Recipe = {
    ...input, favorite: !!input.favorite, id: crypto.randomUUID(), created_at: now, updated_at: now,
    deleted_at: null, created_by: actorId, updated_by: actorId,
  };
  await db.batch([upsertStmt(r), revision(r, "create", actorId)], "write");
  return (await getRecipe(db, r.id))!;
}

/** `createdBy` (admin only) re-credits who added the recipe; undefined leaves it alone. */
export async function updateRecipe(
  db: Client, id: string, input: RecipeInput, actorId: string | null, createdBy?: string | null,
): Promise<Recipe | null> {
  const old = await getRecipe(db, id);
  if (!old) return null;
  const r: Recipe = {
    ...old, ...input, favorite: !!input.favorite, updated_at: new Date().toISOString(), updated_by: actorId,
    created_by: createdBy === undefined ? old.created_by : createdBy,
  };
  await db.batch([upsertStmt(r), revision(r, "update", actorId)], "write");
  return getRecipe(db, id);
}

export async function setDeleted(db: Client, id: string, deleted: boolean, actorId: string | null): Promise<Recipe | null> {
  const old = await getRecipe(db, id);
  if (!old) return null;
  const now = new Date().toISOString();
  const r: Recipe = { ...old, deleted_at: deleted ? now : null, updated_at: now, updated_by: actorId };
  await db.batch([upsertStmt(r), revision(r, deleted ? "delete" : "restore", actorId)], "write");
  return getRecipe(db, id);
}

export async function listRevisions(db: Client, recipeId: string) {
  const rs = await db.execute({
    sql: `SELECT v.id, v.action, v.created_at, v.snapshot, u.name AS user_name
          FROM recipe_revisions v LEFT JOIN users u ON u.id = v.user_id
          WHERE v.recipe_id = ? ORDER BY v.id DESC`,
    args: [recipeId],
  });
  return rs.rows.map((r) => ({
    id: Number(r.id),
    action: String(r.action),
    created_at: String(r.created_at),
    user_name: str(r.user_name),
    snapshot: JSON.parse(String(r.snapshot)),
  }));
}

export async function facets(db: Client) {
  const cats = await db.execute(
    "SELECT category, COUNT(*) n FROM recipes WHERE deleted_at IS NULL AND category IS NOT NULL GROUP BY category ORDER BY category COLLATE NOCASE",
  );
  const tags = await db.execute(
    "SELECT j.value tag, COUNT(*) n FROM recipes, json_each(recipes.tags) j WHERE deleted_at IS NULL GROUP BY j.value ORDER BY n DESC, tag LIMIT 60",
  );
  // Public: names only (never emails), and only people who have added a recipe.
  const people = await db.execute(
    `SELECT u.id, u.name, COUNT(*) n FROM recipes r JOIN users u ON u.id = r.created_by
     WHERE r.deleted_at IS NULL GROUP BY u.id ORDER BY u.name COLLATE NOCASE`,
  );
  return {
    categories: cats.rows.map((r) => ({ name: String(r.category), count: Number(r.n) })),
    tags: tags.rows.map((r) => ({ name: String(r.tag), count: Number(r.n) })),
    contributors: people.rows.map((r) => ({ id: String(r.id), name: String(r.name), count: Number(r.n) })),
  };
}

// ---------- users ----------

function rowToUser(r: Row): User {
  return {
    id: String(r.id),
    email: String(r.email),
    name: String(r.name),
    role: r.role === "admin" ? "admin" : "editor",
    google_sub: str(r.google_sub),
    picture: str(r.picture),
    created_at: String(r.created_at),
    last_login_at: str(r.last_login_at),
    disabled_at: str(r.disabled_at),
  };
}

export async function listUsers(db: Client): Promise<User[]> {
  const rs = await db.execute("SELECT * FROM users ORDER BY disabled_at IS NOT NULL, name COLLATE NOCASE");
  return rs.rows.map(rowToUser);
}

export async function getUser(db: Client, id: string): Promise<User | null> {
  const rs = await db.execute({ sql: "SELECT * FROM users WHERE id = ?", args: [id] });
  return rs.rows[0] ? rowToUser(rs.rows[0]) : null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeUserInput(body: any, partial = false) {
  const out: { email?: string; name?: string; role?: "admin" | "editor" } = {};
  if (body?.email !== undefined || !partial) {
    const email = String(body?.email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new Error("A valid email address is required");
    out.email = email;
  }
  if (body?.name !== undefined || !partial) {
    const name = String(body?.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("A name is required");
    out.name = name;
  }
  if (body?.role !== undefined || !partial) {
    if (body?.role !== "admin" && body?.role !== "editor") throw new Error("Role must be admin or editor");
    out.role = body.role;
  }
  return out;
}

export async function createUser(db: Client, input: { email: string; name: string; role: "admin" | "editor" }): Promise<User> {
  const id = crypto.randomUUID();
  try {
    await db.execute({
      sql: "INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?)",
      args: [id, input.email, input.name, input.role, new Date().toISOString()],
    });
  } catch (e: any) {
    if (/UNIQUE/i.test(String(e?.message))) throw new Error("That email has already been added");
    throw e;
  }
  return (await getUser(db, id))!;
}

export async function updateUser(
  db: Client, id: string, patch: { email?: string; name?: string; role?: "admin" | "editor"; disabled?: boolean },
): Promise<User | null> {
  const sets: string[] = [], args: (string | null)[] = [];
  if (patch.email !== undefined) {
    // A new address means a new Google account; forget the old binding.
    sets.push("email = ?", "google_sub = NULL");
    args.push(patch.email);
  }
  if (patch.name !== undefined) (sets.push("name = ?"), args.push(patch.name));
  if (patch.role !== undefined) (sets.push("role = ?"), args.push(patch.role));
  if (patch.disabled !== undefined) (sets.push("disabled_at = ?"), args.push(patch.disabled ? new Date().toISOString() : null));
  if (sets.length) {
    try {
      await db.execute({ sql: `UPDATE users SET ${sets.join(", ")} WHERE id = ?`, args: [...args, id] });
    } catch (e: any) {
      if (/UNIQUE/i.test(String(e?.message))) throw new Error("That email belongs to someone else");
      throw e;
    }
  }
  return getUser(db, id);
}

export type GoogleProfile = { sub: string; email: string; name?: string; picture?: string };

/**
 * Match a verified Google identity to an invited user. First sign-in binds the
 * Google account (sub) to the invite by email; after that the binding must match,
 * so a recycled email address can't take over someone's account.
 */
export async function userForGoogle(db: Client, g: GoogleProfile): Promise<User | null> {
  const bySub = await db.execute({ sql: "SELECT * FROM users WHERE google_sub = ?", args: [g.sub] });
  let user = bySub.rows[0] ? rowToUser(bySub.rows[0]) : null;
  if (!user) {
    const byEmail = await db.execute({ sql: "SELECT * FROM users WHERE email = ?", args: [g.email] });
    const invited = byEmail.rows[0] ? rowToUser(byEmail.rows[0]) : null;
    if (!invited || invited.google_sub) return null;
    user = invited;
  }
  if (user.disabled_at) return null;
  await db.execute({
    sql: "UPDATE users SET google_sub = ?, picture = ?, last_login_at = ? WHERE id = ?",
    args: [g.sub, g.picture ?? user.picture, new Date().toISOString(), user.id],
  });
  return getUser(db, user.id);
}

// ---------- backup / restore ----------

export const EXPORT_FORMAT = "martha-recipes";
export const EXPORT_VERSION = 2;

/** Full-fidelity dump: every recipe (including trashed), all revision history, and users. */
export async function exportAll(db: Client) {
  const recipes = (await db.execute(`${RECIPE_SELECT} ORDER BY r.created_at`)).rows.map(rowToRecipe).map(snapshotOf);
  const revisions = (await db.execute("SELECT * FROM recipe_revisions ORDER BY id")).rows.map((r) => ({
    recipe_id: String(r.recipe_id),
    action: String(r.action),
    created_at: String(r.created_at),
    user_id: str(r.user_id),
    snapshot: JSON.parse(String(r.snapshot)),
  }));
  const users = await listUsers(db);
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: new Date().toISOString(), users, recipes, revisions };
}

/**
 * Restore from an export file. Never destroys data: a recipe is written only if it
 * doesn't exist yet or the file's copy is newer; the replaced row is kept as a revision.
 * Users missing from this database are re-added (matched by id, then email).
 */
export async function importAll(db: Client, data: any) {
  if (data?.format !== EXPORT_FORMAT || !Array.isArray(data.recipes)) {
    throw new Error("Not a Martha export file");
  }
  let usersAdded = 0;
  for (const u of Array.isArray(data.users) ? data.users : []) {
    if (typeof u?.id !== "string" || !u.id) continue;
    const exists = await db.execute({ sql: "SELECT 1 FROM users WHERE id = ? OR email = ?", args: [u.id, String(u.email ?? "")] });
    if (exists.rows.length) continue;
    let clean;
    try {
      clean = normalizeUserInput(u);
    } catch {
      continue;
    }
    await db.execute({
      sql: "INSERT INTO users (id, email, name, role, google_sub, picture, created_at, last_login_at, disabled_at) VALUES (?,?,?,?,?,?,?,?,?)",
      args: [u.id, clean.email!, clean.name!, clean.role!, u.google_sub ?? null, u.picture ?? null,
        u.created_at || new Date().toISOString(), u.last_login_at ?? null, u.disabled_at ?? null],
    });
    usersAdded++;
  }

  let created = 0, updated = 0, skipped = 0;
  for (const raw of data.recipes) {
    const input = normalizeInput(raw);
    const id = typeof raw.id === "string" && raw.id ? raw.id : crypto.randomUUID();
    const incoming: Recipe = {
      ...input,
      favorite: !!input.favorite,
      id,
      created_at: raw.created_at || new Date().toISOString(),
      updated_at: raw.updated_at || new Date().toISOString(),
      deleted_at: raw.deleted_at || null,
      created_by: typeof raw.created_by === "string" ? raw.created_by : null,
      updated_by: typeof raw.updated_by === "string" ? raw.updated_by : null,
    };
    const existing = await getRecipe(db, id);
    if (!existing) {
      await db.batch([upsertStmt(incoming), revision(incoming, "import", null)], "write");
      created++;
    } else if (incoming.updated_at > existing.updated_at) {
      await db.batch([revision(existing, "pre-import", null), upsertStmt(incoming), revision(incoming, "import", null)], "write");
      updated++;
    } else {
      skipped++;
    }
  }
  return { created, updated, skipped, usersAdded };
}
