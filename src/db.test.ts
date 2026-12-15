import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import * as db from "./db.ts";

const fresh = async () => {
  const c = createClient({ url: "file:" + join(mkdtempSync(join(tmpdir(), "martha-")), "t.db") });
  await db.ensureSchema(c);
  return c;
};

const pie = () =>
  db.normalizeInput({
    title: "  Mom's Apple Pie ",
    tags: ["Dessert", "dessert", "Holiday"],
    ingredients: ["6 apples", "", "1 crust"],
    instructions: ["Bake."],
    prep_minutes: "20",
    source_name: "Mom",
  });

test("normalizes input", () => {
  const x = pie();
  assert.equal(x.title, "Mom's Apple Pie");
  assert.deepEqual(x.tags, ["dessert", "holiday"]);
  assert.deepEqual(x.ingredients, ["6 apples", "1 crust"]);
  assert.equal(x.prep_minutes, 20);
  assert.throws(() => db.normalizeInput({ title: " " }));
});

test("create, search, update, soft-delete, restore, revisions", async () => {
  const c = await fresh();
  const r = await db.createRecipe(c, pie(), null);
  await db.createRecipe(c, db.normalizeInput({ title: "Chili", category: "Dinner", ingredients: ["beans"] }), null);

  assert.equal((await db.listRecipes(c, { q: "apples" })).length, 1);
  assert.equal((await db.listRecipes(c, { tag: "holiday" })).length, 1);
  assert.equal((await db.listRecipes(c, { category: "Dinner" })).length, 1);

  await db.updateRecipe(c, r.id, { ...pie(), notes: "Use Granny Smith", favorite: true }, null);
  assert.equal((await db.getRecipe(c, r.id))?.notes, "Use Granny Smith");
  assert.equal((await db.listRecipes(c))[0].id, r.id, "favorites sort first");

  await db.setDeleted(c, r.id, true, null);
  assert.equal((await db.listRecipes(c)).length, 1);
  assert.equal((await db.listRecipes(c, { deleted: true })).length, 1);
  await db.setDeleted(c, r.id, false, null);
  assert.equal((await db.listRecipes(c)).length, 2);

  const revs = await db.listRevisions(c, r.id);
  assert.deepEqual(revs.map((x) => x.action), ["restore", "delete", "update", "create"]);

  const f = await db.facets(c);
  assert.deepEqual(f.categories, [{ name: "Dinner", count: 1 }]);
});

test("credits who added and edited a recipe, and filters by contributor", async () => {
  const c = await fresh();
  const sue = await db.createUser(c, { email: "Sue@Example.com", name: "Aunt Sue", role: "editor" });
  const bob = await db.createUser(c, { email: "bob@example.com", name: "Bob", role: "editor" });
  const r = await db.createRecipe(c, pie(), sue.id);
  await db.createRecipe(c, db.normalizeInput({ title: "Chili" }), null);
  assert.equal(r.created_by_name, "Aunt Sue");

  const edited = await db.updateRecipe(c, r.id, { ...pie(), notes: "more cinnamon" }, bob.id);
  assert.equal(edited?.created_by_name, "Aunt Sue", "editing doesn't change who added it");
  assert.equal(edited?.updated_by_name, "Bob");

  assert.deepEqual((await db.listRecipes(c, { by: sue.id })).map((x) => x.title), ["Mom's Apple Pie"]);
  assert.deepEqual((await db.facets(c)).contributors, [{ id: sue.id, name: "Aunt Sue", count: 1 }]);
  assert.deepEqual((await db.listRevisions(c, r.id)).map((v) => v.user_name), ["Bob", "Aunt Sue"]);

  // Admin re-credit.
  const moved = await db.updateRecipe(c, r.id, pie(), null, bob.id);
  assert.equal(moved?.created_by_name, "Bob");
  // Snapshots don't carry joined display names.
  assert.equal("created_by_name" in (await db.listRevisions(c, r.id))[0].snapshot, false);
});

