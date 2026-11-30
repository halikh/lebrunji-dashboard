"use client";

import { useSyncExternalStore } from "react";

const noop = () => () => {};

function isApple() {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

/**
 * The modifier key as this computer labels it: ⌘ on a Mac, Ctrl elsewhere.
 * The server (and the first client render) say Ctrl, so hydration agrees.
 */
export function useModKeyLabel(): string {
  return useSyncExternalStore(
    noop,
    () => (isApple() ? "⌘" : "Ctrl"),
    () => "Ctrl",
  );
}

/** ⌘K on a Mac, Ctrl+K elsewhere — the search palette, from anywhere. */
export function isSearchShortcut(event: KeyboardEvent) {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "k"
  );
}
