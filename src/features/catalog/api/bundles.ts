import { PAGE } from "@/lib/limits";
import { likeAny } from "@/lib/search";
import { getClient } from "@/lib/supabase/client";
import { cleanLocalized, titleLocalized } from "@/lib/text-format";
import { pickLocalized } from "@/i18n/db-text";
import { t } from "@/i18n/translations";
import { priceStepRefusal } from "@/lib/price-step";
import { localizedOrNull, type Localized } from "@/lib/validation";

/**
 * Bundles — several of a shop's dishes sold together at one price (`0204`).
 *
 * A bundle is a `menu_items` row with `is_bundle` set and no section, so from
 * the basket onwards it is a dish: the app adds it, prices it per branch and
 * orders it the way it does any other. What makes it a bundle is the list of
 * dishes inside it, `bundle_items`, which the app shows, sums for the
 * struck-through "bought separately" figure, and copies onto the order line.
 *
 * Having no section is what keeps it off the menu tabs — the app's and this
 * dashboard's — so bundles are listed and edited here, on their own tab.
 */

/**
 * One answer fixed on a dish in a bundle — "Small" on the pizza (app `0291`).
 * The team picks it; the customer does not.
 */
export type BundleChoice = {
  id: string;
  name: string;
  /** Its brand price, minor units of the shop's currency. */
  price: number;
  /**
   * The answer and its question both switched on. One that is not takes the
   * bundle out of the app (`bundle_is_sellable`), as a dish switched off does.
   */
  isActive: boolean;
};

/** One dish inside a bundle. */
export type BundleItem = {
  /**
   * The row's own key in the editor. Not the dish: the same dish may be in a
   * bundle twice, made two ways — a small pizza and a large one (`0291`).
   */
  key: string;
  menuItemId: string;
  /** Its name, for the row and the picker. */
  label: string;
  /** Its brand price, minor units of the shop's currency. */
  price: number;
  quantity: number;
  /** The answers fixed on it, in its own question order. */
  choices: BundleChoice[];
  /** The dish itself switched on and not archived, whatever its answers. */
  dishOnSale: boolean;
  /**
   * Switched on and not archived, and every fixed answer still on. A bundle
   * holding a dish that is not is refused by `bundle_is_sellable` everywhere
   * a customer could meet it, so the screens say so rather than calling the
   * bundle Live.
   */
  onSale: boolean;
};

/** "Pizza (Small, Extra cheese)" — a dish with its fixed answers, as the app names it. */
export function itemLabel(item: Pick<BundleItem, "label" | "choices">): string {
  if (item.choices.length === 0) return item.label;
  return `${item.label} (${item.choices.map((choice) => choice.name).join(", ")})`;
}

export type Bundle = {
  id: string;
  storeId: string;
  storeName: string;
  /** The shop's currency — every price here is in it. */
  currencyCode: string;
  name: Localized;
  description: Localized | null;
  imageUrl: string | null;
  /** The bundle's own price, which is what a customer is charged. */
  price: number;
  isActive: boolean;
  startsAt: string | null;
  endsAt: string | null;
  sortOrder: number;
  items: BundleItem[];
};

export type BundleDraft = {
  storeId: string;
  name: Localized;
  description: Localized | null;
  imageUrl: string | null;
  price: number;
  isActive: boolean;
  startsAt: string | null;
  endsAt: string | null;
  items: { menuItemId: string; quantity: number; optionIds: string[] }[];
};

const COLUMNS = `id, store_id, name, description, image_url, price, is_active,
   starts_at, ends_at, sort_order,
   stores ( name, currency_code ),
   bundle_items!bundle_items_bundle_id_fkey ( id, menu_item_id, quantity, sort_order,
     dish:menu_items!bundle_items_menu_item_id_fkey ( name, price, is_active, deleted_at ),
     bundle_item_options ( item_options ( id, name, price, is_active, sort_order,
       option_groups ( is_active, sort_order ) ) ) )`;

/**
 * Every live bundle, every shop — or those matching a term.
 *
 * Capped, not paged, for the same reason promotions are: the order is the
 * operator's, and a position within a page is not one.
 */
