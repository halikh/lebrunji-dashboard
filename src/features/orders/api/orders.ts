import { orderPhone } from "@/features/catalog/api/stores";
import { whatsappOf } from "@/features/catalog/api/branches";
import { oneShopRate } from "@/features/reference/shop-rate";
import { getClient } from "@/lib/supabase/client";
import {
  isCourierLeg,
  isFinishedSlug,
  ORDER_STATUS_SLUGS,
  statusName,
  statusProgress,
} from "@/lib/order-status";
import { CASH_STEP } from "@/lib/money";
import { startOfBusinessDay, startOfBusinessDayPlus } from "@/lib/time";
import { asSizeUnit, unitNumber, type SizeUnit } from "@/lib/units";

import { orderRefusal } from "./refusal";

/**
 * Reading and advancing orders.
 *
 * Organised by feature rather than by technical role, following
 * `src/features/README.md` in the app: a change to ordering touches one folder
 * instead of four.
 *
 * ## The shapes here are the dashboard's, not the database's
 *
 * These functions return `Order`, not a row. Column names stay inside this
 * file, so renaming `orders.placed_at` is one edit here rather than a sweep
 * through every screen — the same reason the app moved its menu read behind
 * `api_v1_store_menu`.
 */

/** One shop's portion of an order. The status lives here, not on the order. */
export type OrderStore = {
  id: string;
  storeId: string;
  storeName: string;
  /**
   * Which of the shop's places took this portion — only when that is a
   * question, i.e. the shop has another live branch. Null for a one-branch
   * shop, whose branch is named after it and would read "Azzurrini — Azzurrini".
   * See `placeName`.
   */
  branchName: string | null;
  /**
   * That branch's written address — what tells two places of the same name
   * apart for an operator and a driver. Null when the branch has none, or the
   * portion predates branches.
   */
  branchAddress: string | null;
  /**
   * Where the driver collects this portion: the branch's written address and
   * pin, chain or not (`branchAddress` is only there to tell branches apart).
   * Read on the order's detail, for the driver's message; null on the queue,
   * which does not ask, and when the branch has none.
   */
  pickupAddress: string | null;
  pickupLatitude: number | null;
  pickupLongitude: number | null;
  /**
   * This shop's own rate (`stores.exchange_rate`, `0120`), or null for the
   * platform's — what its share is read at in the other currency, as its menu
   * quoted it. `Order.shopRate` is null on a split order; this never is for
   * the reason that one is.
   */
  shopRate: number | null;
  storeImageUrl: string | null;
  /**
   * Where this kitchen is sent its half of the order, or null.
   *
   * On the portion rather than fetched separately: the panel already joins
   * `stores` for the name and the picture, and a second query for one column
   * would be a round trip to answer a question the first one was already
   * asking.
   */
  storeWhatsapp: string | null;
  /** The step on the path (`order_stores.step`) — see `order-status.ts`. */
  statusSlug: string;
  statusName: string;
  /**
   * `order_stores.status`. `driverSent` here is what locks an order against an
   * amend, however the step reads — it can still say `confirmed`.
   */
  rawStatus: string;
  /** Position on the path. `null` is terminal and off it — cancelled. */
  progress: number | null;
  subtotal: number;
  /**
   * What the platform earned on this portion and what the driver pays the
   * shop at pickup (`order_store_earnings`, `0262`). Read on the detail only;
   * null on the queue, and for a portion placed before `0262` — which is "no
   * commission recorded": the shop is paid its subtotal, as it always was.
   */
  earnings: OrderStoreEarnings | null;
  /**
   * The same place in Arabic, for the WhatsApp messages (`dispatch.ts`). English
   * or any language the row has when it has no Arabic — see `localized`.
   */
  arabic: {
    storeName: string;
    branchName: string | null;
    pickupAddress: string | null;
  };
};

/**
 * One portion's figures, fixed when it was placed and kept up by
 * `settle_order_store` as its lines are amended. In the order's currency.
 * Staff only — the row is behind `is_admin()`.
 */
export type OrderStoreEarnings = {
  model: "commission" | "markup";
  /** The rate at the time, on commission; null on markup or with no rate. */
  commissionPercent: number | null;
  /** What the customer pays for this shop's part, delivery left out. */
  sales: number;
  /** What the driver hands the shop at pickup: `sales − earning`. */
  storeDue: number;
  /** The platform's: the commission, or the markup. */
  earning: number;
};

