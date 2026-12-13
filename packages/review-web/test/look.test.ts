import { describe, expect, it } from "vitest";
import { resolveLook } from "../src/lib/look";

describe("resolveLook", () => {
  it("is the original with nothing set", () => {
    expect(resolveLook({})).toBe("original");
  });
  it("takes the URL over the saved look over the server's", () => {
    expect(resolveLook({ search: "?look=paper", saved: "signal", env: "colour" })).toBe("paper");
    expect(resolveLook({ saved: "signal", env: "colour" })).toBe("signal");
    expect(resolveLook({ env: "colour" })).toBe("colour");
  });
  it("lets a saved original beat the server's look", () => {
    expect(resolveLook({ saved: "original", env: "signal" })).toBe("original");
  });
  it("skips names it doesn't know, and ignores case and spaces in the URL and env", () => {
    expect(resolveLook({ search: "?look=nope", saved: "paper" })).toBe("paper");
    expect(resolveLook({ search: "?look=SIGNAL" })).toBe("signal");
    expect(resolveLook({ env: " Colour " })).toBe("colour");
    expect(resolveLook({ env: "nope" })).toBe("original");
  });
});