export async function fetchBundles(
  search: string,
  storeId?: string,
): Promise<Bundle[]> {
  let query = getClient()
    .from("menu_items")
    .select(COLUMNS)
    .eq("is_bundle", true)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(PAGE.cap);

  // One shop's, for its own Bundles tab; every shop's on the catalogue's.
  if (storeId) query = query.eq("store_id", storeId);

  const term = search.trim();
  if (term) query = query.or(likeAny(["name->>en", "name->>ar", "slug"], term));

  const { data, error } = await query;
  if (error) throw new Error(`Could not read the bundles: ${error.message}`);

  return (data ?? []).map((row) => toBundle(row as Record<string, unknown>));
}

/** A row as PostgREST returns it, to the shape the screens use. */
export function toBundle(row: Record<string, unknown>): Bundle {
  const store = firstOf(row.stores);
  const links = Array.isArray(row.bundle_items)
    ? (row.bundle_items as Record<string, unknown>[])
    : [];

  return {
    id: row.id as string,
    storeId: row.store_id as string,
    storeName: store ? pickLocalized((store.name as Localized) ?? {}) : "",
    currencyCode: (store?.currency_code as string | undefined) ?? "",
    name: (row.name as Localized | null) ?? {},
    description: (row.description as Localized | null) ?? null,
    imageUrl: (row.image_url as string | null) ?? null,
    price: (row.price as number | null) ?? 0,
    isActive: Boolean(row.is_active),
    startsAt: (row.starts_at as string | null) ?? null,
    endsAt: (row.ends_at as string | null) ?? null,
    sortOrder: (row.sort_order as number | null) ?? 0,
    items: [...links]
      .sort(
        (a, b) =>
          ((a.sort_order as number | null) ?? 0) -
          ((b.sort_order as number | null) ?? 0),
      )
      .map((link, index) => {
        const dish = firstOf(link.dish);
        const choices = toChoices(link.bundle_item_options);
        // No row at all reads as off sale: the app would not find it either.
        const dishOnSale = Boolean(dish?.is_active) && dish?.deleted_at == null;
        return {
          key: (link.id as string | undefined) ?? `row-${index}`,
          menuItemId: link.menu_item_id as string,
          label: dish ? pickLocalized((dish.name as Localized) ?? {}) : "",
          price: (dish?.price as number | null) ?? 0,
          quantity: (link.quantity as number | null) ?? 1,
          choices,
          dishOnSale,
          onSale: dishOnSale && choices.every((choice) => choice.isActive),
        };
      }),
  };
}

/**
 * A bundle row's fixed answers, in the order the customer's sheet would ask
 * them: the question's place, then the answer's. The link's own position on
 * the dish is not in this read; the app's reader uses it, and a question
 * placed differently on one dish only changes the order the names are listed.
 */
function toChoices(value: unknown): BundleChoice[] {
  const rows = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  return rows
    .map((row) => firstOf(row.item_options))
    .filter((option): option is Record<string, unknown> => option !== null)
    .map((option) => {
      const group = firstOf(option.option_groups);
      return {
        choice: {
          id: option.id as string,
          name: pickLocalized((option.name as Localized) ?? {}),
          price: (option.price as number | null) ?? 0,
          isActive: Boolean(option.is_active) && Boolean(group?.is_active),
        },
        groupOrder: (group?.sort_order as number | null) ?? 0,
        order: (option.sort_order as number | null) ?? 0,
      };
    })
    .sort((a, b) => a.groupOrder - b.groupOrder || a.order - b.order)
    .map((entry) => entry.choice);
}

/** One row's price with its fixed answers — what the basket would charge for it. */
export function itemUnitPrice(
  item: Pick<BundleItem, "price" | "choices">,
): number {
  return item.choices.reduce((sum, choice) => sum + choice.price, item.price);
}

/**
 * What the dishes inside cost one by one, made the way the bundle says — the
 * figure the app strikes through (`api_v1_branch_bundles`' `separatePrice`).
 */
