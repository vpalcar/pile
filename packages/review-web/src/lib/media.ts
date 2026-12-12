/**
 * Images and videos in GitHub's rendered markdown (private repos) point at
 * private-user-images.githubusercontent.com with a signed `?jwt=` that's new on every
 * read and lasts five minutes. Without care, each refetch of a PR page (every 15-60s)
 * swaps the whole description for an identical one with new signatures: a playing video
 * is destroyed and starts again, half-buffered. These helpers let the page keep its DOM
 * while only the signatures differ, and give an element its current signature.
 *
 * Only GitHub's signing host is touched (and hosts the page names, as the test server
 * does for its own): any other URL with a `jwt` parameter is the author's, and a change
 * to it is a change. GitHub's signed URLs have no other query parameters.
 */

const GITHUB_SIGNED_HOST = "private-user-images.githubusercontent.com";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Signed URLs (in attribute values only), for the given hosts. */
function signedUrl(hosts: string[]): RegExp {
  // An attribute that carries URLs (preceded by whitespace: not data-src and the like),
  // then, inside its value, a signed URL ending where the URL does.
  return new RegExp(`(\\s(?:src|href|data-canonical-src|poster|srcset)="[^"]*?)(https?://(?:${hosts.map(escape).join("|")})/[^"?#\\s,]+)\\?jwt=[\\w.-]+(?=["\\s,])`, "gi");
}

/** GitHub's, plus any the page names (the e2e server signs its own media: data-signed-hosts). */
const defaultHosts = () => [GITHUB_SIGNED_HOST, ...(typeof document !== "undefined" ? (document.documentElement.dataset.signedHosts ?? "").split(/\s+/).filter(Boolean) : [])];

/** The HTML with GitHub's short-lived signatures taken out: same content, same text. */
export function withoutSignatures(html: string, hosts = defaultHosts()): string {
  // (Repeated: one attribute, a srcset say, can hold several.)
  let previous: string;
  let out = html;
  const pattern = signedUrl(hosts);
  do {
    previous = out;
    out = out.replace(pattern, "$1$2");
  } while (out !== previous);
  return out;
}

/** Every signed URL in the HTML's attributes, by path: its current signature. */
export function currentSignatures(html: string, hosts = defaultHosts()): Map<string, string> {
  const urls = new Map<string, string>();
  const one = new RegExp(`https?://(?:${hosts.map(escape).join("|")})/[^"?#\\s,]+\\?jwt=[\\w.-]+(?=$|[\\s,])`, "gi");
  for (const [, , value] of html.matchAll(/\s(src|href|data-canonical-src|poster|srcset)="([^"]*)"/gi)) {
    for (const [url] of value.matchAll(one)) if (!urls.has(url.split("?")[0])) urls.set(url.split("?")[0], url);
  }
  return urls;
}

/** Whether a URL is one of the signed ones (its signature can be renewed). */
export function isSigned(url: string, hosts = defaultHosts()): boolean {
  return new RegExp(`^https?://(?:${hosts.map(escape).join("|")})/[^"?#\\s,]+\\?jwt=[\\w.-]+$`, "i").test(url);
}

/**
 * An attribute value with each signed URL in it given its current signature (a srcset
 * may hold several). Unchanged when there's nothing newer.
 */
export function resign(value: string, current: Map<string, string>): string {
  return value.replace(/https?:\/\/[^"?#\s,]+\?jwt=[\w.-]+(?=$|[\s,])/g, (url) => current.get(url.split("?")[0]) ?? url);
}

/** `fn` at most once per `ms` (calls within the wait are dropped: the next poll comes). */
export function atMostEvery(fn: () => void, ms: number, now = () => performance.now()): () => void {
  let last = -Infinity;
  return () => {
    if (now() - last < ms) return;
    last = now();
    fn();
  };
}

/**
 * Whether a signed URL's signature is still good for a while, by its own expiry (and
 * this machine's clock): a load that fails with one isn't the signature's fault.
 */
export function signatureLive(url: string, now = Date.now(), marginMs = 60_000): boolean {
  const payload = url.match(/[?&]jwt=[\w-]+\.([\w-]+)\./)?.[1];
  if (!payload) return false;
  try {
    const { exp } = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: unknown };
    return typeof exp === "number" && exp * 1000 - marginMs > now;
  } catch {
    return false;
  }
}
