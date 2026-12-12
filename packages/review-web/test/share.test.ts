import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { Detail, StackEntry } from "../src/api";
import { noteAnswer, shareDetail, staleDelay } from "../src/lib/share";

const entry = (number: number, state: StackEntry["state"], isCurrent = false): StackEntry => ({
  ref: { kind: "pr", number },
  title: `PR ${number}`,
  branch: `b${number}`,
  base: number === 1 ? "main" : `b${number - 1}`,
  state,
  reviewDecision: null,
  isCurrent,
});
const page = (number: number, states: Record<number, StackEntry["state"]>) =>
  ({ ref: { kind: "pr", number }, number, title: `PR ${number}`, state: states[number], stack: [1, 2, 3].map((n) => entry(n, states[n], n === number)) }) as unknown as Detail;
const key = (n: number) => ["detail", `pr/${n}`];
const stateOf = (client: QueryClient, page: number, n: number) => client.getQueryData<Detail>(key(page))!.stack.find((e) => (e.ref as { number: number }).number === n)!.state;

describe("shareDetail", () => {
  it("shows a PR's new state on every cached page of its stack", async () => {
    const client = new QueryClient();
    for (const n of [2, 3]) client.setQueryData(key(n), page(n, { 1: "draft", 2: "draft", 3: "draft" }));
    await shareDetail(client, page(1, { 1: "open", 2: "draft", 3: "draft" }));
    expect([stateOf(client, 2, 1), stateOf(client, 3, 1)]).toEqual(["open", "open"]);
    expect(client.getQueryState(key(2))?.isInvalidated).toBe(true);
  });

  it("leaves pages whose stack doesn't list the PR alone", async () => {
    const client = new QueryClient();
    client.setQueryData(key(9), { ...page(9, { 1: "draft", 2: "draft", 3: "draft" }), stack: [] });
    await shareDetail(client, page(1, { 1: "open", 2: "draft", 3: "draft" }));
    expect(client.getQueryState(key(9))?.isInvalidated).toBe(false);
  });

  it("drops the draft blocker when sharing optimistically, keeping the rest", async () => {
    const client = new QueryClient();
    const before = page(2, { 1: "draft", 2: "draft", 3: "draft" });
    before.stack[0].blockers = ["PR is still a draft", "CI checks failing (1/2 failed)"];
    client.setQueryData(key(2), before);
    await shareDetail(client, page(1, { 1: "open", 2: "draft", 3: "draft" }), { optimistic: true });
    expect(client.getQueryData<Detail>(key(2))!.stack[0].blockers).toEqual(["CI checks failing (1/2 failed)"]);
  });

  it("updates the PR's inbox row", async () => {
    const client = new QueryClient();
    client.setQueryData(["inbox"], { groups: [{ id: "mine", title: "", items: [{ ref: { kind: "pr", number: 1 }, state: "draft", title: "PR 1" }] }], fetchedAt: "", partial: false, quota: null });
    await shareDetail(client, page(1, { 1: "open", 2: "draft", 3: "draft" }));
    expect(client.getQueryData<{ groups: Array<{ items: Array<{ state: string }> }> }>(["inbox"])!.groups[0].items[0].state).toBe("open");
  });

  it("isn't undone by a read of another page that started before the change", async () => {
    const client = new QueryClient();
    client.setQueryData(key(2), page(2, { 1: "draft", 2: "draft", 3: "draft" }));
    // A refetch of #2 in flight: GitHub answered before #1 was marked ready.
    let land!: () => void;
    const late = client.fetchQuery({
      queryKey: key(2),
      queryFn: ({ signal }) =>
        new Promise<Detail>((resolve, reject) => {
          land = () => resolve(page(2, { 1: "draft", 2: "draft", 3: "draft" }));
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      staleTime: 0,
    }).catch(() => null);
    await shareDetail(client, page(1, { 1: "open", 2: "draft", 3: "draft" }));
    land();
    await late;
    expect(stateOf(client, 2, 1)).toBe("open");
  });
});

describe("staleDelay", () => {
  const now = Date.parse("2026-12-12T10:00:00Z");
  it("asks again soon, a few times further apart, while the same old answer comes back", () => {
    const old = "2026-12-12T09:59:30Z";
    const delays: Array<number | null> = [];
    for (let i = 0; i < 4; i++) {
      noteAnswer("pr/9", old);
      // Asked any number of times between answers (renders, fetch start/end): the same.
      expect(staleDelay("pr/9", old, 15_000, now)).toBe(staleDelay("pr/9", old, 15_000, now));
      delays.push(staleDelay("pr/9", old, 15_000, now));
    }
    expect(delays).toEqual([2_000, 4_000, 8_000, null]);
    // A newer answer starts over (and a recent one needs nothing).
    noteAnswer("pr/9", "2026-12-12T09:59:59Z");
    expect(staleDelay("pr/9", "2026-12-12T09:59:59Z", 15_000, now)).toBeNull();
  });
  it("keeps each page's count to itself", () => {
    const old = "2026-12-12T09:59:00Z";
    noteAnswer("pr/1", old);
    noteAnswer("pr/1", old);
    noteAnswer("pr/2", old);
    expect([staleDelay("pr/1", old, 15_000, now), staleDelay("pr/2", old, 15_000, now)]).toEqual([4_000, 2_000]);
  });
});