test("invite-only Google sign-in", async () => {
  const c = await fresh();
  const sue = await db.createUser(c, { email: "sue@example.com", name: "Aunt Sue", role: "editor" });
  await assert.rejects(db.createUser(c, { email: "SUE@example.com", name: "Dup", role: "editor" }), /already been added/);

  assert.equal(await db.userForGoogle(c, { sub: "g-stranger", email: "stranger@example.com" }), null, "not invited");

  const first = await db.userForGoogle(c, { sub: "g-sue", email: "sue@example.com", picture: "https://p/x.jpg" });
  assert.equal(first?.id, sue.id);
  assert.equal(first?.google_sub, "g-sue");
  assert.ok(first?.last_login_at);

  // Bound to that Google account now: a different account claiming the same email is refused.
  assert.equal(await db.userForGoogle(c, { sub: "g-impostor", email: "sue@example.com" }), null);
  // The bound account still works even if its email changed on Google's side.
  assert.equal((await db.userForGoogle(c, { sub: "g-sue", email: "sue.new@example.com" }))?.id, sue.id);

  await db.updateUser(c, sue.id, { disabled: true });
  assert.equal(await db.userForGoogle(c, { sub: "g-sue", email: "sue@example.com" }), null, "disabled");
  await db.updateUser(c, sue.id, { disabled: false, email: "sue2@example.com" });
  assert.equal((await db.getUser(c, sue.id))?.google_sub, null, "new email unbinds the old Google account");
  assert.equal((await db.userForGoogle(c, { sub: "g-sue2", email: "sue2@example.com" }))?.id, sue.id);
});

test("validates people input", () => {
  assert.throws(() => db.normalizeUserInput({ email: "nope", name: "x", role: "editor" }), /email/);
  assert.throws(() => db.normalizeUserInput({ email: "a@b.co", name: " ", role: "editor" }), /name/);
  assert.throws(() => db.normalizeUserInput({ email: "a@b.co", name: "A", role: "owner" }), /Role/);
  assert.deepEqual(db.normalizeUserInput({ name: "New" }, true), { name: "New" });
});

test("export -> import into an empty DB round-trips everything, users included", async () => {
  const a = await fresh();
  const sue = await db.createUser(a, { email: "sue@example.com", name: "Aunt Sue", role: "editor" });
  const r = await db.createRecipe(a, pie(), sue.id);
  await db.setDeleted(a, (await db.createRecipe(a, db.normalizeInput({ title: "Old" }), null)).id, true, null);
  const dump = JSON.parse(JSON.stringify(await db.exportAll(a)));
  assert.equal(dump.version, 2);

  const b = await fresh();
  assert.deepEqual(await db.importAll(b, dump), { created: 2, updated: 0, skipped: 0, usersAdded: 1 });
  assert.deepEqual(await db.getRecipe(b, r.id), await db.getRecipe(a, r.id));
  assert.equal((await db.getRecipe(b, r.id))?.created_by_name, "Aunt Sue");
  assert.equal((await db.listRecipes(b, { deleted: true })).length, 1);

  // Re-importing the same file changes nothing.
  assert.deepEqual(await db.importAll(b, dump), { created: 0, updated: 0, skipped: 2, usersAdded: 0 });
  await assert.rejects(db.importAll(b, { recipes: [] }));

  // Version-1 files (before accounts existed) still import.
  const v1 = { format: "martha-recipes", version: 1, recipes: [{ id: "old-1", title: "Gran's Bread", tags: [], ingredients: [], instructions: [] }] };
  assert.equal((await db.importAll(b, v1)).created, 1);
});

test("upgrades a database created before accounts existed", async () => {
  const c = createClient({ url: "file:" + join(mkdtempSync(join(tmpdir(), "martha-")), "old.db") });
  await c.execute(`CREATE TABLE recipes (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, category TEXT,
    cuisine TEXT, tags TEXT NOT NULL DEFAULT '[]', servings TEXT, prep_minutes INTEGER, cook_minutes INTEGER,
    total_minutes INTEGER, ingredients TEXT NOT NULL DEFAULT '[]', instructions TEXT NOT NULL DEFAULT '[]', notes TEXT,
    source_name TEXT, source_url TEXT, image_url TEXT, favorite INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, deleted_at TEXT)`);
  await c.execute(`CREATE TABLE recipe_revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, recipe_id TEXT NOT NULL,
    action TEXT NOT NULL, snapshot TEXT NOT NULL, created_at TEXT NOT NULL)`);
  await c.execute(`INSERT INTO recipes (id, title, created_at, updated_at) VALUES ('keep-me', 'Shortbread', 'x', 'x')`);
  await db.ensureSchema(c);
  const r = await db.getRecipe(c, "keep-me");
  assert.equal(r?.title, "Shortbread");
  assert.equal(r?.created_by, null);
  const u = await db.createUser(c, { email: "a@b.co", name: "A", role: "admin" });
  assert.equal((await db.updateRecipe(c, "keep-me", db.normalizeInput({ title: "Shortbread" }), u.id))?.updated_by_name, "A");
});
