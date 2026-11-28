import type { DayHours } from "@/features/catalog/api/hours";
import { SEARCH } from "@/lib/limits";
import { statusName } from "@/lib/order-status";
import { digitsOf } from "@/lib/phone";
import {
  clipToOurHours,
  isOpenNow,
  withinOurHours,
  type OurHours,
} from "@/lib/week";
import { matchesLike } from "@/lib/search";
import { getClient } from "@/lib/supabase/client";
import { oneShopRate } from "@/features/reference/shop-rate";
import { orderRefusal } from "@/features/orders/api/refusal";
import { isMissingColumn } from "@/features/settings/api/app-settings";

/**
 * The drivers an order can be handed to.
 *
 * A small table (migration `0081`) with no customer-facing side: nothing in the
 * app reads it, and its RLS policy is operators only, because a driver's mobile
 * number is not part of what an order discloses.
 *
 * ## The phone is stored the way it is used
 *
 * Digits, international, no `+` — which is exactly what a `wa.me` link takes.
 * Normalising on the way *in* means no screen has to strip punctuation on the
 * way out, and there is one place where "05 12 34 56" becomes a number rather
 * than one per caller, each slightly different.
 */

export type Courier = {
  id: string;
  name: string;
  /** Digits only, international, no `+`. */
  phone: string;
  sortOrder: number;
  /**
   * When they work, one window per weekday they do.
   *
   * A day with no entry is a day off — the same rule `store_hours` follows, and
   * the reason there is no `isActive` here any more. Whether a driver is taking
   * orders is *read* from this against the clock (`isOpenAt`), not set by hand:
   * a switch somebody has to remember twice a day is one that is wrong at
   * exactly the hours it matters. See migration 0084.
   */
  hours: DayHours[];
  /** Still on the books. `false` is a driver who has left — never deleted. */
  isActive: boolean;
  /**
   * Overrules the rota for tonight, or `null` to follow it.
   *
   * Three states rather than two, and `null` is the point: it is the default,
   * and it is what a driver goes back to. A plain boolean would mean that the
   * first time anybody flipped a switch the rota stopped applying to that
   * person for ever — silently, until they were dispatched at four in the
   * morning. See migration 0085.
   *
   * It lasts until `availableOverrideUntil` (0280) — read it through
   * `liveOverride`, never directly, or a switch from last night still counts.
   */
  availableOverride: boolean | null;
  /**
   * When the switch stops counting: the next time our hours turn after it was
   * set — closing if we were open, opening if we were closed. The database
   * stamps it (0280); null when there is no switch, or on a database without
   * the column yet, where the switch keeps counting as it always did.
   */
  availableOverrideUntil: string | null;
};

// One literal, not a concatenation: supabase-js parses this string at the type
// level to work out the row shape, and a `+` between two halves defeats that —
// every read then comes back as an error union and the mappers stop compiling.
const COLUMNS =
  "id, name, phone, sort_order, available_override, available_override_until, deleted_at, courier_hours ( day_of_week, opens_at, closes_at )";
// Without 0280's column, so the drivers screen and the dispatch dialog keep
// working on a database that has not had it yet.
const COLUMNS_BEFORE_0280 =
  "id, name, phone, sort_order, available_override, deleted_at, courier_hours ( day_of_week, opens_at, closes_at )";

/** Runs a couriers read, once more without 0280's column if it is missing. */
async function withColumns<
  R extends { error: { code?: string; message: string } | null },
>(read: (columns: string) => PromiseLike<R>): Promise<R> {
  const first = await read(COLUMNS);
  if (first.error && isMissingColumn(first.error)) {
    return read(COLUMNS_BEFORE_0280);
  }
  return first;
}

