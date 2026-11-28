import { likeAny, searchTerm } from "@/lib/search";
import { getClient } from "@/lib/supabase/client";
import { cleanLocalized, titleLocalized } from "@/lib/text-format";
import { pickLocalized } from "@/i18n/db-text";
import { t } from "@/i18n/translations";
import { priceStepRefusal } from "@/lib/price-step";
import { PAGE } from "@/lib/limits";
import { localizedOrNull, type Localized } from "@/lib/validation";
import {
  asPriceUnit,
  asSizeUnit,
  unitNumber,
  type PriceUnit,
  type SizeUnit,
} from "@/lib/units";

import { fetchArchivedBranches, type ArchivedBranch } from "./branches";
import { setItemStorePrice } from "./earnings";
import { setItemTags } from "./tags";

/**
 * A store's menu: sections holding items.
 *
 * ## Why this reads the tables rather than `api_v1_store_menu`
 *
 * The app reads its menu through that function, and should — it is a versioned
 * contract so the tables underneath can move without breaking shipped binaries.
 *
 * This does not, for a reason that is the mirror of it: the function returns
 * the menu **as a customer sees it**. Inactive items are filtered out, text is
 * already resolved to one locale, and there is no `sort_order` to edit. The
 * dashboard needs the opposite — everything, in every language, with the
 * columns a merchant sets. It is the editor of the thing the contract exposes,
 * so it works against the thing itself.
 */

export type MenuItem = {
  id: string;
  sectionId: string;
  slug: string;
  name: Localized;
  description: Localized;
  /** Minor units. Integer, always — see `lib/money.ts`. */
  price: number;
  imageUrl: string | null;
  isActive: boolean;
  sortOrder: number;
  /**
   * What the price buys, when the item is sold by weight or volume.
   *
   * Both null together or both set — `0095` refuses one without the other, so
   * `itemUnit` in `lib/units.ts` is the one place that decides an item "has a
   * unit" and no screen has to remember the pair travels together.
   */
  priceUnit: PriceUnit | null;
  unitQuantity: number | null;
  /**
   * How far one press of the customer's `+` or `−` moves, in `priceUnit`.
   *
   * Null for the plain whole-item stepper, which is most of the menu — and
   * which is what every item written before `0119` keeps. Set, it makes
   * `unitQuantity` a *floor* as well as a size: `(kg, 5, 5)` is a shop that
   * sells from five kilos, five at a time.
   */
  unitStep: number | null;
  /**
   * A display-only size — "900 g" on a bag of rice (`0262`). Both null or both
   * set (`menu_items_size_whole`). Not "Sold by": it prices and counts nothing.
   */
  sizeQuantity: number | null;
  sizeUnit: SizeUnit | null;
  /**
   * The tags on this dish, as ids into the vocabulary.
   *
   * Ids rather than rows: a tag's name, colour and position are properties of
   * the vocabulary and change on the Tags tab, so holding a copy here would
   * mean a dish showing the name a tag had when the menu was last fetched.
   * `useTagVocabulary` is the one place those are read from.
   */
  tagIds: string[];
};

export type MenuSection = {
  id: string;
  slug: string;
  title: Localized;
  /**
   * The aisle's tile picture when the shop's menu layout is Aisles —
   * `menu_sections.image_url`, 0190. Null shows its first pictured item.
   */
  imageUrl: string | null;
  /**
   * The aisle this is a sub-aisle of — `menu_sections.parent_id`, 0196. Null
   * for an aisle, and for every section of a restaurant. One level only: a
   * section with a parent never has sub-aisles of its own.
   */
  parentId: string | null;
  sortOrder: number;
  items: MenuItem[];
};

/**
 * An aisle and its sub-aisles, as the editor draws them.
 *
 * `fetchMenu` stays flat — every section, aisle or sub-aisle, in one list —
 * because most of what reads it (the item editor's picker, the branch strips,
 * the search's section titles) asks about *a* section by id and does not care
 * which level it is on. This is the one view that does.
 */
export type MenuAisle = MenuSection & { subAisles: MenuSection[] };

/**
 * The flat menu as aisles holding sub-aisles, each level in its own order.
 *
 * A sub-aisle whose aisle is not in the list — archived under it, which 0196
 * refuses but a row written around the trigger could still be — is drawn as an
 * aisle of its own rather than dropped: shown in the wrong place is a thing
 * somebody can see and fix, and not shown at all is not.
 */
export function menuTree(sections: MenuSection[]): MenuAisle[] {
  const ids = new Set(sections.map((section) => section.id));
  const bySort = (a: MenuSection, b: MenuSection) => a.sortOrder - b.sortOrder;
  return sections
    .filter((section) => !section.parentId || !ids.has(section.parentId))
    .sort(bySort)
    .map((aisle) => ({
      ...aisle,
      subAisles: sections
        .filter((section) => section.parentId === aisle.id)
        .sort(bySort),
    }));
}

/**
 * Whether a product may be placed in this section — the rule 0196 enforces,
 * asked here so the screens offer only what the database will take.
 *
 * Never on a section that has sub-aisles (there would be no pill to find it
 * under), and on an aisles shop never directly on an aisle. A product already
 * sitting somewhere this says no to stays there — the rule is for placements
 * from now on, not a sweep of what was there before it.
 */
export function canHoldProducts(
  section: MenuSection,
  sections: MenuSection[],
  layout: "list" | "aisles",
): boolean {
  if (sections.some((other) => other.parentId === section.id)) return false;
  return !(layout === "aisles" && !section.parentId);
}

