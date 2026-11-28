import { isMissingColumn } from "@/features/settings/api/app-settings";
import { PAGE } from "@/lib/limits";
import { likeAny, searchTerm } from "@/lib/search";
import { getClient } from "@/lib/supabase/client";
import { t } from "@/i18n/translations";
import { titleLocalized } from "@/lib/text-format";
import type { Localized } from "@/lib/validation";

/**
 * Categories — the tiles on the app's home screen.
 *
 * A category is what a customer picks before they pick a shop, so the list is
 * short, changes rarely, and every row is seen by everyone. That combination is
 * why the dashboard edits them at all: getting one wrong is cheap to do and
 * expensive to leave.
 *
 * ## `sort_order` is the whole point of the row
 *
 * The app orders by it — as the primary order on a browse screen, and as the
 * tiebreak everywhere else, because the seed created its rows in one migration
 * with identical timestamps and without it the grid would reshuffle between
 * loads. So reordering here is not decoration; it is the only thing that
 * decides what a customer sees first.
 *
 * ## And it is now the only thing that decides
 *
 * `is_featured` used to promote a category ahead of the drag order. Migration
 * 0086 dropped it: two levers on one outcome have to be read together to
 * predict anything, and this one was set on a row whose effect showed up on
 * another screen. Dragging shows the result while it happens; a switch did not.
 */

export type CategoryKind = {
  id: string;
  name: Localized;
};

export type Category = {
  id: string;
  slug: string;
  kindId: string;
  name: Localized;
  isActive: boolean;
  /**
   * Whether a shop in this category shows its menu's section tabs.
   *
   * Off for the ones that are booked rather than browsed — laundry, a car wash
   * — whose "menu" is a handful of lines that fit on one screen. Defaults on,
   * because the flag exists to switch off the exceptions.
   */
  hasMenuNav: boolean;
  sortOrder: number;
  /**
   * The category's own mark, in the app's category strip — `0123`.
   *
   * A real picture, shown at 36pt as itself. **Required** since the migration
   * that added `categories_icon_required`: a live category without one is
   * refused on every insert and update, so the strip never draws a gap. Typed
   * as nullable only because that check is `not valid` — a legacy row may still
   * arrive without one, and the editor has to be able to open it to add one.
   *
   * The empty-state glyph, its background and the shop page's text colour
   * that used to sit beside this (`0117`, `0124`) are gone — their columns
   * were dropped, so none of them is a per-category setting any more.
   */
  iconUrl: string | null;
  /**
   * Its picture while the app's Christmas edition is on (`0295`). Optional:
   * null shows `iconUrl` at Christmas too. Uploaded once, so turning the
   * edition on and off changes the whole category row without anybody
   * re-uploading anything.
   *
   * `undefined` on a database without 0295, which hides the field.
   */
  christmasIconUrl: string | null | undefined;
  /**
   * How many live shops are in this category.
   *
   * Read with the row rather than on demand, for the reason `archiveCategory`
   * below already half-implements: `stores.category_id` is `not null` and
   * references this row, so archiving one that still has shops is *refused*.
   * The count was therefore a fact the operator could only discover by trying
   * — an error message where a label would have done. On the row it is
   * something to plan around instead of something to be stopped by.
   *
   * Archived shops are excluded, because they are what the refusal excludes:
   * the number on the row and the number in the refusal have to be the same
   * number, or the label is worse than nothing.
   */
  usedBy: number;
  /**
   * How many switched-on shops are listed under this category and no other
   * live one: what hiding it takes off the app (`0266`). Not `usedBy`, which
   * counts main categories for the archive refusal.
   */
  hidesShops: number;
};

// `stores ( count )` is an aggregate embed — one row per category carrying how
// many stores point at it. The `deleted_at` filter on the embed is applied to
// the *stores* before they are counted, which is what keeps archived shops out
// of the total without dropping empty categories from the list (an inner join
// would have done exactly that).
//
// `!category_id` because `0136` gave PostgREST a second way from a category to
// its shops — through `store_categories` — and an embed with two candidate
// relationships is refused as ambiguous. This counts shops whose *main*
// category this is, which is what `archiveCategory` refuses on.
const COLUMNS = `id, slug, category_kind_id, name,
   is_active, has_menu_nav, sort_order,
   icon_url, christmas_icon_url,
   stores!category_id ( count )`;
/** Before 0295, so the list still opens on a database that has not had it. */
const COLUMNS_BEFORE_0295 = COLUMNS.replace(", christmas_icon_url", "");

/**
 * There is no picture, deliberately.
 *
 * `0010` added an `image_url` override for the day a merchant supplied
 * something better than the app's drawn artwork; `0075` removed it, for the
 * reason `0010` had already written down — a photograph at seventy points reads
 * as a smudge, and twelve of them read as noise. The drawn set is the designed
 * artwork, not a placeholder. An uploader here would have offered a decision
 * with no visible consequence anywhere.
 */

