import { test } from "node:test";
import assert from "node:assert/strict";
import { extractRecipe, parseDuration, decodeEntities } from "./scrape.ts";

const page = (ld: unknown, extra = "") =>
  `<html><head><title>Life story | Blog</title>${extra}
   <script type="application/ld+json">${typeof ld === "string" ? ld : JSON.stringify(ld)}</script></head>
   <body><div class="ad">BUY STUFF</div><p>My grandmother once...</p></body></html>`;

test("parses ISO durations", () => {
  assert.equal(parseDuration("PT1H30M"), 90);
  assert.equal(parseDuration("P0DT0H20M"), 20);
  assert.equal(parseDuration("PT90M"), 90);
  assert.equal(parseDuration("P1D"), 1440);
  assert.equal(parseDuration("PT0S"), null);
  assert.equal(parseDuration("20 minutes"), null);
});

test("decodes entities, including double-encoded", () => {
  assert.equal(decodeEntities("Mom&#39;s &amp; &frac12; cup &amp;#8217;"), "Mom's & ½ cup ’");
});

test("finds a Recipe inside @graph (Yoast / WP Recipe Maker style)", () => {
  const r = extractRecipe(
    page({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebPage", name: "x" },
        {
          "@type": ["Recipe"],
          name: "Grandma&#39;s Meatloaf",
          recipeIngredient: ["2 lb ground beef", " 1 <b>onion</b>, diced "],
          recipeInstructions: [
            {
              "@type": "HowToSection",
              name: "Loaf",
              itemListElement: [
                { "@type": "HowToStep", text: "Mix everything." },
                { "@type": "HowToStep", text: "Shape &amp; bake." },
              ],
            },
            { "@type": "HowToSection", name: "Glaze", itemListElement: [{ "@type": "HowToStep", text: "Brush on ketchup." }] },
          ],
          recipeYield: ["6", "6 servings"],
          prepTime: "PT15M",
          cookTime: "PT1H",
          recipeCategory: ["Dinner", "Dinner"],
          keywords: "beef, Comfort Food",
          image: [{ "@type": "ImageObject", url: "https://cdn.example.com/meatloaf.jpg" }],
        },
      ],
    }),
    "https://blog.example.com/meatloaf",
  );
  assert.ok(r && !r.partial);
  const x = r.recipe;
  assert.equal(x.title, "Grandma's Meatloaf");
  assert.deepEqual(x.ingredients, ["2 lb ground beef", "1 onion, diced"]);
  assert.deepEqual(x.instructions, ["## Loaf", "Mix everything.", "Shape & bake.", "## Glaze", "Brush on ketchup."]);
  assert.equal(x.servings, "6 servings");
  assert.equal(x.total_minutes, 75);
  assert.equal(x.category, "Dinner");
  assert.deepEqual(x.tags, ["beef", "comfort food"]);
  assert.equal(x.image_url, "https://cdn.example.com/meatloaf.jpg");
  assert.equal(x.source_name, "blog.example.com");
});

test("handles a single instruction blob and relative image", () => {
  const r = extractRecipe(
    page(
      [{ "@type": "Recipe", name: "Toast", recipeIngredient: ["bread"], recipeInstructions: "<p>Toast it.</p><p>Butter it.</p>", image: "/img/toast.jpg" }],
      `<meta property="og:site_name" content="Toasty">`,
    ),
    "https://toast.example/r/1",
  );
  assert.deepEqual(r?.recipe.instructions, ["Toast it.", "Butter it."]);
  assert.equal(r?.recipe.image_url, "https://toast.example/img/toast.jpg");
  assert.equal(r?.recipe.source_name, "Toasty");
});

test("tolerates raw newlines inside JSON strings (invalid JSON some CMSes emit)", () => {
  const ld = `{"@type":"Recipe","name":"Soup","recipeIngredient":["water"],"recipeInstructions":"Boil.\n\nServe."}`;
  assert.deepEqual(extractRecipe(page(ld), "https://x.example/")?.recipe.instructions, ["Boil. Serve."]);
});