export type OrderLine = {
  id: string;
  orderStoreId: string;
  /** Which dish this was, for offering a substitute that is not the same one. */
  menuItemId: string;
  name: string;
  /**
   * Today's picture, not a snapshot.
   *
   * The *name* and the *price* on a line are snapshots — they are what was
   * agreed. The image is not stored on the line, so this is whatever the item
   * carries now, and it is null for an item since deleted. That is acceptable
   * for a picture whose only job is helping somebody check a bag, and it is
   * worth knowing before anyone treats it as evidence.
   */
  imageUrl: string | null;
  quantity: number;
  /**
   * How many are actually coming, when that is not what was ordered.
   *
   * `null` is the ordinary case and means "as ordered" — which is why it is a
   * separate column rather than an edit to `quantity`. `quantity` is the
   * snapshot of what the customer asked for and must stay readable after the
   * fact; this is what the kitchen could fill. `0` is a line that is not coming
   * at all, and it stays on the receipt struck through, because a vanished line
   * tells the customer nothing.
   */
  fulfilledQuantity: number | null;
  /** The line this one arrived instead of, for a substitution. */
  replacesLineId: string | null;
  /** Why this line differs. See migration 0082 for the vocabulary. */
  amendmentReason: string | null;
  unitPrice: number;
  /**
   * The options' share of `unitPrice` — added once to a line sold by amount
   * rather than scaled with it. `0` on every line placed before `0122`, which
   * is right: those lines are counted, and `linePrice` never reads it.
   */
  optionsPrice: number;
  /**
   * What this line was sold by, snapshotted at placement — `0122`.
   *
   * Not read live off `menu_items`, unlike the picture above: a line is the
   * record of what was agreed, and repricing it against a menu that has since
   * changed its step would restate somebody's bill.
   */
  priceUnit: string | null;
  unitQuantity: number | null;
  unitStep: number | null;
  /**
   * The dish's display-only size as sold — "900 g" — copied onto the line at
   * placement (`0262`). Both null for a dish with none, and for older lines.
   */
  sizeQuantity: number | null;
  sizeUnit: SizeUnit | null;
  /**
   * On a markup portion, what the shop is paid for one press — the
   * counterpart of `unitPrice` / `optionsPrice` (`order_line_store_prices`,
   * `0262`). Null when the line has no store price: the shop is paid the app
   * price.
   */
  storeUnitPrice: number | null;
  storeOptionsPrice: number | null;
  note: string | null;
  options: string[];
  /**
   * The choices made on the line, by id, in the order of their names in
   * `options` after any bundle contents. What "Change choices" in the edit
   * form starts from.
   */
  optionIds: string[];
  /** A bundle (app `0204`): its dishes are fixed, so its choices are too. */
  isBundle: boolean;
  /** The name and options in Arabic, for the WhatsApp messages. */
  nameAr: string;
  optionsAr: string[];
  /**
   * One unit in the order's second currency **as the customer was shown it**
   * (app migration `0277`), and the options' share — the split of `unitPrice`
   * / `optionsPrice`. Saved when the order was placed: a 437,500 ل.ل dish
   * ordered in dollars keeps 437,500, where converting its $4.92 back gives
   * 438,000. Read, never converted (`secondOfLine`). Absent before 0277.
   */
  secondUnitPrice?: number | null;
  secondOptionsPrice?: number | null;
};

export type Order = {
  id: string;
  code: string;
  placedAt: string;
  /**
   * When the order was last changed after being placed, if it ever was.
   *
   * On the header rather than worked out from the lines, so the queue can mark
   * an amended order without fetching them.
   */
  amendedAt: string | null;
  /** The driver it was last handed to, or null if it never was. */
  driverName: string | null;
  /**
   * Who placed it, so a receipt can lead to their profile.
   *
   * `orders.user_id` rather than a lookup by name: two customers can share a
   * name, and a link that guessed would open the wrong person's history.
   */
  customerId: string;
  customerName: string;
  customerPhone: string;
  addressLine: string;
  courierNote: string | null;
  /**
   * Where the door is, if it is known.
   *
   * The order's own pin first — `orders.latitude` / `longitude`, snapshotted at
   * placement since `0131` — because that is the spot the delivery was priced
   * from and the one the customer confirmed. The saved address's pin only for
   * an order placed before `0131` that has none: that one is the pin as it
   * stands **now**, and stale if the customer has since moved it. Null when
   * neither exists. Only ever read on the detail; the queue does not ask.
   */
  latitude: number | null;
  longitude: number | null;
  currencyCode: string;
  /**
   * The rate this order's figures are **read** at, or null for the platform's.
   *
   * `stores.exchange_rate` — `0120` — when exactly one shop is on the order,
   * because that is the shop whose menu the customer read and whose door they
   * will settle at. More than one shop and it is null: two shops quoting two
   * rates give a cross-shop total no single rate is right for, and picking one
   * would be the dashboard deciding whose dollar is the real one.
   *
   * Display only, like every conversion. What was charged is `total` in
   * `currencyCode`, and `0120` left the money path alone.
   */
  shopRate: number | null;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  /**
   * The currency the customer was shown every second figure in, and the rest
   * of the bill there — total − subtotal: delivery, less the discount, plus
   * any rounding — saved when the order was placed (app `0277`, re-read on
   * an amendment by `0279`). The total's second figure is its lines' plus
   * this. Absent before 0277; readers then convert, as they always did.
   */
  secondCurrency?: string | null;
  secondBill?: number | null;
  stores: OrderStore[];
};

