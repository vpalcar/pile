// Looks: alternative visual styles over the same layout (src/looks/*.css). The
// original needs no attribute; any other sets <html data-look="name">.

export const LOOKS = [
  { id: "original", label: "Original" },
  { id: "signal", label: "Signal" },
  { id: "paper", label: "Paper" },
  { id: "colour", label: "Colour-coded" },
] as const;

export type Look = (typeof LOOKS)[number]["id"];

export const isLook = (value: unknown): value is Look => typeof value === "string" && LOOKS.some((l) => l.id === value);

/**
 * Which look to show. `?look=name` in the URL wins (to try one in a tab), then the
 * look saved in preferences, then the server's (PILE_LOOK, written onto the page
 * when nothing is saved), then the original. Unknown names fall through.
 */
export function resolveLook({ search, saved, env }: { search?: string; saved?: string | null; env?: string | null }): Look {
  const fromUrl = new URLSearchParams(search ?? "").get("look")?.trim().toLowerCase();
  return [fromUrl, saved, env?.trim().toLowerCase()].find(isLook) ?? "original";
}

/** Shows a look: sets or clears <html data-look>. */
export function applyLook(look: Look) {
  if (look === "original") delete document.documentElement.dataset.look;
  else document.documentElement.dataset.look = look;
}