function toCourier(row: Record<string, unknown>): Courier {
  const hours = Array.isArray(row.courier_hours)
    ? (row.courier_hours as Record<string, unknown>[])
    : [];

  return {
    id: row.id as string,
    name: row.name as string,
    phone: row.phone as string,
    sortOrder: row.sort_order as number,
    availableOverride: (row.available_override as boolean | null) ?? null,
    availableOverrideUntil:
      (row.available_override_until as string | null | undefined) ?? null,
    isActive: row.deleted_at === null,
    hours: hours
      .map((day) => ({
        dayOfWeek: day.day_of_week as number,
        opensAt: day.opens_at as string,
        closesAt: day.closes_at as string,
      }))
      .sort((a, b) => a.dayOfWeek - b.dayOfWeek),
  };
}

/**
 * Every driver on the books, archived ones excluded.
 *
 * Not paginated, and deliberately: this is an address book of a handful of
 * people, not a list. A screen that pages through three rows spends a query on
 * saying there are no more.
 *
 * ## The search still goes to the database
 *
 * Even here, where the whole list is already in the browser. Filtering the
 * loaded rows would work today and would be the wrong shape the moment a shop
 * runs a dozen drivers across two shifts — and the plan's rule exists precisely
 * because that failure is silent: a search that only finds what you can already
 * see shows nothing and reads as "we do not have that".
 *
 * **Punctuation in a number is ignored.** Somebody looking for a driver types
 * the number the way they say it — `70 123 456` — and the column holds digits.
 * Searching the raw term against a normalised column finds nothing at all,
 * which is the least helpful possible answer to a correct query.
 */
export async function fetchCouriers(search = ""): Promise<Courier[]> {
  const term = search.trim();

  // Inactive drivers are included and filtered on screen. They are not deleted
  // rows to be hidden — they are people who have left, and the list has a tab
  // for finding them again.
  const { data, error } = await withColumns((columns) => {
    let query = getClient()
      .from("couriers")
      .select(columns)
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true });

    if (term.length >= SEARCH.minTerm) {
      const digits = digitsOf(term);
      query = query.or(
        [
          matchesLike("name", term),
          // Only when the term contains digits at all: a bare `%%` matches
          // every row, so a name search would quietly return the whole table
          // and look like the filter had failed.
          ...(digits ? [matchesLike("phone", digits)] : []),
        ].join(","),
      );
    }
    return query;
  });
  if (error) throw new Error(`Could not read drivers: ${error.message}`);
  // A column list chosen at run time is a plain string to supabase-js, so the
  // row type is said here rather than parsed from it.
  return ((data ?? []) as unknown as Record<string, unknown>[]).map(toCourier);
}

/** One driver, for their own page. Null when the id is not a live driver. */
export async function fetchCourier(id: string): Promise<Courier | null> {
  const { data, error } = await withColumns((columns) =>
    getClient().from("couriers").select(columns).eq("id", id).maybeSingle(),
  );

  if (error) throw new Error(`Could not read the driver: ${error.message}`);
  return data ? toCourier(data as unknown as Record<string, unknown>) : null;
}

/**
 * An order handed to a driver.
 *
 * Deliberately narrow about what it claims. See migration 0083: this says the
 * operator opened a chat about this order, not that the driver read it and not
 * that anything arrived. Whether it was *delivered* is what the order's status
 * says, and that is set by a person.
 */
export type Dispatch = {
  id: string;
  dispatchedAt: string;
  /**
   * When the order was placed. Which day a hand-over counts towards is read
   * from this, not `dispatchedAt`: an order placed at 23:55 and handed over
   * at 00:10, after we close, is still that night's.
   */
  placedAt: string;
  orderId: string;
  orderCode: string;
  /**
   * The delivery fee quoted on that order. Not what the customer paid when a
   * promotion made delivery free — that is `deliveryFee - deliveryWaived`,
   * and it is the part inside `orderTotal`.
   */
  deliveryFee: number;
  /**
   * What a promotion took off the fee (`orders.discount`, capped at the fee,
   * as `0285` reads it). Since `0203` a promotion is free delivery and takes
   * the whole fee, so this is 0 or `deliveryFee`. Nobody paid it, so the
   * driver collected none of it.
   */
  deliveryWaived: number;
  orderTotal: number;
  /**
   * The platform's part of `orderTotal` — the commission, or the markup on a
   * markup shop (`order_store_earnings.earning`, `0262`), summed over the
   * order's shops that are not cancelled. 0 for a portion placed before `0262`,
   * which carried no commission.
   */
  commission: number;
  currencyCode: string;
  /** The rate this order's total is read at — see `oneShopRate`. */
  shopRate: number | null;
  statusSlug: string;
  statusName: string;
  /**
   * Who has this order now, when it is no longer this driver — the operator
   * handed it on afterwards. The row stays, because the first driver did get
   * the address, but it is not theirs to carry or to be counted for.
   */
  movedTo: string | null;
};