export type { OrderStatus } from "@/lib/order-status";

/**
 * Which orders the queue is looking at.
 *
 * Deliberately **not** a date filter with "today" as the default. An order
 * placed at 23:50 last night and still unconfirmed is the most urgent thing on
 * the screen, and a date filter is precisely what would hide it. So the primary
 * split is by whether an order still needs somebody.
 */
export type Scope = "live" | "today" | "yesterday" | "all";

/**
 * The trading-day window a dated scope covers, as `[since, until)` ISO bounds.
 * Yesterday is the shift before today's, cut at the same 08:00 Beirut, so an
 * order placed after we close stays with its evening.
 */
function scopeWindow(scope: Scope): {
  since: string | null;
  until: string | null;
} {
  if (scope === "today") {
    return { since: startOfBusinessDay().toISOString(), until: null };
  }
  if (scope === "yesterday") {
    return {
      since: startOfBusinessDayPlus(-1).toISOString(),
      until: startOfBusinessDay().toISOString(),
    };
  }
  return { since: null, until: null };
}

export type OrderPage = {
  orders: Order[];
  /** Feed back as `before` for the next page; `null` when the list is exhausted. */
  cursor: string | null;
};

/**
 * A page of orders, newest first.
 *
 * ## Keyset, not offset
 *
 * `before` is the last row's `placed_at`, so the database seeks straight to it.
 * `offset` would make every page cost more than the last, and on a live queue
 * an order arriving mid-scroll shifts every subsequent page by one — so an
 * offset pager both slows down and starts duplicating rows exactly when it is
 * busiest. Served by `orders_placed_at_idx` (migration 0067).
 */
export async function fetchOrders(options: {
  scope?: Scope;
  statusSlug?: string | null;
  search?: string | null;
  before?: string | null;
  limit?: number;
  locale?: string;
}): Promise<OrderPage> {
  const {
    scope = "live",
    statusSlug = null,
    search = null,
    before = null,
    limit = 50,
    locale = "en",
  } = options;

  // The scope decides which statuses are in play before the tab narrows it
  // further. `live` is the set that still needs somebody — every status that
  // is not finished.
  const filterSlugs = statusSlug
    ? [statusSlug]
    : scope === "live"
      ? liveStatusSlugs()
      : null;

  // `!inner` on the portions is what makes the tab filter work.
  //
  // A plain embed filters the *child*: the order stays in the list with no
  // shops attached, so a tab shows rows that do not belong to it. An inner join
  // drops the parent when nothing matches, which is the question actually being
  // asked — and because it filters in the database, a full page is a full page
  // of that status rather than fifty rows of which four qualify.
  //
  // An order spanning two shops at different statuses legitimately appears
  // under both tabs. That is the schema's shape and the operator has to act on
  // each leg separately.
  // `exchange_rate` is the shop's own rate — `0120`. Read wherever an order
  // is, because `toOrder` resolves the rate its figures are read at and the
  // queue and the panel must not disagree about that.
  const embed = filterSlugs
    ? `order_stores!inner ( id, store_id, subtotal, status, step, removed_at,
         branches ( id, name, address ),
         stores ( name, exchange_rate, branches ( id, deleted_at ) ) )`
    : `order_stores ( id, store_id, subtotal, status, step, removed_at,
         branches ( id, name, address ),
         stores ( name, exchange_rate, branches ( id, deleted_at ) ) )`;

  let query = getClient()
    .from("orders")
    .select(
      `id, code, placed_at, address_line, courier_note, currency_code,
       subtotal, delivery_fee, discount, total, amended_at,
       second_currency, second_bill,
       user_id,
       contact_phone,
       users:user_id ( name, phone ),
       order_dispatches ( dispatched_at, couriers ( name ) ),
       ${embed}`,
    )
    .is("deleted_at", null)
    .order("placed_at", { ascending: false })
    .limit(limit);

  if (before) query = query.lt("placed_at", before);

  // A shop an amendment took off the order (app 0289) is a cancelled
  // portion that is no longer part of it: never listed, never counted, so an
  // order that lost its bakery does not turn up under Cancelled.
  query = query.is("order_stores.removed_at", null);

  if (filterSlugs) {
    query = query.in("order_stores.step", filterSlugs);
  }

  // Today and Yesterday are cut on Beirut's clock — not UTC's, and not the
  // machine's. A laptop still set to another timezone would otherwise show a
  // different day's orders from the one beside it.
  const bounds = scopeWindow(scope);
  if (bounds.since) query = query.gte("placed_at", bounds.since);
  if (bounds.until) query = query.lt("placed_at", bounds.until);

  if (search) {
    // The code is what a customer reads out over the phone, and they read out
    // the tail of it. A leading wildcard cannot use the index, but this is a
    // person waiting on another person, not a scan.
    query = query.ilike("code", `%${searchTerm(search)}%`);
  }

  const { data, error } = await query;
  if (error) throw new Error(`Could not read orders: ${error.message}`);

  const orders = (data ?? []).map((row) => toOrder(row, locale));

  return {
    orders,
    cursor:
      orders.length === limit
        ? (orders[orders.length - 1]?.placedAt ?? null)
        : null,
  };
}

