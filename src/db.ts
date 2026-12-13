import type { Client, InStatement, Row } from "@libsql/client";
import type { Recipe, RecipeInput } from "./types.ts";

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
];

const schemaReady = new WeakMap<Client, Promise<unknown>>();
export function ensureSchema(db: Client): Promise<unknown> {
  let p = schemaReady.get(db);
  if (!p) {
    p = db.batch(SCHEMA, "write").catch((e) => {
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
  };
}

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

function revision(recipe: Recipe, action: string): InStatement {
  return {
    sql: `INSERT INTO recipe_revisions (recipe_id, action, snapshot, created_at) VALUES (?, ?, ?, ?)`,
    args: [recipe.id, action, JSON.stringify(recipe), new Date().toISOString()],
  };
}

function upsertStmt(r: Recipe): InStatement {
  return {
    sql: `INSERT INTO recipes (id, title, description, category, cuisine, tags, servings,
            prep_minutes, cook_minutes, total_minutes, ingredients, instructions, notes,
            source_name, source_url, image_url, favorite, created_at, updated_at, deleted_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            title=excluded.title, description=excluded.description, category=excluded.category,
            cuisine=excluded.cuisine, tags=excluded.tags, servings=excluded.servings,
            prep_minutes=excluded.prep_minutes, cook_minutes=excluded.cook_minutes,
            total_minutes=excluded.total_minutes, ingredients=excluded.ingredients,
            instructions=excluded.instructions, notes=excluded.notes,
            source_name=excluded.source_name, source_url=excluded.source_url,
            image_url=excluded.image_url, favorite=excluded.favorite,
            updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
    args: [
      r.id, r.title, r.description ?? null, r.category ?? null, r.cuisine ?? null,
      JSON.stringify(r.tags), r.servings ?? null, r.prep_minutes ?? null,
      r.cook_minutes ?? null, r.total_minutes ?? null, JSON.stringify(r.ingredients),
      JSON.stringify(r.instructions), r.notes ?? null, r.source_name ?? null,
      r.source_url ?? null, r.image_url ?? null, r.favorite ? 1 : 0,
      r.created_at, r.updated_at, r.deleted_at,
    ],
  };
}

export type ListFilter = { q?: string; category?: string; tag?: string; favorite?: boolean; deleted?: boolean };

export async function listRecipes(db: Client, f: ListFilter = {}) {
  const where = [f.deleted ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"];
  const args: string[] = [];
  if (f.q) {
    // Personal-scale collection: a LIKE scan is plenty fast and needs no FTS setup.
    where.push("(title LIKE ? OR ingredients LIKE ? OR tags LIKE ? OR notes LIKE ? OR description LIKE ?)");
    const like = `%${f.q.replace(/[%_]/g, "")}%`;
    args.push(like, like, like, like, like);
  }
  if (f.category) {
    where.push("category = ?");
    args.push(f.category);
  }
  if (f.tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(recipes.tags) WHERE value = ?)");
    args.push(f.tag);
  }
  if (f.favorite) where.push("favorite = 1");
  const rs = await db.execute({
    sql: `SELECT * FROM recipes WHERE ${where.join(" AND ")} ORDER BY favorite DESC, title COLLATE NOCASE`,
    args,
  });
  return rs.rows.map(rowToRecipe).map(({ ingredients, instructions, notes, ...summary }) => summary);
}

export async function getRecipe(db: Client, id: string): Promise<Recipe | null> {
  const rs = await db.execute({ sql: "SELECT * FROM recipes WHERE id = ?", args: [id] });
  return rs.rows[0] ? rowToRecipe(rs.rows[0]) : null;
}

export async function createRecipe(db: Client, input: RecipeInput): Promise<Recipe> {
  const now = new Date().toISOString();
  const r: Recipe = { ...input, favorite: !!input.favorite, id: crypto.randomUUID(), created_at: now, updated_at: now, deleted_at: null };
  await db.batch([upsertStmt(r), revision(r, "create")], "write");
  return r;
}

export async function updateRecipe(db: Client, id: string, input: RecipeInput): Promise<Recipe | null> {
  const old = await getRecipe(db, id);
  if (!old) return null;
  const r: Recipe = { ...old, ...input, favorite: !!input.favorite, updated_at: new Date().toISOString() };
  await db.batch([upsertStmt(r), revision(r, "update")], "write");
  return r;
}

export async function setDeleted(db: Client, id: string, deleted: boolean): Promise<Recipe | null> {
  const old = await getRecipe(db, id);
  if (!old) return null;
  const now = new Date().toISOString();
  const r: Recipe = { ...old, deleted_at: deleted ? now : null, updated_at: now };
  await db.batch([upsertStmt(r), revision(r, deleted ? "delete" : "restore")], "write");
  return r;
}

export async function listRevisions(db: Client, recipeId: string) {
  const rs = await db.execute({
    sql: "SELECT id, action, created_at, snapshot FROM recipe_revisions WHERE recipe_id = ? ORDER BY id DESC",
    args: [recipeId],
  });
  return rs.rows.map((r) => ({ id: Number(r.id), action: String(r.action), created_at: String(r.created_at), snapshot: JSON.parse(String(r.snapshot)) }));
}

export async function facets(db: Client) {
  const cats = await db.execute(
    "SELECT category, COUNT(*) n FROM recipes WHERE deleted_at IS NULL AND category IS NOT NULL GROUP BY category ORDER BY category COLLATE NOCASE",
  );
  const tags = await db.execute(
    "SELECT j.value tag, COUNT(*) n FROM recipes, json_each(recipes.tags) j WHERE deleted_at IS NULL GROUP BY j.value ORDER BY n DESC, tag LIMIT 60",
  );
  return {
    categories: cats.rows.map((r) => ({ name: String(r.category), count: Number(r.n) })),
    tags: tags.rows.map((r) => ({ name: String(r.tag), count: Number(r.n) })),
  };
}

export const EXPORT_FORMAT = "martha-recipes";
export const EXPORT_VERSION = 1;

/** Full-fidelity dump: every recipe (including trashed) plus all revision history. */
export async function exportAll(db: Client) {
  const recipes = (await db.execute("SELECT * FROM recipes ORDER BY created_at")).rows.map(rowToRecipe);
  const revisions = (await db.execute("SELECT * FROM recipe_revisions ORDER BY id")).rows.map((r) => ({
    recipe_id: String(r.recipe_id),
    action: String(r.action),
    created_at: String(r.created_at),
    snapshot: JSON.parse(String(r.snapshot)),
  }));
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: new Date().toISOString(), recipes, revisions };
}

/**
 * Restore from an export file. Never destroys data: a recipe is written only if it
 * doesn't exist yet or the file's copy is newer; the replaced row is kept as a revision.
 */
export async function importAll(db: Client, data: any) {
  if (data?.format !== EXPORT_FORMAT || !Array.isArray(data.recipes)) {
    throw new Error("Not a Martha export file");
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
    };
    const existing = await getRecipe(db, id);
    if (!existing) {
      await db.batch([upsertStmt(incoming), revision(incoming, "import")], "write");
      created++;
    } else if (incoming.updated_at > existing.updated_at) {
      await db.batch([revision(existing, "pre-import"), upsertStmt(incoming), revision(incoming, "import")], "write");
      updated++;
    } else {
      skipped++;
    }
  }
  return { created, updated, skipped };
}