/**
 * What this driver has been given, newest first.
 *
 * Every hand-over is a row of `order_dispatches`, and a reassignment adds one
 * rather than replacing the last, so this reads each order's *latest*
 * hand-over too. Against it, a row is one of three things:
 *
 * - **Theirs** — the latest is this row.
 * - **Moved on** — the latest went to somebody else: `movedTo` names them.
 * - **An older copy** — the latest went to this same driver again (an Undo,
 *   then sent again). Dropped, so one order is one row and one count.
 */
export async function fetchDispatches(
  courierId: string,
  limit = 50,
): Promise<Dispatch[]> {
  const { data, error } = await getClient()
    .from("order_dispatches")
    .select(
      `id, dispatched_at,
       orders ( id, code, placed_at, delivery_fee, discount, total, currency_code,
         order_stores ( store_id, step, stores ( exchange_rate ),
           order_store_earnings ( earning ) ),
         order_dispatches ( id, courier_id, dispatched_at, couriers ( name ) ) )`,
    )
    .eq("courier_id", courierId)
    // Not a shop an amendment took off the order (app 0289).
    .is("orders.order_stores.removed_at", null)
    .order("dispatched_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(`Could not read the handovers: ${error.message}`);

  return (data ?? []).flatMap((row) => {
    const order = asRecord(row.orders);
    if (!order) return [];

    // The order's newest hand-over. Ties on the timestamp cannot happen in
    // practice (one transaction each, `now()` apiece), but break them by id
    // so the answer is the same on every read.
    const latest = asArray(order.order_dispatches).reduce<Record<
      string,
      unknown
    > | null>((best, one) => {
      if (!best) return one;
      const a = String(one.dispatched_at);
      const b = String(best.dispatched_at);
      const newer = new Date(a).getTime() - new Date(b).getTime();
      return newer > 0 || (newer === 0 && String(one.id) > String(best.id))
        ? one
        : best;
    }, null);

    let movedTo: string | null = null;
    if (latest && latest.id !== row.id) {
      if (latest.courier_id === courierId) return [];
      movedTo =
        ((asRecord(latest.couriers)?.name as string | undefined) ?? "") || "—";
    }

    // An order can span two shops and therefore two statuses. The row shows the
    // *least advanced* one, because "what still needs doing" is the question a
    // driver's page is being read to answer — and an order that is half
    // delivered is not delivered.
    const slug =
      asArray(order.order_stores)
        .map((portion) => portion.step as string | null)
        .find(Boolean) ?? "";

    return [
      {
        id: row.id as string,
        dispatchedAt: row.dispatched_at as string,
        placedAt: order.placed_at as string,
        orderId: order.id as string,
        orderCode: order.code as string,
        deliveryFee: Number(order.delivery_fee),
        deliveryWaived: Math.min(
          Math.max(Number(order.discount ?? 0), 0),
          Number(order.delivery_fee),
        ),
        orderTotal: Number(order.total),
        // A cancelled portion keeps its figures (0262) but was not sold, so
        // its commission is not ours.
        commission: asArray(order.order_stores)
          .filter((portion) => portion.step !== "cancelled")
          .reduce(
            (sum, portion) =>
              sum +
              Number(asRecord(portion.order_store_earnings)?.earning ?? 0),
            0,
          ),
        currencyCode: order.currency_code as string,
        shopRate: oneShopRate(asArray(order.order_stores)),
        statusSlug: slug,
        statusName: statusName(slug),
        movedTo,
      },
    ];
  });
}

/**
 * Hands an order to a driver: records it, and puts the order on its way.
 *
 * `api_v1_dispatch_order` (`0173`), one transaction. It writes the
 * `order_dispatches` row **and** moves every live portion to `driverSent` — the
 * owner's rule is that dispatching *is* "On the way", and two requests would
 * leave a window where an order has a driver and is still "Confirmed", or the
 * reverse. Direct inserts into `order_dispatches` are refused since then; the
 * table is select-only.
 *
 * Refuses, by code, what should stop a message going out: `CANCL` (cancelled),
 * `DONE` (delivered), `TAKEN` (somebody already has it and `reassign` was not
 * asked for), `NOCOU` (that driver has left). See `orderRefusal`.
 *
 * Returns the new handover's id.
 */
export async function dispatchOrder(
  orderId: string,
  courierId: string,
  /**
   * Hand it on even though somebody already has it. Only ever true after the
   * operator has been shown who that is and said yes — the default refusal is
   * what stops two operators sending the same address to two drivers.
   */
  reassign = false,
): Promise<string> {
  const { data, error } = await getClient().rpc("api_v1_dispatch_order", {
    p_order_id: orderId,
    p_courier_id: courierId,
    p_reassign: reassign,
  });

  if (error) throw orderRefusal(error, "dispatch");
  return data as string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value))
    return (value[0] as Record<string, unknown>) ?? null;
  return (value as Record<string, unknown>) ?? null;
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

