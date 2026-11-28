import { PAGE } from "@/lib/limits";
import { getClient } from "@/lib/supabase/client";
import { t } from "@/i18n/translations";
import { digitsOf } from "@/lib/phone";
import { titleLocalized } from "@/lib/text-format";
import { localizedOrNull, type Localized } from "@/lib/validation";

import { createBranch, setBranchWhatsapp, whatsappOf } from "./branches";

/**
 * Stores — the shops a customer browses.
 *
 * As with orders, the shapes here are the dashboard's rather than the
 * database's: column names stay in this file, so a rename is one edit.
 */

/**
 * How the app's store page draws a shop's menu — `stores.menu_layout`
 * (`0190`, `0191`). `list` is a restaurant's column of dishes; `aisles` is a
 * supermarket's: a row of aisle tiles, and each section a horizontal shelf
 * with "See all" into a page of its own. Chosen per shop, never inferred from
 * its categories — a shop can sit in several.
 */
export type MenuLayout = "list" | "aisles";

export type Store = {
  id: string;
  slug: string;
  name: Localized;
  imageUrl: string | null;
  /** The **main** category — `stores.category_id`, still required. */
  categoryId: string;
  categoryName: string;
  /**
   * Every category the shop is listed under, the main one first — `0136`.
   *
   * Read from `store_categories`, which a trigger keeps the main one in, so
   * this is never empty for a shop saved since. The app's category filters
   * read the same table, so the shop appears under each of these.
   */
  categoryIds: string[];
  /** The names of `categoryIds`, in the same order. */
  categoryNames: string[];
  currencyCode: string;
  isActive: boolean;
  isFeatured: boolean;
  /**
   * A demo shop — `0292`. Only the account on the App Review demo number sees
   * it in the app or can order from it; to everyone else it is as if switched
   * off. `isActive` still applies on top: off is off for the reviewer too.
   */
  isDemo: boolean;
  /** How the app draws this shop's menu — see `MenuLayout`. */
  menuLayout: MenuLayout;
  /**
   * Where the shop sits in the **app** — Featured, Open now, every list.
   *
   * Since `0206` the same number as `adminSortOrder`: dragging a row in the
   * stores list writes both, so the order here is the order customers see.
   */
  sortOrder: number;
  /**
   * Where the shop sits in **this list**, and nowhere else — `0118`.
   *
   * A second order, because the two wants are genuinely different and one
   * column cannot hold both: dragging a shop to the top of the dashboard to
   * work on it would move it to the top of every customer's home screen.
   *
   * Zero on every row until the first drag, which is a tie broken by the
   * secondary key below.
   */
  adminSortOrder: number;
  /**
   * This shop’s own rate for the non-base currency — `0120`.
   *
   * Null is the ordinary case and means the platform’s rate, the one on the
   * Pricing screen. A number here is lira-per-dollar as *this shop* quotes it,
   * which two shops on the same street genuinely disagree about.
   *
   * **Display only.** A shop’s menu is already stored in the shop’s own
   * currency and `place_order` charges those figures directly, so nothing
   * billed is converted with this. What reads it is the app, when it writes a
   * price in the second currency for a customer to read. `0120` says why the
   * delivery ladder and fixed-amount discounts deliberately stay on the
   * platform’s rate.
   */
  exchangeRate: number | null;
  /**
   * Where the shop is.
   *
   * Null until a merchant drops the pin, and that is not cosmetic: with no pin
   * `delivery_quote` cannot work out a distance, and `delivery_fee_for_km`
   * charges an unknown distance at the **top band**. So an unpinned store
   * silently overcharges every customer, which is why the list flags it.
   */
  latitude: number | null;
  longitude: number | null;
  prepMinMinutes: number;
  prepMaxMinutes: number;
  /**
   * The number an order actually reaches — the first live branch's. Null is
   * ordinary: the catalogue is set up before every merchant has been asked for
   * one, and it is what makes the dashboard hide the send control for a shop
   * rather than offering one that opens an empty chat.
   *
   * There is no shop-level number behind it any more. `stores.whatsapp_phone`
   * went in `0222`, with `branches.whatsapp_phone`, because a column on a row
   * anybody can read is a number anybody can read; the branch's lives in the
   * staff-only `branch_contacts` (`0221`).
   *
   * ## Why it is resolved in the query
   *
   * `0101` moved the number to `branches`, and the branch editor is the only
   * screen that writes one, so the shop's own column was null on every shop
   * created since. A header reading it said "No WhatsApp number" about a shop
   * whose number was on screen two tabs away.
   *
   * The first fix read the Branches tab from the shop's header — which made
   * every tab pay for a query only one of them is about, the exact shape this
   * catalogue is being moved away from. So it is an embed instead: one round
   * trip, on the query the header was already making.
   *
   * The *first* branch with a number, in the Branches tab's own order, so the
   * header and that tab name the same place. Null when no branch has one —
   * which is a real state, and the one the list flags.
   */
  orderPhone: string | null;
  /**
   * How many of the shop's trading branches have no pin.
   *
   * The pin moved to the branch in `0101` and `stores.latitude` above is no
   * longer kept in step with it, so a list that warned off the store's column
   * missed a branch whose pin was cleared, and a chain whose second branch was
   * never pinned. Counted from the same embed `orderPhone` reads — no extra
   * request. An unpinned branch charges every order at the top band.
   */
  unpinnedBranches: number;
  /**
   * The ids of the shop's live (not archived) branches, and which of them
   * trade — read off the same embed, so the shops list can ask for every
   * trading branch's week in one request and say which shops are open now.
   */
  branchIds: string[];
  tradingBranchIds: string[];
  /**
   * The written address of each live branch, in the Branches tab's order —
   * what goes under the shop's name wherever it is shown (`ShopAddress`). Two
   * shops can share a name; the address is what tells them apart.
   */
  addresses: Localized[];
};