/**
 * Every category, or the ones matching a term.
 *
 * The term goes into the query rather than filtering the rows already here.
 * This list is short enough that either would find the same thing today, and
 * that is exactly why it is worth doing properly: a client-side filter is a
 * habit that is wrong on every list that pages, where it searches what has been
 * *downloaded* and silently cannot find the rest.
 *
 * Both languages, because an operator who knows a tile as مطاعم should find it
 * by typing مطاعم.
 */
export async function fetchCategories(
  search?: string | null,
): Promise<Category[]> {
  const term = searchTerm(search);
  const read = (columns: string) => {
    let query = getClient()
      .from("categories")
      .select(columns)
      .is("deleted_at", null)
      // On the embed, not on this row — see `COLUMNS`.
      .is("stores.deleted_at", null);

    // `likeAny` rather than an interpolated string: a category called
    // "Cafes, bakeries" would otherwise end the condition at the comma and the
    // whole filter would be refused. See `lib/search.ts`.
    if (term) {
      query = query.or(likeAny(["name->>en", "name->>ar", "slug"], term));
    }

    return (
      query
        .order("sort_order", { ascending: true })
        // Capped, not paged — the order is `sort_order`, which an operator
        // sets by dragging, and a position within a page is not a position on
        // the home screen. `fetchStores` writes the argument out in full.
        .limit(PAGE.cap)
        .returns<Record<string, unknown>[]>()
    );
  };

  let supportsChristmas = true;
  let { data, error } = await read(COLUMNS);
  if (error && isMissingColumn(error)) {
    supportsChristmas = false;
    ({ data, error } = await read(COLUMNS_BEFORE_0295));
  }

  if (error) throw new Error(`Could not read the categories: ${error.message}`);

  // An error here is a database without `0266` yet: every count reads as zero
  // and the confirmation falls back to its general sentence.
  const { data: reach } = await getClient().rpc(
    "api_v1_shops_only_in_category",
  );
  const hides = new Map(
    ((reach ?? []) as { category_id: string; shops: number }[]).map((row) => [
      row.category_id,
      row.shops,
    ]),
  );

  return (data ?? []).map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
    kindId: row.category_kind_id as string,
    name: (row.name as Localized) ?? {},
    isActive: row.is_active as boolean,
    hasMenuNav: row.has_menu_nav as boolean,
    sortOrder: row.sort_order as number,
    iconUrl: (row.icon_url as string | null) ?? null,
    christmasIconUrl: supportsChristmas
      ? ((row.christmas_icon_url as string | null) ?? null)
      : undefined,
    usedBy: countOf(row.stores),
    hidesShops: hides.get(row.id as string) ?? 0,
  }));
}

/**
 * PostgREST returns an aggregate embed as `[{ count: n }]`, and as `[]` when
 * there is nothing to count — so the empty case is an absent row rather than a
 * zero. Read defensively: a shape mismatch here would put "On undefined shops"
 * on a row, which looks like the screen is broken rather than like the data is.
 *
 * The same helper `api/tags.ts`, `api/menu.ts` and `api/promotions.ts` each
 * carry, and for the same reason. Four copies is a smell; extracting it is a
 * change to three files nobody asked about, and this is not the commit for it.
 */
function countOf(value: unknown): number {
  if (Array.isArray(value)) {
    const first = value[0] as { count?: number } | undefined;
    return first?.count ?? 0;
  }
  if (value && typeof value === "object") {
    return (value as { count?: number }).count ?? 0;
  }
  return 0;
}

/** The kinds a category can belong to. A handful of rows, changed by migration. */
export async function fetchCategoryKinds(): Promise<CategoryKind[]> {
  const { data, error } = await getClient()
    .from("category_kinds")
    .select("id, name")
    .order("slug", { ascending: true });

  if (error) throw new Error(error.message);

  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: (row.name as Localized) ?? {},
  }));
}

/*
 * The character rule, applied here as well as in the field — and never case.
 *
 * Not a duplicate of the form's rule — a second layer under it. `LocalizedField`
 * filters as somebody types, which is the half that makes the rule *visible*;
 * `cleanLocalized` is the half that makes it *true*. The wizard, a future
 * import and any screen written next all arrive here, and a rule
 * enforced only by a component is a rule the next component does not have.
 *
 * Names are stored in Title Case — "MILK BASED" is saved as "Milk Based" —
 * through `titleLocalized`, for the same reason: the field applies it as the
 * operator types, and this is what makes it hold for every other way in. See
 * `lib/text-format.ts`.
 */

export type CategoryDraft = {
  kindId: string;
  name: Localized;
  isActive: boolean;
  hasMenuNav: boolean;
  /** Required — see `Category.iconUrl` and `requireIcon` below. */
  iconUrl: string | null;
  /**
   * Optional — see `Category.christmasIconUrl`. `undefined` is not sent, for
   * a database without 0295.
   */
  christmasIconUrl?: string | null;
};

