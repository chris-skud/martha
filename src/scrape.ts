import type { RecipeInput } from "./types.ts";

// Nearly every recipe site (WordPress Recipe Maker, Tasty, Yoast, AllRecipes, NYT, BBC...)
// embeds a schema.org/Recipe object as JSON-LD for Google's rich results. That block is the
// recipe without the life story, ads and popups, so we read it and ignore the rest of the page.
// This is the same primary strategy used by recipe-scrapers (Python) and similar libraries.

export type ScrapeResult = { recipe: RecipeInput; partial: boolean };

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  frac12: "½", frac14: "¼", frac34: "¾", deg: "°", hellip: "…", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", times: "×", eacute: "é", egrave: "è", ntilde: "ñ", reg: "®", copy: "©",
};

export function decodeEntities(s: string): string {
  // Twice, because some sites double-encode (&amp;#39;).
  for (let i = 0; i < 2; i++) {
    s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  }
  return s;
}

/** Strip tags, decode entities, collapse whitespace. */
export function clean(v: unknown): string {
  if (v == null) return "";
  let s = String(v);
  s = s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:a|b|i|u|em|strong|span|sup|sub|small|mark)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  return s.replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

/** ISO-8601 duration (PT1H30M, P0DT0H20M, PT90M) -> minutes. */
export function parseDuration(v: unknown): number | null {
  if (typeof v === "number") return v > 0 ? Math.round(v) : null;
  if (typeof v !== "string") return null;
  const m = v.trim().match(/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m) return null;
  const [, d, h, min, s] = m.map((x) => (x ? parseFloat(x) : 0)) as number[];
  const total = Math.round(d * 1440 + h * 60 + min + s / 60);
  return total > 0 ? total : null;
}

const asArray = <T>(v: T | T[] | undefined | null): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

function hasType(node: any, type: string): boolean {
  return asArray(node?.["@type"]).some((t) => typeof t === "string" && t.replace(/^.*[/:]/, "") === type);
}