/**
 * Every store, in the merchant's own order.
 *
 * **Not paginated, deliberately** — the one list in the dashboard that is not.
 * Two reasons, and both have to hold or this becomes a bug:
 *
 * 1. The order is `sort_order`, which a merchant sets by dragging. Reordering
 *    across a page boundary is not a thing anybody can do, so a paged list
 *    would break the feature it is sorted for.
 * 2. A marketplace has tens of shops, not thousands. `limit` below is not
 *    decoration: it is the assumption, made checkable. If it is ever hit, this
 *    needs a virtualised list and a different reordering gesture — and the
 *    caller is told rather than silently shown a truncated catalogue.
 */
/** The shops, and whether the cap above cut them short. */
export type StorePage = {
  stores: Store[];
  /** True when the cap was reached — see above. The UI says so. */
  truncated: boolean;
};

/*
 * `categories!category_id` in the selects below names the main category's
 * foreign key. Since `0136` a shop reaches `categories` two ways — that column
 * and the `store_categories` link table — and PostgREST refuses an embed with
 * two candidate relationships rather than guessing.
 */

export async function fetchStores(
  options: { search?: string | null } = {},
): Promise<StorePage> {
  // `PAGE.cap` — the shared number, and the shared argument. This function is
  // where it was first written down; the categories, tags, branches and menu
  // reads all point back here.
  const limit = PAGE.cap;

  let query = getClient()
    .from("stores")
    .select(
      `id, slug, name, image_url, category_id, currency_code, is_active, is_featured, is_demo, menu_layout,
       sort_order, admin_sort_order, exchange_rate,
       latitude, longitude, prep_min_minutes, prep_max_minutes,
       categories!category_id ( name ),
       store_categories ( category_id, categories ( name ) ),
       branches ( id, sort_order, created_at, deleted_at, is_active, latitude, longitude, address, branch_contacts ( whatsapp_phone ) )`,
    )
    .is("deleted_at", null)
    // The order the app shows too: a drag writes this and `sort_order`
    // together (`0206`).
    .order("admin_sort_order", { ascending: true })
    // The tiebreak, and it does real work: every row is zero until the first
    // drag, so without it the whole catalogue would come back in whatever
    // order the planner chose — and a list that reshuffles between visits is
    // one nobody can find anything in twice.
    .order("id", { ascending: true })
    .limit(limit + 1);

  if (options.search) {
    // `search_text` is the trigram-indexed, normalised name maintained by the
    // trigger from migration 0012 — the same column the app's own store search
    // uses, so the dashboard finds a shop by whatever the customer would type.
    query = query.ilike("search_text", `%${normalise(options.search)}%`);
  }

  const { data, error } = await query;
  if (error) throw new Error(`Could not read stores: ${error.message}`);

  const rows = data ?? [];
  const truncated = rows.length > limit;

  return {
    stores: rows.slice(0, limit).map(toStore),
    truncated,
  };
}

/** A shop as a picker shows it — `ShopSelect`: its name, its address under. */
export type StoreOption = {
  id: string;
  name: Localized;
  isActive: boolean;
  /** Each live branch's written address — see `Store.addresses`. */
  addresses: Localized[];
};

/** The embed a picker reads the addresses from — see `orderPhone` on order. */
const OPTION_COLUMNS =
  "id, name, is_active, branches ( address, sort_order, created_at, deleted_at )";

function toStoreOption(row: Record<string, unknown>): StoreOption {
  return {
    id: row.id as string,
    name: row.name as Localized,
    isActive: row.is_active as boolean,
    addresses: branchAddresses(row),
  };
}

/**
 * Shops matching what was typed, for a picker: the name and whether it is
 * live, nothing else. The same search column and order as {@link fetchStores},
 * so a picker finds a shop by the same words the list does, in the same order.
 */
export async function searchStoreOptions(
  search: string,
  limit = 50,
): Promise<StoreOption[]> {
  let query = getClient()
    .from("stores")
    .select(OPTION_COLUMNS)
    .is("deleted_at", null)
    .order("admin_sort_order", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit);
  if (search.trim()) {
    query = query.ilike("search_text", `%${normalise(search)}%`);
  }
  const { data, error } = await query;
  if (error) throw new Error(`Could not search stores: ${error.message}`);
  return (data ?? []).map((row) => toStoreOption(row));
}

/**
 * The named shops, for a picker opening on a saved choice it has not listed
 * yet. Archived ones too: a promotion saved against a shop since archived
 * should still say which shop, not show an empty chip.
 */
