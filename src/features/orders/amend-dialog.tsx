"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Minus,
  Plus,
  Store,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useState } from "react";

import {
  Badge,
  Button,
  Dialog,
  Field,
  Textarea,
  Thumb,
  cx,
  useToasts,
} from "@/components/ui";
import { Select } from "@/components/ui/select";
import {
  useGuardedAction,
  useUnsavedChanges,
} from "@/components/unsaved-changes";
import { fetchStoreOptions } from "@/features/catalog/api/stores";
import { ShopAddress } from "@/features/catalog/shops/shop-address";
import { ShopSelect } from "@/features/catalog/shops/shop-select";
import { useMenu } from "@/features/catalog/use-menu";
import { useItemOptionGroups } from "@/features/catalog/use-options";
import { Price } from "@/features/reference/price";
import { pickLocalized } from "@/i18n/db-text";
import { t } from "@/i18n/translations";
import { unitLabel } from "@/lib/unit-label";
import { itemUnit, linePrice } from "@/lib/units";

import {
  amendOrder,
  previewAmendment,
  type Addition,
  type Amendment,
  type LineChange,
  type Substitution,
} from "./api/amend";
import { countAmendments } from "./api/history";
import { roundingOf, type Order, type OrderLine } from "./api/orders";
import { PlaceName } from "./place";
import { OrderRefusal } from "./api/refusal";
import { orderKeys } from "./use-orders";

/**
 * Editing an order after the customer has been rung.
 *
 * ## It looks like the receipt, and every line has − and +
 *
 * The operator is on the phone saying "make it three", "drop the fries",
 * "add a Pepsi from the bakery". So the form is the receipt itself, grouped by
 * shop, and each line carries one stepper. Down is fewer — zero is none of
 * it, and on a line of the customer's a dish to send instead can be picked.
 * Up past what was ordered is more of the same (app `0289` writes the extra
 * as an added line of its own; the installed apps read a count past the order
 * as "Only N available"). **Add item** finds any dish in any shop.
 *
 * ## Shops come and go, and delivery follows them
 *
 * **Remove shop** brings every line of a shop to zero, and the shop leaves
 * the order. A dish from a shop not on the order brings that shop in, on the
 * branch checkout would have picked. Either way the database prices delivery
 * again for the new route (`0289`) and the footer shows the new fee — free
 * delivery stays free.
 *
 * ## The new total is the database's, and it is on screen before Save
 *
 * Every change is sent to `api_v1_preview_amendment` (`0233`), which runs the
 * amendment and rolls it back — branch prices, conversion, the route and
 * `line_price` all live there (QA-012). The changes, in words, and the
 * before → after sit right above Save.
 */
