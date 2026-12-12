import { describe, expect, it } from "vitest";
import { resolveInboxVariant } from "../src/lib/inbox-variant";

const known = ["table", "focus"];

describe("resolveInboxVariant", () => {
  it("is the current inbox when nothing is set", () => {
    expect(resolveInboxVariant({ known })).toEqual({ name: "default", flagged: false });
    expect(resolveInboxVariant({ env: "", search: "?x=1", known })).toEqual({ name: "default", flagged: false });
  });

  it("takes the server's variant", () => {
    expect(resolveInboxVariant({ env: "table", search: "", known })).toEqual({ name: "table", flagged: true });
  });

  it("lets the URL override the server's variant", () => {
    expect(resolveInboxVariant({ env: "table", search: "?inbox=focus", known }).name).toBe("focus");
    // ...including back to the current inbox, to compare against it.
    expect(resolveInboxVariant({ env: "table", search: "?inbox=default", known }).name).toBe("default");
  });

  it("ignores case and spaces", () => {
    expect(resolveInboxVariant({ env: " Table ", known }).name).toBe("table");
  });

  it("falls back from an unknown name to the next source, then the default", () => {
    expect(resolveInboxVariant({ env: "table", search: "?inbox=gone", known }).name).toBe("table");
    expect(resolveInboxVariant({ env: "gone", search: "?inbox=also-gone", known })).toEqual({ name: "default", flagged: true });
    expect(resolveInboxVariant({ search: "?inbox=gone", known }).name).toBe("default");
  });
});