export type CourierDraft = {
  name: string;
  phone: string;
  /** The week. Omitted on an edit that is only changing the name or number. */
  hours?: DayHours[];
  /**
   * `undefined` leaves it alone; `null` clears it back to the rota.
   *
   * The distinction matters because "do not touch this" and "stop overruling
   * the rota" are different instructions and both have to be expressible — a
   * patch that treated them the same would either be unable to clear an
   * override or would clear one every time somebody renamed a driver.
   */
  availableOverride?: boolean | null;
};

export async function createCourier(draft: CourierDraft): Promise<Courier> {
  // Inserted once, read back with whichever columns the database has: a
  // retried insert would be a second driver.
  const { data: inserted, error: insertError } = await getClient()
    .from("couriers")
    .insert({ name: draft.name.trim(), phone: digitsOf(draft.phone) })
    .select("id")
    .single();
  if (insertError) throw new Error(insertError.message);
  const { data, error } = await withColumns((columns) =>
    getClient()
      .from("couriers")
      .select(columns)
      .eq("id", (inserted as { id: string }).id)
      .single(),
  );

  if (error) throw new Error(error.message);

  const created = toCourier(data as unknown as Record<string, unknown>);
  if (draft.hours) await saveCourierHours(created.id, draft.hours);
  return created;
}

export async function updateCourier(
  id: string,
  patch: Partial<CourierDraft>,
): Promise<void> {
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = patch.name.trim();
  if (patch.phone !== undefined) row.phone = digitsOf(patch.phone);
  if (patch.availableOverride !== undefined)
    row.available_override = patch.availableOverride;

  if (Object.keys(row).length > 0) {
    const { error } = await getClient()
      .from("couriers")
      .update(row)
      .eq("id", id);
    if (error) throw new Error(error.message);
  }

  if (patch.hours) await saveCourierHours(id, patch.hours);
}

/**
 * Writes a driver's week.
 *
 * The same two-step `saveStoreHours` does, and for the same reasons: a closed
 * day is the **absence** of a row, so saving has to delete as well as insert,
 * and the delete covers days that were already closed because that is a no-op
 * and cheaper than working out which ones changed.
 *
 * Not atomic. PostgREST has no transaction and a `security definer` function
 * taking arbitrary rows is a wider hole than this fixes — a half-applied week
 * is a wrong timetable rather than a broken one, the caller refetches on
 * success *and* failure so the screen shows what actually landed, and running
 * it again fixes it.
 */