/** One order, with its lines. The queue does not need lines; the panel does. */
export async function fetchOrder(
  id: string,
  locale = "en",
): Promise<Order & { lines: OrderLine[] }> {
  const { data, error } = await getClient()
    .from("orders")
    .select(
      `id, code, placed_at, address_line, courier_note, currency_code,
       subtotal, delivery_fee, discount, total, amended_at,
       second_currency, second_bill,
       user_id,
       contact_phone,
       latitude, longitude,
       users:user_id ( name, phone ),
       addresses:address_id ( latitude, longitude ),
       order_dispatches ( dispatched_at, couriers ( name ) ),
       order_stores ( id, store_id, subtotal, status, step, removed_at,
         order_store_earnings ( model, commission_percent, sales, store_due, earning ),
         branches ( id, name, address, latitude, longitude, branch_contacts ( whatsapp_phone ) ),
         stores ( name, image_url, exchange_rate,
           branches ( id, sort_order, created_at, deleted_at, branch_contacts ( whatsapp_phone ) ) ),
         order_lines ( id, menu_item_id, name, quantity, unit_price, note,
           options_price, price_unit, unit_quantity, unit_step,
           second_unit_price, second_options_price,
           size_quantity, size_unit,
           fulfilled_quantity, replaces_line_id, amendment_reason,
           bundle_contents,
           menu_items ( image_url ),
           order_line_store_prices ( store_unit_price, store_options_price ),
           order_line_options ( item_option_id, name, item_options ( name ) ) ) )`,
    )
    .eq("id", id)
    // Not the shops an amendment removed (app 0289) — see `fetchOrders`.
    .is("order_stores.removed_at", null)
    .single();

  if (error) throw new Error(`Could not read order: ${error.message}`);

  const order = toOrder(data, locale);
  const lines: OrderLine[] = [];

  for (const store of asArray(data.order_stores)) {
    for (const line of asArray(store.order_lines)) {
      lines.push({
        id: line.id as string,
        orderStoreId: store.id as string,
        menuItemId: line.menu_item_id as string,
        // The snapshot taken at purchase, not today's name: this is a record of
        // what was sold, and the item may since have been renamed or deleted.
        name: localized(line.name, locale),
        quantity: line.quantity as number,
        fulfilledQuantity: (line.fulfilled_quantity as number | null) ?? null,
        replacesLineId: (line.replaces_line_id as string | null) ?? null,
        amendmentReason: (line.amendment_reason as string | null) ?? null,
        unitPrice: line.unit_price as number,
        optionsPrice: (line.options_price as number | null) ?? 0,
        priceUnit: (line.price_unit as string | null) ?? null,
        // `numeric` arrives from PostgREST as a string — arbitrary precision,
        // which JSON has no type for. Parsed here rather than at each screen.
        unitQuantity: unitNumber(line.unit_quantity as string | number | null),
        unitStep: unitNumber(line.unit_step as string | number | null),
        sizeQuantity: unitNumber(
          line.size_quantity as string | number | null | undefined,
        ),
        sizeUnit: asSizeUnit(line.size_unit),
        secondUnitPrice: (line.second_unit_price as number | null) ?? null,
        secondOptionsPrice:
          (line.second_options_price as number | null) ?? null,
        ...storePricesOf(asRecord(line.order_line_store_prices)),
        note: (line.note as string | null) ?? null,
        imageUrl:
          (asRecord(line.menu_items)?.image_url as string | null) ?? null,
        // The name as it was when the order was placed — `0173` snapshots it
        // on the line, as the dish's own name always was. Today's option name
        // only for a row that somehow has no snapshot: a choice renamed since
        // would otherwise rewrite what the customer picked.
        //
        // A bundle's dishes first, as ordered — "2× Pizza (Small)" (app
        // `0204`, with the answers fixed on them since `0291`) — then the
        // choices made on it. It is what the shop is told to make, so the
        // driver's message carries them too.
        options: [
          ...bundleContentNames(line, locale),
          ...optionNames(line, locale),
        ],
        optionIds: asArray(line.order_line_options).map(
          (o) => o.item_option_id as string,
        ),
        isBundle:
          Array.isArray(line.bundle_contents) &&
          line.bundle_contents.length > 0,
        nameAr: localized(line.name, "ar"),
        optionsAr: [
          ...bundleContentNames(line, "ar"),
          ...optionNames(line, "ar"),
        ],
      });
    }
  }

  return { ...order, lines };
}

