import { getClient } from "@/lib/supabase/client";

import { orderRefusal } from "./refusal";

/**
 * Changing an order that has already been placed.
 *
 * Something is out of stock, or there are two left and three were ordered, or
 * the shop offers something else instead. Before migration `0082` the only
 * thing the dashboard could do about that was cancel — which is the one outcome
 * nobody wanted, and which the operator would then have to explain.
 *
 * ## Nothing here decides anything
 *
 * The whole change goes to `api_v1_amend_order` as one payload, and Postgres
 * recomputes the totals. That is not squeamishness about arithmetic: an
 * amendment is a removal *and* an insertion *and* three sums, and a client that
 * did any of it would be a second place where an order's total is decided —
 * which is how a receipt and a bill end up disagreeing about the same order.
 *
 * The delivery fee and the discount deliberately do not move. The reasoning is
 * on the migration, and it belongs there because it is a rule about money
 * rather than about a screen: the van still drives, and a promotion the
 * customer earned is not taken back because the kitchen ran out.
 */

/** Why a line differs from what was ordered. */
export type AmendmentReason =
  /** None left; the line is not coming at all. */
  | "out_of_stock"
  /** Some left, fewer than were asked for. */
  | "short"
  /** Swapped out; a substitute line points back at this one. */
  | "replaced"
  /** The line that arrived instead. */
  | "substitute"
  /** Put on the order by phone after it was placed — app `0289`. */
  | "added";

export type LineChange = {
  lineId: string;
  /** How many are actually coming. `0` is "none of them". */
  fulfilledQuantity: number;
  reason: Exclude<AmendmentReason, "replaced" | "substitute" | "added">;
};

export type Substitution = {
  /** The line that is not coming. */
  replacesLineId: string;
  /** What is coming instead, priced at today's menu price. */
  menuItemId: string;
  quantity: number;
  /**
   * The choices made on it — a size, a bread, extras.
   *
   * Empty is ordinary. Their prices are added to the line by the function
   * (migration 0091), the same way `place_order` adds them, because a
   * substitute charged without its extras is a total the customer never agreed
   * to on the phone.
   */
  optionIds: string[];
};

/**
 * Something put on the order after it was placed — app `0289`.
 *
 * Either a dish from any shop (one not yet on the order joins on the branch
 * checkout would have used, and delivery is priced again for the new route),
 * or "more of that line": the same dish, choices and note, as a line of its
 * own. Never a count past what was ordered — the installed apps read any
 * fulfilled count as "Only N available".
 */
export type Addition =
  | {
      storeId: string;
      menuItemId: string;
      quantity: number;
      optionIds: string[];
    }
  | { likeLineId: string; quantity: number };

export type AmendedTotals = {
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
};

/** What an amendment is: the counts set and the dishes sent instead. */
export type Amendment = {
  orderId: string;
  /**
   * On a customer's line, how many of what they ordered are coming (up to
   * what they ordered; back at it clears the change). On a line *we* put
   * there — added or a substitute — its new quantity, and zero removes it.
   * A shop left with nothing coming leaves the order (app `0289`).
   */
  changes: LineChange[];
  substitutions: Substitution[];
  additions: Addition[];
  /**
   * The order's total when the form was opened — `0173`.
   *
   * The function refuses (`MOVED`) when the total has changed since: another
   * operator amended it while this form was open, and these changes were
   * chosen against lines that are no longer what the order says. Without it,
   * the second save landed on top of the first and the customer was told one
   * total on the phone and charged another.
   */
  expectedTotal: number;
  /**
   * How many amendments the order had when the form was opened — `0175`.
   *
   * The real version check. Two different amendments can land on the same
   * total, since a lira total rounds to 1,000, so the total alone can miss
   * one; the count cannot. Null when it could not be read, which leaves the
   * total check standing on its own.
   */
  expectedAmendments: number | null;
};

/** The `p_changes` payload — one shape for the preview and the save. */
function changesPayload(input: Amendment) {
  return {
    lines: input.changes.map((change) => ({
      line_id: change.lineId,
      fulfilled_quantity: change.fulfilledQuantity,
      reason: change.reason,
    })),
    substitutes: input.substitutions.map((swap) => ({
      replaces_line_id: swap.replacesLineId,
      menu_item_id: swap.menuItemId,
      quantity: swap.quantity,
      option_ids: swap.optionIds,
    })),
    additions: input.additions.map((one) =>
      "likeLineId" in one
        ? { like_line_id: one.likeLineId, quantity: one.quantity }
        : {
            store_id: one.storeId,
            menu_item_id: one.menuItemId,
            quantity: one.quantity,
            option_ids: one.optionIds,
          },
    ),
  };
}

function totalsOf(data: unknown): AmendedTotals {
  const row = data as Record<string, unknown>;
  return {
    subtotal: Number(row.subtotal),
    deliveryFee: Number(row.delivery_fee),
    discount: Number(row.discount),
    total: Number(row.total),
  };
}

export async function amendOrder(
  input: Amendment & { note: string },
): Promise<AmendedTotals> {
  const { data, error } = await getClient()
    .rpc("api_v1_amend_order", {
      p_order_id: input.orderId,
      p_changes: changesPayload(input),
      p_note: input.note,
      p_expected_total: input.expectedTotal,
      p_expected_amendments: input.expectedAmendments ?? undefined,
    })
    .single();

  if (error) throw orderRefusal(error, "amend");
  return totalsOf(data);
}

/**
 * What `amendOrder` would write, without writing it — `0233`.
 *
 * The function runs the amendment itself and rolls it back, so the figure is
 * the save's to the minor unit: the branch's price for a substitute, converted
 * into the order's currency at the shop's rate, sized by `line_price`, and
 * rounded to the cash step. Working that out here was QA-012 — the brand's
 * price, unconverted, read down the phone as the new total.
 *
 * It refuses as the save would, with the same codes, so a stale form or a
 * missing rate shows before Save rather than on it.
 */
export async function previewAmendment(
  input: Amendment,
): Promise<AmendedTotals> {
  const { data, error } = await getClient()
    .rpc("api_v1_preview_amendment", {
      p_order_id: input.orderId,
      p_changes: changesPayload(input),
      p_expected_total: input.expectedTotal,
      p_expected_amendments: input.expectedAmendments ?? undefined,
    })
    .single();

  if (error) throw orderRefusal(error, "amend");
  return totalsOf(data);
}