export function separatePrice(
  items: readonly Pick<BundleItem, "price" | "quantity" | "choices">[],
): number {
  return items.reduce(
    (sum, item) => sum + itemUnitPrice(item) * item.quantity,
    0,
  );
}

/**
 * The dishes keeping a bundle out of the app — `bundle_is_sellable`'s rule for
 * the shop as a whole. A branch hiding one of them takes it off sale at that
 * branch only, which the branch's own menu shows.
 */
export function offSaleItems(bundle: Pick<Bundle, "items">): BundleItem[] {
  return bundle.items.filter((item) => !item.onSale);
}

/** The names of the switched-on bundles a dish is in, for its warnings. */
export function liveBundlesWith(
  bundles: readonly Bundle[],
  dishId: string,
): string[] {
  return bundles
    .filter(
      (bundle) =>
        bundle.isActive &&
        bundle.items.some((item) => item.menuItemId === dishId),
    )
    .map((bundle) => pickLocalized(bundle.name));
}

/** The bundle's own columns, from a draft. */
export function toColumns(draft: BundleDraft): Record<string, unknown> {
  return {
    name: titleLocalized(draft.name),
    // Null when blank, never `{}` — see `localizedOrNull`.
    description: cleanLocalized(localizedOrNull(draft.description ?? {})),
    image_url: draft.imageUrl?.trim() || null,
    price: draft.price,
    starts_at: draft.startsAt,
    ends_at: draft.endsAt,
  };
}

/**
 * A new bundle: the row, then its dishes, then switched on.
 *
 * Written hidden first, the way a promotion is, so a bundle is never on offer
 * without its contents: the app would refuse it anyway (`bundle_is_sellable`),
 * but a row that is "Live" here and missing in the app is a puzzle for whoever
 * reads the list. A failure on the dishes archives the half-made row.
 */
export async function createBundle(
  draft: BundleDraft,
  sortOrder: number,
): Promise<string> {
  const client = getClient();

  const { data, error } = await client
    .from("menu_items")
    .insert({
      ...toColumns(draft),
      store_id: draft.storeId,
      menu_section_id: null,
      is_bundle: true,
      is_active: false,
      sort_order: sortOrder,
    })
    .select("id")
    .single();
  if (error) throw new Error(friendly(error.message, error));

  const id = data.id as string;
  try {
    await setBundleItems(id, draft.items);
  } catch (failure) {
    await client
      .from("menu_items")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", id);
    throw failure;
  }

  if (draft.isActive) {
    const { error: liveError } = await client
      .from("menu_items")
      .update({ is_active: true })
      .eq("id", id);
    if (liveError) throw new Error(friendly(liveError.message, liveError));
  }

  return id;
}

/** What an edit changed. A field left out is left as it is on the row. */
export type BundlePatch = Partial<Omit<BundleDraft, "storeId">>;

export async function updateBundle(
  id: string,
  patch: BundlePatch,
): Promise<void> {
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = titleLocalized(patch.name);
  if (patch.description !== undefined) {
    row.description = cleanLocalized(localizedOrNull(patch.description ?? {}));
  }
  if (patch.imageUrl !== undefined) {
    row.image_url = patch.imageUrl?.trim() || null;
  }
  if (patch.price !== undefined) row.price = patch.price;
  if (patch.isActive !== undefined) row.is_active = patch.isActive;
  if (patch.startsAt !== undefined) row.starts_at = patch.startsAt;
  if (patch.endsAt !== undefined) row.ends_at = patch.endsAt;

  if (Object.keys(row).length > 0) {
    const { error } = await getClient()
      .from("menu_items")
      .update(row)
      .eq("id", id);
    if (error) throw new Error(friendly(error.message, error));
  }

  if (patch.items !== undefined) await setBundleItems(id, patch.items);
}

/** The switch in the row, on its own. */
export async function setBundleActive(
  id: string,
  isActive: boolean,
): Promise<void> {
  const { error } = await getClient()
    .from("menu_items")
    .update({ is_active: isActive })
    .eq("id", id);
  if (error) throw new Error(friendly(error.message, error));
}

