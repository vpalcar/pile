import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef } from "react";
import DOMPurify from "dompurify";
import { copy as copyText } from "../lib/util";
import { currentSignatures, isSigned, resign, signatureLive, withoutSignatures } from "../lib/media";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  // (Links within the text, footnotes say, stay on the page: Markdown scrolls to them.)
  if (node.tagName === "A" && !(node.getAttribute("href") ?? "").startsWith("#")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noreferrer");
  }
});

const sanitize = (html: string | null) => (html ? DOMPurify.sanitize(html, { ADD_ATTR: ["target"], ADD_TAGS: ["math-renderer"], FORBID_TAGS: ["style", "form"] }) : "");

/** Tries per element until it loads (a file that's gone fails with every signature)... */
const MAX_RETRIES = 3;
/** ...then a rest before it tries again (GitHub may have been down for a while), twice. */
const REST_MS = 2 * 60_000;
const MAX_RESTS = 2;

/** Asks the page for a new read (new signatures): given by the page Markdown is on. */
export const MediaExpired = createContext<(() => void) | undefined>(undefined);
/**
 * (An image that loaded keeps the signature it loaded with: "open image in new tab" on
 * it after five minutes opens an expired link. Re-signing its src would load it again.)
 *
 * Attributes given new signatures in place: links (they load nothing until clicked), and
 * posters (a failed poster fires no error to recover from; GitHub doesn't sign any).
 */
const IN_PLACE = ["href", "data-canonical-src", "poster"];

type Media = HTMLImageElement | HTMLVideoElement;

/**
 * Where an image or video gets its URL from: an image's src and srcset, and its
 * <picture>'s <source> srcsets (any may be the one chosen); a video's own src, which
 * wins over <source> children, else every <source>.
 */
function urlsOf(media: Media): Array<[Element, string]> {
  if (media instanceof HTMLVideoElement) {
    return media.hasAttribute("src") ? [[media, "src"]] : [...media.querySelectorAll("source[src]")].map((s) => [s, "src"]);
  }
  const picture = media.parentElement instanceof HTMLPictureElement ? [...media.parentElement.querySelectorAll("source[srcset]")] : [];
  return [[media, "src"], ...(media.hasAttribute("srcset") ? [[media, "srcset"] as [Element, string]] : []), ...picture.map((s) => [s, "srcset"] as [Element, string])];
}
/** A video's state, kept from before its first reload until it has resumed. */
interface Resume {
  at: number;
  playbackRate: number;
  handler: () => void;
}

/**
 * GitHub-rendered markdown (body_html), sanitized again before it touches the DOM. The
 * DOM is kept while only GitHub's URL signatures change (see lib/media), so a video keeps
 * playing and buffering across refetches. Links take each new signature in place; an
 * image or video that fails to load takes the current URL (as soon as there's a newer
 * one), and a video carries on from where it was.
 */
