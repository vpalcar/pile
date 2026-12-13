import { useSyncExternalStore } from "react";

/** The inbox people have today. Always available, and what you get without the flag. */
export const DEFAULT_INBOX = "default";

export interface InboxChoice {
  /** The variant to show: a name from `known`, or DEFAULT_INBOX. */
  name: string;
  /** The flag is in use (set by the server or in the URL), so the switcher shows. */
  flagged: boolean;
}

/**
 * Which inbox to show. The URL (`?inbox=name`) beats the server's PILE_INBOX_VARIANT,
 * so one tab can compare against what the env picked; a name nobody knows (a variant
 * that was deleted, a typo) falls through to the next source, and finally the default.
 */
export function resolveInboxVariant({ env, search, known }: { env?: string | null; search?: string; known: readonly string[] }): InboxChoice {
  const fromUrl = new URLSearchParams(search ?? "").get("inbox")?.trim().toLowerCase() ?? "";
  const fromEnv = env?.trim().toLowerCase() ?? "";
  const usable = (name: string) => name === DEFAULT_INBOX || known.includes(name);
  const name = [fromUrl, fromEnv].find((candidate) => candidate && usable(candidate)) ?? DEFAULT_INBOX;
  return { name, flagged: !!(fromUrl || fromEnv) };
}

// -----------------------------------------------------------------------------
// In the browser: the server writes its flag onto <html data-inbox-variant>.

const listeners = new Set<() => void>();
const readEnv = () => document.documentElement.dataset.inboxVariant ?? "";
const readState = () => `${readEnv()}\n${location.search}`;

/** The current choice, and a way to switch (the URL changes, the page doesn't reload). */
export function useInboxVariant(known: readonly string[]): [InboxChoice, (name: string) => void] {
  const state = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      window.addEventListener("popstate", listener);
      return () => {
        listeners.delete(listener);
        window.removeEventListener("popstate", listener);
      };
    },
    readState,
  );
  const [env, ...search] = state.split("\n");
  const choice = resolveInboxVariant({ env, search: search.join("\n"), known });
  const set = (name: string) => {
    const url = new URL(location.href);
    url.searchParams.set("inbox", name);
    history.replaceState(history.state, "", url);
    listeners.forEach((l) => l());
  };
  return [choice, set];
}