export async function createCategory(
  draft: CategoryDraft,
  sortOrder: number,
): Promise<void> {
  requireIcon(draft.iconUrl);

  const { error } = await getClient()
    .from("categories")
    .insert({
      category_kind_id: draft.kindId,
      name: titleLocalized(draft.name),
      is_active: draft.isActive,
      has_menu_nav: draft.hasMenuNav,
      icon_url: draft.iconUrl,
      ...(draft.christmasIconUrl !== undefined && {
        christmas_icon_url: blankToNull(draft.christmasIconUrl),
      }),
      sort_order: sortOrder,
      // No `slug`: the trigger from migration 0071 derives one from the English
      // name and makes it unique, which a client cannot do without racing.
    });

  if (error) throw new Error(friendly(error.message));
}

export type CategoryPatch = Partial<CategoryDraft> & { sortOrder?: number };

export async function updateCategory(
  id: string,
  patch: CategoryPatch,
): Promise<void> {
  const row: Record<string, unknown> = {};
  if (patch.kindId !== undefined) row.category_kind_id = patch.kindId;
  if (patch.name !== undefined) row.name = titleLocalized(patch.name);
  if (patch.isActive !== undefined) row.is_active = patch.isActive;
  if (patch.hasMenuNav !== undefined) row.has_menu_nav = patch.hasMenuNav;
  // Present means "set it to this", so a present-but-empty icon is a request
  // to clear a required field and is refused before it is sent. Absent means
  // "leave it" — and a legacy row that has none will still be refused by the
  // database on any update, which `friendly` turns into the same sentence.
  if (patch.iconUrl !== undefined) {
    requireIcon(patch.iconUrl);
    row.icon_url = patch.iconUrl;
  }
  if (patch.christmasIconUrl !== undefined) {
    row.christmas_icon_url = blankToNull(patch.christmasIconUrl);
  }
  if (patch.sortOrder !== undefined) row.sort_order = patch.sortOrder;

  const { error } = await getClient()
    .from("categories")
    .update(row)
    .eq("id", id);
  if (error) throw new Error(friendly(error.message));
}

/**
 * Archives a category.
 *
 * Soft, like every lifecycle table here — and with more reason than most:
 * `stores.category_id` is `not null` and references this, so a hard delete
 * would either be refused by the database or take shops with it. Archiving
 * removes the tile from the app and leaves every shop where it was.
 *
 * The shops are the thing to say out loud, and the count is read back rather
 * than assumed from a list that may be a minute old.
 */
export async function archiveCategory(id: string): Promise<void> {
  const client = getClient();

  const { count, error: countError } = await client
    .from("stores")
    .select("id", { count: "exact", head: true })
    .eq("category_id", id)
    .is("deleted_at", null);

  if (countError) throw new Error(countError.message);
  if (count && count > 0) {
    throw new Error(t("categories.stillHasShops", { count }));
  }

  const { error } = await client
    .from("categories")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) throw new Error(friendly(error.message));
}

/**
 * Writes a new `sort_order` to each row that needs one.
 *
 * The same shape as the menu's, and for the same reasons — see `setSortOrder`
 * in `api/menu.ts` for why this is several requests rather than one, and why
 * that is acceptable for a column that decides presentation and nothing else.
 */
export async function setCategoryOrder(
  updates: { id: string; sortOrder: number }[],
): Promise<void> {
  if (updates.length === 0) return;

  const client = getClient();
  const results = await Promise.all(
    updates.map(({ id, sortOrder }) =>
      client.from("categories").update({ sort_order: sortOrder }).eq("id", id),
    ),
  );

  const failure = results.find((result) => result.error);
  if (failure?.error) throw new Error(friendly(failure.error.message));
}

/**
 * Refuses a category with no icon, before the database has to.
 *
 * `categories_icon_required` is the rule; this is the same rule said early, in
 * the operator's language rather than as a constraint name. Blank counts as
 * missing because the check trims — a URL of spaces is not a picture.
 *
 * Archiving does not come through here and must not: the constraint lets any
 * row be archived, image or not, so a legacy category without one can still be
 * retired.
 */
function requireIcon(iconUrl: string | null | undefined): void {
  if (!iconUrl || iconUrl.trim() === "") {
    throw new Error(t("categories.iconRequired"));
  }
}

/** Blank is "none", as the app reads it. */
function blankToNull(url: string | null): string | null {
  return url && url.trim() !== "" ? url : null;
}

/** Turns a constraint violation into a sentence the operator can act on. */
function friendly(message: string): string {
  // Before `slug` and friends, since the name is specific and those are not.
  if (message.includes("categories_icon_required")) {
    return t("categories.iconRequired");
  }
  if (message.includes("slug")) return t("dbError.duplicateSlug");
  if (message.includes("_locales")) return t("dbError.missingLanguage");
  if (message.includes("_len")) return t("dbError.tooLong");
  return message;
}