test("picks the largest of several image sizes", () => {
  const imgs = (image: unknown) =>
    extractRecipe(page({ "@type": "Recipe", name: "x", recipeIngredient: ["a"], image }), "https://x.example/")?.recipe.image_url;
  assert.equal(imgs(["https://x.example/a.jpg?fit=225%2C126", "https://x.example/a.jpg?fit=320%2C180", "https://x.example/a.jpg"]), "https://x.example/a.jpg");
  assert.equal(imgs(["https://x.example/a-150x150.jpg", "https://x.example/a-1200x800.jpg"]), "https://x.example/a-1200x800.jpg");
  assert.equal(imgs([{ url: "https://x.example/s.jpg", width: 300 }, { url: "https://x.example/l.jpg", width: 1600 }]), "https://x.example/l.jpg");
});

test("falls back to og tags when there's no structured data", () => {
  const r = extractRecipe(
    `<html><head><meta property="og:title" content="Nana's Pie"><meta property="og:image" content="https://x.example/pie.jpg"></head></html>`,
    "https://x.example/pie",
  );
  assert.equal(r?.partial, true);
  assert.equal(r?.recipe.title, "Nana's Pie");
  assert.equal(r?.recipe.image_url, "https://x.example/pie.jpg");
});

test("sorts lines from a page with no Recipe markup (old CMS article)", () => {
  const html = `<html><head><title>Family Site - Nana's Stuffing | Stuffing | Sides</title>
    <meta property="og:image" content="https://x.example/images/logo/site_logo.jpg">
    <script type="application/ld+json">{"@type":"Article","headline":"Nana&#39;s Stuffing","image":{"url":"https://x.example/"}}</script></head>
    <body><nav>Home</nav><section class="article-content" itemprop="articleBody">
      <p>2 tablespoons butter<br />1 pound sausage, cut into 1/2 inch pieces<br />3 cups chopped onions<br />Salt and pepper</p>
      <p>Heat oven to 350° F.<br /><br />Melt butter in a large skillet. Add sausage and cook until brown.&nbsp; Add onions.</p>
      <p>Makes 10 – 12 servings.</p>
      <p>&nbsp;<br /><b>THE CORN BREAD</b><br />Heat oven to 400° F.<br />1½ cups yellow cornmeal<br />2 eggs, lightly beaten<br />
         Stir everything together and bake until golden, 35 minutes.<br />Adapted from Somebody</p>
      <div><div>Katherine</div></div>
    </section><footer>1 Copyright line that is not a recipe</footer></body></html>`;
  const r = extractRecipe(html, "https://x.example/stuffing/nanas-stuffing");
  assert.ok(r && r.guessed && !r.partial);
  const x = r.recipe;
  assert.equal(x.title, "Nana's Stuffing");
  assert.equal(x.image_url, null, "site logo is not a recipe photo");
  assert.equal(x.servings, "10 – 12 servings");
  assert.deepEqual(x.ingredients, [
    "2 tablespoons butter", "1 pound sausage, cut into 1/2 inch pieces", "3 cups chopped onions", "Salt and pepper",
    "## The Corn Bread", "1½ cups yellow cornmeal", "2 eggs, lightly beaten",
  ]);
  assert.deepEqual(x.instructions, [
    "Heat oven to 350° F.", "Melt butter in a large skillet. Add sausage and cook until brown. Add onions.",
    "## The Corn Bread", "Heat oven to 400° F.", "Stir everything together and bake until golden, 35 minutes.",
  ]);
  assert.equal(x.notes, "Adapted from Somebody\nKatherine");
});

test("cleans site names out of a fallback title", () => {
  const r = extractRecipe(`<html><head><meta property="og:site_name" content="Cookery"><title>Cookery - Plain Toast | Breakfast</title></head></html>`, "https://c.example/t");
  assert.equal(r?.recipe.title, "Plain Toast");
  assert.equal(r?.guessed, false);
});