/** Depth-first search for the first schema.org Recipe node in parsed JSON-LD. */
export function findRecipeNode(node: any, depth = 0): any {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = findRecipeNode(n, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (hasType(node, "Recipe")) return node;
  for (const key of ["@graph", "mainEntity", "mainEntityOfPage", "itemListElement", "item"]) {
    const found = findRecipeNode(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function parseJsonLd(text: string): any {
  const body = text
    .trim()
    .replace(/^\/\*\s*<!\[CDATA\[\s*\*\//, "")
    .replace(/\/\*\s*\]\]>\s*\*\/$/, "")
    .replace(/^<!--/, "")
    .replace(/-->$/, "");
  try {
    return JSON.parse(body);
  } catch {
    // Some CMSes emit raw newlines/tabs inside JSON strings, which is invalid JSON.
    try {
      return JSON.parse(body.replace(/[\u0000-\u001f]+/g, " "));
    } catch {
      return null;
    }
  }
}

function instructionLines(v: any, out: string[] = [], depth = 0): string[] {
  if (v == null || depth > 6) return out;
  if (typeof v === "string") {
    // A single blob: split on <li>/<p>/newlines, falling back to the whole thing.
    const parts = v
      .split(/<\/?(?:li|p|br)[^>]*>|\n+/i)
      .map(clean)
      .filter(Boolean);
    out.push(...parts);
    return out;
  }
  if (Array.isArray(v)) {
    for (const x of v) instructionLines(x, out, depth + 1);
    return out;
  }
  if (typeof v === "object") {
    if (hasType(v, "HowToSection")) {
      const name = clean(v.name);
      if (name) out.push(`## ${name}`);
      instructionLines(v.itemListElement ?? v.steps, out, depth + 1);
      return out;
    }
    if (v.itemListElement) {
      instructionLines(v.itemListElement, out, depth + 1);
      return out;
    }
    const text = clean(v.text ?? v.name ?? v.description);
    if (text) out.push(text);
  }
  return out;
}

/** Rough width guess for ranking: explicit width, else a size hint in the URL, else "original". */
function imageWidth(url: string, declared: unknown): number {
  const w = Number(declared);
  if (w > 0) return w;
  const hint =
    url.match(/[?&](?:fit|resize|w|width)=(\d+)/i) ?? url.match(/-(\d{2,4})x\d{2,4}\.(?:jpe?g|png|webp)/i);
  return hint ? Number(hint[1]) : 4000;
}

/** Sites often list several sizes; pick the largest. */
function bestImage(v: any): string | null {
  let best: string | null = null, bestW = -1;
  for (const x of asArray(v)) {
    let url: unknown = x, width: unknown;
    if (x && typeof x === "object") {
      url = x.url ?? x.contentUrl;
      width = x.width;
    }
    if (typeof url !== "string" || !url) continue;
    const w = imageWidth(url, width);
    if (w > bestW) [best, bestW] = [url, w];
  }
  return best;
}

function yieldText(v: any): string | null {
  const items = asArray(v).map(clean).filter(Boolean);
  if (!items.length) return null;
  // Prefer "4 servings" over a bare "4" when both are given.
  return items.find((s) => /[a-z]/i.test(s)) ?? items[0];
}

function joinList(v: any): string | null {
  const items = asArray(v).map(clean).filter(Boolean);
  return items.length ? [...new Set(items)].join(", ") : null;
}

function keywordsToTags(v: any): string[] {
  const raw = asArray(v).flatMap((k) => clean(k).split(","));
  const tags = raw.map((t) => t.trim().toLowerCase()).filter((t) => t && t.length <= 40);
  return [...new Set(tags)].slice(0, 12);
}

function absolutize(u: string | null, base: string): string | null {
  if (!u) return null;
  try {
    return new URL(u, base).toString();
  } catch {
    return null;
  }
}

function metaContent(html: string, prop: string): string | null {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)\\s*=\\s*["']${prop}["'][^>]*>`,
    "i",
  );
  const tag = html.match(re)?.[0];
  const content = tag?.match(/content\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
  return content ? clean(content) : null;
}

export function recipeFromNode(node: any, pageUrl: string, siteName: string | null): RecipeInput {
  const ingredients = asArray(node.recipeIngredient ?? node.ingredients).map(clean).filter(Boolean);
  const prep = parseDuration(node.prepTime);
  const cook = parseDuration(node.cookTime);
  const total = parseDuration(node.totalTime) ?? (prep || cook ? (prep ?? 0) + (cook ?? 0) : null);
  return {
    title: clean(node.name ?? node.headline) || "Untitled recipe",
    description: clean(node.description) || null,
    category: joinList(node.recipeCategory),
    cuisine: joinList(node.recipeCuisine),
    tags: keywordsToTags(node.keywords),
    servings: yieldText(node.recipeYield ?? node.yield),
    prep_minutes: prep,
    cook_minutes: cook,
    total_minutes: total,
    ingredients,
    instructions: instructionLines(node.recipeInstructions),
    notes: null,
    source_name: siteName ?? clean(asArray(node.publisher)[0]?.name) ?? null,
    source_url: pageUrl,
    image_url: absolutize(bestImage(node.image ?? node.thumbnailUrl), pageUrl),
  };
}

/** Pure HTML -> recipe extraction (no network), so it can be unit tested. */
export function extractRecipe(html: string, pageUrl: string): ScrapeResult | null {
  const host = (() => {
    try {
      return new URL(pageUrl).hostname.replace(/^www\./, "");
    } catch {
      return null;
    }
  })();
  const siteName = metaContent(html, "og:site_name") ?? host;

  const scripts = html.matchAll(
    /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const m of scripts) {
    const node = findRecipeNode(parseJsonLd(m[1]));
    if (node) {
      const recipe = recipeFromNode(node, pageUrl, siteName);
      if (recipe.ingredients.length || recipe.instructions.length) {
        return { recipe, partial: !recipe.ingredients.length || !recipe.instructions.length };
      }
    }
  }

  // No structured data: hand back what we can so the user can fill in the rest.
  const title = metaContent(html, "og:title") ?? clean(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  if (!title) return null;
  return {
    partial: true,
    recipe: {
      title,
      description: metaContent(html, "og:description") ?? metaContent(html, "description"),
      tags: [],
      ingredients: [],
      instructions: [],
      source_name: siteName,
      source_url: pageUrl,
      image_url: absolutize(metaContent(html, "og:image"), pageUrl),
    },
  };
}

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

export async function scrapeUrl(url: string): Promise<ScrapeResult> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("That doesn't look like a URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Only http(s) URLs are supported");
  const res = await fetch(u.toString(), { headers: BROWSER_HEADERS, redirect: "follow" });
  if (!res.ok) {
    throw new Error(
      `The site answered ${res.status}` +
        (res.status === 403 || res.status === 429 || res.status === 503
          ? ". It blocks automated requests; use the Martha bookmarklet on that page instead."
          : ""),
    );
  }
  const html = await res.text();
  const result = extractRecipe(html, res.url || u.toString());
  if (!result || (result.partial && /just a moment|attention required|access denied|are you a robot/i.test(result.recipe.title))) {
    throw new Error("Couldn't find a recipe on that page. If it opens fine in your browser, use the Martha bookmarklet there.");
  }
  return result;
}
