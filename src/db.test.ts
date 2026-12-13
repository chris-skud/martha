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
  const r = await db.createRecipe(c, pie());
  await db.createRecipe(c, db.normalizeInput({ title: "Chili", category: "Dinner", ingredients: ["beans"] }));

  assert.equal((await db.listRecipes(c, { q: "apples" })).length, 1);
  assert.equal((await db.listRecipes(c, { tag: "holiday" })).length, 1);
  assert.equal((await db.listRecipes(c, { category: "Dinner" })).length, 1);

  await db.updateRecipe(c, r.id, { ...pie(), notes: "Use Granny Smith", favorite: true });
  assert.equal((await db.getRecipe(c, r.id))?.notes, "Use Granny Smith");
  assert.equal((await db.listRecipes(c))[0].id, r.id, "favorites sort first");

  await db.setDeleted(c, r.id, true);
  assert.equal((await db.listRecipes(c)).length, 1);
  assert.equal((await db.listRecipes(c, { deleted: true })).length, 1);
  await db.setDeleted(c, r.id, false);
  assert.equal((await db.listRecipes(c)).length, 2);

  const revs = await db.listRevisions(c, r.id);
  assert.deepEqual(revs.map((x) => x.action), ["restore", "delete", "update", "create"]);

  const f = await db.facets(c);
  assert.deepEqual(f.categories, [{ name: "Dinner", count: 1 }]);
});

test("export -> import into an empty DB round-trips everything", async () => {
  const a = await fresh();
  const r = await db.createRecipe(a, pie());
  await db.setDeleted(a, (await db.createRecipe(a, db.normalizeInput({ title: "Old" }))).id, true);
  const dump = JSON.parse(JSON.stringify(await db.exportAll(a)));

  const b = await fresh();
  assert.deepEqual(await db.importAll(b, dump), { created: 2, updated: 0, skipped: 0 });
  assert.deepEqual(await db.getRecipe(b, r.id), await db.getRecipe(a, r.id));
  assert.equal((await db.listRecipes(b, { deleted: true })).length, 1);

  // Re-importing the same file changes nothing.
  assert.deepEqual(await db.importAll(b, dump), { created: 0, updated: 0, skipped: 2 });
  await assert.rejects(db.importAll(b, { recipes: [] }));
});
