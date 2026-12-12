import { describe, expect, it } from "vitest";
import { atMostEvery, currentSignatures, isSigned, resign, signatureLive, withoutSignatures } from "../src/lib/media";

// base64url, as real JWTs are.
const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (exp: number) => `eyJ0eXAiOiJKV1QifQ.${b64url(JSON.stringify({ exp, pad: "??>>" }))}.sig`;
const HOST = "https://private-user-images.githubusercontent.com";
const img = (exp: number, file = "2-abc.gif") => `${HOST}/1/${file}?jwt=${jwt(exp)}`;
const hosts = ["private-user-images.githubusercontent.com"];

describe("media signatures", () => {
  it("reads two renders that differ only in signatures as the same", () => {
    const page = (a: number, b: number) => `<p><img src="${img(a)}"></p><video src="${img(b, "2-abc.mp4")}"></video>`;
    expect(withoutSignatures(page(100, 200), hosts)).toBe(withoutSignatures(page(300, 400), hosts));
    expect(withoutSignatures(page(100, 200), hosts)).not.toBe(withoutSignatures(page(300, 400).replace("2-abc.gif", "3-def.gif"), hosts));
  });

  it("takes signatures out of srcset (several) and poster too", () => {
    const pic = (exp: number) => `<picture><source srcset="${img(exp)} 2x, ${img(exp + 1, "x.png")} 1x"></picture><video poster="${img(exp)}"></video>`;
    expect(withoutSignatures(pic(1), hosts)).toBe(withoutSignatures(pic(50), hosts));
  });

  it("leaves other hosts' jwt links alone: a change to them is a change", () => {
    const link = (token: string) => `<a href="https://app.example.com/invite?jwt=${token}">invite</a>`;
    expect(withoutSignatures(link("ADMIN"), hosts)).not.toBe(withoutSignatures(link("VIEWER"), hosts));
    expect(resign("https://app.example.com/invite?jwt=OLD", currentSignatures(link("NEW"), hosts))).toBe("https://app.example.com/invite?jwt=OLD");
  });

  it("leaves URLs with other query parameters, and data-src, alone", () => {
    const extra = `<a href="${HOST}/1/a.png?jwt=T&amp;mode=view">x</a><img data-src="${img(1)}">`;
    expect(withoutSignatures(extra, hosts)).toBe(extra);
  });

  it("only takes signatures out of attributes, not text that shows a URL", () => {
    const code = (exp: number) => `<pre><code>curl ${img(exp)}</code></pre>`;
    expect(withoutSignatures(code(1), hosts)).not.toBe(withoutSignatures(code(2), hosts));
  });

  it("gives each signed URL in a value its current signature", () => {
    const current = currentSignatures(`<img src="${img(999)}"><img src="${img(5, "9-other.png")}">`, hosts);
    expect(resign(img(1), current)).toBe(img(999));
    expect(resign(`${img(1)} 2x, ${img(2, "9-other.png")} 1x`, current)).toBe(`${img(999)} 2x, ${img(5, "9-other.png")} 1x`);
    expect(resign(img(1, "gone.png"), current)).toBe(img(1, "gone.png"));
  });

  it("tells signed URLs from others", () => {
    expect(isSigned(img(1), hosts)).toBe(true);
    expect(isSigned("https://example.com/badge.svg", hosts)).toBe(false);
    expect(isSigned(`${HOST}/1/a.png?jwt=T&mode=view`, hosts)).toBe(false);
  });

  it("asks at most once per wait", () => {
    let now = 0;
    let calls = 0;
    const ask = atMostEvery(() => calls++, 10_000, () => now);
    ask();
    ask();
    expect(calls).toBe(1);
    now = 10_000;
    ask();
    expect(calls).toBe(2);
  });

  it("tells a signature that's still good from one that has run out", () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    expect(signatureLive(img(now / 1000 + 300), now)).toBe(true);
    expect(signatureLive(img(now / 1000 + 30), now)).toBe(false); // within the margin
    expect(signatureLive(img(now / 1000 - 1), now)).toBe(false);
    expect(signatureLive("https://example.com/a.png", now)).toBe(false);
  });

});