/**
 * A section's name with its aisle's in front — "Dairy › Milk" — in every
 * language it has, for a picker where a bare "Milk" could be under any aisle.
 */
export function sectionPath(
  section: Pick<MenuSection, "title" | "parentId">,
  sections: MenuSection[],
): Localized {
  const parent = section.parentId
    ? sections.find((other) => other.id === section.parentId)
    : undefined;
  if (!parent) return section.title;
  const path: Localized = {};
  for (const [code, text] of Object.entries(section.title)) {
    const above = parent.title[code] ?? parent.title.en ?? "";
    path[code] = above ? `${above} › ${text}` : text;
  }
  return path;
}

/**
 * One store's whole menu.
 *
 * Not paginated, and for the same reason the store list is not: it is ordered
 * by `sort_order`, which a merchant sets by dragging, and reordering across a
 * page boundary is not a gesture that exists. A menu is also a bounded thing —
 * a shop with two thousand items has a different problem.
 */
export async function fetchMenu(storeId: string): Promise<MenuSection[]> {
  const { data, error } = await getClient()
    .from("menu_sections")
    .select(
      `id, slug, title, image_url, parent_id, sort_order,
       menu_items ( id, menu_section_id, slug, name, description, price,
                    image_url, is_active, sort_order, deleted_at,
                    price_unit, unit_quantity, unit_step,
                    size_quantity, size_unit,
                    menu_item_tag_links ( menu_item_tag_id ) )`,
    )
    .eq("store_id", storeId)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    // Capped, not paged. The note above says why a menu is not paginated — it
    // is dragged into order, and a position within a page is not a position in
    // a menu. This is that reasoning's other half: the assumption made
    // checkable, so a shop with two thousand items is a shop somebody is told
    // about rather than one quietly shown half its menu.
    .limit(PAGE.cap);

  if (error) throw new Error(`Could not read the menu: ${error.message}`);

  return (data ?? []).map((section) => ({
    id: section.id as string,
    slug: section.slug as string,
    title: (section.title as Localized) ?? {},
    imageUrl: (section.image_url as string | null) ?? null,
    // Absent on a database before 0196, which is every section an aisle.
    parentId: (section.parent_id as string | null) ?? null,
    sortOrder: section.sort_order as number,
    items: asArray(section.menu_items)
      // Filtered here rather than in the query: a `deleted_at` filter on an
      // embedded table removes the *child*, and PostgREST would happily return
      // a section with its archived items missing and no way to tell that from
      // a section with none.
      .filter((item) => item.deleted_at === null)
      .map(toItem)
      .sort((a, b) => a.sortOrder - b.sortOrder),
  }));
}

/**
 * Items matching a term, across the **whole** shop.
 *
 * ## Why this is a query and not a filter
 *
 * `fetchMenu` returns every section with its items, so filtering in the browser
 * would find the same rows today and be a habit that is wrong everywhere else:
 * on any list that pages, a client-side filter searches *what has been
 * downloaded*, and quietly cannot find the row on page four. A search that can
 * only find what you can already see is not a search.
 *
 * So it asks the database, and it asks about the columns a person would search
 * by. `->>` reaches inside the jsonb, and both languages are searched because
 * an operator who knows an item as كبة should find it by typing كبة.
 *
 * ## Why it comes back flat
 *
 * Results are items, not sections: what "Charcoal" matches is three dishes, and
 * grouping three results under three headings is chrome around nothing. It also
 * makes the mode change honest — a searched list cannot be dragged, because a
 * position within a set of matches is not a position in the menu.
 */
export type MenuMatches = {
  sections: {
    id: string;
    title: Localized;
    itemCount: number;
    /** Set on a sub-aisle — the result says which aisle it is in. */
    parentId: string | null;
  }[];
  items: MenuItem[];
};

/**
 * Everything in a shop that matches, sections as well as items.
 *
 * A menu is two kinds of thing and somebody searching "mezze" may want either —
 * the heading, to rename or archive it, or the dishes filed under it. Returning
 * only items means the section is unreachable by name, and the operator scrolls
 * the whole menu looking for a word the search box has already been told.
 *
 * The two queries go together rather than in sequence: they are independent,
 * and one round trip of latency is enough for one keystroke.
 */
export async function searchMenu(
  storeId: string,
  term: string,
): Promise<MenuMatches> {
  const [sections, items] = await Promise.all([
    searchMenuSections(storeId, term),
    searchMenuItems(storeId, term),
  ]);

  // A matching section brings its items with it.
  //
  // "Mezze" matching a heading means the operator meant that part of the menu,
  // and answering with the heading alone makes them clear the search and go
  // hunting for the very thing they asked about. So the items filed under a
  // matched section are pulled in as well.
  //
  // Merged rather than appended, because a dish can match on its own name *and*
  // sit in a matched section — "Hummus Beiruti" under "Cold mezze", searched
  // for "mezze" — and listing it twice would look like two dishes with the same
  // name, which is a real thing a menu can have.
  const extra = sections.length
    ? await itemsInSections(sections.map((section) => section.id))
    : [];

  const seen = new Set(items.map((item) => item.id));
  for (const item of extra) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }

  return { sections, items };
}