export const Markdown = memo(function Markdown({ html, className = "" }: { html: string | null; className?: string }) {
  // Media stuck without a newer signature asks the page for a read (the page limits how
  // often: one PR page has many Markdowns). Not after a rest: by then it's likely gone.
  const expired = useRef(useContext(MediaExpired));
  expired.current = useContext(MediaExpired);
  // (Nor when the URL that failed still has a good signature: the file itself failed, a
  // format the browser can't play, say. It tries the polls' signatures, a few times.)
  const wantsRead = (media: Media) =>
    (failures.current.get(media)?.rests ?? 0) === 0 &&
    !urlsOf(media).every(([node, attribute]) => (node.getAttribute(attribute) ?? "").split(/[\s,]+/).filter((u) => isSigned(u)).every((u) => signatureLive(u)));
  const stall = (media: Media) => {
    stuck.current.add(media);
    if ([...stuck.current].some(wantsRead)) expired.current?.();
  };
  const latest = useRef(html ?? "");
  latest.current = html ?? "";
  // The DOM's HTML, rebuilt only when the content changes, not its signatures.
  const content = html ? withoutSignatures(html) : "";
  const shown = useRef<{ content: string; clean: string } | null>(null);
  if (shown.current?.content !== content) shown.current = { content, clean: sanitize(html) };
  const clean = shown.current.clean;

  const root = useRef<HTMLDivElement>(null);
  // Images and videos that failed before a newer signature came.
  const stuck = useRef(new Set<Media>());
  const resuming = useRef(new WeakMap<HTMLVideoElement, Resume>());
  // Tries per element, and where a video was when it failed: the count starts over once
  // an image loads, or a video plays past that point (a reload alone doesn't count).
  const failures = useRef(new WeakMap<Element, { tries: number; at: number; last: number; rests: number }>());
  // Media resting after its tries: tried again with the first new signatures after it.
  const resting = useRef(new Set<Media>());

  /** Points a failed image or video at the current URL; false when there's none newer yet. */
  const refresh = (element: Media): boolean => {
    if (!root.current?.contains(element)) return true; // gone from the page: nothing to do
    const failed = failures.current.get(element);
    if (failed && failed.tries >= MAX_RETRIES) {
      if (failed.rests >= MAX_RESTS) return true; // gone for good, as far as we can tell
      if (performance.now() - failed.last < REST_MS) {
        resting.current.add(element);
        return true;
      }
      failures.current.set(element, { ...failed, tries: 0, rests: failed.rests + 1 });
    }
    const tries = failures.current.get(element)?.tries ?? 0;
    const rests = failures.current.get(element)?.rests ?? 0;
    const signatures = currentSignatures(latest.current);
    const changes = urlsOf(element)
      .map(([node, attribute]) => [node, attribute, node.getAttribute(attribute) ?? ""] as const)
      .map(([node, attribute, current]) => [node, attribute, resign(current, signatures), current] as const)
      .filter(([, , fresh, current]) => fresh !== current);
    if (changes.length === 0) return false;
    failures.current.set(element, { tries: tries + 1, at: element instanceof HTMLVideoElement ? Math.max(element.currentTime, Number(element.dataset.position ?? 0)) : 0, last: performance.now(), rests });
    if (element instanceof HTMLImageElement) {
      for (const [node, attribute, fresh] of changes) node.setAttribute(attribute, fresh);
      return true;
    }
    // Where it was, its speed and sound: from before the first reload, if one is under way
    // (a reload resets them, and reads 0 until it has loaded).
    const previous = resuming.current.get(element);
    if (previous) element.removeEventListener("loadedmetadata", previous.handler);
    const state = previous ?? {
      at: element.currentTime > 0 ? element.currentTime : Number(element.dataset.position ?? 0),
      playbackRate: element.playbackRate,
    };
    const handler = () => {
      resuming.current.delete(element);
      // (Gone from the page meanwhile: it mustn't play where no one can stop it.)
      if (!element.isConnected || !root.current?.contains(element)) return;
      // (A reload resets speed; volume and mute it keeps, and the user may change them meanwhile.)
      const { at, playbackRate } = state;
      element.playbackRate = playbackRate;
      element.currentTime = at;
      // Playing if it was, and still is meant to be (a pause during the reload counts).
      if (element.dataset.playing === "1") element.play().catch(() => {});
    };
    resuming.current.set(element, { ...state, handler });
    element.addEventListener("loadedmetadata", handler, { once: true });
    for (const [node, attribute, fresh] of changes) node.setAttribute(attribute, fresh);
    // (Setting a video's own src starts loading; a <source> child's needs load().)
    if (changes.some(([node]) => node !== element)) element.load();
    // Playing: asked to play now, so it loads even where nothing is fetched ahead
    // (preload="none", iOS); the handler then puts it back where it was.
    if (element.dataset.playing === "1") element.play().catch(() => {});
    return true;
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const stallRef = useRef(stall);
  stallRef.current = stall;
  const wantsReadRef = useRef(wantsRead);
  wantsReadRef.current = wantsRead;

  // New signatures: links take them in place; failed media try again.
  useEffect(() => {
    const element = root.current;
    if (!element || !html) return;
    const current = currentSignatures(html);
    for (const attribute of IN_PLACE) {
      for (const node of element.querySelectorAll(`[${attribute}*='jwt=']`)) {
        const value = node.getAttribute(attribute) ?? "";
        const fresh = resign(value, current);
        if (fresh !== value) node.setAttribute(attribute, fresh);
      }
    }
    for (const media of [...resting.current]) {
      resting.current.delete(media);
      stuck.current.add(media);
    }
    // (Still nothing newer for one: that read came from a cache; ask again, the page
    // limits how often.)
    for (const media of [...stuck.current]) if (refreshRef.current(media)) stuck.current.delete(media);
    if ([...stuck.current].some(wantsReadRef.current)) expired.current?.();
  }, [html]);

  // (Before paint: a load that fails at once must be seen.)
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    // Whether a video is meant to play, and where it has got to (seeks included).
    const track = (event: Event) => {
      const media = event.target;
      // (Loaded, after all: not stuck, and not resting either, or the next read would load
      // it again.)
      if (event.type === "load" || event.type === "loadeddata") {
        stuck.current.delete(media as Media);
        resting.current.delete(media as Media);
      }
      // (Loaded, or played to the end: whatever failed before is behind it.)
      if (event.type === "load" || event.type === "ended") failures.current.delete(media as Element);
      if (!(media instanceof HTMLVideoElement)) return;
      const failed = failures.current.get(media);
      if (event.type === "timeupdate" && failed && media.currentTime > failed.at + 1) failures.current.delete(media);
      // ("play" too: a click on a video whose signature ran out fails before it plays.)
      if (event.type === "playing" || event.type === "play") media.dataset.playing = "1";
      // (Not the pause the browser makes as it fails: that's within a moment of the error.)
      else if (event.type === "pause" && performance.now() - Number(media.dataset.failedAt ?? -Infinity) > 250) media.dataset.playing = "0";
      // Where it is: a seek's target as soon as it starts (back to 0 included).
      else if (event.type === "seeking" || event.type === "seeked" || (event.type === "timeupdate" && media.readyState >= 2 && media.currentTime > 0)) media.dataset.position = String(media.currentTime);
    };
    // A failed load (an expired signature gives 403): try the current URL. Whatever the
    // local clock says, a newer signature is worth a try; a few in a row at most.
    const recover = (event: Event) => {
      const target = event.target;
      const media = target instanceof HTMLSourceElement ? target.parentElement : target;
      if (!(media instanceof HTMLImageElement || media instanceof HTMLVideoElement)) return;
      // An error event on a video without a media error is from a load we replaced; a
      // decode error isn't the link's fault (a network error, or a refused file, is: an
      // expired signature gives 403).
      if (media instanceof HTMLVideoElement && target === media && (!media.error || media.error.code === MediaError.MEDIA_ERR_DECODE)) return;
      if (media instanceof HTMLVideoElement && target === media) media.dataset.failedAt = String(performance.now());
      // A <source> that fails is one candidate: only when the last has (none worked) is
      // it ours to fix.
      if (target instanceof HTMLSourceElement && media instanceof HTMLVideoElement) {
        const sources = media.querySelectorAll("source");
        if (target !== sources[sources.length - 1]) return;
        media.dataset.failedAt = String(performance.now());
      }
      settle(media);
    };
    const settle = (media: Media) => {
      // Only a signed URL can be renewed: any other failure is the file's own.
      const signed = urlsOf(media).some(([node, attribute]) => (node.getAttribute(attribute) ?? "").split(/[\s,]+/).some((url) => isSigned(url)));
      if (!signed) return;
      if (!refreshRef.current(media)) stallRef.current(media);
    };
    const events: Array<[string, (event: Event) => void]> = [
      ["error", recover],
      ["load", track],
      ["loadeddata", track],
      ["playing", track],
      ["play", track],
      ["pause", track],
      ["seeking", track],
      ["seeked", track],
      ["timeupdate", track],
      ["ended", track],
    ];
    // Media events don't bubble: listen while they pass down.
    for (const [type, listener] of events) element.addEventListener(type, listener, true);
    return () => {
      for (const [type, listener] of events) element.removeEventListener(type, listener, true);
    };
  }, []);

  // Code blocks get a copy button (GitHub adds one in its own script).
  useLayoutEffect(() => {
    for (const pre of root.current?.querySelectorAll("pre") ?? []) {
      // (Around whatever scrolls, GitHub's wrapper or the <pre>: the button stays put
      // when wide code scrolls, and isn't inside what it copies.)
      const scroller = pre.parentElement?.matches(".highlight, .snippet-clipboard-content") ? pre.parentElement : pre;
      if (scroller.parentElement?.classList.contains("md-copy-host")) continue;
      const host = document.createElement("div");
      host.className = "md-copy-host";
      scroller.replaceWith(host);
      host.append(scroller);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "md-copy";
      button.textContent = "Copy";
      button.setAttribute("aria-label", "Copy code");
      host.append(button);
    }
  }, [clean]);

  // Clicks: copy buttons, and links within the text (footnotes and their way back),
  // which the page's own routing (#/pr/…) would otherwise take for a page change.
  const onClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const copy = target.closest<HTMLButtonElement>(".md-copy");
    if (copy) {
      const code = copy.parentElement?.querySelector("pre")?.textContent ?? "";
      void copyText(code.replace(/\n$/, "")).then((ok) => {
        copy.textContent = ok ? "Copied" : "Couldn't copy";
        clearTimeout(Number(copy.dataset.reset));
        copy.dataset.reset = String(setTimeout(() => (copy.textContent = "Copy"), 1200));
      });
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a[href^='#']:not([href^='#/'])");
    if (!link || !root.current) return;
    // (Never left to the browser: the page's routing would take "#setup" for a page.)
    event.preventDefault();
    const raw = link.getAttribute("href")!.slice(1);
    let id = raw;
    try {
      id = decodeURIComponent(raw);
    } catch {
      // (Not a valid escape, "#50%" say: the id as written.)
    }
    // (GitHub prefixes ids with user-content-; a hand-written link may not.)
    const to = root.current.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"], [id="${CSS.escape(`user-content-${id}`)}"]`);
    if (!to) return;
    to.scrollIntoView({ block: "center", behavior: "smooth" });
    to.classList.add("md-flash");
    setTimeout(() => to.classList.remove("md-flash"), 1500);
  };

  // A rebuilt description has new elements: the old ones are done with. (Listeners are
  // attached before paint, in the same task as the DOM: no load can fail unseen.)
  useLayoutEffect(() => {
    stuck.current.clear();
    resting.current.clear();
  }, [clean]);

  return <div ref={root} className={`markdown ${className}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: clean }} />;
}, (a, b) => a.html === b.html && a.className === b.className);