/**
 * How many orders sit at each status, **within the current scope**.
 *
 * Scoped, because a count that ignores the scope contradicts the list beside
 * it: Today showing four orders under a tab labelled thirty-nine is not a
 * detail, it is the screen disagreeing with itself.
 *
 * ## What is being counted
 *
 * Orders, not portions — the order is the operator's unit. An order counts
 * toward a status when **any** of its shops is at it, so a two-shop order split
 * across two statuses appears under both. That is the honest reading of "this
 * status has work at N orders", and the alternative — deriving one status per
 * order in SQL — would need a function for a number beside a tab.
 *
 * One `head` request per status, counted in the database. Never a select whose
 * rows are counted in the browser: `delivered` only grows, so that would mean
 * transferring the whole order history to draw a number, getting slower every
 * week the business succeeds.
 */
export async function fetchStatusCounts(
  scope: Scope = "all",
): Promise<Record<string, number>> {
  const { since, until } = scopeWindow(scope);

  const results = await Promise.all(
    ORDER_STATUS_SLUGS.map(async (slug) => {
      let query = getClient()
        .from("orders")
        .select("id, order_stores!inner(step)", {
          count: "exact",
          head: true,
        })
        .is("deleted_at", null)
        .is("order_stores.removed_at", null)
        .eq("order_stores.step", slug);

      if (since) query = query.gte("placed_at", since);
      if (until) query = query.lt("placed_at", until);

      const { count, error } = await query;
      if (error) throw new Error(`Could not count ${slug}: ${error.message}`);
      return [slug, count ?? 0] as const;
    }),
  );

  return Object.fromEntries(results);
}

/**
 * Sets a whole order's status.
 *
 * **The order is the unit, not the shop.** A customer who orders from two shops
 * places one order: they are told one status, they wait for one delivery, and
 * it arrives on one courier run — `place_order` prices the delivery from the
 * farthest shop precisely because the basket is one journey. "Half confirmed"
 * is not a state anybody outside the schema can act on.
 *
 * One call, not a loop over the portions. A loop that fails on its third
 * request leaves an order half-moved, with no record of what was intended; the
 * function is atomic, so either the order moved or it did not. It is also
 * idempotent, which is what makes the optimistic UI safe to retry.
 */
export async function advanceOrder(
  orderId: string,
  statusSlug: string,
  /**
   * The status the screen showed when the operator pressed — `0173`.
   *
   * With it, the function refuses (`MOVED`) when any live portion is somewhere
   * else: another operator, another tab, or the customer moved it first, and a
   * press made against a stale row would otherwise land on top of theirs. An
   * undo passes the status it is undoing *from*, for the same reason.
   */
  expectedFrom: string | null,
): Promise<number> {
  // A courier's two steps live in their own column (`0267`), and a step back
  // from one of them clears it.
  if (
    isCourierLeg(statusSlug) ||
    (statusSlug === "confirmed" && isCourierLeg(expectedFrom))
  ) {
    const { data, error } = await getClient().rpc("api_v1_set_courier_stage", {
      p_order_id: orderId,
      p_stage: isCourierLeg(statusSlug) ? statusSlug : null,
      p_expected_from: expectedFrom,
    });

    if (error) throw orderRefusal(error, "advance");
    return (data as number | null) ?? 0;
  }

  const { data, error } = await getClient().rpc("api_v1_advance_order", {
    p_order_id: orderId,
    p_status_slug: statusSlug,
    p_expected_from: expectedFrom,
  });

  if (error) throw orderRefusal(error, "advance");
  return (data as number | null) ?? 0;
}

/**
 * Moves a finished order — delivered or cancelled — to any other status:
 * `api_v1_reopen_order`, `0259`.
 *
 * The correction for a wrong press, and deliberately not `advanceOrder`: that
 * one never leaves a finished status, so the buttons pressed all day cannot
 * reopen anything by accident. Reopening a cancellation also restores the
 * promotion it used, past the promotion's cap if need be.
 *
 * Refuses `UNFIN` for an order still on the path and `MOVED` when the order
 * is no longer at `expectedFrom`. Returns how many portions moved; zero means
 * it was already there.
 */
export async function reopenOrder(
  orderId: string,
  statusSlug: string,
  expectedFrom: string,
): Promise<number> {
  const { data, error } = await getClient().rpc("api_v1_reopen_order", {
    p_order_id: orderId,
    p_status_slug: statusSlug,
    p_expected_from: expectedFrom,
  });

  if (error) throw orderRefusal(error, "reopen");
  return (data as number | null) ?? 0;
}

/**
 * An order as `api_v1_advance_order` would leave it after moving to `toSlug`.
 *
 * For the optimistic cache, which has to land where the server will or the
 * refetch visibly undoes it. So the function's own rule, portion by portion: a
 * delivered or cancelled portion is skipped — it will not move off either — and
 * so is one already at the target. Everything else moves, and carries the
 * target's name and position with it, because the receipt reads those off the
 * portion rather than looking the slug up again.
 *
 * `driverSent` is the hand-over (`api_v1_dispatch_order`): the portion becomes
 * locked and its step stays where it is, a placed one reading Confirmed.
 *
 * The same object back when nothing moved, so a cache that holds it does not
 * re-render for a move that changed nothing.
 */