export async function saveCourierHours(
  courierId: string,
  week: DayHours[],
): Promise<void> {
  const client = getClient();

  const working = week.filter((day) => day.opensAt && day.closesAt);
  const off = [0, 1, 2, 3, 4, 5, 6].filter(
    (day) => !working.some((one) => one.dayOfWeek === day),
  );

  if (off.length > 0) {
    const { error } = await client
      .from("courier_hours")
      .delete()
      .eq("courier_id", courierId)
      .in("day_of_week", off);
    if (error) throw new Error(error.message);
  }

  if (working.length > 0) {
    const { error } = await client.from("courier_hours").upsert(
      working.map((day) => ({
        courier_id: courierId,
        day_of_week: day.dayOfWeek,
        opens_at: day.opensAt,
        closes_at: day.closesAt,
      })),
      { onConflict: "courier_id,day_of_week" },
    );
    if (error) throw new Error(error.message);
  }
}

/**
 * Whether a driver is still on the books.
 *
 * **There is no delete.** A driver who has left still appears on every order
 * they carried, and a row removed from under `order_dispatches` would leave a
 * history pointing at a name nobody can look up — which is the history somebody
 * reads precisely when an old order is being questioned.
 *
 * So it is `deleted_at`, used as an on/off rather than as a tombstone: clearing
 * it brings the same person back, with the same number. That matters more here
 * than on most tables, because re-typing a phone number is where a digit gets
 * lost, and a wrong digit sends a customer's address to a stranger.
 *
 * The two states are different questions and both are needed:
 *
 * - **Active** — do they work here at all. Set by hand, changes rarely.
 * - **Taking orders** — are they working *now*. Read from `courier_hours`, with
 *   `available_override` for tonight's exception.
 *
 * An inactive driver is never offered, whatever their rota says.
 */
export async function setCourierActive(
  id: string,
  active: boolean,
): Promise<void> {
  const { error } = await getClient()
    .from("couriers")
    .update({ deleted_at: active ? null : new Date().toISOString() })
    .eq("id", id);

  if (error) throw new Error(error.message);
}

/**
 * Whether a driver is taking orders **now**.
 *
 * One function, because the question is asked in five places — the row's badge,
 * the two filter tabs, the profile, and which names the dispatch dialog offers
 * — and a rule spelled out five times is one that will be spelled differently
 * in the fifth.
 *
 * The override wins where it is set, and `null` falls through to the rota. That
 * order is the whole design: the rota is the standing answer and the override
 * is tonight's exception, not the other way round.
 *
 * The rota counts only inside **our** hours (`ours`, from `app_settings`): a
 * driver down for 16:00–02:00 while we close at midnight is off at 00:30. The
 * switch still reaches past them on purpose — an order taken at 23:58 has to
 * go out after we close — and it lasts only until our hours next turn (0280),
 * so it cannot become a standing exception.
 */
export function isTakingOrders(
  courier: Courier,
  ours?: OurHours | null,
  now: Date = new Date(),
): boolean {
  // Someone who has left is never taking orders, whatever their old rota or a
  // stale override says. The employment state wins over both.
  if (!courier.isActive) return false;
  const override = liveOverride(courier, now);
  if (override !== null) return override;
  // Without the switch, only inside our hours: nobody delivers for us while
  // we are closed, whatever their week says. Before the settings have loaded,
  // the week alone.
  if (!ours) return isOpenNow(courier.hours, now);
  return (
    withinOurHours(ours, now) &&
    isOpenNow(clipToOurHours(courier.hours, ours), now)
  );
}

/**
 * The switch as it stands at `now`: null once its end has passed (0280), the
 * same reading `courier_override_now` gives dispatch.
 */
export function liveOverride(
  courier: Courier,
  now = new Date(),
): boolean | null {
  if (courier.availableOverride === null) return null;
  const until = courier.availableOverrideUntil;
  if (until !== null && new Date(until).getTime() <= now.getTime()) return null;
  return courier.availableOverride;
}

/** Is the rota currently being overruled? The screens have to say so. */
export function isOverridden(courier: Courier, now = new Date()): boolean {
  return liveOverride(courier, now) !== null;
}
