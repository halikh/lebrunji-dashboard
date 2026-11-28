"use client";

import { useQueries, useQuery } from "@tanstack/react-query";

import { cx } from "@/components/ui";
import { pickLocalized } from "@/i18n/db-text";
import { t } from "@/i18n/translations";
import type { Localized } from "@/lib/validation";

import { fetchStoreAddresses } from "../api/stores";
import { storeKeys } from "../use-stores";

/**
 * A shop's written address, in small text under its name — everywhere the
 * dashboard names a shop (user, 2026-11-26).
 *
 * Two shops can share a name (prod has two "Khalifeh Restaurant"s), and the
 * address is what an operator recognises. A shop's address lives on its
 * branches, so a chain shows each branch's, in the Branches tab's order. Says
 * plainly when there is none yet, as `BranchLabel` does — a missing line reads
 * as a rendering fault.
 */

/** The addresses as one line: "Hamra St. · Verdun, near the mall". */
export function shopAddressLine(
  addresses: readonly (Localized | null | undefined)[],
): string {
  return addresses
    .map((one) => (one ? pickLocalized(one).trim() : ""))
    .filter(Boolean)
    .join(" · ");
}

/** For a picker's `detail`: the address, or that there is none yet. */
export function shopOptionDetail(
  addresses: readonly (Localized | null | undefined)[],
): string {
  return shopAddressLine(addresses) || t("branches.noAddressYet");
}

/*
 * One request for a whole screen. Every `ShopAddress` that needs reading asks
 * in the same tick; the ids are gathered and read together, then each query
 * gets its own answer and is cached under the shops' key, so an edit that
 * invalidates `["stores"]` (a branch saved, a shop renamed) refreshes it.
 */
type Waiting = {
  resolve: (addresses: Localized[]) => void;
  reject: (error: unknown) => void;
};
let queue: Map<string, Waiting[]> | null = null;

function loadAddresses(storeId: string): Promise<Localized[]> {
  return new Promise((resolve, reject) => {
    if (!queue) {
      queue = new Map();
      setTimeout(flush, 0);
    }
    const waiting = queue.get(storeId) ?? [];
    waiting.push({ resolve, reject });
    queue.set(storeId, waiting);
  });
}

async function flush() {
  const batch = queue;
  queue = null;
  if (!batch) return;
  try {
    const found = await fetchStoreAddresses([...batch.keys()]);
    for (const [id, waiting] of batch) {
      for (const one of waiting) one.resolve(found.get(id) ?? []);
    }
  } catch (error) {
    for (const waiting of batch.values()) {
      for (const one of waiting) one.reject(error);
    }
  }
}

/** A shop's addresses by id, read with every other one on the screen. */
export function useShopAddresses(
  storeId: string | null | undefined,
  enabled = true,
) {
  return useQuery({
    queryKey: [...storeKeys.all, "addresses", storeId ?? ""],
    queryFn: () => loadAddresses(storeId as string),
    enabled: enabled && !!storeId,
    staleTime: 60_000,
  });
}

/**
 * Several shops' address lines by id, for text that cannot hold a component —
 * a picker's `detail`. Empty for one not read yet (or not readable).
 */
export function useShopAddressLines(
  storeIds: readonly string[],
): ReadonlyMap<string, string> {
  const ids = [...new Set(storeIds.filter(Boolean))];
  const reads = useQueries({
    queries: ids.map((id) => ({
      queryKey: [...storeKeys.all, "addresses", id],
      queryFn: () => loadAddresses(id),
      staleTime: 60_000,
    })),
  });
  return new Map(
    ids.map((id, at) => [id, shopAddressLine(reads[at]?.data ?? [])]),
  );
}

/**
 * The address line. Give `addresses` when the screen already read them (the
 * shops list, a picker); otherwise `storeId`, and it is read.
 */
export function ShopAddress({
  storeId,
  addresses,
  className,
}: {
  storeId?: string | null;
  addresses?: readonly (Localized | null | undefined)[];
  className?: string;
}) {
  const read = useShopAddresses(storeId, addresses === undefined);
  const known = addresses ?? read.data;
  // Nothing to say on a failed read: the name is still right without it.
  if (addresses === undefined && (read.isError || !storeId)) return null;
  const line = known ? shopAddressLine(known) : "";
  return (
    <span
      title={line || undefined}
      className={cx(
        "block min-w-0 truncate text-[12.5px] font-normal",
        line ? "text-ink-3" : "text-ink-4",
        className,
      )}
    >
      {/* A space while it loads, so the row does not grow under the cursor. */}
      {known ? line || t("branches.noAddressYet") : " "}
    </span>
  );
}