export function withOrderMoved<T extends Pick<Order, "stores">>(
  order: T,
  toSlug: string,
): T {
  const handOver = toSlug === "driverSent";
  let moved = false;
  const stores = order.stores.map((store) => {
    if (
      isFinishedSlug(store.statusSlug) ||
      store.statusSlug === toSlug ||
      (handOver && store.rawStatus === "driverSent")
    ) {
      return store;
    }
    moved = true;
    const step = !handOver
      ? toSlug
      : store.statusSlug === "ordered"
        ? "confirmed"
        : store.statusSlug;
    // Back to Confirmed keeps the lock of a driver who still has it; the
    // refetch settles the rarer order that never had one.
    const keepsDriver =
      toSlug === "confirmed" && store.rawStatus === "driverSent";
    return {
      ...store,
      statusSlug: step,
      statusName: statusName(step),
      rawStatus:
        handOver || isCourierLeg(toSlug) || keepsDriver ? "driverSent" : toSlug,
      progress: statusProgress(step),
    };
  });
  return moved ? { ...order, stores } : order;
}

/** Handed to a driver and nothing heard yet, so the customer reads Confirmed. */
export function isWaitingOnDriver(order: Pick<Order, "stores">): boolean {
  return order.stores.some(
    (store) =>
      store.rawStatus === "driverSent" && store.statusSlug === "confirmed",
  );
}

/** The driver last handed this order, from its `order_dispatches` embed. */
function lastDriverName(row: Record<string, unknown>): string | null {
  const latest = asArray(row.order_dispatches)
    .slice()
    .sort((a, b) =>
      String(b.dispatched_at).localeCompare(String(a.dispatched_at)),
    )[0];
  return (asRecord(latest?.couriers)?.name as string | undefined) ?? null;
}

/** The cash step, from `@/lib/money` where `convertPrice` uses it too. */
export { CASH_STEP };

/**
 * A total as `round_to_cash` leaves it: to the currency's cash step, never
 * below zero.
 *
 * Half away from zero, because that is what Postgres's `round(numeric)` does —
 * `Math.round` rounds half *up*, which is the same for anything positive and
 * not for a negative sum, and this is a preview that has to land on the
 * figure the server writes.
 */
export function roundToCash(amount: number, currencyCode: string): number {
  const step = CASH_STEP[currencyCode];
  if (!step || step <= 1) return Math.max(amount, 0);
  const steps = Math.sign(amount) * Math.round(Math.abs(amount) / step);
  return Math.max(steps * step, 0);
}

/**
 * What the server's cash rounding added to, or took off, the total.
 *
 * The total is what was charged and is never recomputed here. This is only the
 * gap between it and the lines above it, so the bill adds up on screen. Zero
 * when the sum is not positive: a total clamped at nothing is not rounding,
 * and calling it that would explain the wrong thing.
 */
export function roundingOf(
  order: Pick<Order, "subtotal" | "deliveryFee" | "discount" | "total">,
): number {
  const sum = order.subtotal + order.deliveryFee - order.discount;
  return sum > 0 ? order.total - sum : 0;
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/**
 * Reads one language out of a translated column.
 *
 * Falls back to `en`, then to any non-empty value, then to an empty string —
 * the same rule `pickLocalized` applies in the app. A half-filled row degrades
 * to something readable rather than blanking the row.
 */
function localized(value: unknown, locale: string): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const candidates = [record[locale], record.en, ...Object.values(record)];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0)
      return candidate;
  }
  return "";
}

/**
 * A bundle line's dishes as they were when ordered, in one language — the
 * snapshot `order_lines.bundle_contents` keeps, never today's bundle. Empty
 * for a dish.
 */
function bundleContentNames(
  line: Record<string, unknown>,
  locale: string,
): string[] {
  const contents = Array.isArray(line.bundle_contents)
    ? (line.bundle_contents as Record<string, unknown>[])
    : [];
  return contents
    .map((content) => {
      const name = localized(content.name, locale).trim();
      const quantity = (content.quantity as number | null) ?? 1;
      return name && quantity > 1 ? `${quantity}× ${name}` : name;
    })
    .filter(Boolean);
}

/** A line's chosen options, each by its snapshot, in one language. */
function optionNames(line: Record<string, unknown>, locale: string): string[] {
  return asArray(line.order_line_options).map(
    (o) =>
      localized(o.name, locale) ||
      localized(asRecord(o.item_options)?.name, locale),
  );
}

/**
 * PostgREST returns an embedded relation as an object or an array depending on
 * its cardinality, and the difference is not always visible from the select.
 * Normalising once here keeps that quirk out of every call site.
 */
function asArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (value && typeof value === "object")
    return [value as Record<string, unknown>];
  return [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value))
    return (value[0] as Record<string, unknown>) ?? null;
  if (value && typeof value === "object")
    return value as Record<string, unknown>;
  return null;
}