/** The whole list in one call — `api_v1_set_bundle_items`, atomic. */
async function setBundleItems(
  id: string,
  items: BundleDraft["items"],
): Promise<void> {
  const { error } = await getClient().rpc("api_v1_set_bundle_items", {
    p_bundle_id: id,
    p_items: items.map((item) => ({
      menuItemId: item.menuItemId,
      quantity: item.quantity,
      optionIds: item.optionIds,
    })),
  });
  if (error) throw new Error(friendly(error.message, error));
}

/** Soft, like a dish: order lines reference it. */
export async function archiveBundle(id: string): Promise<void> {
  const { error } = await getClient()
    .from("menu_items")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw new Error(error.message);
}

export async function setBundleOrder(
  updates: readonly { id: string; sortOrder: number }[],
): Promise<void> {
  const client = getClient();
  for (const update of updates) {
    const { error } = await client
      .from("menu_items")
      .update({ sort_order: update.sortOrder })
      .eq("id", update.id);
    if (error) throw new Error(error.message);
  }
}

/** A dish that can go in a bundle, for the picker. */
export type BundleDish = { id: string; label: string; price: number };

/**
 * One shop's dishes matching a term — never another bundle, which `0204`
 * refuses inside a bundle, and never a switched-off dish, which would keep the
 * bundle out of the app from the moment it is saved.
 */
export async function searchBundleDishes(
  term: string,
  storeId: string,
): Promise<BundleDish[]> {
  let query = getClient()
    .from("menu_items")
    .select("id, name, price")
    .eq("store_id", storeId)
    .eq("is_bundle", false)
    .eq("is_active", true)
    .is("deleted_at", null)
    .order("sort_order", { ascending: true })
    .limit(50);

  const cleaned = term.trim();
  if (cleaned) query = query.or(likeAny(["name->>en", "name->>ar"], cleaned));

  const { data, error } = await query;
  if (error) throw new Error(`Could not search dishes: ${error.message}`);

  return (data ?? []).map((row) => ({
    id: row.id as string,
    label: pickLocalized((row.name as Localized) ?? {}),
    price: (row.price as number | null) ?? 0,
  }));
}

/** What each branch charges for this bundle where it says anything — `branch_item_prices`. */
export async function fetchBundleBranchPrices(
  id: string,
): Promise<Record<string, number>> {
  const { data, error } = await getClient()
    .from("branch_item_prices")
    .select("branch_id, price")
    .eq("menu_item_id", id);
  if (error) throw new Error(`Could not read branch prices: ${error.message}`);

  return Object.fromEntries(
    (data ?? []).map((row) => [row.branch_id as string, row.price as number]),
  );
}

function firstOf(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    return (value[0] as Record<string, unknown> | undefined) ?? null;
  }
  if (value && typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return null;
}

/** A constraint name, to a sentence. */
export function friendly(
  message: string,
  error?: { code?: string | null; details?: string | null } | null,
): string {
  const step = priceStepRefusal(error);
  if (step) return step;
  // `api_v1_set_bundle_items` refusing a dish's fixed answers (`0291`), read
  // off the code and the reason, never the words.
  if (error?.code === "BCHOI") {
    switch (error.details) {
      case "twice":
        return t("bundles.dishTwice");
      case "offered":
        return t("bundles.choiceNotOffered");
      case "many":
        return t("bundles.choiceTooMany");
      case "required":
        return t("bundles.choiceRequired");
    }
  }
  if (message.includes("menu_items_window_ordered")) {
    return t("bundles.windowBackwards");
  }
  if (message.includes("bundle_items_quantity_sane")) {
    return t("bundles.quantityRange");
  }
  if (message.includes("bundle_items_same_store")) {
    return t("bundles.sameShop");
  }
  if (message.includes("bundle_items_no_nesting")) {
    return t("bundles.noNesting");
  }
  if (message.includes("bundle_items_once_idx")) {
    return t("bundles.dishTwice");
  }
  if (message.includes("slug")) return t("dbError.duplicateSlug");
  return message;
}