async function itemsInSections(sectionIds: string[]): Promise<MenuItem[]> {
  const { data, error } = await getClient()
    .from("menu_items")
    .select(
      `id, menu_section_id, slug, name, description, price,
       image_url, is_active, sort_order,
       price_unit, unit_quantity, unit_step, size_quantity, size_unit,
       menu_item_tag_links ( menu_item_tag_id )`,
    )
    .in("menu_section_id", sectionIds)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    .limit(PAGE.size);

  if (error) throw new Error(`Could not search the menu: ${error.message}`);
  return (data ?? []).map(toItem);
}

async function searchMenuSections(
  storeId: string,
  term: string,
): Promise<MenuMatches["sections"]> {
  const { data, error } = await getClient()
    .from("menu_sections")
    // The count comes back with the row, because a heading on its own says
    // nothing about whether it is the one you meant — "Cold mezze, 6 items" is
    // recognisable in a way "Cold mezze" is not.
    .select("id, title, parent_id, menu_items(count)")
    .eq("store_id", storeId)
    .is("deleted_at", null)
    // Quoted — a section called "Mezze, cold" would otherwise end the
    // condition at its comma and the whole filter would be refused. See
    // `lib/search.ts`.
    .or(likeAny(["title->>en", "title->>ar", "slug"], term))
    .order("sort_order", { ascending: true })
    .limit(PAGE.size);

  if (error) throw new Error(`Could not search the menu: ${error.message}`);

  return (data ?? []).map((row) => ({
    id: row.id as string,
    title: (row.title as Localized) ?? {},
    itemCount: countOf(row.menu_items),
    parentId: (row.parent_id as string | null) ?? null,
  }));
}

/** PostgREST returns an aggregate embed as `[{ count }]`, or nothing at all. */
function countOf(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  const first = value[0] as { count?: number } | undefined;
  return first?.count ?? 0;
}