/** The order's own pin, else the saved address's — see `Order.latitude`. */
function pinOf(
  row: Record<string, unknown>,
  address: Record<string, unknown> | null,
): { latitude: number | null; longitude: number | null } {
  const own = {
    latitude: (row.latitude as number | null) ?? null,
    longitude: (row.longitude as number | null) ?? null,
  };
  if (own.latitude !== null && own.longitude !== null) return own;
  return {
    latitude: (address?.latitude as number | null) ?? null,
    longitude: (address?.longitude as number | null) ?? null,
  };
}

/**
 * Where the driver collects a portion: its branch's address and pin, both or
 * neither of the pin (a latitude without its longitude is a point nobody
 * chose). Absent from the queue's query, so null there.
 */
function pickupOf(
  portion: Record<string, unknown>,
  locale: string,
): {
  pickupAddress: string | null;
  pickupLatitude: number | null;
  pickupLongitude: number | null;
} {
  const branch = asRecord(portion.branches);
  const latitude = (branch?.latitude as number | null | undefined) ?? null;
  const longitude = (branch?.longitude as number | null | undefined) ?? null;
  const pinned = latitude !== null && longitude !== null;
  return {
    pickupAddress: localized(branch?.address, locale) || null,
    pickupLatitude: pinned ? latitude : null,
    pickupLongitude: pinned ? longitude : null,
  };
}

/**
 * Where this portion's kitchen is sent its half of the order.
 *
 * The number lives on the branch since `0101` — in `branch_contacts` since
 * `0221`, so only staff can read it. Reading the shop's old column told the
 * operator to add a number the shop already had, and `0222` dropped it.
 *
 * The branch that took the order first: on a chain, the message has to reach
 * the kitchen cooking it, not the main one. An archived branch is still asked —
 * the order was placed there and that kitchen is the one holding it. Then the
 * shop's number as the Catalogue shows it (its first live branch's), for
 * portions written before `branch_id` was.
 */
/**
 * The branch's name, when the shop has somewhere else it could be.
 *
 * Counted against the shop's *other* live branches, not all of them: a chain
 * that has closed every place but one is a one-place shop again, and an order
 * taken at a branch archived since still names it while another stays open —
 * the driver has to know it is not the one still trading.
 */
function branchNameOf(
  portion: Record<string, unknown>,
  locale: string,
): string | null {
  const branch = asRecord(portion.branches);
  if (!branch) return null;
  const others = asArray(asRecord(portion.stores)?.branches).filter(
    (one) => one.deleted_at == null && one.id !== branch.id,
  );
  if (others.length === 0) return null;
  return localized(branch.name, locale) || null;
}

/**
 * The branch's written address — always, not only on a chain: every shop name
 * in the dashboard has its address under it (user, 2026-11-26).
 */
function branchAddressOf(
  portion: Record<string, unknown>,
  locale: string,
): string | null {
  const branch = asRecord(portion.branches);
  return localized(branch?.address, locale) || null;
}

/**
 * The branch's own name on a chain, the shop's otherwise.
 *
 * Not "shop — branch" (user, 2026-11-07): a branch is named in full already
 * ("Khalifeh Al Men3em Chicken"), so the pair said it twice. What tells two
 * branches apart is the address, which {@link placeLine} and `PlaceName` add.
 */
export function placeName(
  store: Pick<OrderStore, "storeName" | "branchName">,
): string {
  return store.branchName ?? store.storeName;
}

/**
 * One place on one line, for a list: the name, then the branch's address —
 * "Khalifeh Al Men3em Chicken, Hamra, Bliss Street".
 */
export function placeLine(
  store: Pick<OrderStore, "storeName" | "branchName" | "branchAddress">,
): string {
  const name = placeName(store);
  return store.branchAddress ? `${name}, ${store.branchAddress}` : name;
}

/** Every place on an order, for a list — one per shop, apart by a semicolon. */
export function placesLine(
  stores: readonly Pick<
    OrderStore,
    "storeName" | "branchName" | "branchAddress"
  >[],
): string {
  return stores.map(placeLine).join("; ");
}

function kitchenPhone(portion: Record<string, unknown>): string | null {
  const fromBranch = whatsappOf(asRecord(portion.branches));
  if (fromBranch) return fromBranch;
  const store = asRecord(portion.stores);
  return store ? orderPhone(store) : null;
}

