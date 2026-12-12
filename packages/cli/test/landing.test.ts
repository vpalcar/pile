import { describe, expect, it } from "vitest";
import { landing } from "../src/review/service.js";
import type { StackEntry } from "@pile/review-web/api";

const entry = (branch: string, base: string) => ({ branch, base }) as unknown as StackEntry;

describe("landing (the branch a stack lands on)", () => {
  it("follows bases down from the PR", () => {
    expect(landing([entry("a", "release/2"), entry("b", "a"), entry("c", "b")], "c", "main")).toBe("release/2");
  });

  it("stops at the default branch: a release PR heading from it isn't where this lands", () => {
    // develop is the default branch; an open PR develop → main sits under it in the tree.
    const stack = [entry("develop", "main"), entry("feat", "develop"), entry("feat-2", "feat")];
    expect(landing(stack, "feat-2", "develop")).toBe("develop");
    expect(landing(stack, "feat", "develop")).toBe("develop");
  });

  it("knows nothing for a PR not in the stack", () => {
    expect(landing([entry("a", "main")], "z", "main")).toBeUndefined();
  });
});