export function AmendDialog({
  order,
  lines,
  onClose,
}: {
  order: Order;
  lines: OrderLine[];
  onClose: () => void;
}) {
  const toast = useToasts();
  const queryClient = useQueryClient();
  const guarded = useGuardedAction();

  /** Line id → how many it should be. Absent means as it stands. */
  const [counts, setCounts] = useState<Record<string, number>>({});
  /** Line id → the dish sent instead, and its name for the summary. */
  const [swaps, setSwaps] = useState<
    Record<string, { id: string; name: string }>
  >({});
  /** Line id → the choices made on the substitute (an option is one dish's). */
  const [swapOptions, setSwapOptions] = useState<Record<string, string[]>>({});
  /**
   * Line id → its choices as they should be, and their names for the summary.
   * Absent means as ordered. Saved as the same dish sent instead of the line,
   * so the database prices the new choices as any substitute (`0289`).
   */
  const [rechoices, setRechoices] = useState<Record<string, Rechoice>>({});
  /** Dishes put on the order in this form, not yet saved. */
  const [adds, setAdds] = useState<NewLine[]>([]);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState("");

  /**
   * The total this form was opened against, held for the life of the form —
   * realtime refetches the order under it, and a prop would move the
   * baseline to whatever somebody else saved (`p_expected_total`).
   */
  const [openedAt] = useState(order.total);

  /** The amendment count when the form opened — `p_expected_amendments`. */
  const seen = useQuery({
    queryKey: [...orderKeys.amendments(order.id), "count"],
    queryFn: () => countAmendments(order.id),
    gcTime: 0,
  });
  const [amendmentsAtOpen, setAmendmentsAtOpen] = useState<number | null>(null);
  if (amendmentsAtOpen === null && seen.data !== undefined) {
    setAmendmentsAtOpen(seen.data);
  }

  // A line that already has a substitute is history: the function refuses a
  // count on it (LINEX), since it would charge beside its replacement.
  const replaced = new Set(
    lines.map((line) => line.replacesLineId).filter(Boolean),
  );
  const editable = (line: OrderLine) => !replaced.has(line.id);

  const amendment = buildAmendment({
    order,
    lines: lines.filter(editable),
    counts,
    swaps,
    swapOptions,
    rechoices,
    adds,
    expectedTotal: openedAt,
    expectedAmendments: amendmentsAtOpen,
  });
  const touched =
    amendment.changes.length > 0 ||
    amendment.substitutions.length > 0 ||
    amendment.additions.length > 0;
  useUnsavedChanges(touched || note.trim() !== "");

  const preview = useQuery({
    queryKey: [
      ...orderKeys.amendments(order.id),
      "preview",
      amendment.changes,
      amendment.substitutions,
      amendment.additions,
      openedAt,
      amendmentsAtOpen,
    ],
    queryFn: () => previewAmendment(amendment),
    enabled: touched && !seen.isPending,
    placeholderData: (previous) => previous,
    retry: false,
    gcTime: 0,
  });

  const amend = useMutation({
    mutationFn: () => amendOrder({ ...amendment, note }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orderKeys.all });
      toast.success(t("amend.done", { code: order.code }));
      onClose();
    },
    onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: orderKeys.all });
      toast.danger(
        error instanceof Error ? error.message : t("common.somethingWentWrong"),
      );
      // Stale form: somebody else amended it, a line was replaced, or it has
      // left the kitchen. Saving again would be refused the same way.
      if (
        error instanceof OrderRefusal &&
        (error.code === "MOVED" ||
          error.code === "LINEX" ||
          error.code === "23514")
      ) {
        onClose();
      }
    },
  });

  const figures = touched ? preview.data : order;
  const total = figures?.total ?? null;
  const rounding = figures ? roundingOf(figures) : 0;
  const stale = touched && (preview.isFetching || preview.isError);
  const newDelivery =
    touched && preview.data && preview.data.deliveryFee !== order.deliveryFee
      ? preview.data
      : null;
  const canSave =
    touched && !seen.isPending && !preview.isFetching && !preview.isError;

  const summary = describe(lines, counts, swaps, rechoices, adds);

  const clearSwap = (lineId: string) => {
    setSwaps((all) => without(all, lineId));
    setSwapOptions((all) => without(all, lineId));
  };
  const setCount = (line: OrderLine, next: number) => {
    const current = coming(line);
    setCounts((all) =>
      next === current ? without(all, line.id) : { ...all, [line.id]: next },
    );
    // Nothing missing, nothing to substitute: a swap left behind would still
    // be charged.
    if (next >= current) clearSwap(line.id);
    // None coming: there is nothing left to change the choices on.
    if (next === 0) setRechoices((all) => without(all, line.id));
  };
  const changeAdd = (key: string, next: NewLine | null) =>
    setAdds((all) =>
      next === null
        ? all.filter((one) => one.key !== key)
        : all.map((one) => (one.key === key ? next : one)),
    );

  // Shops this form is bringing in, after the order's own.
  const newShops = [
    ...new Map(
      adds
        .filter((one) => !order.stores.some((s) => s.storeId === one.storeId))
        .map((one) => [one.storeId, one.storeName]),
    ),
  ];

  const close = guarded(onClose);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && close()}
      title={t("amend.title", { code: order.code })}
      description={t("amend.blurb")}
      size="lg"
      footer={
        <>
          <div className="flex basis-full flex-col gap-2 pb-1">
            {summary.length > 0 && (
              <ul className="flex list-disc flex-col gap-0.5 ps-5 text-[13px] text-ink-2">
                {summary.map((one) => (
                  <li key={one}>{one}</li>
                ))}
              </ul>
            )}
            {touched ? (
              <Totals
                order={order}
                before={order.total}
                after={total}
                stale={stale}
                pending={preview.isFetching}
              />
            ) : (
              // Nothing changed yet: the total as it stands, not an empty
              // before → after.
              <div className="flex items-baseline justify-between gap-4 text-[13.5px] text-ink-2">
                <span>{t("amend.currentTotal")}</span>
                <Price
                  value={order.total}
                  code={order.currencyCode}
                  shopRate={order.shopRate}
                  align="end"
                  className="font-medium text-ink"
                />
              </div>
            )}
            {newDelivery && (
              // The route changed (a shop in or out), so delivery was priced
              // again — said, because it is the part nobody touched.
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12.5px] text-ink-3">
                <span>{t("amend.deliveryRepriced")}</span>
                <span className="flex items-baseline gap-1.5">
                  <Price
                    value={order.deliveryFee}
                    code={order.currencyCode}
                    shopRate={order.shopRate}
                    className="line-through"
                  />
                  <ArrowRight className="size-3 self-center rtl:rotate-180" />
                  <Price
                    value={newDelivery.deliveryFee}
                    code={order.currencyCode}
                    shopRate={order.shopRate}
                    className="font-medium text-ink-2"
                  />
                  {newDelivery.discount > 0 && (
                    <span>{t("amend.stillFree")}</span>
                  )}
                </span>
              </div>
            )}
            {touched && rounding !== 0 && (
              <div className="flex items-baseline justify-between gap-4 text-[12.5px] text-ink-3">
                <span>{t("orders.rounding")}</span>
                <Price
                  value={rounding}
                  code={order.currencyCode}
                  shopRate={order.shopRate}
                  align="end"
                />
              </div>
            )}
            {touched && preview.isError && (
              <p
                role="alert"
                className="flex items-start gap-1.5 text-[13px] text-danger-ink"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                {preview.error.message}
              </p>
            )}
          </div>
          <Button variant="secondary" onClick={close}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={!canSave}
            pending={amend.isPending}
            onClick={() => amend.mutate()}
          >
            {t("amend.confirm")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        {order.stores.map((store) => {
          const own = lines.filter((line) => line.orderStoreId === store.id);
          const ownAdds = adds.filter((one) => one.storeId === store.storeId);
          const live = own.filter(editable);
          const removing =
            live.some((line) => coming(line) > 0) &&
            live.every((line) => (counts[line.id] ?? coming(line)) === 0) &&
            ownAdds.length === 0;

          return (
            <section key={store.id} className="flex flex-col gap-2">
              <div className="flex items-center gap-2.5">
                <Thumb src={store.storeImageUrl} size={24} alt="" />
                <h3
                  className={cx(
                    "min-w-0 flex-1 truncate text-[14px] font-semibold text-ink",
                    removing && "text-ink-4 line-through",
                  )}
                >
                  <PlaceName store={store} />
                </h3>
                {removing ? (
                  <>
                    <Badge tone="danger">{t("amend.shopLeaves")}</Badge>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setCounts((all) => {
                          const updated = { ...all };
                          for (const line of live) delete updated[line.id];
                          return updated;
                        })
                      }
                    >
                      <Undo2 />
                      {t("amend.undo")}
                    </Button>
                  </>
                ) : (
                  // Only with another shop to keep: taking the last one off
                  // is Cancel, which the database refuses here (`EMPTY`).
                  order.stores.length + newShops.length > 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-danger-ink"
                      onClick={() => {
                        setCounts((all) => {
                          const updated = { ...all };
                          for (const line of live) updated[line.id] = 0;
                          return updated;
                        });
                        for (const line of live) clearSwap(line.id);
                        setRechoices((all) => {
                          const updated = { ...all };
                          for (const line of live) delete updated[line.id];
                          return updated;
                        });
                        setAdds((all) =>
                          all.filter((one) => one.storeId !== store.storeId),
                        );
                      }}
                    >
                      <Trash2 />
                      {t("amend.removeShop")}
                    </Button>
                  )
                )}
              </div>

              {own.map((line) =>
                editable(line) ? (
                  <LineRow
                    key={line.id}
                    line={line}
                    storeId={store.storeId}
                    currencyCode={order.currencyCode}
                    shopRate={order.shopRate}
                    count={counts[line.id] ?? coming(line)}
                    onCount={(next) => setCount(line, next)}
                    swap={swaps[line.id]?.id ?? null}
                    onSwap={(dish) => {
                      setSwaps((all) =>
                        dish
                          ? { ...all, [line.id]: dish }
                          : without(all, line.id),
                      );
                      setSwapOptions((all) => without(all, line.id));
                    }}
                    options={swapOptions[line.id] ?? []}
                    onOptions={(ids) =>
                      setSwapOptions((all) => ({ ...all, [line.id]: ids }))
                    }
                    rechoice={rechoices[line.id] ?? null}
                    onRechoice={(next) => {
                      setRechoices((all) =>
                        next ? { ...all, [line.id]: next } : without(all, line.id),
                      );
                      // One or the other: the same dish made another way, or
                      // another dish for what is missing.
                      if (next) clearSwap(line.id);
                    }}
                  />
                ) : (
                  <ReplacedRow key={line.id} line={line} />
                ),
              )}
              {ownAdds.map((one) => (
                <NewLineRow
                  key={one.key}
                  line={one}
                  onChange={(next) => changeAdd(one.key, next)}
                />
              ))}
            </section>
          );
        })}

        {newShops.map(([storeId, storeName]) => (
          <section key={storeId} className="flex flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <span className="grid size-6 place-items-center rounded-md bg-accent-soft text-accent-ink">
                <Store className="size-3.5" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <h3 className="truncate text-[14px] font-semibold text-ink">
                  {storeName}
                </h3>
                <ShopAddress storeId={storeId} />
              </span>
              <Badge tone="success">{t("amend.shopJoins")}</Badge>
            </div>
            {adds
              .filter((one) => one.storeId === storeId)
              .map((one) => (
                <NewLineRow
                  key={one.key}
                  line={one}
                  onChange={(next) => changeAdd(one.key, next)}
                />
              ))}
          </section>
        ))}

        {adding ? (
          <AddItemPanel
            defaultStoreId={order.stores[0]?.storeId ?? ""}
            onCancel={() => setAdding(false)}
            onAdd={(line) => {
              setAdds((all) => [...all, line]);
              setAdding(false);
            }}
          />
        ) : (
          <Button
            variant="secondary"
            className="self-start"
            onClick={() => setAdding(true)}
          >
            <Plus />
            {t("amend.addItem")}
          </Button>
        )}

        {touched && (
          <Field
            label={t("amend.note")}
            hint={t("amend.noteHint")}
            optional={t("form.optional")}
          >
            {(props) => (
              <Textarea
                {...props}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={t("amend.notePlaceholder")}
                rows={2}
                maxLength={500}
              />
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

/** A dish put on the order in this form. */
type NewLine = {
  key: string;
  storeId: string;
  storeName: string;
  menuItemId: string;
  name: string;
  imageUrl: string | null;
  optionIds: string[];
  optionNames: string[];
  quantity: number;
};

/**
 * A line's choices as they should be — "no strawberry", "add banana".
 * `names` is for the summary, read off the chips the operator ticked.
 */
type Rechoice = { optionIds: string[]; names: string[] };

/** The same choices, whatever their order. */
function sameChoices(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/** A rechoice that actually differs from what was ordered on the line. */
function changedChoices(
  line: OrderLine,
  rechoice: Rechoice | null | undefined,
): rechoice is Rechoice {
  return rechoice != null && !sameChoices(rechoice.optionIds, line.optionIds);
}

/** The record without one key. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** How many of a line are coming as the order stands. */
function coming(line: OrderLine): number {
  return line.fulfilledQuantity ?? line.quantity;
}

/** A line we put there — added or a substitute — rather than the customer. */
function isOurs(line: OrderLine): boolean {
  return (
    line.amendmentReason === "added" || line.amendmentReason === "substitute"
  );
}

/**
 * The form's state as one amendment — for the preview and the save alike, so
 * the total read out is the total of exactly what gets saved.
 */
function buildAmendment(input: {
  order: Order;
  lines: OrderLine[];
  counts: Record<string, number>;
  swaps: Record<string, { id: string; name: string }>;
  swapOptions: Record<string, string[]>;
  rechoices: Record<string, Rechoice>;
  adds: NewLine[];
  expectedTotal: number;
  expectedAmendments: number | null;
}): Amendment {
  const changes: LineChange[] = [];
  const additions: Addition[] = [];
  const substitutions: Substitution[] = [];

  for (const line of input.lines) {
    const target = input.counts[line.id];
    const rechoice = input.rechoices[line.id];

    // New choices: the same dish sent instead of the whole line, at the count
    // the stepper says. No count change goes with it — the function marks
    // the line replaced itself, and a count on it would read as out of stock.
    if (changedChoices(line, rechoice)) {
      substitutions.push({
        replacesLineId: line.id,
        menuItemId: line.menuItemId,
        quantity: Math.max(target ?? coming(line), 1),
        optionIds: rechoice.optionIds,
      });
      continue;
    }

    if (target === undefined) continue;

    if (isOurs(line)) {
      // Ours: the count is its quantity, and zero removes it.
      changes.push({
        lineId: line.id,
        fulfilledQuantity: target,
        reason: "short",
      });
      continue;
    }
    // The customer's: up to what they ordered here, the rest as more of it.
    const kept = Math.min(target, line.quantity);
    if (kept !== coming(line)) {
      changes.push({
        lineId: line.id,
        fulfilledQuantity: kept,
        reason: kept === 0 ? "out_of_stock" : "short",
      });
    }
    if (target > line.quantity) {
      additions.push({ likeLineId: line.id, quantity: target - line.quantity });
    }
  }

  for (const [replacesLineId, swap] of Object.entries(input.swaps)) {
    const original = input.lines.find((line) => line.id === replacesLineId);
    const had = original ? coming(original) : 1;
    const now = input.counts[replacesLineId] ?? had;
    substitutions.push({
      replacesLineId,
      menuItemId: swap.id,
      // What is missing, not the whole line.
      quantity: Math.max(had - now, 1),
      optionIds: input.swapOptions[replacesLineId] ?? [],
    });
  }

  for (const one of input.adds) {
    additions.push({
      storeId: one.storeId,
      menuItemId: one.menuItemId,
      quantity: one.quantity,
      optionIds: one.optionIds,
    });
  }

  return {
    orderId: input.order.id,
    changes,
    substitutions,
    additions,
    expectedTotal: input.expectedTotal,
    expectedAmendments: input.expectedAmendments,
  };
}

/** What is changing, line by line, in the words said down the phone. */
function describe(
  lines: OrderLine[],
  counts: Record<string, number>,
  swaps: Record<string, { id: string; name: string }>,
  rechoices: Record<string, Rechoice>,
  adds: NewLine[],
): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const target = counts[line.id];
    const rechoice = rechoices[line.id];
    if (changedChoices(line, rechoice)) {
      const count = target ?? coming(line);
      const name =
        count === coming(line)
          ? line.name
          : `${line.name} (${unitLabel(line, count)})`;
      out.push(
        rechoice.names.length > 0
          ? t("amend.summaryChoices", {
              name,
              choices: rechoice.names.join(", "),
            })
          : t("amend.summaryNoChoices", { name }),
      );
      continue;
    }
    if (target !== undefined) {
      const from = coming(line);
      const params = {
        name: line.name,
        from: unitLabel(line, from),
        to: unitLabel(line, target),
      };
      if (target === 0) out.push(t("amend.summaryNone", { name: line.name }));
      else if (target > from) out.push(t("amend.summaryMore", params));
      else out.push(t("amend.summaryShort", params));
    }
    const swap = swaps[line.id];
    if (swap) {
      out.push(
        t("amend.summarySwap", { name: swap.name, original: line.name }),
      );
    }
  }
  for (const one of adds) {
    out.push(
      t("amend.summaryAdd", {
        count: one.quantity,
        name: one.name,
        shop: one.storeName,
      }),
    );
  }
  return out;
}

/**
 * Was → now, with the difference. The operator is saying "it was X, it is now
 * Y", and both halves of that sentence have to be readable at once.
 */
function Totals({
  order,
  before,
  after,
  stale,
  pending,
}: {
  order: Order;
  before: number;
  after: number | null;
  stale: boolean;
  pending: boolean;
}) {
  const money = (value: number, className?: string) => (
    <Price
      value={value}
      code={order.currencyCode}
      shopRate={order.shopRate}
      className={className}
    />
  );
  const difference = after === null ? null : after - before;

  return (
    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 rounded-lg border border-line bg-surface px-4 py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[12px] font-medium text-ink-3">
          {t("amend.before")}
        </span>
        {money(
          before,
          cx(
            "text-[15px] font-medium",
            after !== null && after !== before
              ? "text-ink-3 line-through"
              : "text-ink",
          ),
        )}
      </div>
      <ArrowRight aria-hidden className="size-4 text-ink-4 rtl:rotate-180" />
      <div
        className={cx(
          "flex min-w-0 flex-col items-end gap-0.5 text-end transition-opacity",
          stale && "opacity-40",
        )}
        aria-busy={pending || undefined}
        aria-live="polite"
      >
        <span className="text-[12px] font-medium text-ink-3">
          {t("amend.newTotal")}
        </span>
        {after === null ? (
          <span className="text-[13.5px] text-ink-3">{t("amend.pricing")}</span>
        ) : (
          <>
            {money(after, "text-[18px] font-semibold text-ink")}
            {difference !== null && difference !== 0 && (
              <span
                className={cx(
                  "text-[12.5px] font-medium",
                  difference < 0 ? "text-success-ink" : "text-warning-ink",
                )}
              >
                {money(difference)}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** − n + — the numbers are a handful and the operator is holding a phone. */
function Stepper({
  value,
  min,
  max,
  onChange,
  label,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (next: number) => void;
  label: string;
}) {
  return (
    <div className="flex items-center gap-1" role="group">
      <Button
        size="icon-sm"
        variant="secondary"
        aria-label={t("amend.fewer")}
        disabled={value <= min}
        onClick={() => onChange(value - 1)}
      >
        <Minus />
      </Button>
      <span
        className="min-w-8 text-center text-[13.5px] font-semibold tabular-nums text-ink"
        aria-live="polite"
      >
        {label}
      </span>
      <Button
        size="icon-sm"
        variant="secondary"
        aria-label={t("amend.more")}
        disabled={value >= max}
        onClick={() => onChange(value + 1)}
      >
        <Plus />
      </Button>
    </div>
  );
}

/** One line already on the order, and what is happening to it. */
function LineRow({
  line,
  storeId,
  currencyCode,
  shopRate,
  count,
  onCount,
  swap,
  onSwap,
  options,
  onOptions,
  rechoice,
  onRechoice,
}: {
  line: OrderLine;
  storeId: string;
  currencyCode: string;
  shopRate: number | null;
  count: number;
  onCount: (next: number) => void;
  swap: string | null;
  onSwap: (dish: { id: string; name: string } | null) => void;
  options: string[];
  onOptions: (ids: string[]) => void;
  rechoice: Rechoice | null;
  onRechoice: (next: Rechoice | null) => void;
}) {
  const had = coming(line);
  const fewer = count < had;
  const more = count > had;
  const gone = count === 0;
  const choosing = rechoice !== null;
  const rechosen = changedChoices(line, rechoice);
  // A substitute is picked only for what a customer's line is short of — and
  // not while the line is being made another way instead.
  const canSwap = fewer && !isOurs(line) && !choosing;
  // A bundle's dishes and their choices are the bundle's (app `0291`).
  const canRechoose = !gone && !line.isBundle && !choosing && swap === null;
  const menu = useMenu(storeId);
  const groups = useItemOptionGroups(canSwap ? swap : null);
  const choiceGroups = useItemOptionGroups(choosing ? line.menuItemId : null);

  // The choices that can be ticked today. One ordered but since withdrawn
  // cannot be sent again — the function refuses it — so it is named, and
  // left off as soon as anything else changes.
  const liveChoices = (choiceGroups.data ?? [])
    .filter((group) => group.isActive)
    .flatMap((group) => group.options.filter((option) => option.isActive));
  const withdrawn = choiceGroups.data
    ? line.optionIds
        .map((id, index) => ({ id, name: line.options[index] ?? "" }))
        .filter((one) => !liveChoices.some((option) => option.id === one.id))
    : [];

  const dishes = (menu.data ?? [])
    .flatMap((section) => section.items)
    .filter((item) => item.isActive && item.id !== line.menuItemId)
    .map((item) => ({ value: item.id, label: pickLocalized(item.name) }));

  return (
    <div
      className={cx(
        "flex flex-col rounded-lg border transition-colors",
        fewer
          ? "border-warning/40 bg-warning-soft/60"
          : more
            ? "border-success/40 bg-success-soft/50"
            : choosing
              ? "border-accent/40 bg-accent-soft/30"
              : "border-line",
      )}
    >
      <div className="flex flex-wrap items-center gap-3 p-3">
        <Thumb
          src={line.imageUrl}
          size={40}
          alt=""
          className={cx(gone && "opacity-40")}
        />
        <div className="flex min-w-[160px] flex-1 flex-col">
          <span
            className={cx(
              "truncate text-[14px] font-medium text-ink",
              gone && "text-ink-4 line-through",
            )}
          >
            {line.name}
          </span>
          {rechosen ? (
            <span className="text-[12.5px] text-ink-3">
              {line.options.length > 0 && (
                <span className="line-through">{line.options.join(", ")}</span>
              )}
              {line.options.length > 0 && " → "}
              <span className="font-medium text-accent-ink">
                {rechoice.names.length > 0
                  ? rechoice.names.join(", ")
                  : t("amend.noChoices")}
              </span>
            </span>
          ) : (
            (line.options.length > 0 || line.note) && (
              <span className="truncate text-[12.5px] text-ink-3">
                {[...line.options, line.note].filter(Boolean).join(", ")}
              </span>
            )
          )}
          {rechosen && line.note && (
            // The function does not carry a line's note onto the dish sent
            // instead, so it is said here rather than lost without a word.
            <span className="text-[12px] text-warning-ink">
              {t("amend.noteNotKept", { note: line.note })}
            </span>
          )}
          {canRechoose && (
            <button
              type="button"
              className="w-fit text-[12.5px] font-medium text-accent-ink hover:underline"
              onClick={() =>
                onRechoice({
                  optionIds: line.optionIds,
                  names: line.optionIds.map(
                    (_, index) => line.options[index] ?? "",
                  ),
                })
              }
            >
              {t("amend.changeChoices")}
            </button>
          )}
          {line.amendmentReason === "added" && !fewer && !more && (
            <span className="text-[12px] font-medium text-success-ink">
              {t("amend.addedBadge")}
            </span>
          )}
          {line.amendmentReason === "substitute" && !fewer && !more && (
            <span className="text-[12px] font-medium text-ink-3">
              {t("amend.sentInstead")}
            </span>
          )}
          {(fewer || more) && (
            <span
              className={cx(
                "text-[12px] font-medium",
                fewer ? "text-warning-ink" : "text-success-ink",
              )}
            >
              {gone
                ? isOurs(line)
                  ? t("amend.willBeRemoved")
                  : t("amend.notComing")
                : t("amend.wasCount", { count: unitLabel(line, had) })}
            </span>
          )}
        </div>
        <Stepper
          value={count}
          min={0}
          max={isOurs(line) ? 50 : line.quantity + 50}
          onChange={onCount}
          label={count === 0 ? "0" : unitLabel(line, count)}
        />
        <Price
          value={
            count > 0
              ? linePrice(
                  line.unitPrice,
                  line.optionsPrice,
                  itemUnit(line),
                  count,
                )
              : 0
          }
          code={currencyCode}
          shopRate={shopRate}
          align="end"
          className={cx(
            "w-24 text-[13.5px] font-medium",
            // Priced again by the database; the new figure is in the total.
            rechosen ? "text-ink-4 line-through" : "text-ink",
          )}
        />
      </div>

      {choosing && (
        <div className="flex flex-col gap-2.5 border-t border-accent/30 px-3 pt-3 pb-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-ink-2">
              {t("amend.choicesTitle")}
            </span>
            <Button size="sm" variant="ghost" onClick={() => onRechoice(null)}>
              <Undo2 />
              {t("amend.keepChoices")}
            </Button>
          </div>
          {choiceGroups.isPending ? (
            <span className="text-[13px] text-ink-3">{t("common.loading")}</span>
          ) : liveChoices.length === 0 ? (
            <span className="text-[13px] text-ink-3">
              {t("amend.noChoicesOnDish")}
            </span>
          ) : (
            <OptionChips
              groups={choiceGroups.data ?? []}
              value={rechoice.optionIds}
              onChange={(ids) => {
                const kept = ids.filter((id) =>
                  liveChoices.some((option) => option.id === id),
                );
                onRechoice({
                  optionIds: kept,
                  names: liveChoices
                    .filter((option) => kept.includes(option.id))
                    .map((option) => pickLocalized(option.name)),
                });
              }}
            />
          )}
          {withdrawn.length > 0 && (
            <span className="text-[12.5px] text-warning-ink">
              {t("amend.choiceWithdrawn", {
                names: withdrawn.map((one) => one.name).join(", "),
              })}
            </span>
          )}
          {rechosen && (
            <span className="text-[12.5px] text-ink-3">
              {t("amend.choicesPriced")}
            </span>
          )}
        </div>
      )}

      {canSwap && (
        <div className="flex flex-col gap-2.5 border-t border-warning/30 px-3 pt-3 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="shrink-0 text-[13px] font-medium text-ink-2">
              {t("amend.instead")}
            </span>
            <Select
              aria-label={t("amend.instead")}
              className="min-w-[220px] flex-1"
              value={swap ?? ""}
              disabled={menu.isPending}
              isClearable
              placeholder={
                menu.isPending ? t("common.loading") : t("amend.nothing")
              }
              onChange={(id) => {
                const dish = dishes.find((one) => one.value === id);
                onSwap(dish ? { id: dish.value, name: dish.label } : null);
              }}
              options={dishes}
            />
          </div>
          {swap && (
            <OptionChips
              groups={groups.data ?? []}
              value={options}
              onChange={onOptions}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** A line replaced earlier: shown for the record, not changeable. */
function ReplacedRow({ line }: { line: OrderLine }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-dashed border-line px-3 py-2 text-[13px] text-ink-4">
      <span className="truncate line-through">{line.name}</span>
      <span className="ms-auto shrink-0">{t("amend.alreadyReplaced")}</span>
    </div>
  );
}

/** A dish this form is putting on the order. */
function NewLineRow({
  line,
  onChange,
}: {
  line: NewLine;
  onChange: (next: NewLine | null) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success/40 bg-success-soft/50 p-3">
      <Thumb src={line.imageUrl} size={40} alt="" />
      <div className="flex min-w-[160px] flex-1 flex-col">
        <span className="truncate text-[14px] font-medium text-ink">
          {line.name}
        </span>
        {line.optionNames.length > 0 && (
          <span className="truncate text-[12.5px] text-ink-3">
            {line.optionNames.join(", ")}
          </span>
        )}
        <span className="text-[12px] font-medium text-success-ink">
          {t("amend.newLine")}
        </span>
      </div>
      <Stepper
        value={line.quantity}
        min={1}
        max={50}
        onChange={(quantity) => onChange({ ...line, quantity })}
        label={String(line.quantity)}
      />
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t("amend.removeLine")}
        onClick={() => onChange(null)}
      >
        <X />
      </Button>
    </div>
  );
}

/**
 * Finding a dish to add: a shop (any shop — one not on the order joins it),
 * then a dish from its menu, its choices, and how many. No price here: the
 * catalogue's figure is the brand's, not the branch's nor in the order's
 * money (QA-012). The total below moves instead.
 */
function AddItemPanel({
  defaultStoreId,
  onAdd,
  onCancel,
}: {
  defaultStoreId: string;
  onAdd: (line: NewLine) => void;
  onCancel: () => void;
}) {
  const [storeId, setStoreId] = useState(defaultStoreId);
  const [itemId, setItemId] = useState<string | null>(null);
  const [optionIds, setOptionIds] = useState<string[]>([]);
  const [quantity, setQuantity] = useState(1);

  const menu = useMenu(storeId);
  const groups = useItemOptionGroups(itemId);
  const shop = useQuery({
    queryKey: ["stores", "options", "byId", storeId],
    queryFn: () => fetchStoreOptions([storeId]),
    enabled: storeId !== "",
  });

  const items = (menu.data ?? [])
    .flatMap((section) => section.items)
    .filter((item) => item.isActive);
  const item = items.find((one) => one.id === itemId) ?? null;
  const live = (groups.data ?? []).filter((group) => group.isActive);
  // Every required question answered, as the basket would insist.
  const answered = live.every(
    (group) =>
      group.minSelections === 0 ||
      group.options.filter((o) => optionIds.includes(o.id)).length >=
        group.minSelections,
  );

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-accent/40 bg-accent-soft/30 p-3.5">
      <div className="flex items-center justify-between">
        <span className="text-[14px] font-semibold text-ink">
          {t("amend.addItem")}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("common.cancel")}
          onClick={onCancel}
        >
          <X />
        </Button>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <ShopSelect
          aria-label={t("amend.pickShop")}
          value={storeId}
          onChange={(id) => {
            setStoreId(id);
            setItemId(null);
            setOptionIds([]);
          }}
        />
        <Select
          aria-label={t("amend.pickDish")}
          value={itemId ?? ""}
          disabled={!storeId || menu.isPending}
          placeholder={
            menu.isPending && storeId
              ? t("common.loading")
              : t("amend.pickDish")
          }
          onChange={(id) => {
            setItemId(id || null);
            setOptionIds([]);
          }}
          options={items.map((one) => ({
            value: one.id,
            label: pickLocalized(one.name),
          }))}
        />
      </div>
      {item && (
        <OptionChips groups={live} value={optionIds} onChange={setOptionIds} />
      )}
      <div className="flex items-center justify-between gap-3">
        <Stepper
          value={quantity}
          min={1}
          max={50}
          onChange={setQuantity}
          label={String(quantity)}
        />
        <Button
          variant="primary"
          disabled={!item || !answered || groups.isPending}
          onClick={() => {
            if (!item) return;
            onAdd({
              key: `${item.id}:${Date.now()}`,
              storeId,
              storeName: shop.data?.[0] ? pickLocalized(shop.data[0].name) : "",
              menuItemId: item.id,
              name: pickLocalized(item.name),
              imageUrl: item.imageUrl,
              optionIds,
              optionNames: live
                .flatMap((group) => group.options)
                .filter((o) => optionIds.includes(o.id))
                .map((o) => pickLocalized(o.name)),
              quantity,
            });
          }}
        >
          <Plus />
          {t("amend.addToOrder")}
        </Button>
      </div>
    </div>
  );
}

type Group = NonNullable<
  ReturnType<typeof useItemOptionGroups>["data"]
>[number];

/**
 * A dish's questions as chips. `single` replaces the group's other choice,
 * `multi` toggles — the database's own rule. Every live group is shown,
 * required or not: the operator is reading them out.
 */
function OptionChips({
  groups,
  value,
  onChange,
}: {
  groups: Group[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      {groups
        .filter((group) => group.isActive)
        .map((group) => (
          <div key={group.id} className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-ink">
              {pickLocalized(group.title)}
              {group.minSelections > 0 && (
                <span className="ps-2 text-[12px] font-normal text-ink-3">
                  {t("amend.optionRequired")}
                </span>
              )}
            </span>
            <div className="flex flex-wrap gap-1.5">
              {group.options
                .filter((option) => option.isActive)
                .map((option) => {
                  const on = value.includes(option.id);
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={on}
                      onClick={() => {
                        const others = value.filter(
                          (id) => !group.options.some((s) => s.id === id),
                        );
                        const next =
                          group.mode === "single"
                            ? on
                              ? others
                              : [...others, option.id]
                            : on
                              ? value.filter((id) => id !== option.id)
                              : [...value, option.id];
                        onChange(next);
                      }}
                      className={cx(
                        "h-7 rounded-full border px-3 text-[12.5px] transition-colors",
                        on
                          ? "border-accent bg-accent-soft font-medium text-accent-ink"
                          : "border-line-strong bg-surface text-ink-2 hover:bg-hover",
                      )}
                    >
                      {pickLocalized(option.name)}
                    </button>
                  );
                })}
            </div>
          </div>
        ))}
    </div>
  );
}