function toOrder(row: Record<string, unknown>, locale: string): Order {
  const user = asRecord(row.users);
  const address = asRecord(row.addresses);

  return {
    id: row.id as string,
    code: row.code as string,
    amendedAt: (row.amended_at as string | null) ?? null,
    driverName: lastDriverName(row),
    placedAt: row.placed_at as string,
    // An account that never finished setup has an empty name — that is the flag
    // the app routes on. Rendering it blank would read as a data fault.
    customerId: row.user_id as string,
    customerName: ((user?.name as string) ?? "").trim(),
    // The number for the door the order went to — the address's own, copied
    // onto the order when it was placed (app migration 0156) — and the
    // account's only for an order placed before addresses had one.
    customerPhone:
      ((row.contact_phone as string | null) || (user?.phone as string)) ?? "",
    addressLine: row.address_line as string,
    courierNote: (row.courier_note as string | null) ?? null,
    // Both from one source, never one from each: `0131` holds the order's pair
    // to both-or-neither, and a latitude from the order beside a longitude
    // from the address book is a point nobody chose.
    ...pinOf(row, address),
    currencyCode: row.currency_code as string,
    shopRate: oneShopRate(asArray(row.order_stores)),
    subtotal: row.subtotal as number,
    deliveryFee: row.delivery_fee as number,
    discount: row.discount as number,
    total: row.total as number,
    secondCurrency: (row.second_currency as string | null) ?? null,
    secondBill: (row.second_bill as number | null) ?? null,
    stores: asArray(row.order_stores).map((store) => {
      const slug = (store.step as string | null) ?? "";
      return {
        id: store.id as string,
        storeId: store.store_id as string,
        storeName: localized(asRecord(store.stores)?.name, locale),
        branchName: branchNameOf(store, locale),
        branchAddress: branchAddressOf(store, locale),
        ...pickupOf(store, locale),
        shopRate: oneShopRate([store]),
        storeWhatsapp: kitchenPhone(store),
        storeImageUrl:
          (asRecord(store.stores)?.image_url as string | null) ?? null,
        statusSlug: slug,
        statusName: statusName(slug),
        rawStatus: (store.status as string | null) ?? "",
        progress: statusProgress(slug),
        subtotal: store.subtotal as number,
        earnings: earningsOf(asRecord(store.order_store_earnings)),
        arabic: {
          storeName: localized(asRecord(store.stores)?.name, "ar"),
          branchName: branchNameOf(store, "ar"),
          pickupAddress: pickupOf(store, "ar").pickupAddress,
        },
      };
    }),
  };
}

/** A portion's `order_store_earnings` row, or null — see `OrderStore.earnings`. */
function earningsOf(
  row: Record<string, unknown> | null,
): OrderStoreEarnings | null {
  if (!row) return null;
  const model = row.model === "markup" ? "markup" : "commission";
  const rate = row.commission_percent;
  return {
    model,
    // `numeric(5, 2)` arrives as a string.
    commissionPercent:
      rate == null || !Number.isFinite(Number(rate)) ? null : Number(rate),
    sales: Number(row.sales ?? 0),
    storeDue: Number(row.store_due ?? 0),
    earning: Number(row.earning ?? 0),
  };
}

function storePricesOf(row: Record<string, unknown> | null): {
  storeUnitPrice: number | null;
  storeOptionsPrice: number | null;
} {
  return {
    storeUnitPrice:
      row?.store_unit_price == null ? null : Number(row.store_unit_price),
    storeOptionsPrice:
      row?.store_options_price == null ? null : Number(row.store_options_price),
  };
}

/**
 * How many orders still need somebody, for the rail's badge.
 *
 * ## One request, and a count of *orders*
 *
 * Not `fetchStatusCounts` summed. That returns a count per status, and an order
 * spanning two shops at two different steps is counted under both — so adding
 * them up reports more orders than exist, on the one number that is on screen
 * all day. Filtering `orders` by an `!inner` embed counts orders, once each,
 * however many shops are on them.
 *
 * A `head` request, so nothing is transferred: the badge wants a number, and
 * the plan's rule is that a count is never a select whose rows are counted in
 * the browser.
 *
 * ## "Live" is every status that is not finished
 *
 * `liveStatusSlugs` derives it from the hardcoded path, so the badge, the
 * queue's Live scope and `live_order_count()` in the database mean the same
 * thing by it.
 */
export async function fetchLiveOrderCount(): Promise<number> {
  const { count, error } = await getClient()
    .from("orders")
    .select("id, order_stores!inner(step)", {
      count: "exact",
      head: true,
    })
    .is("deleted_at", null)
    .is("order_stores.removed_at", null)
    .in("order_stores.step", liveStatusSlugs());

  if (error) throw new Error(`Could not count live orders: ${error.message}`);
  return count ?? 0;
}

/**
 * The statuses an order can still be moved on from — everything but delivered
 * and cancelled, in path order.
 */
export function liveStatusSlugs(): string[] {
  return ORDER_STATUS_SLUGS.filter((slug) => !isFinishedSlug(slug));
}

/**
 * Normalises however a code was typed.
 *
 * Codes look like `#DL-260830-00042` and arrive read aloud, copied out of a
 * message, or with the hash left off. The hash and any spaces go; **the hyphens
 * stay**, because they are in the stored value — stripping them produced a term
 * that could never match anything, which is the kind of search bug that reads
 * as "there are no orders".
 *
 * So `#DL-260830-00042`, `DL-260830-00042` and `00042` all find it. Typing
 * across a hyphen without one does not, which is the acceptable half of the
 * trade.
 */
export function searchTerm(input: string): string {
  return input.trim().replace(/^#/, "").replace(/\s+/g, "");
}
