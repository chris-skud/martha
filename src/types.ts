// Recipe shape. Loosely modeled on TheMealDB (title/category/area/tags/source/thumb),
// but with ingredients/instructions as ordered lists instead of strIngredient1..20.
// Lines beginning with "## " in ingredients/instructions are section headings.
export type RecipeInput = {
  title: string;
  description?: string | null;
  category?: string | null;
  cuisine?: string | null;
  tags: string[];
  servings?: string | null;
  prep_minutes?: number | null;
  cook_minutes?: number | null;
  total_minutes?: number | null;
  ingredients: string[];
  instructions: string[];
  notes?: string | null;
  source_name?: string | null;
  source_url?: string | null;
  image_url?: string | null;
  favorite?: boolean;
};

export type Recipe = RecipeInput & {
  id: string;
  favorite: boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};
