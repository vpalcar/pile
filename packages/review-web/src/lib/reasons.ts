/**
 * A stack merge's blockers and warnings come one per PR ("#56468: Needs an approving
 * review"): on a long stack that's a wall of near-identical lines. Each PR's own status is
 * already in the stack list, so the merge panel says only why, once per reason, and which
 * PRs it is about. The same reason for one PR reads as before.
 */
export interface Reason {
  /** What it says once: "Needs an approving review (6 PRs)", or "#56468: Needs an approving review". */
  text: string;
  /** The PRs (or branches) it's about, in stack order. */
  who: string[];
}

/** "#123: reason" or "branch-name: reason"; anything else is a reason of its own. */
const PER_PR = /^(#\d+|[^\s:]+): (.+)$/;

export function groupReasons(lines: string[]): Reason[] {
  const groups = new Map<string, string[]>();
  const order: string[] = [];
  // (As first said, for a reason about one PR: with its own count.)
  const first = new Map<string, string>();
  for (const line of lines) {
    const match = line.match(PER_PR);
    const [who, said] = match ? [match[1], match[2]] : [null, line];
    // (Counts differ per PR, the reason doesn't: "3 optional checks failing" groups with "1 ...".)
    const reason = match ? said.replace(/^\d+ optional checks? failing/, "Optional checks failing") : said;
    if (!groups.has(reason)) {
      groups.set(reason, []);
      first.set(reason, said);
      order.push(reason);
    }
    if (who && !groups.get(reason)!.includes(who)) groups.get(reason)!.push(who);
  }
  return order.map((reason) => {
    const who = groups.get(reason)!;
    if (who.length === 0) return { text: reason, who };
    if (who.length === 1) return { text: `${who[0]}: ${first.get(reason)}`, who };
    return { text: `${reason} (${who.length} PRs)`, who };
  });
}
