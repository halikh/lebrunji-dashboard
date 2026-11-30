"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

import { t } from "@/i18n/translations";

/*
 * The pages this person opened lately, newest first, for the top of the
 * search palette — so going back to the shop or the customer they were on a
 * minute ago is two keys, not a search.
 *
 * Remembered per browser. A convenience only: unavailable storage just means
 * no Recent group.
 */

const KEY = "lebrunji-admin:recent-visits";
const MAX = 8;

export type RecentVisit = { href: string; title: string };

export function readRecentVisits(): RecentVisit[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is RecentVisit =>
        typeof entry?.href === "string" && typeof entry?.title === "string",
    );
  } catch {
    return [];
  }
}

function remember(visit: RecentVisit) {
  const next = [
    visit,
    ...readRecentVisits().filter((entry) => entry.href !== visit.href),
  ].slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Not remembered; nothing else depends on it.
  }
}

/**
 * Records each page under the name its header shows. A record's name arrives
 * with its data (a shop's page says "Loading…" first), so the title is read
 * again whenever the page changes, and the latest one replaces the earlier.
 */
export function useRememberVisits() {
  const pathname = usePathname();
  useEffect(() => {
    const main = document.getElementById("main");
    if (!main) return;
    let last = "";
    const capture = () => {
      const title = main.querySelector("h1")?.textContent?.trim();
      if (!title || title === last || title === t("common.loading")) return;
      last = title;
      remember({ href: pathname, title });
    };
    capture();
    const observer = new MutationObserver(capture);
    observer.observe(main, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [pathname]);
}
