import { describe, expect, it } from "vitest";
import { groupReasons } from "../src/lib/reasons";

describe("a stack merge's reasons, once each", () => {
  it("says a reason shared by several PRs once, with how many and which", () => {
    const grouped = groupReasons([
      "#56468: Needs an approving review",
      "#56470: Needs an approving review",
      "#56472: Required check failing: Merge Gate",
      "#56480: Required check failing: Merge Gate",
      "#56480: Needs an approving review",
    ]);
    expect(grouped).toEqual([
      { text: "Needs an approving review (3 PRs)", who: ["#56468", "#56470", "#56480"] },
      { text: "Required check failing: Merge Gate (2 PRs)", who: ["#56472", "#56480"] },
    ]);
  });

  it("keeps a reason for one PR, or for none, as it was", () => {
    expect(groupReasons(["#2: Needs an approving review", "feature/b: Not pushed", "Checks couldn't be read"]).map((r) => r.text)).toEqual([
      "#2: Needs an approving review",
      "feature/b: Not pushed",
      "Checks couldn't be read",
    ]);
  });

  it("groups optional checks failing whatever each PR's count", () => {
    expect(groupReasons(["#1: 1 optional check failing (not required to merge)", "#2: 3 optional checks failing (not required to merge)"]).map((r) => r.text)).toEqual([
      "Optional checks failing (not required to merge) (2 PRs)",
    ]);
    expect(groupReasons(["#1: 3 optional checks failing (not required to merge)"]).map((r) => r.text)).toEqual(["#1: 3 optional checks failing (not required to merge)"]);
  });
});