async function searchMenuItems(
  storeId: string,
  term: string,
): Promise<MenuItem[]> {
  const { data, error } = await getClient()
    .from("menu_items")
    .select(
      `id, menu_section_id, slug, name, description, price,
       image_url, is_active, sort_order,
       price_unit, unit_quantity, unit_step, size_quantity, size_unit,
       menu_item_tag_links ( menu_item_tag_id )`,
    )
    .eq("store_id", storeId)
    // A bundle is in no section, so it has no place on the menu tab (`0204`).
    .eq("is_bundle", false)
    .is("deleted_at", null)
    .or(likeAny(["name->>en", "name->>ar", "description->>en", "slug"], term))
    .order("sort_order", { ascending: true })
    .limit(PAGE.size);

  if (error) throw new Error(`Could not search the menu: ${error.message}`);

  return (data ?? []).map(toItem);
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

export type MenuItemDraft = {
  storeId: string;
  sectionId: string;
  name: Localized;
  description: Localized;
  price: number;
  isActive: boolean;
  imageUrl: string | null;
  /** Null together — see `MenuItem`. */
  priceUnit: PriceUnit | null;
  unitQuantity: number | null;
  /** Null unless the item is stepped — see `MenuItem`. */
  unitStep: number | null;
  /** Display-only, null together — see `MenuItem`. */
  sizeQuantity: number | null;
  sizeUnit: SizeUnit | null;
  /** Ids from the tag vocabulary. Empty is a valid answer, not a missing one. */
  tagIds: string[];
  /**
   * What a markup shop is paid for it — the shop-wide row of
   * `item_store_prices` (`0262`), in the shop's currency. Null deletes it;
   * absent leaves it alone (the field is only on screen when something in
   * the shop is on markup).
   */
  storePrice?: number | null;
};

/**
 * Adds an item.
 *
 * `sort_order` is computed here rather than defaulted, because the column has
 * no default and "where it goes" is a question the caller can answer and the
 * database cannot: a new item belongs at the end of the section it was added
 * to.
 */
export async function createMenuItem(
  draft: MenuItemDraft,
  sortOrder: number,
): Promise<void> {
  const { data, error } = await getClient()
    .from("menu_items")
    .insert({
      store_id: draft.storeId,
      menu_section_id: draft.sectionId,
      // No `slug`. The trigger from migration 0070 derives it from the English
      // name and makes it unique inside the shop — which a client cannot do
      // without racing another tab.
      name: titleLocalized(draft.name),
      // Null when blank, never `{}` — see `localizedOrNull`. A description
      // is optional and the constraint accepts an absent one; it does not
      // accept an object with a locale missing.
      description: cleanLocalized(localizedOrNull(draft.description)),
      price: draft.price,
      is_active: draft.isActive,
      image_url: draft.imageUrl?.trim() || null,
      price_unit: draft.priceUnit,
      unit_quantity: draft.unitQuantity,
      unit_step: draft.unitStep,
      size_quantity: draft.sizeQuantity,
      size_unit: draft.sizeUnit,
      sort_order: sortOrder,
    })
    // The id comes back because the links need something to point at. It is
    // also the reason the tags are a second request: `menu_item_tag_links`
    // references a row that does not exist until this one returns.
    .select("id")
    .single();

  if (error) throw new Error(friendly(error.message, error));

  // A dish saved with no tags is the common case and costs nothing here.
  if (draft.tagIds.length > 0) {
    await setItemTags(data.id as string, draft.tagIds);
  }

  // A row of its own, staff-only (`0262`), so after the dish like the tags.
  if (draft.storePrice != null) {
    await setItemStorePrice(data.id as string, null, draft.storePrice);
  }
}

export type MenuItemPatch = Partial<Omit<MenuItemDraft, "storeId">> & {
  sortOrder?: number;
};

export async function updateMenuItem(
  id: string,
  patch: MenuItemPatch,
): Promise<void> {
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = titleLocalized(patch.name);
  if (patch.description !== undefined) {
    row.description = cleanLocalized(localizedOrNull(patch.description));
  }
  if (patch.price !== undefined) row.price = patch.price;
  if (patch.isActive !== undefined) row.is_active = patch.isActive;
  // Optional since migration 0153: null clears it, and blank is stored as null.
  if (patch.imageUrl !== undefined) {
    row.image_url = patch.imageUrl?.trim() || null;
  }
  // `null` is a value here — it is how a unit is cleared — so the check is
  // for the key being absent, not for the value being falsy.
  if (patch.priceUnit !== undefined) row.price_unit = patch.priceUnit;
  if (patch.unitQuantity !== undefined) {
    row.unit_quantity = patch.unitQuantity;
  }
  // And here — clearing the unit clears this too, so null is the value that
  // turns a stepped item back into a counted one.
  if (patch.unitStep !== undefined) row.unit_step = patch.unitStep;
  // Null clears a size; the two travel together (`menu_items_size_whole`).
  if (patch.sizeQuantity !== undefined) {
    row.size_quantity = patch.sizeQuantity;
  }
  if (patch.sizeUnit !== undefined) row.size_unit = patch.sizeUnit;
  if (patch.sortOrder !== undefined) row.sort_order = patch.sortOrder;
  // Moving a dish to another section of the same shop. The caller sends a
  // `sortOrder` with it — the end of the section it is joining — because the
  // position it had is a position among its old neighbours, and kept as it is
  // it would land wherever that number happens to fall among the new ones.
  if (patch.sectionId !== undefined) row.menu_section_id = patch.sectionId;

  // A patch may be tags only — a reorder is not, and neither is a switch — so
  // an empty row is a valid update with nothing to write rather than a bug.
  if (Object.keys(row).length > 0) {
    const { error } = await getClient()
      .from("menu_items")
      .update(row)
      .eq("id", id);
    if (error) throw new Error(friendly(error.message, error));
  }

  // After the row, deliberately. If the links fail, the dish is saved and its
  // tags are stale — which the operator can see and fix. The other order would
  // leave tags pointing at a dish whose name and price were never written.
  if (patch.tagIds !== undefined) {
    await setItemTags(id, patch.tagIds);
  }

  if (patch.storePrice !== undefined) {
    await setItemStorePrice(id, null, patch.storePrice);
  }
}

/**
 * Hides every live dish in these sections — one section, or an aisle with its
 * sub-aisles — in one statement. Returns how many it hid.
 *
 * ## Why one write, and why the filter is on the server
 *
 * The rows are chosen by the database at the moment of the write, not by the
 * list on screen: a dish somebody added a minute ago in another tab is hidden
 * too, because "hide everything in Breakfast" means everything. One statement
 * also means all or nothing — never half a section off sale because the
 * connection dropped on dish forty. The triggers behind a switch (the baskets
 * that drop the dish, `0249`/`0250`, and the `catalogue` broadcast, `0252`)
 * are per row, so they fire for each dish exactly as forty single switches
 * would.
 *
 * Showing has no twin here on purpose: switching a dish on can be refused for
 * that dish alone (a lira price still at 1 ل.ل, `0286`), and one refusal must
 * not keep the rest of the section hidden. So showing goes dish by dish
 * through `updateMenuItem`, where each refusal is named.
 */
export async function hideSectionItems(sectionIds: string[]): Promise<number> {
  if (sectionIds.length === 0) return 0;
  const { data, error } = await getClient()
    .from("menu_items")
    .update({ is_active: false })
    .in("menu_section_id", sectionIds)
    .eq("is_active", true)
    .is("deleted_at", null)
    .select("id");

  if (error) throw new Error(friendly(error.message, error));
  return data?.length ?? 0;
}

/** Soft, like everything with a `deleted_at`: order lines reference items. */
export async function archiveMenuItem(id: string): Promise<void> {
  const { error } = await getClient()
    .from("menu_items")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export type MenuSectionDraft = {
  storeId: string;
  title: Localized;
  /** Optional. */
  imageUrl?: string | null;
  /** The aisle it is a sub-aisle of; absent for an aisle (0196). */
  parentId?: string | null;
};

/**
 * Adds a section.
 *
 * No `slug`, for the same reason an item has none: the trigger from migration
 * 0071 derives it from the English title and makes it unique inside the shop,
 * which a client cannot do without racing another tab.
 */
export async function createMenuSection(
  draft: MenuSectionDraft,
  sortOrder: number,
): Promise<void> {
  const { error } = await getClient()
    .from("menu_sections")
    .insert({
      store_id: draft.storeId,
      title: titleLocalized(draft.title),
      image_url: draft.imageUrl ?? null,
      parent_id: draft.parentId ?? null,
      sort_order: sortOrder,
    });

  if (error) throw new Error(friendly(error.message, error));
}

export async function updateMenuSection(
  id: string,
  patch: { title?: Localized; imageUrl?: string | null },
): Promise<void> {
  const { error } = await getClient()
    .from("menu_sections")
    // `undefined` stays `undefined` — the key is then absent from the request
    // and the column is left alone. Coercing it to `null` would be a write, and
    // `title` is `not null`.
    .update({
      title:
        patch.title === undefined ? undefined : titleLocalized(patch.title),
      // Null is a value here — it takes the picture off.
      image_url: patch.imageUrl,
    })
    .eq("id", id);

  if (error) throw new Error(friendly(error.message, error));
}

/**
 * Archives an empty section.
 *
 * **Only an empty one**, and the check is repeated in the database (migration
 * 0072) rather than living here alone. Soft delete does not cascade — the
 * items would keep their `deleted_at` of null while their section had one — and
 * an item in an archived section is in a place neither the dashboard nor the
 * app will show it. It has not been deleted; it has been mislaid, which is
 * worse, because nothing reports it.
 *
 * So the items move first. The count is read back rather than assumed from the
 * list on screen, which may be a minute old.
 */
export async function archiveMenuSection(id: string): Promise<void> {
  const client = getClient();

  const { count, error: countError } = await client
    .from("menu_items")
    .select("id", { count: "exact", head: true })
    .eq("menu_section_id", id)
    .is("deleted_at", null);

  if (countError) throw new Error(countError.message);
  if (count && count > 0) {
    throw new Error(t("menu.sectionNotEmpty", { count }));
  }

  // The same for sub-aisles, which 0196's guard refuses for the same reason:
  // archived out from under them, they would be live and nowhere.
  const { count: subs, error: subError } = await client
    .from("menu_sections")
    .select("id", { count: "exact", head: true })
    .eq("parent_id", id)
    .is("deleted_at", null);

  if (subError) throw new Error(subError.message);
  if (subs && subs > 0) {
    throw new Error(t("menu.aisleNotEmpty", { count: subs }));
  }

  const { error } = await client
    .from("menu_sections")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) throw new Error(friendly(error.message, error));
}

// ---------------------------------------------------------------------------
// Aisles and sub-aisles (0196)
// ---------------------------------------------------------------------------

/**
 * Puts a section under another aisle, or — `parentId` null — makes it an aisle
 * of its own, at `sortOrder` among its new neighbours.
 *
 * A plain update: the triggers from 0196 are what decide whether it may go —
 * one level deep, one shop, and on an aisles shop no sub-aisle with products
 * turned back into a bare aisle — and `friendly` turns their refusals into
 * sentences.
 */
export async function moveMenuSection(
  id: string,
  parentId: string | null,
  sortOrder: number,
): Promise<void> {
  const { error } = await getClient()
    .from("menu_sections")
    .update({ parent_id: parentId, sort_order: sortOrder })
    .eq("id", id);

  if (error) throw new Error(friendly(error.message, error));
}

/**
 * A new aisle, with the given aisles moved under it as its sub-aisles,
 * products and all — `menu_group_aisles`, in one transaction.
 *
 * How a shop that already has Milk, Cheese and Eggs as aisles of their own
 * gathers them under Dairy & Eggs. The new aisle takes the place of the first
 * of them. Returns its id.
 */
export async function groupAisles(
  storeId: string,
  title: Localized,
  sectionIds: string[],
  imageUrl: string,
): Promise<string> {
  // The picture is required by the database since app migration 0261.
  const { data, error } = await getClient().rpc("menu_group_aisles", {
    p_store_id: storeId,
    p_title: titleLocalized(title),
    p_section_ids: sectionIds,
    p_image_url: imageUrl,
  });

  if (error) throw new Error(friendly(error.message, error));
  return data as string;
}

/**
 * A new sub-aisle under an aisle, holding every product that sat directly on
 * it — `menu_gather_loose_products`. Titled as the aisle is unless told
 * otherwise; split it further from there. Returns its id.
 *
 * What the products placed before 0196 need: they keep selling where they
 * are, but nothing new can join them, and a shop cannot be switched to the
 * Aisles layout while any are left.
 */
export async function gatherLooseProducts(
  sectionId: string,
  imageUrl: string,
  title?: Localized,
): Promise<string> {
  // The new sub-aisle's picture, required by the database since 0261.
  const { data, error } = await getClient().rpc("menu_gather_loose_products", {
    p_section_id: sectionId,
    p_title: title ? titleLocalized(title) : null,
    p_image_url: imageUrl,
  });

  if (error) throw new Error(friendly(error.message, error));
  return data as string;
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

export type SortUpdate = { id: string; sortOrder: number };

/**
 * The rows in a new order, and the smallest set of writes that gets them there.
 *
 * Positions are rewritten as 0…n rather than shuffled, so the stored order is
 * always the order on screen and never a set of gaps a later insert has to find
 * room in.
 *
 * ## Why only the rows that moved
 *
 * Dragging one row past two others changes three positions, not the whole list.
 * Writing every row would make a menu of forty items cost forty requests for a
 * change to three of them — and each of those requests is one more chance for
 * the half-applied state this cannot make atomic.
 *
 * ## Why this is a function rather than two loops in the screen
 *
 * Sections and items reorder identically, and the second copy of "which rows
 * changed" is where an off-by-one lives: it produces a list that looks right
 * until the page is reloaded, because the rows nobody wrote are still carrying
 * their old `sort_order` and only the server knows.
 *
 * An id in `ids` that names no row is skipped rather than throwing, and skipped
 * without leaving a gap behind it. It means the list moved under the drag, and
 * the refetch that follows is what settles it — refusing here would turn a
 * stale preview into an error dialog.
 */
export function applyOrder<T extends { id: string; sortOrder: number }>(
  rows: T[],
  ids: string[],
): { next: T[]; updates: SortUpdate[] } {
  // Two steps, and the order of them matters. Numbering while filtering lets a
  // skipped id consume a position, so one unknown id in the middle leaves a
  // hole at that index and shifts everything below it by one — a list that is
  // in the right order and numbered wrong, which is the failure this whole
  // function exists to avoid.
  const next = ids
    .flatMap((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return row ? [row] : [];
    })
    .map((row, index) => ({ ...row, sortOrder: index }));

  const updates = next.flatMap((row) => {
    const before = rows.find((candidate) => candidate.id === row.id);
    return before && before.sortOrder === row.sortOrder
      ? []
      : [{ id: row.id, sortOrder: row.sortOrder }];
  });

  return { next, updates };
}

/**
 * `applyOrder` for one level of the menu — the aisles, or one aisle's
 * sub-aisles — with the rest of the flat list carried through untouched.
 *
 * `applyOrder` returns only the rows it was given, which is right for one
 * section's items and wrong here: the optimistic update replaces the whole
 * menu, and a reorder of the aisles that returned only the aisles would drop
 * every sub-aisle off the screen until the refetch.
 */
export function applySectionOrder(
  sections: MenuSection[],
  ids: string[],
): { next: MenuSection[]; updates: SortUpdate[] } {
  const level = sections.filter((section) => ids.includes(section.id));
  const { next, updates } = applyOrder(level, ids);
  const moved = new Map(next.map((section) => [section.id, section]));
  return {
    next: sections.map((section) => moved.get(section.id) ?? section),
    updates,
  };
}

/**
 * Writes a new `sort_order` to each row that needs one.
 *
 * ## Why several requests rather than one
 *
 * PostgREST's bulk upsert is an `insert … on conflict do update`, so it has to
 * satisfy the insert first — every not-null column of every row, for a write
 * that means to touch one integer. The alternative is an RPC, and a
 * `security definer` function taking a table name is a wider hole than this
 * fixes.
 *
 * ## Why that is acceptable here, stated rather than assumed
 *
 * The writes are not atomic, so a dropped connection can leave the list half
 * reordered. Three things make that a nuisance instead of a fault:
 *
 * - **`sort_order` is presentation.** A half-applied order shows the rows in an
 *   odd sequence. It does not lose a row, mis-price one, or affect an order
 *   already placed.
 * - **It is idempotent.** The desired positions are absolute, not relative, so
 *   the same call can simply be made again — and the next drag rewrites them
 *   anyway.
 * - **The list is refetched either way**, on success and on failure. Whatever
 *   actually landed is what the operator sees, so the screen is never a more
 *   optimistic story than the database.
 *
 * Only the rows whose position actually changed are written, which is usually
 * the handful between where a row was and where it went.
 */
export async function setSortOrder(
  table: "menu_items" | "menu_sections",
  updates: SortUpdate[],
): Promise<void> {
  if (updates.length === 0) return;

  const client = getClient();
  const results = await Promise.all(
    updates.map(({ id, sortOrder }) =>
      client.from(table).update({ sort_order: sortOrder }).eq("id", id),
    ),
  );

  const failure = results.find((result) => result.error);
  if (failure?.error) throw new Error(friendly(failure.error.message));
}

/**
 * Turns a constraint violation into a sentence the operator can act on.
 *
 * The form checks these first and this should rarely be seen — but "rarely" is
 * not "never": a second tab, a stale list, an imported row. When it happens the
 * operator gets what to do rather than `menu_items_store_id_slug_key`.
 *
 * The constraint names are from migrations 0066 and 0067, and they are matched
 * loosely on purpose: a renamed constraint should degrade to the raw message,
 * not to a wrong explanation.
 */
function friendly(
  message: string,
  error?: { code?: string | null; details?: string | null } | null,
): string {
  const step = priceStepRefusal(error);
  if (step) return step;
  if (message.includes("slug_live_idx") || message.includes("store_id_slug")) {
    return t("dbError.duplicateSlug");
  }
  if (message.includes("_locales")) return t("dbError.missingLanguage");
  if (message.includes("price_positive")) return t("dbError.priceNegative");
  if (message.includes("_len")) return t("dbError.tooLong");
  // The refusals 0196 raises, matched on their own wording.
  if (message.includes("holds sub-aisles; put the product")) {
    return t("dbError.sectionHasSubAisles");
  }
  if (message.includes("goes in a sub-aisle, not directly")) {
    return t("dbError.needsSubAisle");
  }
  if (
    message.includes("is itself a sub-aisle") ||
    message.includes("has sub-aisles of its own")
  ) {
    return t("dbError.oneLevel");
  }
  if (message.includes("cannot become an aisle of its own")) {
    return t("dbError.subAisleHoldsProducts");
  }
  if (message.includes("restore it before putting a live sub-aisle")) {
    return t("dbError.aisleArchived");
  }
  if (message.includes("still holds") && message.includes("sub-aisle")) {
    return t("dbError.aisleHoldsSubAisles");
  }
  // 0261: an aisle or sub-aisle without a picture.
  if (message.includes("needs a picture")) {
    return t("dbError.needsPicture");
  }

  // Unrecognised. The raw Postgres message is ugly and *true*; a friendly
  // translation of an error nobody has read would be worse — it would say
  // something confident about a failure it does not understand.
  return message;
}

function toItem(row: Record<string, unknown>): MenuItem {
  return {
    id: row.id as string,
    sectionId: row.menu_section_id as string,
    slug: row.slug as string,
    name: (row.name as Localized) ?? {},
    description: (row.description as Localized) ?? {},
    price: row.price as number,
    imageUrl: (row.image_url as string | null) ?? null,
    isActive: row.is_active as boolean,
    priceUnit: asPriceUnit(row.price_unit),
    // `numeric` arrives as a string from PostgREST — it is arbitrary precision
    // and JSON has no type for that. Parsed once here rather than in each
    // screen, where the first one to forget would compare "500" to 500.
    unitQuantity: row.unit_quantity == null ? null : Number(row.unit_quantity),
    // `numeric` again — same string, same parse. A build reading a database
    // that predates `0119` sees the key missing, which is the plain stepper.
    unitStep: row.unit_step == null ? null : Number(row.unit_step),
    // `numeric` again (`0262`). Absent before it, which is no size.
    sizeQuantity: unitNumber(row.size_quantity as string | number | null),
    sizeUnit: asSizeUnit(row.size_unit),
    sortOrder: row.sort_order as number,
    // An embed with nothing in it comes back as `[]`, so an untagged dish and
    // a dish whose links were not asked for look identical here. Every read
    // that reaches `toItem` selects them, which is what makes the empty array
    // mean "no tags" rather than "not loaded".
    tagIds: asArray(row.menu_item_tag_links).map(
      (link) => link.menu_item_tag_id as string,
    ),
  };
}

function asArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (value && typeof value === "object")
    return [value as Record<string, unknown>];
  return [];
}

// ---------------------------------------------------------------------------
// The archive
// ---------------------------------------------------------------------------

/**
 * What a shop has put away.
 *
 * ## Why this needs a screen at all
 *
 * Archiving is soft everywhere in this product — order lines reference items
 * for ever, so a row is never removed — and until now the *only* consequence of
 * that was invisible. A section or a dish left the menu and there was nowhere
 * it went: no list of it, no way back, and no answer to "where did Signature
 * plates go" beyond re-creating it under a name the slug index would then
 * refuse. A soft delete with no view of what it holds is a hard delete that
 * costs storage.
 *
 * ## Withdrawn options are in here too, and they are a different mechanism
 *
 * `option_groups` and `item_options` have no `deleted_at` — migration 0019 is
 * explicit that `is_active` is how they are withdrawn, and that two ways to say
 * "gone" would be two places to check. So the archive reads two kinds of
 * absence and says so on screen rather than flattening them into one word: a
 * dish is *archived*, a choice is *withdrawn*, and only one of those can be
 * undone from the tab it normally lives on.
 */
export type ArchivedSection = {
  id: string;
  title: Localized;
  archivedAt: string;
};

export type ArchivedItem = {
  id: string;
  name: Localized;
  price: number;
  imageUrl: string | null;
  archivedAt: string;
  sectionTitle: Localized;
  /** Whether the section it would return to is itself archived. */
  sectionArchived: boolean;
};

export type WithdrawnGroup = {
  id: string;
  title: Localized;
  /** One of the items it is asked on — the row says "and N others". */
  itemName: Localized;
  /** How many items ask it. Zero is possible and is worth showing. */
  itemCount: number;
};

export type WithdrawnOption = {
  id: string;
  name: Localized;
  price: number;
  groupTitle: Localized;
  itemName: Localized;
  itemCount: number;
};

export type Archive = {
  sections: ArchivedSection[];
  items: ArchivedItem[];
  groups: WithdrawnGroup[];
  options: WithdrawnOption[];
  /**
   * Closed branches.
   *
   * Fetched through `api/branches.ts` rather than spelled out below, so the
   * `branches` column names stay in the one file that owns them. It is here
   * rather than in a query of its own because an operator hunting for something
   * that has gone does not know which table it was in — the same argument that
   * put withdrawn questions on this screen next to archived dishes.
   */
  branches: ArchivedBranch[];
};

/**
 * Everything one shop has put away, in one read.
 *
 * Four queries rather than one join: they are four different questions about
 * three tables, and the join that answered all of them at once would return a
 * row per option per group per item and be un-picked apart in the browser.
 * They run together, so it is one round trip's worth of waiting.
 *
 * **Archived items carry their section's state**, because it decides whether
 * they can come back: restoring a dish into an archived section is the mislaid
 * state `archiveMenuSection` exists to prevent, and the screen has to be able
 * to say so before the operator presses the button rather than after.
 *
 * ## The search asks the database, all five times
 *
 * An archive is the one list here that only grows — nothing in this product is
 * deleted — so it is where "scroll until you see it" stops working first, and
 * the thing being hunted for is by definition old. Filtering the fetched rows
 * would search what was *read*, which is the wrong half of that on five reads
 * that are capped.
 *
 * Each kind is searched by its own name, in both languages. A withdrawn choice
 * is matched on its own name rather than on its question's: somebody hunting
 * for "Extra garlic" types that, and the question it answers is what the row
 * then tells them.
 */
export async function fetchArchive(
  storeId: string,
  search?: string | null,
): Promise<Archive> {
  const client = getClient();
  const term = searchTerm(search);

  // Alongside the four below rather than after them: it is one more independent
  // question about the same shop, and awaiting it separately would add a round
  // trip's wait to a screen that already pays for one.
  const branches = fetchArchivedBranches(storeId, term);

  // Built rather than inlined, so the term can be applied to each: a filter
  // added to a query literal inside `Promise.all` would have to be repeated in
  // five branches, which is five places to forget one.
  let sectionQuery = client
    .from("menu_sections")
    .select("id, title, deleted_at")
    .eq("store_id", storeId)
    .not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false })
    .limit(PAGE.cap);
  if (term) {
    sectionQuery = sectionQuery.or(
      likeAny(["title->>en", "title->>ar", "slug"], term),
    );
  }

  let itemQuery = client
    .from("menu_items")
    .select(
      "id, name, price, image_url, deleted_at, menu_sections!inner ( title, deleted_at )",
    )
    .eq("store_id", storeId)
    .not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false })
    .limit(PAGE.cap);
  if (term) {
    itemQuery = itemQuery.or(likeAny(["name->>en", "name->>ar", "slug"], term));
  }

  let groupQuery = client
    .from("option_groups")
    .select(
      `id, title, is_active,
       menu_item_option_group_links ( menu_items ( name ) )`,
    )
    .eq("store_id", storeId)
    .eq("is_active", false)
    .limit(PAGE.cap);
  if (term) {
    groupQuery = groupQuery.or(likeAny(["title->>en", "title->>ar"], term));
  }

  let optionQuery = client
    .from("item_options")
    .select(
      `id, name, price, is_active,
       option_groups!inner ( title, store_id,
         menu_item_option_group_links ( menu_items ( name ) ) )`,
    )
    .eq("option_groups.store_id", storeId)
    .eq("is_active", false)
    .limit(PAGE.cap);
  if (term) {
    optionQuery = optionQuery.or(likeAny(["name->>en", "name->>ar"], term));
  }

  const [sections, items, groups, options] = await Promise.all([
    sectionQuery,
    itemQuery,
    groupQuery,
    optionQuery,
  ]);

  for (const result of [sections, items, groups, options]) {
    if (result.error) {
      throw new Error(`Could not read the archive: ${result.error.message}`);
    }
  }

  return {
    sections: (sections.data ?? []).map((row) => ({
      id: row.id as string,
      title: (row.title as Localized) ?? {},
      archivedAt: row.deleted_at as string,
    })),
    items: (items.data ?? []).map((row) => {
      const section = one(row.menu_sections);
      return {
        id: row.id as string,
        name: (row.name as Localized) ?? {},
        price: row.price as number,
        imageUrl: (row.image_url as string | null) ?? null,
        archivedAt: row.deleted_at as string,
        sectionTitle: (section?.title as Localized) ?? {},
        sectionArchived: section?.deleted_at != null,
      };
    }),
    groups: (groups.data ?? []).map((row) => ({
      id: row.id as string,
      title: (row.title as Localized) ?? {},
      itemName: firstItemName(row.menu_item_option_group_links),
      itemCount: asArray(row.menu_item_option_group_links).length,
    })),
    options: (options.data ?? []).map((row) => {
      const group = one(row.option_groups);
      return {
        id: row.id as string,
        name: (row.name as Localized) ?? {},
        price: row.price as number,
        groupTitle: (group?.title as Localized) ?? {},
        itemName: firstItemName(group?.menu_item_option_group_links),
        itemCount: asArray(group?.menu_item_option_group_links).length,
      };
    }),
    // Awaited here rather than in the destructure above, so its own rejection
    // message survives — the loop above rewrites the other four into one
    // sentence, and "could not read the branches" is more use than that.
    branches: await branches,
  };
}