export async function fetchStoreOptions(
  ids: readonly string[],
): Promise<StoreOption[]> {
  if (ids.length === 0) return [];
  const { data, error } = await getClient()
    .from("stores")
    .select(OPTION_COLUMNS)
    .in("id", [...ids]);
  if (error) throw new Error(`Could not read stores: ${error.message}`);
  return (data ?? []).map((row) => toStoreOption(row));
}

/**
 * Each named shop's branch addresses, for a screen that has a shop's id and
 * name from somewhere else — an order, a report, the to-do list — and wants
 * the address under the name. The live branches'; an archived shop, whose
 * branches went with it, gets the ones it had.
 *
 * Read off `branches` directly, so one request serves a whole list (the
 * `ShopAddress` loader gathers every id a render asks for). In chunks, so a
 * long list stays inside a URL.
 */
export async function fetchStoreAddresses(
  ids: readonly string[],
): Promise<Map<string, Localized[]>> {
  const found = new Map<string, Localized[]>();
  const archived = new Map<string, Localized[]>();
  const unique = [...new Set(ids)];
  for (let at = 0; at < unique.length; at += 100) {
    const chunk = unique.slice(at, at + 100);
    const { data, error } = await getClient()
      .from("branches")
      .select("store_id, address, deleted_at")
      .in("store_id", chunk)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read addresses: ${error.message}`);
    for (const row of data ?? []) {
      const address = row.address as Localized | null;
      if (!address) continue;
      const into = row.deleted_at == null ? found : archived;
      into.set(row.store_id, [...(into.get(row.store_id) ?? []), address]);
    }
  }
  // An archived shop's branches went with it; it is still the place it was.
  for (const [id, list] of archived) if (!found.has(id)) found.set(id, list);
  return found;
}

/** One store, for a screen that is about that store. */
export async function fetchStore(id: string): Promise<Store> {
  const { data, error } = await getClient()
    .from("stores")
    .select(
      `id, slug, name, image_url, category_id, currency_code, is_active, is_featured, is_demo, menu_layout,
       sort_order, admin_sort_order, exchange_rate,
       latitude, longitude, prep_min_minutes, prep_max_minutes,
       categories!category_id ( name ),
       store_categories ( category_id, categories ( name ) ),
       branches ( id, sort_order, created_at, deleted_at, is_active, latitude, longitude, address, branch_contacts ( whatsapp_phone ) )`,
    )
    .eq("id", id)
    .single();

  if (error) throw new Error(`Could not read the shop: ${error.message}`);
  return toStore(data);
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

/**
 * The two answers a shop cannot trade without — the same pair, and the same
 * reasoning, as `requireTradeable` in `api/branches.ts`.
 *
 * A shop created here gets a branch of its own from `0121`'s trigger, copied
 * from these very columns, and `numberFirstBranch` gives it the number, so the
 * two rows carry the same number and the same pin on the day a shop is made. Refusing both here means neither can be the
 * one that slipped through: the form writes the store, the trigger copies it,
 * and a blank on this row would be a blank on that one.
 */
function requireTradeable(draft: {
  whatsappPhone?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}): void {
  if (
    draft.whatsappPhone !== undefined &&
    !digitsOf(draft.whatsappPhone ?? "")
  ) {
    throw new Error(t("branches.whatsappRequired"));
  }
  if (
    (draft.latitude !== undefined || draft.longitude !== undefined) &&
    (draft.latitude == null || draft.longitude == null)
  ) {
    throw new Error(t("branches.pinRequired"));
  }
}

export type StoreDraft = {
  name: Localized;
  /** The main category. */
  categoryId: string;
  /**
   * Every category to list the shop under — `0136`. The main one is added if
   * it is missing, so a caller may pass only the extras.
   */
  categoryIds: string[];
  currencyCode: string;
  imageUrl: string | null;
  latitude: number | null;
  longitude: number | null;
  prepMinMinutes: number;
  prepMaxMinutes: number;
  isActive: boolean;
  /**
   * Whether the shop leads the home screen.
   *
   * The form asks now. It used to be hard-coded false here on the argument that
   * featuring is a claim made to every customer and belongs to the confirmed
   * switch on the shops list — which is a good argument about the *default* and
   * a bad one about the field existing at all. An operator adding a shop they
   * have just agreed a promotion for should not have to add it, leave, find it
   * in the list and flick a second switch.
   *
   * It still defaults to off, and it is still beside Visibility, which also
   * defaults to off: a shop with no menu, no hours and no pin is not one to put
   * at the top of the home screen.
   */
  isFeatured: boolean;
  /** Asked on the form, `list` unless the operator says otherwise. */
  menuLayout: MenuLayout;
  /**
   * This shop's own rate for the non-base currency — `0120`.
   *
   * Null is the ordinary case and means the platform's, which is what a shop
   * added without a word about rates should follow. The form asks anyway: a
   * shop is usually signed up in the same conversation that settles what its
   * dollar is worth, and making that a second visit to a second screen is how
   * it gets forgotten.
   */
  exchangeRate: number | null;
  /**
   * Where an order is sent to the kitchen. Digits, no `+`, as `wa.me` takes it.
   *
   * The wizard now asks for it, on the step that already covers how an order
   * reaches this kitchen — so the usual case is a shop that arrives with its
   * number rather than one that has to be gone back to.
   *
   * Still optional, and that is not an oversight: a catalogue is often built
   * before every merchant has been asked for a number, and making it required
   * would be a step with no answer. Null is ordinary, and it is what makes the
   * dashboard hide the send control for that shop rather than offering one that
   * opens an empty chat. It can be filled in later on the details tab.
   */
  whatsappPhone?: string | null;
  /**
   * The first branch's street address — `0194`, required since `0198`, as in
   * the branch editor. Written to the branch rather than the store, which has
   * no such column. See `createStore`.
   */
  address?: Localized | null;
};

/**
 * The country a new shop belongs to.
 *
 * `stores.country_id` is `not null` with no default, so an insert has to supply
 * one — and the wizard deliberately does not ask. `countries` is reference data
 * with one row, added by migration, carrying `is_default` behind the
 * `countries_single_default` partial unique index; asking an operator to pick
 * from a list of one is a step that only ever has one answer.
 *
 * It is read rather than hardcoded, so the day a second country is seeded this
 * becomes a real question in one place instead of a wrong constant in another.
 *
 * **Only the id.** `0001` gave this table `default_currency_code` and
 * `default_language_code`, and `0027` dropped both — so a country no longer
 * carries a currency to seed a shop with, and asking for one here is a request
 * for a column that does not exist. The wizard seeds its currency from
 * `currencies` instead, which is where the answer actually lives.
 */
export async function fetchDefaultCountry(): Promise<{ id: string }> {
  const { data, error } = await getClient()
    .from("countries")
    .select("id")
    .eq("is_default", true)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error(t("store.noDefaultCountry"));

  return { id: data.id as string };
}

/**
 * Adds a shop, and returns its id so the caller can go straight to its menu.
 *
 * ## What the wizard does not ask for
 *
 * - **`slug`** — `0071`'s trigger derives it from the English name inside the
 *   insert's own transaction, which is the only way to make it unique without
 *   racing another tab.
 * - **`country_id`** — see `fetchDefaultCountry` above.
 * - **`sort_order`** — the end of the list. Where a shop goes is a question the
 *   caller can answer and the database cannot, and "last" is the only answer
 *   that does not silently reorder somebody else's catalogue.
 * `is_featured` is no longer among them: the form asks, and defaults it off.
 * See `StoreDraft.isFeatured` for why it stopped being hard-coded.
 *
 * ## It is created hidden, and unfeatured, by default
 *
 * A shop with no menu, no hours and no pin is not a shop a customer should be
 * able to find. The wizard offers the switch and defaults it off, so going live
 * is something the operator does once the shop is actually set up — rather than
 * something they have to remember to undo.
 */
export async function createStore(
  draft: StoreDraft,
  countryId: string,
  sortOrder: number,
): Promise<string> {
  requireTradeable(draft);

  const { data, error } = await getClient()
    .from("stores")
    .insert({
      name: titleLocalized(draft.name),
      category_id: draft.categoryId,
      country_id: countryId,
      currency_code: draft.currencyCode,
      image_url: draft.imageUrl?.trim() || null,
      // Both or neither. Half a pin is a row that passes every constraint and
      // means nothing.
      latitude: draft.latitude,
      longitude: draft.longitude,
      prep_min_minutes: draft.prepMinMinutes,
      prep_max_minutes: draft.prepMaxMinutes,
      is_active: draft.isActive,
      is_featured: draft.isFeatured,
      menu_layout: draft.menuLayout,
      exchange_rate: draft.exchangeRate,
      // The end of both, which are one order since `0206`.
      sort_order: sortOrder,
      admin_sort_order: sortOrder,
    })
    .select("id")
    .single();

  if (error) throw new Error(friendly(error.message));

  const id = data.id as string;
  await ensureFirstBranch(id, draft);
  await addressFirstBranch(id, draft.address);
  await numberFirstBranch(id, draft.whatsappPhone);

  // The extras, after the row: the trigger has already linked the main one,
  // and a link needs a shop to point at. Not a failure of the create if it
  // fails, for the reason `ensureFirstBranch` gives — the shop exists, and a
  // thrown error here invites a second one. The categories can be set again
  // on the details tab, where they are on screen.
  try {
    await setStoreCategories(id, draft.categoryId, draft.categoryIds);
  } catch {
    // Deliberately swallowed — see above.
  }
  return id;
}

/**
 * The branch a new shop cannot trade without, if the database has not already
 * made it.
 *
 * ## Why this exists at all
 *
 * `0121` puts a trigger on `stores` that writes the first branch in the same
 * transaction as the shop, which is where the rule belongs: a branch is what
 * makes a shop orderable, and an invariant that only holds when one client
 * remembers to write two rows is not an invariant.
 *
 * This is the belt to that pair of braces, and it is here because of what
 * happened without it. `0101` split the brand from the place and backfilled a
 * branch for every shop that existed **at the time**, with a plain insert that
 * ran once. Nothing kept it true afterwards, and nothing noticed for twenty
 * migrations: every shop created since came up with an empty Branches tab, no
 * hours to set, and no branch for `api_v1_branch_menu` to quote from.
 *
 * So the check is cheap and it is made where the mistake was made. If the
 * trigger is there — the ordinary case, and the only case on a database that is
 * up to date — this is one `select` returning one row and nothing else happens.
 *
 * ## Why a failure here is not the create failing
 *
 * The shop is already written. Throwing would report a failure for something
 * that in fact succeeded, and the obvious response to that is to fill the form
 * in again — which makes a second shop. A shop with no branch is recoverable in
 * a way a duplicate is not: the Branches tab is on screen, empty, with a New
 * branch button on it.
 */
async function ensureFirstBranch(
  storeId: string,
  draft: StoreDraft,
): Promise<void> {
  try {
    const { data, error } = await getClient()
      .from("branches")
      .select("id")
      .eq("store_id", storeId)
      .is("deleted_at", null)
      .limit(1);

    if (error || (data && data.length > 0)) return;

    await createBranch(
      storeId,
      {
        // The shop's own name, as `0101` and `0121` both copy it. Renaming it
        // to "Hamra" is the operator's first job on a shop that turns out to be
        // a chain.
        name: titleLocalized(draft.name),
        address: localizedOrNull(draft.address),
        latitude: draft.latitude,
        longitude: draft.longitude,
        prepMinMinutes: draft.prepMinMinutes,
        prepMaxMinutes: draft.prepMaxMinutes,
        // `?? null` because the store's own is optional and a branch's is not
        // a `string | undefined`. `createBranch` refuses an empty one anyway —
        // the form asks for it, so this is a type gap rather than a real state.
        whatsappPhone: draft.whatsappPhone ?? null,
        // Null on both, which is the live reference to the shop's rather than a
        // copy of them — see the note on `Branch`. A copy made here would be a
        // branch that stopped following the brand before anybody had opened it.
        imageUrl: null,
        currencyCode: null,
        // Trading, as the database's own first branch is since `0192`: the
        // shop's visibility is what hides a new shop, and a branch copied off
        // with it stayed off after the shop went live.
        isActive: true,
      },
      0,
    );
  } catch {
    // Deliberately swallowed — see the note above.
  }
}

/**
 * The address the form asked for, on the branch `0121`'s trigger made.
 *
 * The trigger copies the store's columns and `stores` has no address, so the
 * branch it writes has none — the form's answer has to follow it there. A shop
 * made seconds ago has exactly one branch, so the store id finds it.
 *
 * Not a failure of the create if it fails, for the reason `ensureFirstBranch`
 * gives: the shop exists, and the address can be typed again on Details.
 */
async function addressFirstBranch(
  storeId: string,
  address: Localized | null | undefined,
): Promise<void> {
  const value = localizedOrNull(address);
  if (!value) return;
  try {
    await getClient()
      .from("branches")
      .update({ address: value })
      .eq("store_id", storeId)
      .is("deleted_at", null);
  } catch {
    // Deliberately swallowed — see above.
  }
}

/**
 * The number on the first branch, which the trigger made without one.
 *
 * The shop has no column for it since `0222` — see `Store.orderPhone` — so
 * what the wizard asked for goes where `addressFirstBranch` sends the address,
 * and for the same reason a failure is swallowed rather than reported as the
 * create failing. The Branches tab shows a branch with no number.
 */
async function numberFirstBranch(
  storeId: string,
  phone: string | null | undefined,
): Promise<void> {
  const digits = phone ? digitsOf(phone) : "";
  if (!digits) return;
  try {
    const { data } = await getClient()
      .from("branches")
      .select("id")
      .eq("store_id", storeId)
      .is("deleted_at", null);
    for (const branch of data ?? []) {
      await setBranchWhatsapp(branch.id as string, digits);
    }
  } catch {
    // Deliberately swallowed — see above.
  }
}

export type StorePatch = {
  name?: Localized;
  /**
   * What kind of shop this is — `categories.id`.
   *
   * Editable, unlike the currency below. It was settable only in the wizard,
   * which meant a shop filed under the wrong category on the day it was created
   * stayed there: the only fix was to delete it and add it again, losing the
   * menu with it. Nothing is denominated in a category, so moving one is a
   * column write like the name.
   */
  categoryId?: string;
  /**
   * Every category to list the shop under — `0136`. Written after the row, so
   * a new main category is already in place before the old one's link is
   * removed (the database refuses removing the main one's).
   */
  categoryIds?: string[];
  /*
   * No `currencyCode`, and that is the point.
   *
   * It was here briefly, as a plain column write, and it was wrong by a factor
   * of a hundred. Prices are minor units in columns with no currency of their
   * own, so moving the shop moves the meaning of every one of them: `$12.00` is
   * the integer `1200`, and LBP has no decimal places, so the same row reads as
   * `ل.ل1,200` — not the `ل.ل12` the operator meant.
   *
   * Changing it is therefore a rewrite of the whole catalogue, and it belongs
   * in one transaction: see {@link setStoreCurrency}. Migration `0097` also
   * refuses a bare `currency_code` update at the database, so this is not a
   * convention anybody can drift away from.
   */
  imageUrl?: string | null;
  isActive?: boolean;
  isFeatured?: boolean;
  isDemo?: boolean;
  menuLayout?: MenuLayout;
  /**
   * Null is a value here — it is how a shop is put back on the platform’s
   * rate — so the check below is for the key being absent, not the value being
   * falsy.
   */
  exchangeRate?: number | null;
  sortOrder?: number;
  prepMinMinutes?: number;
  prepMaxMinutes?: number;
  /**
   * Both together, or neither.
   *
   * Half a pin is not a location — a latitude with no longitude is a row that
   * passes every constraint and means nothing, and `delivery_quote` would treat
   * it exactly as it treats no pin at all, which is to charge the top band. The
   * form clears or sets them as a pair.
   */
  latitude?: number | null;
  longitude?: number | null;
};

/**
 * Changes one store.
 *
 * A direct update rather than an RPC: unlike an order's status, there is no
 * column here that staff must not touch — migration 0063 grants the whole row,
 * and the CHECK constraints from 0066 are the backstop. So the narrower gate an
 * RPC would provide has nothing to narrow.
 */
export async function updateStore(
  id: string,
  patch: StorePatch,
): Promise<void> {
  requireTradeable(patch);

  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = titleLocalized(patch.name);
  if (patch.categoryId !== undefined) row.category_id = patch.categoryId;
  if (patch.isActive !== undefined) row.is_active = patch.isActive;
  if (patch.isFeatured !== undefined) row.is_featured = patch.isFeatured;
  if (patch.isDemo !== undefined) row.is_demo = patch.isDemo;
  if (patch.menuLayout !== undefined) row.menu_layout = patch.menuLayout;
  if (patch.exchangeRate !== undefined) {
    row.exchange_rate = patch.exchangeRate;
  }
  if (patch.sortOrder !== undefined) row.sort_order = patch.sortOrder;
  // `null` is a value for the pin and the picture — it is how one is removed —
  // so what is tested is the key being absent, not the value. The picture is
  // optional since migration 0153; blank is stored as null.
  if (patch.imageUrl !== undefined) {
    row.image_url = patch.imageUrl?.trim() || null;
  }
  if (patch.latitude !== undefined) row.latitude = patch.latitude;
  if (patch.longitude !== undefined) row.longitude = patch.longitude;
  if (patch.prepMinMinutes !== undefined) {
    row.prep_min_minutes = patch.prepMinMinutes;
  }
  if (patch.prepMaxMinutes !== undefined) {
    row.prep_max_minutes = patch.prepMaxMinutes;
  }

  // A patch may be categories only, which is no column on this row.
  if (Object.keys(row).length > 0) {
    const { error } = await getClient().from("stores").update(row).eq("id", id);
    if (error) throw new Error(friendly(error.message));
  }

  if (patch.categoryIds !== undefined) {
    // The main one this shop will have once the row above has landed: the
    // patch's if it moved, otherwise whatever it already was — which is read,
    // since the caller may not have sent it.
    let main = patch.categoryId;
    if (main === undefined) {
      const { data, error: lookup } = await getClient()
        .from("stores")
        .select("category_id")
        .eq("id", id)
        .single();
      if (lookup) throw new Error(lookup.message);
      main = data.category_id as string;
    }
    await setStoreCategories(id, main, patch.categoryIds);
  }
}

/**
 * Puts a shop's category links exactly where the form says — `0136`.
 *
 * Read first, then only the difference written, for the reasons `setItemTags`
 * in `api/tags.ts` gives: a failure between a delete and an insert must not
 * leave the shop in no category at all, and saving twice must change nothing.
 * Adds before removes, for the same reason.
 *
 * The main category is always kept, whether or not the caller listed it. The
 * trigger refuses removing its link anyway (`store_categories_main_category`),
 * so leaving it out of the deletes is the rule said first rather than a
 * refusal waited for. Which is also why `updateStore` writes the row first: a
 * shop's old main category can only be unlinked once it is no longer main.
 */
export async function setStoreCategories(
  storeId: string,
  mainId: string,
  categoryIds: readonly string[],
): Promise<void> {
  const client = getClient();

  const { data, error } = await client
    .from("store_categories")
    .select("category_id")
    .eq("store_id", storeId);
  if (error) throw new Error(friendly(error.message));

  const before = new Set((data ?? []).map((row) => row.category_id as string));
  const after = new Set([mainId, ...categoryIds]);

  const removed = [...before].filter((id) => !after.has(id));
  const added = [...after].filter((id) => !before.has(id));

  if (added.length > 0) {
    const { error: addError } = await client.from("store_categories").insert(
      added.map((categoryId) => ({
        store_id: storeId,
        category_id: categoryId,
      })),
    );
    if (addError) throw new Error(friendly(addError.message));
  }

  if (removed.length > 0) {
    const { error: removeError } = await client
      .from("store_categories")
      .delete()
      .eq("store_id", storeId)
      .in("category_id", removed);
    if (removeError) throw new Error(friendly(removeError.message));
  }
}

/** What restating a shop's prices is *for* — see {@link setStoreCurrency}. */
export type CurrencyChangeMode = "keep" | "convert";

/**
 * Moves a shop to another currency and restates every live price it has.
 *
 * ## Why this is an RPC and not a column write
 *
 * The column alone would be a lie. `menu_items.price` and `item_options.price`
 * carry no currency, so the shop's row is the only thing that says what they
 * mean — and USD keeps two decimal places where LBP keeps none, so `$12.00`
 * (stored `1200`) becomes `ل.ل1,200` by doing nothing at all. The operator who
 * picked the wrong currency and typed `12` meaning twelve lira gets 1,200.
 *
 * So the prices move with it, and they must all move or none of them: a menu
 * with its dishes restated and its choices not is worse than either currency,
 * and it is exactly what a loop of updates leaves behind on a dropped
 * connection. `api_v1_set_store_currency` (migration 0097) does it in one
 * transaction, and a trigger there refuses the bare column write so this cannot
 * be bypassed by the next person to write a store form.
 *
 * ## The two modes are not variations on each other
 *
 * - `keep` — the digits are already right and only the label was wrong.
 *   `1200` → `12`.
 * - `convert` — the dish must go on being worth what it was worth.
 *   `1200` → `1076400`.
 *
 * They differ by the exchange rate, so there is no sensible default and the
 * caller says which. {@link restatePrice} is the same arithmetic in TypeScript,
 * used to show the operator both outcomes before either happens.
 *
 * Order history is untouched — `orders.currency_code` is a snapshot of what was
 * actually charged, and a receipt that changes later is not a receipt.
 */
export async function setStoreCurrency(
  storeId: string,
  currencyCode: string,
  mode: CurrencyChangeMode,
): Promise<void> {
  const { error } = await getClient().rpc("api_v1_set_store_currency", {
    p_store_id: storeId,
    p_currency_code: currencyCode,
    p_mode: mode,
  });

  if (error) throw new Error(error.message);
}

/**
 * Archives a store.
 *
 * Soft, always. `deleted_at` is what every lifecycle table in this schema uses,
 * and the reason is visible in the data: orders reference stores, so a hard
 * delete would either fail on the foreign key or take the order history with
 * it. Archiving keeps the record of what was sold and removes the shop from the
 * storefront, which is what "delete this store" actually means.
 */
export async function archiveStore(id: string): Promise<void> {
  const { error } = await getClient()
    .from("stores")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) throw new Error(error.message);
}

function toStore(row: Record<string, unknown>): Store {
  const category = Array.isArray(row.categories)
    ? row.categories[0]
    : row.categories;
  const categoryId = row.category_id as string;
  const categoryName = pick((category as Record<string, unknown> | null)?.name);
  const listed = listedCategories(row, categoryId, categoryName);

  return {
    id: row.id as string,
    slug: row.slug as string,
    name: (row.name as Localized) ?? {},
    imageUrl: (row.image_url as string | null) ?? null,
    categoryId,
    categoryName,
    categoryIds: listed.map((one) => one.id),
    categoryNames: listed.map((one) => one.name),
    currencyCode: row.currency_code as string,
    isActive: row.is_active as boolean,
    isFeatured: row.is_featured as boolean,
    isDemo: (row.is_demo as boolean | null) ?? false,
    menuLayout: row.menu_layout === "aisles" ? "aisles" : "list",
    sortOrder: row.sort_order as number,
    adminSortOrder: (row.admin_sort_order as number | null) ?? 0,
    // `numeric` arrives as a string from PostgREST — exact there, and parsed
    // once here so no screen compares "95000" to 95000.
    exchangeRate: row.exchange_rate == null ? null : Number(row.exchange_rate),
    latitude: (row.latitude as number | null) ?? null,
    longitude: (row.longitude as number | null) ?? null,
    orderPhone: orderPhone(row),
    unpinnedBranches: unpinnedBranches(row),
    branchIds: liveBranches(row).map((one) => one.id as string),
    tradingBranchIds: liveBranches(row)
      .filter((one) => one.is_active !== false)
      .map((one) => one.id as string),
    addresses: branchAddresses(row),
    prepMinMinutes: row.prep_min_minutes as number,
    prepMaxMinutes: row.prep_max_minutes as number,
  };
}

/**
 * Every category a shop is listed under, the main one first.
 *
 * The main one is put first — and put in at all, if the embed somehow lacks
 * it — because it is the answer to "what kind of shop is this" and the others
 * are additions to it. The rest keep the order the embed gave, which is good
 * enough for a list of two or three.
 */
function listedCategories(
  row: Record<string, unknown>,
  mainId: string,
  mainName: string,
): { id: string; name: string }[] {
  const links = Array.isArray(row.store_categories)
    ? (row.store_categories as Record<string, unknown>[])
    : [];
  const others = links
    .map((link) => {
      const category = Array.isArray(link.categories)
        ? link.categories[0]
        : link.categories;
      return {
        id: link.category_id as string,
        name: pick((category as Record<string, unknown> | null)?.name),
      };
    })
    .filter((one) => one.id !== mainId);
  return [{ id: mainId, name: mainName }, ...others];
}

/**
 * The number orders reach — see `Store.orderPhone`.
 *
 * ## The ordering is the Branches tab's, restated
 *
 * `sort_order` then `created_at`, because an embed comes back in whatever order
 * PostgREST felt like and "the first branch" has to mean the same thing on both
 * screens. A header naming a different place from the tab below it is worse
 * than one naming none.
 *
 * ## The archived are skipped, not filtered in the query
 *
 * A `deleted_at` filter on an *embedded* table removes the child rather than
 * the parent, so a shop whose only branch was archived would come back looking
 * like a shop with no branches at all — the same trap `fetchMenu` documents.
 * Asked for and dropped here instead.
 */
export function orderPhone(row: Record<string, unknown>): string | null {
  const branches = Array.isArray(row.branches)
    ? (row.branches as Record<string, unknown>[])
    : row.branches
      ? [row.branches as Record<string, unknown>]
      : [];

  const live = branches
    .filter((one) => one.deleted_at == null)
    .sort((a, b) => {
      const order = Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0);
      if (order !== 0) return order;
      return String(a.created_at ?? "").localeCompare(
        String(b.created_at ?? ""),
      );
    });

  for (const one of live) {
    const phone = whatsappOf(one);
    if (phone) return phone;
  }
  return null;
}

/**
 * Trading branches with no pin — see `Store.unpinnedBranches`. Archived and
 * not-trading branches are skipped: neither quotes a delivery.
 */
function unpinnedBranches(row: Record<string, unknown>): number {
  const branches = Array.isArray(row.branches)
    ? (row.branches as Record<string, unknown>[])
    : row.branches
      ? [row.branches as Record<string, unknown>]
      : [];
  return branches.filter(
    (one) =>
      one.deleted_at == null &&
      one.is_active !== false &&
      (one.latitude == null || one.longitude == null),
  ).length;
}

/** The embed's branches that are not archived — see `orderPhone` on why here. */
function liveBranches(row: Record<string, unknown>): Record<string, unknown>[] {
  const branches = Array.isArray(row.branches)
    ? (row.branches as Record<string, unknown>[])
    : row.branches
      ? [row.branches as Record<string, unknown>]
      : [];
  return branches.filter((one) => one.deleted_at == null && one.id != null);
}

/** Live branches' addresses, in the Branches tab's order — `Store.addresses`. */
function branchAddresses(row: Record<string, unknown>): Localized[] {
  const branches = Array.isArray(row.branches)
    ? (row.branches as Record<string, unknown>[])
    : row.branches
      ? [row.branches as Record<string, unknown>]
      : [];
  return branches
    .filter((one) => one.deleted_at == null)
    .sort((a, b) => {
      const order = Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0);
      if (order !== 0) return order;
      return String(a.created_at ?? "").localeCompare(
        String(b.created_at ?? ""),
      );
    })
    .flatMap((one) =>
      one.address && typeof one.address === "object"
        ? [one.address as Localized]
        : [],
    );
}

/** One readable string out of a translated column, for a label. */
function pick(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  for (const candidate of [record.en, ...Object.values(record)]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "";
}

/**
 * The same normalisation `store_search_text` applies.
 *
 * Lower case and collapsed whitespace — matching what the trigger stored, so a
 * search for "Aurora  Bakery" finds the row it wrote as "aurora bakery".
 */
function normalise(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Writes a new position to each shop that moved.
 *
 * ## Both columns, one order
 *
 * `0118` split them: `admin_sort_order` for where a row sits here, so dragging
 * a shop up to work on it would not move it up every customer's Home, and
 * `sort_order` for the app — which nothing here wrote, so the order set here
 * never reached a customer. The user wants the one order (2026-11-02): this
 * list is the order the app shows, in Featured, Open now and every list.
 * `0206` made the two equal; writing both keeps them so.
 *
 * ## Several requests rather than one
 *
 * The same trade `setMenuOrder` documents. There is no bulk update in
 * PostgREST that sets a *different* value per row, and the alternatives are a
 * stored procedure or an upsert that would have to carry every other column of
 * every row — which is how a reorder silently reverts a name somebody changed
 * in another tab. Only the rows whose position actually changed are sent, so a
 * drag of one row into the row above it is two requests, not forty.
 *
 * They are not atomic, and that is survivable here in a way it would not be for
 * money: a half-applied reorder is a list in a slightly odd order, which the
 * next drag fixes. The optimistic update is rolled back on the first failure so
 * the screen does not claim an order the database refused.
 */
export async function setStoreOrder(
  updates: { id: string; sortOrder: number }[],
): Promise<void> {
  if (updates.length === 0) return;

  const client = getClient();
  const results = await Promise.all(
    updates.map(({ id, sortOrder }) =>
      client
        .from("stores")
        .update({ sort_order: sortOrder, admin_sort_order: sortOrder })
        .eq("id", id),
    ),
  );

  const failure = results.find((result) => result.error);
  if (failure?.error) throw new Error(friendly(failure.error.message));
}

/** Turns a constraint violation into a sentence the operator can act on. */
function friendly(message: string): string {
  // First: the name is specific, and `slug` and `prep` are loose substrings.
  if (message.includes("store_categories_main_category")) {
    return t("store.mainCategoryKept");
  }
  // 0196: the switch to Aisles, refused while a product sits on a bare aisle.
  if (message.includes("every product is in a sub-aisle")) {
    return t("store.menuLayoutNeedsSubAisles");
  }
  // 0261: the same switch, refused while a section has no picture.
  if (message.includes("every aisle and sub-aisle has one")) {
    return t("store.menuLayoutNeedsPictures");
  }
  if (message.includes("slug")) return t("dbError.duplicateSlug");
  if (message.includes("_locales")) return t("dbError.missingLanguage");
  if (message.includes("_len")) return t("dbError.tooLong");
  if (message.includes("prep")) return t("store.prepBackwards");
  return message;
}