/**
 * Puts a dish back on the menu.
 *
 * **Refuses when its section is archived**, and the check is here rather than
 * only in the screen: a restored dish in an archived section has a `deleted_at`
 * of null inside a section that does not, so neither the dashboard nor the app
 * would list it. It has not been restored; it has been mislaid — the same
 * failure `archiveMenuSection` guards from the other direction, and the reason
 * that function moves items out before it archives anything.
 *
 * The section is read back rather than trusted from the list on screen, which
 * may be a minute old.
 */
export async function restoreMenuItem(id: string): Promise<void> {
  const client = getClient();

  const { data, error: lookup } = await client
    .from("menu_items")
    .select("menu_sections!inner ( title, deleted_at )")
    .eq("id", id)
    .single();

  if (lookup) throw new Error(lookup.message);

  const section = one(data?.menu_sections);
  if (section?.deleted_at != null) {
    throw new Error(
      t("archive.sectionGoneFirst", {
        name: pickLocalized((section.title as Localized) ?? {}),
      }),
    );
  }

  const { error } = await client
    .from("menu_items")
    .update({ deleted_at: null })
    .eq("id", id);

  if (error) throw new Error(friendly(error.message, error));
}

/**
 * Puts a section back.
 *
 * Nothing to check: a section can only be archived once it is empty of live
 * items, so the one that comes back is the one that went away. Its dishes are
 * restored individually, which is also the only honest order — some of them
 * were archived on purpose before the section was.
 */
export async function restoreMenuSection(id: string): Promise<void> {
  const { error } = await getClient()
    .from("menu_sections")
    .update({ deleted_at: null })
    .eq("id", id);

  if (error) throw new Error(friendly(error.message, error));
}

/**
 * PostgREST hands an embedded to-one back as an object, and sometimes as an
 * array of one — which of the two depends on how it read the relationship.
 * Both mean the same thing here, and a screen should not have to know which it
 * got.
 */
/**
 * The name of one item a question is asked on, for a row that has room for one.
 *
 * A common question is asked on many and the row says "and N others" beside
 * this; a question asked on none — every link removed, the group kept — gives
 * an empty name, which the screen renders as its own state rather than as a
 * blank.
 */
function firstItemName(links: unknown): Localized {
  const item = one(asArray(links)[0]?.menu_items);
  return (item?.name as Localized) ?? {};
}

function one(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return value[0] as Record<string, unknown>;
  if (value && typeof value === "object")
    return value as Record<string, unknown>;
  return undefined;
}
