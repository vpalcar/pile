// Clicks through every component and state of the review app against the mock
// server, asserting behavior and saving a screenshot of each state.
//
//   node e2e/qa.mjs [outDir]          (build first: pnpm build)
//
// Uses the installed Chrome (PILE_CHROME overrides the path).
import { chromium } from "playwright-core";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startMockServer, TOKEN } from "./mock-server.mjs";

const OUT = process.argv[2] ?? join(import.meta.dirname, "out");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const server = await startMockServer();
const browser = await chromium.launch({
  executablePath: process.env.PILE_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.url });
const page = await context.newPage();

const consoleErrors = [];
// Failed requests the suite provokes on purpose (gate, server down, missing PR, a draft saved from two tabs, GitHub rejections, git failure).
const EXPECTED = /\b(401|404|409|422|500|503)\b/;
// The video checks provoke 403s (signatures that ran out), and only they may.
let mediaForbidden = false;
// The lost-answer check drops one connection, and only it may.
let answerLost = false;
page.on("console", (m) => m.type() === "error" && !(m.text().startsWith("Failed to load resource") && (EXPECTED.test(m.text()) || (mediaForbidden && /\b403\b/.test(m.text())) || (answerLost && /ERR_CONNECTION_RESET/.test(m.text())))) && consoleErrors.push(m.text()));
page.on("pageerror", (e) => consoleErrors.push(String(e)));

const results = [];
let section = "";
let shots = 0;
const log = (s) => console.log(s);

async function check(name, fn) {
  try {
    await fn();
    results.push({ section, name, ok: true });
    log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ section, name, ok: false, error: String(error.message ?? error).split("\n")[0] });
    log(`  ✗ ${name}\n      ${String(error.message ?? error).split("\n")[0]}`);
    // (Where in this file it failed: a timeout's message alone doesn't say.)
    const at = String(error.stack ?? "").split("\n").find((l) => l.includes("qa.mjs"));
    if (at) log(`      ${at.trim()}`);
    await shot(`FAIL ${name}`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}
async function shot(name, options = {}) {
  await page.waitForTimeout(250);
  const file = `${String(++shots).padStart(3, "0")} ${section} - ${name}`.replace(/[^\w .-]+/g, "_") + ".png";
  await page.screenshot({ path: join(OUT, file), ...options });
}
let loads = 0;
/** Full page load (a query string forces it even when only the fragment differs). */
const load = (fragment = "") => page.goto(`${server.url}/?load=${++loads}${fragment}`);
const text = (selector) => page.locator(selector).first().innerText();
const count = (selector) => page.locator(selector).count();
const open = async (hash = "") => {
  await page.goto(`${server.url}/#token=${TOKEN}`);
  await page.waitForSelector("[data-page=inbox]");
  if (hash) {
    await page.evaluate((h) => {
      history.pushState(null, "", h);
      dispatchEvent(new HashChangeEvent("hashchange"));
    }, hash);
  }
};
const detailReady = () => page.waitForSelector("[data-page=detail]", { timeout: 10_000 });
const toast = async (pattern) => {
  const el = page.locator("[role=status] > div", { hasText: pattern });
  await el.first().waitFor({ timeout: 5000 });
};
const calls = () => fetch(`${server.url}/__calls`).then((r) => r.json());
const setState = (params) => fetch(`${server.url}/__state?${params}`);
const noHorizontalScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll("main")].every((m) => m.scrollWidth <= m.clientWidth + 1));

// =============================================================================
section = "gate";
log("\nGate states");
await check("without a token: explains how to open the app", async () => {
  await load();
  await page.getByText("Open the link from your terminal").waitFor();
  await shot("no token");
});
await check("with a wrong token: says the link expired", async () => {
  await page.evaluate(() => sessionStorage.clear());
  await load("#token=wrong");
  await page.getByText("This link has expired").waitFor();
  await shot("expired");
});
await check("server down: says pile isn't reachable", async () => {
  await setState("down=true");
  await page.evaluate(() => sessionStorage.clear());
  await load(`#token=${TOKEN}`);
  await page.getByText("Can't reach pile").waitFor();
  await shot("server down");
  await setState("reset=1");
});
await check("token is removed from the address bar", async () => {
  await page.evaluate(() => sessionStorage.clear());
  await load(`#token=${TOKEN}`);
  await page.waitForSelector("[data-page=inbox]");
  expect(!page.url().includes("token"), `URL still has the token: ${page.url()}`);
});

// =============================================================================
section = "inbox";
log("\nInbox");
await setState("reset=1");
await page.evaluate(() => localStorage.clear());
await check("a new link in an open tab reloads with the new token", async () => {
  await page.evaluate((t) => {
    location.hash = `#token=${t}`;
  }, TOKEN);
  await page.waitForSelector("[data-page=inbox]");
  expect(!page.url().includes("token"), page.url());
});
await page.waitForLoadState("networkidle");
await setState("reset=1");
await check("loads the quick list first, then fills in details", async () => {
  await load(`#token=${TOKEN}`);
  await page.waitForSelector("[data-page=inbox][data-partial]", { timeout: 5000 });
  await shot("partial");
  await page.waitForSelector("[data-page=inbox]:not([data-partial])", { timeout: 8000 });
  await shot("full");
});
await check("greets the viewer and summarizes", async () => {
  const h1 = await text("h1");
  expect(/(morning|afternoon|evening|late), you/.test(h1), h1);
  const summary = await text("header p");
  expect(summary.includes("3 pull requests are waiting for your review"), summary);
});
await check("tabs show counts per group", async () => {
  const tabs = await page.locator("[role=tab]").allInnerTexts();
  expect(tabs.join("|").replace(/\s+/g, " ") === "All 24|Needs review 3|Yours 18|Local 3".replace(/\s+/g, " ").replace(/\|/g, "|"), tabs.join(" | "));
});
await check("every row shows its readiness", async () => {
  const status = async (id) => (await page.locator(`[data-row="${id}"]`).innerText()).replace(/\s+/g, " ");
  const expected = {
    "pr-101": "Checks failing",
    "pr-102": "In review",
    "pr-103": "Checks failing",
    "pr-110": "Ready to merge",
    "pr-111": "Changes requested",
    "pr-112": "Draft",
    "pr-113": "Approved",
    "branch-wip": "Local",
  };
  for (const [id, label] of Object.entries(expected)) {
    const row = await status(id);
    expect(row.includes(label), `${id}: expected "${label}" in "${row}"`);
  }
});
await check("every column lines up across stacked and single rows", async () => {
  // Diverging stacks widen the rail, which moves only their titles; the rest lines up.
  const columns = await page.locator("[data-row]").evaluateAll((rows) =>
    [0, 1, 6].map((i) => [
      ...new Set(rows.filter((r) => i !== 1 || r.closest("[data-stack-lanes]")?.getAttribute("data-stack-lanes") !== "2" && r.closest("[data-stack-lanes]")?.getAttribute("data-stack-lanes") !== "3").map((r) => Math.round(r.children[i].getBoundingClientRect().left))),
    ]),
  );
  expect(columns.every((xs) => xs.length === 1), `x positions per column: ${JSON.stringify(columns)}`);
});
await check("status columns line up across rows", async () => {
  const xs = await page.locator("[data-row]").evaluateAll((rows) => rows.map((r) => Math.round(r.children[2].getBoundingClientRect().left)));
  expect(new Set(xs).size === 1, `status column x positions: ${[...new Set(xs)].join(", ")}`);
});
await check("long stacks fold to their ends and expand", async () => {
  const more = page.getByRole("button", { name: /5 more in this stack/ });
  await more.waitFor();
  await more.scrollIntoViewIfNeeded();
  await shot("long stack folded");
  await more.click();
  expect((await count('[data-row^="pr-12"]')) === 8, "all 8 rows after expanding");
  await shot("long stack expanded");
});
await check("stack rails pass through every dot", async () => {
  const misaligned = await page.evaluate(() =>
    [...document.querySelectorAll(".rail-node")]
      .filter((n) => n.firstElementChild)
      .map((n) => {
        const dot = n.firstElementChild.getBoundingClientRect();
        const rail = n.getBoundingClientRect();
        const line = rail.left + parseFloat(getComputedStyle(n, "::before").left);
        return Math.abs(line - (dot.left + dot.width / 2));
      })
      .filter((d) => d > 0.6),
  );
  expect(misaligned.length === 0, `misaligned by ${misaligned.join(", ")}px`);
});
await check("the inbox is your work: no search box, nobody else's PRs", async () => {
  expect((await count("input[placeholder^='Filter by']")) === 0, "no search box on the page");
  const sections = await page.locator("section h2").allInnerTexts();
  expect(!sections.some((t) => t.startsWith("Other open pull requests")), sections.join(" | "));
  expect((await count('[data-row="pr-130"]')) === 0, "dave's PR isn't listed");
  expect(await page.getByRole("button", { name: /Search all PRs/ }).isVisible(), "a way to search everything");
});
await check("Recently in review, under All: the latest open PRs, one row each", async () => {
  expect((await page.locator("section h2").allInnerTexts()).slice(0, 2).join(" | ").includes("Recently in review"), "right after Waiting for your review");
  const section = page.locator("[data-recent]");
  const rows = section.locator("[data-recent-row]");
  const n = await rows.count();
  expect(n > 0 && n <= 5, `rows: ${n}`);
  // Every open PR counts (any verdict or checks), drafts and local branches don't.
  for (const text of await rows.allInnerTexts()) expect(!text.includes("Draft") && !text.includes("Local"), text.slice(0, 80));
  const order = await rows.evaluateAll((r) => r.map((x) => x.querySelector("[data-tip]:last-of-type")?.getAttribute("data-tip") ?? ""));
  expect(order.length === n, "rows have times");
  expect((await section.innerText()).includes("in a stack"), "says where a stacked PR sits");
  // Shortcut rows aren't part of j / k (they repeat PRs listed below).
  expect((await section.locator("[data-row]").count()) === 0, "not in the keyboard list");
  await section.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} inbox - recently in review.png`) });
});
await check("rows show the author's picture", async () => {
  const author = page.locator('[data-row="pr-101"] [data-author]');
  expect((await author.innerText()).includes("alice"), await author.innerText());
  expect((await author.locator("img, span[aria-hidden]").count()) === 1, "avatar next to the name");
});
await check("sections fold away, and stay folded after a reload", async () => {
  const header = page.locator('[data-section="needs_review"] h2 button');
  await header.click();
  expect((await header.getAttribute("aria-expanded")) === "false", "folded");
  expect((await page.locator('[data-section="needs_review"] [data-row]').count()) === 0, "rows hidden");
  await page.reload();
  await page.waitForSelector("[data-page=inbox]");
  expect((await page.locator('[data-section="needs_review"] h2 button').getAttribute("aria-expanded")) === "false", "still folded");
  expect((await page.locator('[data-section="needs_review"] h2').innerText()).includes("3"), "count still shown");
  await shot("section folded");
  await page.locator('[data-section="needs_review"] h2 button').click();
  expect((await page.locator('[data-section="needs_review"] [data-row]').count()) === 3, "unfolded");
});
await check("long sections show about ten PRs, then Show all", async () => {
  await page.waitForSelector("[data-page=inbox]:not([data-partial])");
  const mine = page.locator('[data-section="mine"]');
  const before = await mine.locator("[data-row]").count();
  expect(before >= 10 && before < 18, `rows before: ${before}`);
  await mine.getByRole("button", { name: /Show all 18/ }).click();
  expect((await mine.locator("[data-row]").count()) === 18, "all 18");
});
await check("filters with 1–4 and shows only that group", async () => {
  await page.keyboard.press("2");
  expect((await page.locator("section h2").allInnerTexts()).every((t) => t.startsWith("Waiting for your review")), "only needs-review");
  await shot("filter needs review");
  await page.keyboard.press("4");
  expect((await count("[data-row]")) === 3, "3 local rows");
  await page.keyboard.press("1");
});
await check("an empty tab says what would be there, and how to get it there", async () => {
  try {
    await setState("emptyGroups=mine");
    await page.reload();
    await page.waitForSelector("[data-page=inbox]:not([data-partial])");
    await page.keyboard.press("3");
    const empty = page.locator("[data-empty=mine]");
    const text = (await empty.innerText()).replace(/\s+/g, " ");
    expect(text.includes("You have no open pull requests") && text.includes("pile submit") && text.includes("Search all PRs"), text);
    await shot("inbox empty tab");
  } finally {
    await setState("emptyGroups=");
    await page.reload();
    await page.waitForSelector("[data-page=inbox]:not([data-partial])");
    await page.keyboard.press("1");
    await page.waitForSelector("[data-row]");
  }
});
await check("⌘K with nothing typed: a short list, the actions in view", async () => {
  await page.keyboard.press("/");
  const palette = page.locator(".palette");
  await palette.waitFor();
  const jump = palette.locator("[cmdk-group]", { hasText: "Jump to" });
  expect((await jump.locator("[cmdk-item]").count()) === 5, `suggestions: ${await jump.locator("[cmdk-item]").count()}`);
  const list = await palette.locator("[cmdk-list]").boundingBox();
  const refresh = await palette.locator("[cmdk-item]", { hasText: "Refresh" }).boundingBox();
  expect(refresh.y + refresh.height <= list.y + list.height, "actions visible without scrolling");
  await shot("palette empty");
});
await check("⌘K search: matches, then every open PR through GitHub, with a loading row", async () => {
  await page.keyboard.type("safari");
  await page.locator("[data-searching]").waitFor({ timeout: 2000 });
  expect((await page.getByText("No pull requests, branches, files or actions match").count()) === 0, "no 'no results' while searching");
  await page.locator(".palette [cmdk-item]", { hasText: "Flaky e2e on Safari" }).waitFor({ timeout: 5000 });
  expect((await calls()).some((c) => c.type === "search" && c.q === "safari"), "asked GitHub once typing paused");
  await shot("palette search");
  await page.keyboard.press("Meta+a");
  await page.keyboard.type("#103");
  await page.locator(".palette [cmdk-item]", { hasText: "Fix typo in the onboarding email" }).waitFor();
  await page.keyboard.press("Meta+a");
  await page.keyboard.type("zzzzqq");
  await page.getByText("No pull requests, branches, files or actions match").waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect((await count(".palette")) === 0, "closed");
});
await check("j / k move the selection, Enter opens it", async () => {
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  const active = await page.locator("[data-row].border-accent\\/55, [data-row].bg-accent-soft").first().getAttribute("data-row");
  await shot("cursor");
  await page.keyboard.press("Enter");
  await detailReady();
  expect(page.url().includes(active.replace("pr-", "/pr/")), `opened ${page.url()} for ${active}`);
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-page=inbox]");
});
await check("hover reveals the open arrow", async () => {
  await page.hover('[data-row="pr-111"]');
  await page.waitForTimeout(300);
  const opacity = await page.locator('[data-row="pr-111"] svg.lucide-arrow-up-right').evaluate((e) => getComputedStyle(e).opacity);
  expect(Number(opacity) > 0.9, `arrow opacity ${opacity}`);
});

// =============================================================================
section = "nav";
log("\nNavigation bar");
await check("inbox badge counts what waits for you", async () => {
  expect((await page.locator("nav button", { hasText: "Inbox" }).innerText()).includes("3"), "badge 3");
});
await check("navbar: Inbox › branch on the left, repo in the middle, actions and tools on the right", async () => {
  await page.click('[data-row="pr-101"]');
  await detailReady();
  expect((await text("nav [data-breadcrumb]")) === "api/rate-limit", await text("nav [data-breadcrumb]"));
  expect((await text("nav [data-repo]")).replace(/\s+/g, "") === "acme/web", "repo name");
  const nav = await page.locator("nav").boundingBox();
  const repo = await page.locator("nav [data-repo]").boundingBox();
  expect(Math.abs(repo.x + repo.width / 2 - (nav.x + nav.width / 2)) < 2, "repo name centred");
  // Right side, in order: pager, Review, search, refresh, account.
  const xs = await Promise.all(
    ["nav button[aria-label=Next]", "nav button[data-tip='Submit a review']", "nav button[aria-label=Search]", "nav button[aria-label=Refresh]", "nav button[aria-label='Account and settings']"].map(
      async (s) => (await page.locator(s).boundingBox()).x,
    ),
  );
  expect(xs.every((x, i) => i === 0 || x > xs[i - 1]), `order ${xs.map(Math.round)}`);
  // The repo name is the bar's one link to GitHub: the repo's default branch.
  expect((await count("nav a")) === 1 && (await page.locator("nav a[data-repo]").getAttribute("href")) === "https://github.com/acme/web", "repo link");
  expect((await text("nav")).includes("2 of 24"), "position: stacks are listed top first, so #102 comes before #101");
  expect(!(await page.locator("nav button[data-tip=Previous]").isDisabled()), "previous enabled: #102 is listed above #101");
  await shot("breadcrumb");
});
await check("] and [ step through items", async () => {
  // The pager follows the inbox as drawn: #102 sits above #101 in their stack.
  await page.keyboard.press("[");
  await page.waitForFunction(() => location.hash.includes("/pr/102"));
  await page.keyboard.press("]");
  await page.waitForFunction(() => location.hash.includes("/pr/101"));
});
await check("Open on GitHub lives in the status card's menu", async () => {
  await page.locator("[data-status-card]").getByRole("button", { name: "More actions" }).click();
  const link = page.getByRole("menuitem", { name: /Open on GitHub/ });
  expect((await link.getAttribute("href")) === "https://github.com/acme/web/pull/101", "href");
  await shot("status menu");
  await page.keyboard.press("Escape");
});
await check("search opens the palette; the account menu holds the theme", async () => {
  await page.click("nav button[aria-label=Search]");
  await page.locator(".palette input").waitFor();
  await page.keyboard.press("Escape");
  await page.click("nav button[aria-label='Account and settings']");
  const menu = page.getByRole("menu");
  expect((await menu.innerText()).includes("you"), "shows who you are");
  await shot("account menu");
  const themes = [];
  for (const name of ["Dark", "Light", "System"]) {
    await menu.getByRole("radio", { name }).click();
    await page.waitForFunction((n) => (document.documentElement.dataset.theme ?? "system") === n.toLowerCase(), name);
    themes.push(await page.evaluate(() => document.documentElement.dataset.theme ?? "system"));
  }
  expect(themes.join(",") === "dark,light,system", themes.join(","));
  await page.keyboard.press("Escape");
  expect((await count("[role=menu]")) === 0, "closes with Escape");
});
await check("the theme is saved by pile, so it survives a reload and a new port", async () => {
  await page.click("nav button[aria-label='Account and settings']");
  await page.getByRole("menu").getByRole("radio", { name: "Light" }).click();
  await page.waitForTimeout(300);
  const saved = await fetch(`${server.url}/api/preferences`, { headers: { "x-pile-token": TOKEN } }).then((r) => r.json());
  expect(saved.theme === "light", JSON.stringify(saved));
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector("[data-page]");
  expect((await page.evaluate(() => document.documentElement.dataset.theme)) === "light", "light after reload");
  await page.click("nav button[aria-label='Account and settings']");
  await page.getByRole("menu").getByRole("radio", { name: "System" }).click();
  await page.keyboard.press("Escape");
});
await check("refresh re-requests data", async () => {
  await page.click("nav button[data-tip=Refresh]");
  await page.waitForTimeout(400);
});
await check("Escape and g go back to the inbox", async () => {
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-page=inbox]");
  await page.click('[data-row="pr-101"]');
  await detailReady();
  await page.keyboard.press("g");
  await page.waitForSelector("[data-page=inbox]");
});

// =============================================================================
section = "detail";
log("\nPR page");
await page.click('[data-row="pr-101"]');
await detailReady();
await check("the tab is named after the page: Review inbox, or the PR's title", async () => {
  expect((await page.title()) === "Rate limit the public API", await page.title());
  await page.keyboard.press("g");
  await page.waitForSelector("[data-page=inbox]");
  expect((await page.title()) === "Review inbox", await page.title());
  expect((await page.locator("nav button").first().innerText()).includes("Inbox"), "no logo before Inbox");
  await page.goBack();
  await detailReady();
});
await check("header: status, number, title, branches, size", async () => {
  const header = (await text("[data-page=detail] header")).replace(/\s+/g, " ");
  for (const part of ["Checks failing", "#101", "Rate limit the public API", "alice", "api/rate-limit", "main", "7 files", "+1,511", "−7"]) {
    expect(header.includes(part), `missing "${part}" in "${header}"`);
  }
  await shot("top");
});
await check("branch chip copies the checkout command", async () => {
  await page.click("header button[data-tip^='Copy checkout command']");
  await toast("Copied");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied === "pile checkout api/rate-limit", copied);
});
await check("stack lists both PRs with their status and marks the current one", async () => {
  const stack = (await page.locator("section", { hasText: "Stack" }).first().innerText()).replace(/\s+/g, " ");
  expect(stack.includes("1 of 2") && stack.includes("#102") && stack.includes("#101") && stack.includes("main"), stack);
  // Not registered on GitHub in the fixtures: the section says it's inferred.
  expect((await page.locator("[data-stack-kind]").getAttribute("data-stack-kind")) === "branches", "linked by branches");
});
await check("stack entry navigates", async () => {
  await page.getByRole("link", { name: /#102/ }).click();
  await page.waitForFunction(() => location.hash.includes("/pr/102"));
  await page.goBack();
  await page.waitForFunction(() => location.hash.includes("/pr/101"));
  await detailReady();
});
await check("sections collapse and expand", async () => {
  const toggle = page.getByRole("button", { name: "Description" });
  await toggle.click();
  expect(!(await page.locator(".markdown table").first().isVisible()), "description hidden");
  await toggle.click();
  expect(await page.locator(".markdown table").first().isVisible(), "description shown");
});
await check("description renders markdown: headings, lists, table, tasks, quote, details", async () => {
  for (const selector of [".markdown h2", ".markdown ul li code", ".markdown table td", ".markdown input[type=checkbox]:checked", ".markdown blockquote", ".markdown details summary"]) {
    expect((await count(selector)) > 0, `missing ${selector}`);
  }
  await page.locator(".markdown details summary").first().click();
  expect(await page.locator(".markdown details pre").isVisible(), "details opens");
  expect((await page.locator(".markdown a").first().getAttribute("target")) === "_blank", "links open in a new tab");
  await page.locator("section", { hasText: "Description" }).first().screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} detail - description.png`) });
});
await check("description renders GitHub's extras: alerts, kbd, code colors, footnotes, mermaid, math", async () => {
  const md = page.locator(".markdown").first();
  const style = (selector, prop) => md.locator(selector).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
  expect((await style(".markdown-alert-warning", "border-left-width")) === "3px", "alert has its bar");
  expect((await style(".markdown-alert-title svg", "width")) === "14px", "alert icon sized");
  expect((await style("kbd", "border-bottom-width")) === "2px", "kbd styled");
  expect((await style(".pl-k", "color")) !== (await style(".pl-kos", "color")), "keywords colored");
  expect(!(await md.locator(".footnotes .sr-only").isVisible()) || (await md.locator(".footnotes .sr-only").boundingBox()).width <= 1, "footnote heading hidden");
  expect(!(await md.locator(".js-render-enrichment-loader").isVisible()), "no endless mermaid spinner");
  expect(await md.locator("pre[lang=mermaid]").isVisible(), "mermaid source shown");
  expect((await style("math-renderer", "font-family")).includes("mono") || (await style("math-renderer", "font-family")).includes("Mono"), "math shown as code");
  // A footnote link stays on the page (no new tab, no route change) and scrolls to the note.
  const ref = md.locator("a[data-footnote-ref]");
  expect((await ref.getAttribute("target")) === null, "footnote link not a new tab");
  const before = await page.evaluate(() => location.hash);
  await ref.click();
  await page.waitForTimeout(400);
  expect((await page.evaluate(() => location.hash)) === before, "route unchanged");
  expect(await md.locator("#user-content-fn-1-abc").isVisible(), "note in view");
  // Code blocks have a copy button.
  const block = md.locator(".md-copy-host:has(.highlight)").first();
  await block.hover();
  expect(await block.locator(".md-copy").isVisible(), "copy button on hover");
  // Every code block has one, bare ones too, outside the code it copies.
  expect((await md.locator("pre").count()) === (await md.locator(".md-copy-host pre").count()), "every block has a copy button");
  expect((await md.locator("pre .md-copy").count()) === 0, "button not inside the code");
  await md.locator(".markdown-alert").first().scrollIntoViewIfNeeded();
  await page.locator("section", { hasText: "Description" }).first().screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} detail - description extras.png`) });
});
await check("description shows GitHub's attached videos", async () => {
  const video = page.locator(".markdown details.details-reset video");
  expect(await video.isVisible(), "video visible");
  const box = await video.boundingBox();
  expect(box && box.width > 300 && box.height >= 150, JSON.stringify(box));
  const summary = page.locator(".markdown details.details-reset > summary");
  expect((await summary.evaluate((el) => getComputedStyle(el).display)) === "flex", "file name and icon on one line");
  expect((await summary.boundingBox()).height < 48, "summary is one short row");
});
await check("title: full width, edited in place (Enter saves, Escape cancels)", async () => {
  const h1 = page.locator("[data-page=detail] header h1");
  expect((await h1.evaluate((e) => getComputedStyle(e).textWrap ?? getComputedStyle(e).textWrapStyle)) !== "balance", "not balanced into halves");
  await h1.hover();
  await h1.getByRole("button", { name: "Edit title" }).click();
  const input = page.locator("[data-title-editor] textarea");
  expect((await input.inputValue()) === "Rate limit the public API", await input.inputValue());
  await page.keyboard.press("Escape");
  expect((await page.locator("[data-title-editor]").count()) === 0, "escape cancels");
  await h1.hover();
  await h1.getByRole("button", { name: "Edit title" }).click();
  await input.fill("Rate limit the public API per key");
  await shot("title editing");
  await page.keyboard.press("Enter");
  await toast("Title saved");
  const call = (await calls()).filter((c) => c.type === "update" && c.title !== undefined).at(-1);
  expect(call?.title === "Rate limit the public API per key", JSON.stringify(call));
  expect((await h1.innerText()).includes("per key"), await h1.innerText());
  // Put it back for the checks below.
  await h1.hover();
  await h1.getByRole("button", { name: "Edit title" }).click();
  await input.fill("Rate limit the public API");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !document.querySelector("[data-title-editor]") && document.querySelector("[data-page=detail] header h1")?.textContent?.startsWith("Rate limit the public API") && !document.querySelector("[data-page=detail] header h1")?.textContent?.includes("per key"));
});
await check("description: edit as markdown, ⌘Enter saves to GitHub", async () => {
  const section = page.locator("section", { hasText: "Description" }).first();
  await section.locator("[data-edit-description]").click();
  const input = section.locator("[data-description-editor] textarea");
  expect((await input.inputValue()).startsWith("Adds a token-bucket rate limiter"), await input.inputValue());
  await shot("description editing");
  // Escape leaves without saving.
  await page.keyboard.press("Escape");
  expect((await section.locator("[data-description-editor]").count()) === 0, "escape cancels");
  await section.locator("[data-edit-description]").click();
  await input.fill("Rewritten in pile.\n\nSecond paragraph.");
  await page.keyboard.press("Meta+Enter");
  await toast("Description saved");
  const call = (await calls()).filter((c) => c.type === "update" && c.body !== undefined).at(-1);
  expect(call?.body === "Rewritten in pile.\n\nSecond paragraph.", JSON.stringify(call));
  expect((await section.locator(".markdown").innerText()).includes("Second paragraph."), "shows the new description");
  await fetch(`${server.url}/__undo-description?pr=101`);
  await page.reload();
  await detailReady();
});
await check("description: paste, drop or pick images and videos; gh uploads them on save", async () => {
  const section = page.locator("section", { hasText: "Description" }).first();
  await section.locator("[data-edit-description]").click();
  const input = section.locator("[data-description-editor] textarea");
  await input.press("End");
  await section.locator("[data-attach-input]").setInputFiles([
    { name: "login error.png", mimeType: "image/png", buffer: Buffer.from("89504e470d0a1a0a", "hex") },
    { name: "demo.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(64) },
  ]);
  await section.locator("[data-attachment]").nth(1).waitFor();
  const text = await input.inputValue();
  expect(/!\[login error\]\(\.\/login-error-a\d+\.png\)/.test(text) && /\n\n!\[demo\]\(\.\/demo-a\d+\.mp4\)\n\n/.test(text), text);
  expect((await section.locator("[data-attachment] img").count()) === 1 && (await section.locator("[data-attachment] video").count()) === 1, "thumbnails");
  // Removing one takes its reference out too.
  await section.locator("[data-attachment]").nth(0).hover();
  await section.getByRole("button", { name: "Remove login error" }).click();
  expect(!(await input.inputValue()).includes("login error"), await input.inputValue());
  // Something gh can't attach is refused before anything is sent.
  await section.locator("[data-attach-input]").setInputFiles([{ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(8) }]);
  await toast("can't be attached");
  await shot("description attachments");
  await page.keyboard.press("Meta+Enter");
  await toast("Description saved");
  const call = (await calls()).filter((c) => c.type === "update" && c.attachments).at(-1);
  expect(call?.attachments?.length === 1 && call.body.includes("./demo-a"), JSON.stringify(call));
  expect((await section.locator(".markdown").innerText()).length > 0, "shows the saved description");
  await fetch(`${server.url}/__undo-description?pr=101`);
  await page.reload();
  await detailReady();
});
await check("header: long branch names shrink, the row never wraps", async () => {
  const meta = page.locator("[data-header-meta]");
  const before = (await meta.boundingBox()).height;
  await meta.evaluate((row) => {
    for (const chip of row.querySelectorAll("[data-branch-chip]")) chip.textContent = "11-06-filter-the-attached-to-tab-by-attachment-context-and-more";
  });
  const after = await meta.evaluate((row) => ({ height: row.getBoundingClientRect().height, clipped: [...row.querySelectorAll("[data-branch-chip]")].every((c) => c.scrollWidth > c.clientWidth) }));
  expect(Math.abs(after.height - before) < 1 && after.clipped, JSON.stringify({ before, ...after }));
  await shot("header long branches");
  await page.reload();
  await detailReady();
});
await check("checks bar: rounded parts, all the same height", async () => {
  const parts = await page.locator("[data-checks-bar] i").evaluateAll((els) => els.map((e) => ({ h: e.getBoundingClientRect().height, r: getComputedStyle(e).borderRadius })));
  expect(parts.length >= 2 && parts.every((p) => p.h === parts[0].h && p.r !== "0px"), JSON.stringify(parts));
});
await check("discussion: comments, reviews and grouped commits", async () => {
  const discussion = page.locator("section", { hasText: "Discussion" }).first();
  const textContent = (await discussion.innerText()).replace(/\s+/g, " ");
  for (const part of ["dave commented", "erin requested changes", "frank approved", "grace reviewed", "Show 3 earlier commits"]) expect(textContent.includes(part), `missing "${part}"`);
  await discussion.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} detail - discussion.png`) });
  await page.getByRole("button", { name: "Show 3 earlier commits" }).click();
  expect((await discussion.innerText()).includes("Add the token bucket"), "earlier commits shown");
});
await check("composer: footer appears on focus; posting adds a comment", async () => {
  const input = page.locator("textarea[placeholder='Add to the discussion…']");
  expect(!(await page.getByRole("button", { name: /^Comment/ }).filter({ hasText: "⌘" }).isVisible()), "footer hidden before focus");
  await page.keyboard.press("c");
  await input.waitFor();
  expect(await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), "c focuses the composer");
  await page.keyboard.type("Thanks, the bucket logic reads well.");
  await shot("composer focused");
  await page.keyboard.press("Meta+Enter");
  await toast("Comment posted");
  const last = (await calls()).at(-1);
  expect(last.type === "comment" && last.pr === 101 && last.body === "Thanks, the bucket logic reads well.", JSON.stringify(last));
  expect((await input.inputValue()) === "", "cleared after posting");
});
await check("composer: a discussion comment can carry an image", async () => {
  const input = page.locator("textarea[placeholder='Add to the discussion…']");
  const composer = input.locator("xpath=..");
  await input.focus();
  await page.keyboard.type("Here's what I see:");
  await composer.locator("[data-attach-input]").setInputFiles([{ name: "screenshot.png", mimeType: "image/png", buffer: Buffer.from("89504e470d0a1a0a", "hex") }]);
  await composer.locator("[data-attachment]").waitFor();
  expect(/Here's what I see:\n!\[screenshot\]\(\.\/screenshot-a\d+\.png\)/.test(await input.inputValue()), await input.inputValue());
  const before = (await calls()).filter((c) => c.type === "comment").length;
  await input.focus();
  await page.keyboard.press("Meta+Enter");
  let comments = [];
  for (let i = 0; i < 50 && comments.length <= before; i++) {
    await page.waitForTimeout(100);
    comments = (await calls()).filter((c) => c.type === "comment");
  }
  const last = comments.at(-1);
  expect(last.attachments?.length === 1 && last.body.includes("./screenshot-a"), JSON.stringify(last));
  expect((await composer.locator("[data-attachment]").count()) === 0, "strip cleared after posting");
});
await check("composer: a failed post keeps the text and shows the error", async () => {
  const input = page.locator("textarea[placeholder='Add to the discussion…']");
  await input.fill("this will fail");
  await input.press("Meta+Enter");
  await toast("GitHub rejected the comment");
  expect((await input.inputValue()) === "this will fail", "text kept");
  await shot("comment failed");
});
await check("composer: an unsent draft survives leaving the page", async () => {
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-page=inbox]");
  await page.click('[data-row="pr-101"]');
  await detailReady();
  expect((await page.locator("textarea[placeholder='Add to the discussion…']").inputValue()) === "this will fail", "draft restored");
  await page.locator("textarea[placeholder='Add to the discussion…']").fill("");
});
await check("rail: status, checks with durations, reviewers, labels, assignees", async () => {
  const rail = (await text("[data-page=detail] > aside")).replace(/\s+/g, " ");
  for (const part of ["Checks failing", "1 failed · 1 running · 2 passed", "typecheck", "42s", "1m 35s", "frank", "Approved", "erin", "Changes requested", "grace", "Commented", "platform-team", "Requested", "api", "security", "alice", "bob"]) {
    expect(rail.includes(part), `missing "${part}"`);
  }
  const order = await page.locator("[data-page=detail] > aside a[href*='example.com/ci'], [data-page=detail] > aside a:not([href])").allInnerTexts();
  expect(order[0].includes("typecheck"), `failing check first: ${order.join(" / ")}`);
  await page.locator("[data-page=detail] > aside").scrollIntoViewIfNeeded();
  await page.locator("[data-page=detail] > aside").screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} detail - rail.png`) });
});

// =============================================================================
section = "review";
log("\nReview popover");
await check("opens from the nav button and with r", async () => {
  await page.click("nav button[data-tip='Submit a review']");
  await page.waitForSelector("[role=dialog][aria-label='Submit review']");
  await shot("open");
  await page.keyboard.press("Escape");
  expect((await count("[role=dialog]")) === 0, "Escape closes");
  await page.locator("body").click({ position: { x: 5, y: 400 } });
  await page.keyboard.press("r");
  await page.waitForSelector("[role=dialog][aria-label='Submit review']");
  await page.mouse.click(700, 600);
  await page.waitForTimeout(100);
  expect((await count("[role=dialog]")) === 0, "outside click closes");
});
await check("comment and request changes need a summary", async () => {
  await page.keyboard.press("r");
  await page.getByRole("radio", { name: /Comment/ }).click();
  expect(await page.getByRole("button", { name: /Submit review/ }).isDisabled(), "disabled without text");
  await page.getByRole("radio", { name: /Request changes/ }).click();
  expect(await page.getByRole("button", { name: /Submit review/ }).isDisabled(), "disabled without text");
  await page.getByRole("radio", { name: /Approve/ }).click();
  expect(!(await page.getByRole("button", { name: /Submit review/ }).isDisabled()), "approve allowed without text");
  await shot("approve selected");
});
await check("an error from GitHub shows inside the popover", async () => {
  await page.locator("[role=dialog] textarea").fill("please fail");
  await page.getByRole("button", { name: /Submit review/ }).click();
  await page.getByText("Review cannot be submitted right now").waitFor();
  await shot("error");
});
await check("approving sends the review and confirms", async () => {
  await page.locator("[role=dialog] textarea").fill("Ship it.");
  await page.keyboard.press("Meta+Enter");
  await toast("Approved #101");
  // From here the server is slow (like rebuilding a big repo's inbox), so only the
  // app's own update can move the PR in the next check.
  await setState("delayMs=4000");
  const last = (await calls()).at(-1);
  expect(last.type === "review" && last.event === "APPROVE" && last.body === "Ship it.", JSON.stringify(last));
});
await check("a reviewed PR leaves Needs your review right away", async () => {
  // No waiting for the server to rebuild the inbox: the badge drops as the review lands.
  const badge = await text("nav button:has-text('Inbox')");
  expect(badge.includes("2"), `inbox badge: ${badge}`);
  await setState("delayMs=120");
  await page.click("nav button:has-text('Inbox')");
  await page.waitForSelector("[data-page=inbox]");
  await page.getByRole("tab", { name: /Needs review/ }).click();
  const rows = await page.locator("[data-row]").evaluateAll((r) => r.map((x) => x.dataset.row));
  expect(!rows.includes("pr-101") && rows.length === 2, rows.join());
  await page.getByRole("tab", { name: /All/ }).click();
  await page.goto(`${server.url}/#/pr/101`);
  await detailReady();
});
await check("on your own PR only Comment is possible", async () => {
  await page.goto(`${server.url}/#/pr/110`);
  await detailReady();
  expect((await text("nav button[data-tip='Submit a review']")).includes("Comment"), "button says Comment");
  await page.keyboard.press("r");
  expect(await page.getByRole("radio", { name: /Approve/ }).isDisabled(), "approve disabled");
  expect(await page.getByRole("radio", { name: /Comment/ }).getAttribute("aria-checked") === "true", "comment preselected");
  await shot("own PR");
  await page.keyboard.press("Escape");
});

// =============================================================================
section = "files";
log("\nFiles and diffs");
await page.goto(`${server.url}/#/pr/101`);
await detailReady();
const filesSection = page.locator("section[aria-label='Changed files']");
await filesSection.scrollIntoViewIfNeeded();
await page.waitForTimeout(500);
await check("tree lists files folders-first, like the diff order", async () => {
  const tree = await page.locator("aside[aria-label='File tree'] button[title]").evaluateAll((b) => b.map((x) => x.title));
  const diffs = await page.locator(".file[data-path]").evaluateAll((f) => f.map((x) => x.dataset.path));
  expect(JSON.stringify(tree) === JSON.stringify(diffs), `tree ${tree.join(", ")} vs diffs ${diffs.join(", ")}`);
  expect(diffs[0] === "assets/diagram.png" && diffs.at(-1) === "README.md", diffs.join(", "));
  await shot("files top");
});
await check("tree shows comment threads per file as resolved/total", async () => {
  const badges = await page.locator("aside[aria-label='File tree'] [data-threads]").evaluateAll((els) => els.map((e) => [e.closest("button")?.title, e.dataset.threads]));
  // limit.ts: three threads, one resolved; README.md: one, open.
  expect(JSON.stringify(badges) === JSON.stringify([["src/api/limit.ts", "1/3"], ["README.md", "0/1"]]), JSON.stringify(badges));
  const bar = (await page.locator("[data-conversations]").innerText()).replace(/\s+/g, " ");
  expect(bar.includes("3 open comments"), bar);
});
await check("comments: n steps through the open threads across files, opening what it needs", async () => {
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  const landed = async () => {
    const el = page.locator(".thread-flash").last();
    await el.waitFor({ timeout: 5000 });
    await page.waitForTimeout(700);
    const at = await el.evaluate((e) => ({ path: e.closest(".file")?.getAttribute("data-path"), key: e.getAttribute("data-thread"), top: e.getBoundingClientRect().top }));
    await el.evaluate((e) => e.classList.remove("thread-flash"));
    return at;
  };
  const seen = [];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("n");
    seen.push(await landed());
  }
  expect(JSON.stringify(seen.map((s) => `${s.path} ${s.key}`)) === JSON.stringify(["src/api/limit.ts RIGHT:23", "src/api/limit.ts RIGHT:400", "README.md RIGHT:3"]), JSON.stringify(seen));
  expect(seen.every((s) => s.top > 0 && s.top < 1000), "each one scrolled into view");
  await shot("jumped to a comment");
  await page.keyboard.press("Shift+N");
  const back = await landed();
  expect(back.key === "RIGHT:400", JSON.stringify(back));
});
await check("comments: resolved threads fold to one line; outdated ones sit above the diff", async () => {
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  const folded = file.locator('[data-thread="LEFT:22"] [data-folded]');
  expect((await folded.innerText()).includes("Resolved"), await folded.innerText());
  await folded.click();
  expect((await file.locator('[data-thread="LEFT:22"]').innerText()).includes("Nit: keep the old name"), "opens");
  const outdated = file.locator("[data-outdated]");
  const text = (await outdated.innerText()).replace(/\s+/g, " ");
  expect(text.includes("line 400 · outdated") && text.includes("Should this log"), text);
  expect((await outdated.getByRole("button", { name: "Reply…" }).count()) === 0, "no replies to outdated lines");
});
await check("comments: the tree badge jumps to that file's open thread", async () => {
  await page.locator("aside[aria-label='File tree'] [data-threads='0/1']").click();
  const el = page.locator('.file[data-path="README.md"] [data-thread="RIGHT:3"].thread-flash');
  await el.waitFor({ timeout: 5000 });
});
await check("bar: count, size, viewed progress, layout toggles", async () => {
  const bar = (await filesSection.locator("> div").first().innerText()).replace(/\s+/g, " ");
  expect(bar.includes("7 files") && bar.includes("0/7 viewed") && bar.includes("Split") && bar.includes("Unified"), bar);
});
await check("special files: binary, renamed, too large (and loading it anyway)", async () => {
  await page.locator('.file[data-path="assets/diagram.png"]').getByText("Binary file not shown").waitFor();
  await page.locator('.file[data-path="docs/rate-limits.md"]').getByText("File renamed without changes").waitFor();
  const large = page.locator('.file[data-path="src/generated/schema.ts"]');
  await large.scrollIntoViewIfNeeded();
  await large.getByText(/Large diff \(1,500 changed lines\)/).waitFor();
  await large.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} files - large.png`) });
  await large.getByRole("button", { name: "Load diff" }).click();
  await large.locator("tr.add").nth(1000).waitFor();
});
await check("modified file: hunks, word-level changes, syntax colors", async () => {
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  await file.scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  expect((await file.locator("tr.hunk").count()) >= 2, "hunk rows");
  expect((await file.locator("mark.w-add").count()) > 0 || (await file.locator("td.add").count()) > 0, "changes highlighted");
  expect((await file.locator(".code span[style*='--shiki-dark']").count()) > 0, "syntax colors");
  // Red is reserved for deletions; syntax colors never use it.
  const reds = await file.locator(".code span[style*='--shiki-dark']").evaluateAll((spans) =>
    spans.map((s) => s.style.getPropertyValue("--shiki-dark")).filter((c) => /^#e06c75/i.test(c)),
  );
  expect(reds.length === 0, `red syntax tokens: ${reds.length}`);
  await file.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} files - limit split.png`) });
});
await check("existing inline threads show under their lines", async () => {
  const threads = page.locator('.file[data-path="src/api/limit.ts"] tr.thread');
  expect((await threads.count()) === 2, `threads: ${await threads.count()}`);
  const first = (await threads.first().innerText()).replace(/\s+/g, " ");
  expect(first.includes("Nit: keep the old name") || first.includes("refills on every request"), first);
});
await check("added and removed files offer no context to expand", async () => {
  for (const path of ["src/api/headers.ts", "src/legacy/throttle.js"]) {
    const file = page.locator(`.file[data-path="${path}"]`);
    await file.scrollIntoViewIfNeeded();
    expect((await file.getByRole("button", { name: /^Show/ }).count()) === 0, `${path} has expand buttons`);
  }
});
await check("a failed expand says why instead of doing nothing", async () => {
  // (The page is loaded with the file unavailable: once read for highlighting, an
  // expand reuses it and can't fail.)
  await setState("fileDown=true");
  try {
    await page.reload();
    await detailReady();
    const file = page.locator('.file[data-path="src/api/limit.ts"]');
    await file.scrollIntoViewIfNeeded();
    await file.getByRole("button", { name: /Show 19 more lines/ }).click();
    await toast("Couldn't load more of src/api/limit.ts");
  } finally {
    await setState("fileDown=false");
    await page.reload();
    await detailReady();
  }
});
await check("expanding context reveals hidden lines", async () => {
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  // (Rendered once near the viewport: wait for it before counting.)
  await file.scrollIntoViewIfNeeded();
  await file.getByRole("button", { name: /Show 19 more lines/ }).waitFor();
  const before = await file.locator("tr:not(.hunk):not(.thread)").count();
  await file.getByRole("button", { name: /Show 19 more lines/ }).click();
  await file.getByText("rule3 = limit", { exact: false }).first().waitFor();
  const after = await file.locator("tr:not(.hunk):not(.thread)").count();
  expect(after - before === 19, `added ${after - before} rows`);
  const tail = file.getByRole("button", { name: /Show (20 lines|all|\d+ more line)/ }).last();
  await tail.click();
  await file.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} files - expanded.png`) });
});
await check("+ on a line opens a centred composer; comment becomes pending", async () => {
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  const row = file.locator("tr", { hasText: "rule25 = limit" }).first();
  await row.locator("td.code").last().hover();
  expect((await row.locator("button.add-comment:visible").count()) === 1, "only the hovered half offers +");
  const button = row.locator("button.add-comment:visible");
  const b = await button.boundingBox();
  const icon = await button.locator("svg").boundingBox();
  expect(Math.abs(icon.x + icon.width / 2 - (b.x + b.width / 2)) < 0.6 && Math.abs(icon.y + icon.height / 2 - (b.y + b.height / 2)) < 0.6, "plus centred");
  await page.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} files - plus.png`), clip: { x: b.x - 20, y: b.y - 20, width: 520, height: 60 } });
  await button.click();
  await page.keyboard.type("Could this read the limit from config?");
  const thread = file.locator("tr.thread", { has: page.locator("textarea") });
  await thread.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} files - inline composer.png`) });
  await page.waitForTimeout(500);
  const submit = await thread.getByRole("button", { name: /Add to review/ }).boundingBox();
  const viewport = page.viewportSize();
  expect(submit && submit.y + submit.height <= viewport.height && submit.y >= 0, `composer buttons in view (y=${submit?.y})`);
  await page.keyboard.press("Meta+Enter");
  await file.getByText("Pending").waitFor();
  await toast("Comment added to your review");
  expect((await text("nav button[data-tip='Submit a review']")).includes("1"), "pending count on the review button");
});
await check("pending comments can be removed, and are sent with the review", async () => {
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  await file.getByRole("button", { name: "Remove" }).click();
  expect((await file.getByText("Pending").count()) === 0, "removed");
  const row = file.locator("tr", { hasText: "rule26 = limit" }).first();
  await row.hover();
  await row.locator("button.add-comment").last().click();
  await page.keyboard.type("Second thought: fine as is.");
  await page.keyboard.press("Meta+Enter");
  await file.getByText("Pending").waitFor();
  await page.click("nav button[data-tip='Submit a review']");
  await page.getByRole("radio", { name: /Comment/ }).click();
  await page.locator("[role=dialog] textarea").fill("Two small notes.");
  await page.getByText("Includes 1 inline comment").waitFor();
  await page.keyboard.press("Meta+Enter");
  await toast("Reviewed #101");
  const last = (await calls()).at(-1);
  expect(last.comments?.length === 1 && last.comments[0].path === "src/api/limit.ts" && last.comments[0].side === "RIGHT", JSON.stringify(last));
});
await check("old code takes comments too: unchanged and removed lines, in split view", async () => {
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  for (const [text, body] of [
    ["rule25 = limit", "The old name read better."],
    ["removed = true", "Why drop this?"],
  ]) {
    const row = file.locator("tr", { hasText: text }).first();
    await row.locator("td.code").first().hover();
    const plus = row.locator("button.add-comment:visible");
    expect((await plus.count()) === 1, `one + on the old side of "${text}"`);
    await plus.click();
    await page.keyboard.type(body);
    await page.keyboard.press("Meta+Enter");
    await file.locator("tr.split-thread", { hasText: body }).waitFor();
  }
  // Revealed context is outside the diff: GitHub would reject comments there.
  const revealed = file.locator("tr", { hasText: "rule3 = limit" }).first();
  await revealed.locator("td.code").last().hover();
  expect((await revealed.locator("button.add-comment:visible").count()) === 0, "no + on expanded lines");
  await page.click("nav button[data-tip='Submit a review']");
  await page.getByRole("radio", { name: /Comment/ }).click();
  await page.getByText("Includes 2 inline comments").waitFor();
  await page.keyboard.press("Meta+Enter");
  await toast("Reviewed #101");
  const last = (await calls()).at(-1);
  expect(last.comments?.length === 2 && last.comments.every((c) => c.side === "LEFT"), JSON.stringify(last.comments));
});
await check("j / k move between files; v marks viewed and advances", async () => {
  await page.locator("body").click({ position: { x: 5, y: 500 } });
  const first = await page.locator(".file.border-line-3").getAttribute("data-path");
  await page.keyboard.press("v");
  await page.waitForTimeout(500);
  const bar = await filesSection.locator("> div").first().innerText();
  expect(bar.includes("1/7 viewed"), bar);
  const viewedFile = page.locator(`.file[data-path="${first}"]`);
  expect((await viewedFile.locator("table").count()) === 0, "viewed file collapses");
  await page.keyboard.press("j");
  await page.keyboard.press("k");
  await shot("after v");
});
await check("Viewed button toggles, tree shows a check", async () => {
  const file = page.locator('.file[data-path="README.md"]');
  await file.scrollIntoViewIfNeeded();
  await file.getByRole("button", { name: "Viewed" }).click();
  expect((await page.locator("aside[aria-label='File tree'] button[title='README.md'] svg.lucide-check").count()) === 1, "tree check");
  await file.getByRole("button", { name: "Viewed" }).click();
  expect((await page.locator("aside[aria-label='File tree'] button[title='README.md'] svg.lucide-check").count()) === 0, "unchecked");
});
await check("s switches split ↔ unified, w wraps, t hides the tree", async () => {
  await page.keyboard.press("s");
  await page.waitForFunction(() => document.querySelectorAll(".diff-table.split").length === 0, null, { timeout: 2000 }).catch(() => {});
  expect((await count(".diff-table.split")) === 0, "unified");
  await page.locator('.file[data-path="src/api/limit.ts"]').scrollIntoViewIfNeeded();
  await shot("unified");
  await page.keyboard.press("s");
  await page.waitForSelector(".diff-table.split", { timeout: 2000 }).catch(() => {});
  expect((await count(".diff-table.split")) > 0, "split again");
  await page.keyboard.press("w");
  await page.keyboard.press("w");
  await page.keyboard.press("t");
  await page.waitForTimeout(300);
  expect(!(await page.locator("aside[aria-label='File tree']").isVisible()) || (await page.locator("aside[aria-label='File tree']").boundingBox()).width < 2, "tree hidden");
  await page.keyboard.press("t");
});
await check("tree: filter, Enter to jump, Escape to clear, folders collapse", async () => {
  const filter = page.locator("#file-filter");
  await filter.fill("hdrs");
  expect((await page.locator("aside[aria-label='File tree'] button[title]").count()) === 1, "fuzzy match");
  await filter.press("Enter");
  await filter.fill("nothing-matches");
  await page.getByText("No files match").waitFor();
  await filter.press("Escape");
  await page.locator("aside[aria-label='File tree'] button", { hasText: "src" }).first().click();
  expect((await page.locator("aside[aria-label='File tree'] button[title^='src/']").count()) === 0, "folder collapsed");
  await page.locator("aside[aria-label='File tree'] button", { hasText: "src" }).first().click();
});
await check("file header: copy path, collapse", async () => {
  const file = page.locator('.file[data-path="src/api/headers.ts"]');
  await file.scrollIntoViewIfNeeded();
  await file.locator("button[data-tip='Copy path']").click();
  await toast("Copied");
  // An earlier check may have marked it viewed (which folds it): start from open.
  if (await file.getByRole("button", { name: "Expand file" }).count()) await file.getByRole("button", { name: "Expand file" }).click();
  await file.getByRole("button", { name: "Collapse file" }).click();
  expect((await file.locator("table").count()) === 0, "collapsed");
  await file.getByRole("button", { name: "Expand file" }).click();
});

// =============================================================================
section = "palette";
log("\nCommand palette and shortcuts");
await check("/ opens search on the PR page too, without typing the slash", async () => {
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("/");
  const input = page.locator(".palette input");
  await input.waitFor();
  expect((await input.inputValue()) === "", `typed: "${await input.inputValue()}"`);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".palette", { state: "detached" });
});
await check("⌘K opens; files of this PR are listed first", async () => {
  await page.keyboard.press("Meta+k");
  await page.waitForSelector(".palette");
  await shot("open");
  await page.keyboard.type("headers");
  expect((await page.locator("[cmdk-item]").first().innerText()).includes("src/api/headers.ts"), "file match first");
  await page.keyboard.press("Enter");
  expect((await count(".palette")) === 0, "closes on select");
});
await check("jumps to another PR by title", async () => {
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("settings page");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => location.hash.includes("/pr/112"));
});
await check("shows an empty state", async () => {
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("qqqqqqq");
  await page.getByText("No pull requests, branches, files or actions match").waitFor();
  await shot("no results");
  await page.keyboard.press("Escape");
});
await check("actions: inbox, shortcuts, theme", async () => {
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("light theme");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light", null, { timeout: 2000 }).catch(() => {});
  expect((await page.evaluate(() => document.documentElement.dataset.theme)) === "light", "light");
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("system theme");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("keyboard shortcuts");
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
  await shot("shortcuts");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("go to inbox");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-page=inbox]");
});
await check("? toggles the shortcuts sheet", async () => {
  await page.keyboard.press("?");
  await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
  await page.keyboard.press("Escape");
  expect((await count("[role=dialog]")) === 0, "closed");
});
await check("tooltips appear on hover with their shortcut", async () => {
  await page.hover("nav button[data-tip=Refresh]");
  await page.waitForTimeout(500);
  const tip = await page.locator(".shadow-pop.pointer-events-none").first().innerText();
  expect(tip.includes("Refresh") && tip.includes("R"), tip);
});

// =============================================================================
section = "states";
log("\nOther PR and branch states");
await check("draft PR", async () => {
  await page.click('[data-row="pr-112"]');
  await detailReady();
  expect((await text("[data-page=detail] header")).includes("Draft"), "Draft badge");
  await shot("draft");
});
await check("approved PR with unpushed local commits and a huge diff", async () => {
  await page.goto(`${server.url}/#/pr/113`);
  await detailReady();
  expect((await text("[data-page=detail]")).includes("2 local commits not pushed"), "banner");
  expect((await text("[data-page=detail] header")).includes("Approved"), "badge");
  await shot("approved unpushed");
});
await check("a hunk that starts inside a docstring highlights the code after it as code", async () => {
  await page.goto(`${server.url}/#/pr/113`);
  await detailReady();
  const report = page.locator("[data-path='scripts/report.py']");
  await report.scrollIntoViewIfNeeded();
  // `def` gets its own (keyword) color, not the docstring's: read with the whole file.
  await page.waitForFunction(() => [...document.querySelectorAll("[data-path='scripts/report.py'] span")].some((s) => s.textContent === "def"), null, { timeout: 5000 });
  const colors = await report.evaluate((el) => {
    const spans = [...el.querySelectorAll("span")];
    const color = (text) => spans.find((s) => s.textContent?.trim() === text)?.style.getPropertyValue("--shiki-dark");
    // (Split view: the context line is on both sides, the base file's and the head's.)
    const defs = spans.filter((s) => s.textContent?.trim() === "def").map((s) => s.style.getPropertyValue("--shiki-dark"));
    return { def: color("def"), quotes: color('"""'), defs };
  });
  expect(colors.def && colors.def !== colors.quotes, `def colored as code (${colors.def} vs ${colors.quotes})`);
  expect(colors.defs.length >= 2 && colors.defs.every((c) => c === colors.def), `both sides colored as code (${colors.defs.join(", ")})`);
  await shot("docstring hunk");
});
await check("after a push that keeps a file's patch but changes the file, its old colors aren't shown", async () => {
  try {
    await open("#/pr/113");
    await detailReady();
    const report = page.locator("[data-path='scripts/report.py']");
    await report.scrollIntoViewIfNeeded();
    // The new side's `def average(rows):`: its first token's color.
    const sample = () => {
      const row = [...document.querySelectorAll("[data-path='scripts/report.py'] td.code")].filter((td) => td.textContent === "def average(rows):").pop();
      return row ? row.querySelector("span")?.style.getPropertyValue("--shiki-dark") || "plain" : "none";
    };
    await page.waitForFunction(`!["plain", "none"].includes((${sample})())`, null, { timeout: 5000 });
    const keyword = await page.evaluate(`(${sample})()`);
    // Context above the hunk revealed: highlighting then reads that file.
    await report.getByRole("button", { name: /Show \d+ more lines?/ }).first().click();
    await page.waitForFunction(() => [...document.querySelectorAll("[data-path='scripts/report.py'] td.code")].some((td) => td.textContent === "def total(rows):"), null, { timeout: 5000 });
    // Each color with when it showed, and when the new read of the PR came.
    await page.evaluate(`window.__colors = []; window.__detailAt = null;
      const f = window.fetch; window.__fetch = f;
      window.fetch = async (...a) => { const r = await f(...a); if (String(a[0]).includes("/api/pr/113")) r.clone().json().then((d) => d.headSha === "head113b" && (window.__detailAt ??= performance.now())); return r; };
      (function tick() { const c = (${sample})(); if (window.__colors.at(-1)?.[0] !== c) window.__colors.push([c, performance.now()]); window.__raf = requestAnimationFrame(tick); })()`);
    // Rebased: the same patch on another file (the first line opens a string the
    // docstring's quotes close, so the hunk's quotes open one); the new files read slowly.
    await setState("rebase113=true&fileDelayMs=3000");
    await page.keyboard.press("Shift+R");
    await page.waitForFunction(`window.__detailAt !== null && (${sample})() !== ${JSON.stringify(keyword)}`, null, { timeout: 8000 });
    const { colors, detailAt } = await page.evaluate("cancelAnimationFrame(window.__raf), window.fetch = window.__fetch, { colors: window.__colors, detailAt: window.__detailAt }");
    const changed = colors.find(([c, t]) => c !== keyword && t >= detailAt - 50);
    // (Before: the old head's context colored it until the wait for the new files gave up.)
    expect(changed && changed[1] - detailAt < 300, `old colors shown ${changed ? Math.round(changed[1] - detailAt) : "?"}ms after the push: ${colors.map(([c]) => c).join(" → ")}`);
  } finally {
    // (A check that failed midway leaves its wrappers: put the page back.)
    await page.evaluate("window.__raf && cancelAnimationFrame(window.__raf), window.__fetch && (window.fetch = window.__fetch)").catch(() => {});
    await setState("rebase113=false&fileDelayMs=0");
  }
});
await check("after a push to another file, a file's colors stay as they were (not hunk by hunk meanwhile)", async () => {
  try {
    await open("#/pr/113");
    await detailReady();
    const report = page.locator("[data-path='scripts/report.py']");
    await report.scrollIntoViewIfNeeded();
    const sample = () => {
      const row = [...document.querySelectorAll("[data-path='scripts/report.py'] td.code")].filter((td) => td.textContent === "def average(rows):").pop();
      return row ? row.querySelector("span")?.style.getPropertyValue("--shiki-dark") || "plain" : "none";
    };
    await page.waitForFunction(`!["plain", "none"].includes((${sample})())`, null, { timeout: 5000 });
    const keyword = await page.evaluate(`(${sample})()`);
    await page.evaluate(`window.__colors = []; window.__detailAt = null;
      const f = window.fetch; window.__fetch = f;
      window.fetch = async (...a) => { const r = await f(...a); if (String(a[0]).includes("/api/pr/113")) r.clone().json().then((d) => d.headSha === "head113c" && (window.__detailAt ??= performance.now())); return r; };
      (function tick() { const c = (${sample})(); if (window.__colors.at(-1) !== c) window.__colors.push(c); window.__raf = requestAnimationFrame(tick); })()`);
    // The new head's files are read slowly: the old colors are right meanwhile (the file is
    // the same), and the hunk on its own (inside a docstring) would color it as a string.
    await setState("push113=true&fileDelayMs=1500");
    await page.keyboard.press("Shift+R");
    await page.waitForFunction("window.__detailAt !== null", null, { timeout: 8000 });
    await page.waitForTimeout(2500);
    const colors = await page.evaluate("cancelAnimationFrame(window.__raf), window.fetch = window.__fetch, window.__colors");
    expect(colors.length === 1 && colors[0] === keyword, `colors after the push: ${colors.join(" → ")}`);
  } finally {
    // (A check that failed midway leaves its wrappers: put the page back.)
    await page.evaluate("window.__raf && cancelAnimationFrame(window.__raf), window.__fetch && (window.fetch = window.__fetch)").catch(() => {});
    await setState("push113=false&fileDelayMs=0");
  }
});
await check("a page read mid-push doesn't color a file from a head file that isn't the diff's", async () => {
  try {
    await setState("midPush113=true");
    await open("#/pr/113");
    await detailReady();
    const report = page.locator("[data-path='scripts/report.py']");
    await report.scrollIntoViewIfNeeded();
    const sample = () => {
      const row = [...document.querySelectorAll("[data-path='scripts/report.py'] td.code")].filter((td) => td.textContent === "def average(rows):").pop();
      return row ? row.querySelector("span")?.style.getPropertyValue("--shiki-dark") || "plain" : "none";
    };
    await page.waitForFunction(`!["plain", "none"].includes((${sample})())`, null, { timeout: 5000 });
    await page.waitForTimeout(1000);
    // The file read isn't file.sha's blob: hunk by hunk (the hunk's quotes open a string),
    // not the old head's file (where they close one, so `def` is a keyword).
    const quotes = await report.evaluate((el) => [...el.querySelectorAll("span")].find((s) => s.textContent?.trim() === '"""')?.style.getPropertyValue("--shiki-dark"));
    const color = await page.evaluate(`(${sample})()`);
    expect(color === quotes, `def average colored ${color} (the string's ${quotes})`);
    // Nor reveal context from it.
    await report.getByRole("button", { name: /Show \d+ more lines?/ }).first().click();
    await toast(/changed since this page was read/);
    expect(!(await report.evaluate((el) => [...el.querySelectorAll("td.code")].some((td) => td.textContent === "def total(rows):"))), "no context from the other file");
  } finally {
    await setState("midPush113=false");
  }
});
await check("a page read mid-push whose head file can't be read doesn't color removed lines from an unchecked base", async () => {
  try {
    await setState("midPush113=true&headUnread113=true");
    await open("#/pr/113");
    await detailReady();
    const report = page.locator("[data-path='scripts/report.py']");
    await report.scrollIntoViewIfNeeded();
    await page.waitForTimeout(1500);
    // The removed line, hunk by hunk (after the hunk's quotes, which open a string on their
    // own), not from the base file read at a merge base that may not be the diff's.
    const { removed, quotes } = await report.evaluate((el) => {
      const td = [...el.querySelectorAll("td.code")].find((td) => td.textContent === "    return sum(r.amount for r in rows)");
      return { removed: [...(td?.querySelectorAll("span") ?? [])].find((s) => s.textContent.trim())?.style.getPropertyValue("--shiki-dark"), quotes: [...el.querySelectorAll("span")].find((s) => s.textContent?.trim() === '"""')?.style.getPropertyValue("--shiki-dark") };
    });
    expect(removed && removed === quotes, `removed line colored ${removed} (the string's ${quotes})`);
  } finally {
    await setState("midPush113=false&headUnread113=false");
  }
});
await check("PR with nothing filled in", async () => {
  await page.goto(`${server.url}/#/pr/110`);
  await detailReady();
  const content = await text("[data-page=detail]");
  for (const part of ["No description provided.", "No activity yet.", "No checks reported.", "Ready to merge", "No checks are configured.", "frank", "None"]) expect(content.includes(part), `missing "${part}"`);
  await shot("empty PR");
});
await check("local branch: banner, local stack, commits, no review button", async () => {
  await page.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await detailReady();
  const content = (await text("[data-page=detail]")).replace(/\s+/g, " ");
  expect(content.includes("Local branch") && content.includes("Discussion") && content.includes("Better parser errors"), content.slice(0, 300));
  expect((await count("nav button[data-tip='Submit a review']")) === 0, "no review button");
  await shot("local branch");
});
await check("local branch without changes", async () => {
  await page.goto(`${server.url}/#/branch/wip`);
  await detailReady();
  await page.getByText("No changes in this branch.").waitFor();
});
// A 1x1 PNG: the preview must really load what the draft keeps.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
await check("draft: a local branch gets a description editor; a PR doesn't", async () => {
  await setState("reset=1");
  await page.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await detailReady();
  await page.waitForSelector("[data-draft-editor]");
  expect((await text("[data-page=detail]")).includes("Description"), "Description section");
  expect((await page.locator("[data-draft-title]").getAttribute("placeholder")) === "Better parser errors", "title placeholder is the branch's title");
  await shot("draft empty");
  await page.goto(`${server.url}/#/pr/101`);
  await detailReady();
  expect((await count("[data-draft-editor]")) === 0, "a PR has no draft editor");
});
await check("draft: typing autosaves, preview renders the markdown", async () => {
  await page.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await page.waitForSelector("[data-draft-editor]");
  await page.fill("[data-draft-title]", "Explain parse failures");
  await page.fill("[data-draft-body]", "Parser errors now say **why** it failed.\n\n- one\n- two");
  await page.waitForSelector("[data-draft-state=unsaved], [data-draft-state=saving], [data-draft-state=saved]");
  await page.waitForSelector("[data-draft-state=saved]");
  const saved = (await calls()).filter((c) => c.type === "draft").at(-1);
  expect(saved?.title === "Explain parse failures" && saved.body.includes("**why**") && saved.branch === "spike/parser-errors", JSON.stringify(saved));
  await page.click("[data-draft-preview-toggle]");
  await page.waitForSelector("[data-draft-preview]");
  expect((await text("[data-draft-preview] h3")) === "Explain parse failures", "title in preview");
  expect((await text("[data-draft-preview] strong")) === "why", "bold rendered");
  expect((await count("[data-draft-preview] li")) === 2, "list rendered");
  expect((await count("[data-draft-body]")) === 0, "editor hidden while previewing");
  await shot("draft preview");
  await page.click("[data-draft-preview-toggle]");
  await page.waitForSelector("[data-draft-body]");
});
await check("draft: attach a file (button, then paste), see it in the preview, and refuse what gh can't attach", async () => {
  const editor = page.locator("[data-draft-editor]");
  await editor.locator("[data-attach-input]").setInputFiles([{ name: "error shot.png", mimeType: "image/png", buffer: PIXEL }]);
  await editor.locator("[data-attachment]").waitFor();
  const body = await page.locator("[data-draft-body]").inputValue();
  expect(/!\[error shot\]\(\.\/error-shot-1\.png\)/.test(body), body);
  // Pasting a file attaches it too.
  await page.locator("[data-draft-body]").focus();
  await page.evaluate((b64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "pasted.png", { type: "image/png" }));
    document.querySelector("[data-draft-body]").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PIXEL.toString("base64"));
  await page.waitForFunction(() => document.querySelectorAll("[data-draft-editor] [data-attachment]").length === 2);
  expect((await page.locator("[data-draft-body]").inputValue()).includes("(./pasted-2.png)"), "pasted file referenced");
  // Two files pasted at once go in in order, and typing carries on after both.
  await page.locator("[data-draft-body]").focus();
  await page.keyboard.press("Meta+ArrowDown");
  await page.evaluate((b64) => {
    const data = new DataTransfer();
    for (const name of ["one.png", "two.png"]) data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: "image/png" }));
    document.querySelector("[data-draft-body]").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PIXEL.toString("base64"));
  await page.waitForFunction(() => document.querySelectorAll("[data-draft-editor] [data-attachment]").length === 4);
  await page.keyboard.type("after both");
  const both = await page.locator("[data-draft-body]").inputValue();
  expect(/one-3\.png\)\n?[\s\S]*two-4\.png\)\n?after both$/.test(both), JSON.stringify(both.slice(-80)));
  // (Back to two files for the checks after this one.)
  for (const name of ["one-3.png", "two-4.png"]) {
    const chip = page.locator(`[data-attachment='${name}']`);
    await chip.hover();
    await chip.getByRole("button", { name: /Remove/ }).click();
  }
  await page.waitForFunction(() => document.querySelectorAll("[data-draft-editor] [data-attachment]").length === 2);
  await page.locator("[data-draft-body]").fill((await page.locator("[data-draft-body]").inputValue()).replace(/after both$/, ""));
  await editor.locator("[data-attach-input]").setInputFiles([{ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(8) }]);
  await toast("can't be attached");
  await page.waitForSelector("[data-draft-state=saved]");
  await page.click("[data-draft-preview-toggle]");
  await page.waitForSelector("[data-draft-preview] img");
  await page.waitForFunction(() => [...document.querySelectorAll("[data-draft-preview] img")].length === 2 && [...document.querySelectorAll("[data-draft-preview] img")].every((i) => i.complete && i.naturalWidth > 0));
  await shot("draft attachments in preview");
  await page.click("[data-draft-preview-toggle]");
});
await check("draft: survives a reload, with its files; removing a file takes its reference out", async () => {
  await page.waitForSelector("[data-draft-state=saved]");
  await page.reload();
  await detailReady();
  await page.waitForSelector("[data-draft-editor]");
  expect((await page.locator("[data-draft-title]").inputValue()) === "Explain parse failures", "title persisted");
  const body = await page.locator("[data-draft-body]").inputValue();
  expect(body.includes("**why**") && body.includes("(./error-shot-1.png)"), body);
  expect((await count("[data-draft-editor] [data-attachment]")) === 2, "files persisted");
  await shot("draft after reload");
  const chip = page.locator("[data-attachment='error-shot-1.png']");
  await chip.hover();
  await chip.getByRole("button", { name: /Remove/ }).click();
  await page.waitForFunction(() => document.querySelectorAll("[data-draft-editor] [data-attachment]").length === 1);
  expect(!(await page.locator("[data-draft-body]").inputValue()).includes("error-shot-1"), "reference removed");
  await page.waitForSelector("[data-draft-state=saved]");
  const last = (await calls()).filter((c) => c.type === "draft").at(-1);
  expect(!last.body.includes("error-shot-1") && last.body.includes("pasted-2"), last.body);
});
await check("draft: two tabs on one draft: a tab coming back shows the other's text, and neither overwrites the other unseen", async () => {
  await page.waitForSelector("[data-draft-state=saved]");
  const other = await page.context().newPage();
  await other.goto(`${server.url}/#token=${TOKEN}`);
  await other.goto(page.url());
  await other.waitForSelector("[data-draft-editor]");
  // The second tab edits and saves.
  await other.fill("[data-draft-title]", "Explain parse failures (from tab 2)");
  await other.waitForSelector("[data-draft-state=saved]");
  // The first comes back to the front, with no edits of its own: it shows tab 2's version.
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("[data-draft-title]").value.endsWith("(from tab 2)"));
  // Both edit without seeing each other: the second save is refused, and its text stays on screen.
  await other.fill("[data-draft-title]", "Title from tab 2, again");
  await other.waitForSelector("[data-draft-state=saved]");
  await page.fill("[data-draft-title]", "Title from tab 1");
  await page.waitForSelector("[data-draft-conflict]");
  expect((await page.locator("[data-draft-state]").getAttribute("data-draft-state")) === "conflict", "conflict state");
  expect((await page.locator("[data-draft-title]").inputValue()) === "Title from tab 1", "typed text kept");
  const saves = (await calls()).filter((c) => c.type === "draft" || c.type === "draft-conflict");
  expect(saves.at(-1).type === "draft-conflict" && saves.at(-2).title === "Title from tab 2, again", "tab 2's save not overwritten");
  await shot("draft conflict");
  // Closing now would lose this tab's text: the browser asks first. Once saved, it doesn't.
  const asks = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  expect(await asks(), "asks before closing with a refused save");
  // Opening another branch and coming back: this tab's text is still there, still asking.
  await page.goto(`${server.url}/#/branch/spike%2Fparser`);
  await page.waitForSelector("[data-draft-editor]");
  // (Meanwhile the other tab saves again: that doesn't drop what this one kept.)
  await other.fill("[data-draft-title]", "Title from tab 2, third");
  await other.waitForSelector("[data-draft-state=saved]");
  await page.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await page.waitForSelector("[data-draft-conflict]");
  expect((await page.locator("[data-draft-title]").inputValue()) === "Title from tab 1", "kept across branches");
  // Typed on before deciding (the kept text and this tab's now differ).
  await page.locator("[data-draft-title]").press("Meta+ArrowRight");
  await page.keyboard.type(", more");
  // Keeping this tab's version saves it over the other, on purpose.
  await page.click("[data-draft-keep-mine]");
  await page.waitForSelector("[data-draft-state=saved]");
  { const t = (await calls()).filter((c) => c.type === "draft").at(-1).title; expect(t === "Title from tab 1, more", `kept mine: ${t} / ${await page.locator("[data-draft-title]").inputValue()}`); }
  expect(!(await asks()), "doesn't ask once saved");
  // Settled: what was kept for this tab is gone, so a reload brings no conflict back.
  await page.reload();
  await page.waitForSelector("[data-draft-editor] [data-draft-title]");
  await page.waitForTimeout(300);
  expect((await count("[data-draft-conflict]")) === 0, "no stale conflict after settling");
  // The other tab, coming back, loads it.
  await other.bringToFront();
  await other.evaluate(() => window.dispatchEvent(new Event("focus")));
  await other.waitForFunction(() => document.querySelector("[data-draft-title]").value === "Title from tab 1, more");
  await other.close();
  await page.bringToFront();
  // Text kept on the way out whose keepalive save landed after all isn't offered again.
  await page.evaluate(async (token) => {
    const branch = "spike/parser-errors";
    const now = await (await fetch(`/api/draft?branch=${encodeURIComponent(branch)}`, { headers: { "x-pile-token": token } })).json();
    await fetch(`/api/draft?branch=${encodeURIComponent(branch)}`, { method: "PUT", headers: { "x-pile-token": token, "content-type": "application/json" }, body: JSON.stringify({ title: "Landed on the way out", body: now.body, base: now.rev, id: "landed-1" }) });
    // Then another tab saved over it (it had loaded it first).
    const after = await (await fetch(`/api/draft?branch=${encodeURIComponent(branch)}`, { headers: { "x-pile-token": token } })).json();
    await fetch(`/api/draft?branch=${encodeURIComponent(branch)}`, { method: "PUT", headers: { "x-pile-token": token, "content-type": "application/json" }, body: JSON.stringify({ title: "Later, from another tab", body: after.body, base: after.rev, id: "other-1" }) });
    localStorage.setItem(`pile-draft-unsaved:${branch}:landed-1`, JSON.stringify({ title: "Landed on the way out", body: now.body, why: "unsaved" }));
  }, TOKEN);
  await page.reload();
  await page.waitForSelector("[data-draft-editor] [data-draft-title]");
  await page.waitForTimeout(300);
  expect((await count("[data-draft-conflict]")) === 0 && (await page.locator("[data-draft-title]").inputValue()) === "Later, from another tab", "a landed save isn't brought back");
  // And any tab hearing the draft drops it at once (not left until its id ages out of the list).
  await page.evaluate(() => localStorage.setItem("pile-draft-unsaved:spike/parser-errors:landed-1", JSON.stringify({ title: "Landed on the way out", body: "", why: "unsaved" })));
  await page.fill("[data-draft-title]", "One more save");
  await page.waitForSelector("[data-draft-state=saved]");
  expect((await page.evaluate(() => localStorage.getItem("pile-draft-unsaved:spike/parser-errors:landed-1"))) === null, "landed text dropped on the next save");
  // Two tabs that each left text unsaved: neither overwrote the other; each is offered in turn.
  await page.evaluate(() => {
    localStorage.setItem("pile-draft-unsaved:spike/parser-errors:a-1", JSON.stringify({ title: "From tab A", body: "", why: "changed" }));
    localStorage.setItem("pile-draft-unsaved:spike/parser-errors:b-2", JSON.stringify({ title: "From tab B", body: "", why: "changed" }));
  });
  await page.reload();
  await page.waitForSelector("[data-draft-conflict]");
  expect((await page.locator("[data-draft-title]").inputValue()) === "From tab A", "first kept text offered");
  await page.click("[data-draft-load-theirs]");
  await page.waitForSelector("[data-draft-conflict]", { state: "detached" });
  await page.reload();
  await page.waitForSelector("[data-draft-conflict]");
  expect((await page.locator("[data-draft-title]").inputValue()) === "From tab B", `the other tab's kept text offered next (${await page.locator("[data-draft-title]").inputValue()})`);
  await page.click("[data-draft-load-theirs]");
  await page.waitForSelector("[data-draft-conflict]", { state: "detached" });
  await page.reload();
  await page.waitForSelector("[data-draft-editor] [data-draft-title]");
  await page.waitForTimeout(300);
  expect((await count("[data-draft-conflict]")) === 0, "nothing left to offer");
  // Brought back, typed on, left again unsettled: one entry, with the newer text.
  await page.evaluate(() => localStorage.setItem("pile-draft-unsaved:spike/parser-errors:k-1", JSON.stringify({ title: "Kept K", body: "", why: "unsaved" })));
  await page.reload();
  await page.waitForSelector("[data-draft-conflict]");
  await page.locator("[data-draft-title]").press("Meta+ArrowRight");
  await page.keyboard.type(", and more");
  await page.goto(`${server.url}/#/branch/spike%2Fparser`);
  await page.waitForSelector("[data-draft-editor]");
  const entries = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("pile-draft-unsaved:spike/parser-errors:")).map((k) => JSON.parse(localStorage.getItem(k)).title));
  expect(entries.length === 1 && entries[0] === "Kept K, and more", JSON.stringify(entries));
  await page.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await page.waitForSelector("[data-draft-conflict]");
  await page.click("[data-draft-load-theirs]");
  await page.waitForSelector("[data-draft-conflict]", { state: "detached" });

  await page.bringToFront();
});
await check("draft: text typed while a save was in flight, then the tab closed, comes back", async () => {
  await setState("draftSaveDelayMs=2500");
  const tab = await page.context().newPage();
  await tab.goto(`${server.url}/#token=${TOKEN}`);
  await tab.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await tab.waitForSelector("[data-draft-editor] [data-draft-body]");
  await tab.fill("[data-draft-body]", "First part.");
  await tab.waitForSelector("[data-draft-state=saving]");
  // More typed while that save is out; the tab closes before its answer.
  await tab.locator("[data-draft-body]").press("Meta+ArrowDown");
  await tab.keyboard.type(" Second part.");
  await tab.close();
  await setState("draftSaveDelayMs=0");
  const again = await page.context().newPage();
  await again.goto(`${server.url}/#token=${TOKEN}`);
  await again.goto(`${server.url}/#/branch/spike%2Fparser-errors`);
  await again.waitForSelector("[data-draft-conflict]");
  expect((await again.locator("[data-draft-body]").inputValue()) === "First part. Second part.", await again.locator("[data-draft-body]").inputValue());
  await again.click("[data-draft-keep-mine]");
  await again.waitForSelector("[data-draft-state=saved]");
  await again.close();
});
await check("draft: another branch has its own", async () => {
  await page.goto(`${server.url}/#/branch/spike%2Fparser`);
  await detailReady();
  await page.waitForSelector("[data-draft-editor]");
  expect((await page.locator("[data-draft-title]").inputValue()) === "" && (await page.locator("[data-draft-body]").inputValue()) === "", "empty draft");
  await setState("reset=1");
});
await check("missing PR shows an error and a way back", async () => {
  await page.goto(`${server.url}/#/pr/999`);
  await page.getByText("Couldn't load this").waitFor();
  await shot("not found");
  await page.getByRole("button", { name: "Back to inbox" }).click();
  await page.waitForSelector("[data-page=inbox]");
});

// =============================================================================
section = "editing";
log("\nEditing a PR from the rail");
const rail = () => page.locator("[data-page=detail] aside").last();
const railSection = (name) => rail().locator("div.relative", { has: page.locator("h4", { hasText: name }) });
const lastCall = async (type) => (await calls()).filter((c) => c.type === type).at(-1);

await check("reviewers: request from the picker; the author can't be picked", async () => {
  await open("#/pr/101");
  await detailReady();
  await railSection("Reviewers").getByRole("button", { name: "Request reviewers" }).click();
  const picker = page.getByRole("dialog", { name: "Request reviews from" });
  await picker.getByRole("option", { name: /bob/ }).waitFor();
  expect(await picker.getByRole("option", { name: /alice/ }).isDisabled(), "author disabled");
  const box = await picker.boundingBox();
  expect(box.y >= 0 && box.y + box.height <= page.viewportSize().height, `picker on screen (${Math.round(box.y)}–${Math.round(box.y + box.height)})`);
  await shot("reviewer picker");
  await picker.locator("input").fill("bo");
  expect((await picker.getByRole("option").count()) === 1, "filtered to bob");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await toast("Requested review from bob");
  const call = await lastCall("update");
  expect(JSON.stringify(call.reviewers) === JSON.stringify({ add: ["bob"], remove: [] }), JSON.stringify(call));
  expect((await railSection("Reviewers").innerText()).replace(/\s+/g, " ").includes("bob Requested"), "bob requested");
});
await check("reviewers: un-checking a request removes it", async () => {
  await railSection("Reviewers").getByRole("button", { name: "Request reviewers" }).click();
  const picker = page.getByRole("dialog", { name: "Request reviews from" });
  await picker.getByRole("option", { name: /bob/ }).click();
  await page.mouse.click(5, 300); // outside closes and applies
  await toast("Reviewers updated");
  const call = await lastCall("update");
  expect(call.reviewers.remove.includes("bob"), JSON.stringify(call));
  expect(!(await railSection("Reviewers").innerText()).includes("bob"), "bob removed");
});
await check("picker closed without changes sends nothing", async () => {
  const before = (await calls()).length;
  await railSection("Assignees").getByRole("button", { name: "Edit assignees" }).click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  expect((await calls()).length === before, "no call");
});
await check("labels: toggle, create a new one, chips update", async () => {
  await railSection("Labels").getByRole("button", { name: "Edit labels" }).click();
  const picker = page.getByRole("dialog", { name: "Labels" });
  await picker.getByRole("option", { name: /light/ }).click();
  await picker.locator("input").fill("urgent");
  await picker.getByRole("button", { name: /Create urgent/ }).click();
  await shot("labels picker");
  await page.keyboard.press("Escape");
  await toast("Labels updated");
  const call = await lastCall("update");
  expect(JSON.stringify(call.labels) === JSON.stringify(["api", "security", "needs-docs", "urgent"]), JSON.stringify(call.labels));
  const chips = await railSection("Labels").innerText();
  expect(chips.includes("urgent") && !chips.includes("light"), chips);
});
await check("a rejected change shows GitHub's reason and reverts", async () => {
  await railSection("Labels").getByRole("button", { name: "Edit labels" }).click();
  const picker = page.getByRole("dialog", { name: "Labels" });
  await picker.locator("input").fill("fail");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await toast("Reviews may only be requested");
  await page.waitForTimeout(800);
  expect(!(await railSection("Labels").innerText()).includes("fail"), "reverted");
});
await check("assignees: add and remove", async () => {
  await railSection("Assignees").getByRole("button", { name: "Edit assignees" }).click();
  const picker = page.getByRole("dialog", { name: "Assign to" });
  await picker.getByRole("option", { name: /bob/ }).click();
  await picker.getByRole("option", { name: /carol/ }).click();
  await page.keyboard.press("Escape");
  await toast("Assignees updated");
  const call = await lastCall("update");
  expect(JSON.stringify(call.assignees) === JSON.stringify({ add: ["carol"], remove: ["bob"] }), JSON.stringify(call.assignees));
  const text = await railSection("Assignees").innerText();
  expect(text.includes("carol") && !text.includes("bob"), text);
});
await check("checks: re-run one from its row, or every failed one", async () => {
  await page.mouse.move(5, 5);
  const lint = rail().locator("div.group\\/check", { hasText: "lint" });
  expect(!(await lint.getByRole("button").isVisible()), "re-run hidden until hover");
  const row = rail().locator("div.group\\/check", { hasText: "typecheck" });
  await row.hover();
  await row.getByRole("button", { name: "Re-run typecheck" }).click();
  await toast("Re-running typecheck");
  expect((await lastCall("rerun")).jobId === 7001, "job id sent");
  await page.waitForTimeout(300);
  expect((await row.locator("svg").first().getAttribute("class"))?.includes("animate") || (await rail().innerText()).includes("2 running"), "shown as running");
  await setState("reset=1");
  await open("#/pr/101");
  await detailReady();
  await rail().getByRole("button", { name: /Re-run failed check/ }).click();
  await toast("Re-running failed checks");
  const call = await lastCall("rerun");
  expect(call && call.jobId === undefined, JSON.stringify(call));
});
await check("status checks without a job can't be re-run", async () => {
  const row = rail().locator("div.group\\/check", { hasText: "preview deploy" });
  await row.hover();
  expect((await row.getByRole("button").count()) === 0, "no re-run on a status");
});
await check("many checks: what needs attention shows, passed and skipped fold away", async () => {
  await open("#/pr/131");
  await detailReady();
  const summary = await text("[data-checks-summary]");
  expect(summary === "1 failed · 2 running · 18 passed", summary);
  expect((await count("aside [data-check=failure]")) === 1 && (await count("aside [data-check=pending]")) === 2, "failing and running are listed");
  expect((await count("aside [data-check=success], aside [data-check=neutral]")) === 0, "passed and skipped start folded");
  const folded = await page.locator("aside").last().boundingBox();
  expect(folded.height < 900, `rail is ${Math.round(folded.height)}px tall`);
  await shot("many checks folded");
  await page.locator("aside button", { hasText: "18 passed" }).click();
  expect((await count("aside [data-check=success]")) === 18, "passed expand");
  await page.locator("aside button", { hasText: "18 passed" }).click();
  expect((await count("aside [data-check=success]")) === 0, "and fold again");
  await page.locator("aside button", { hasText: "26 skipped" }).click();
  expect((await count("aside [data-check=neutral]")) === 26, "skipped expand");
  await shot("many checks skipped open");
});
await check("draft → ready for review, and back", async () => {
  await open("#/pr/112");
  await detailReady();
  await shot("draft rail");
  await rail().getByRole("button", { name: "Ready for review" }).click();
  await toast("#112 is ready for review");
  expect((await lastCall("update")).draft === false, "draft false sent");
  await rail().getByRole("button", { name: "Ready for review" }).waitFor({ state: "detached" });
  await rail().getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Convert to draft" }).click();
  await toast("#112 is a draft again");
  expect((await lastCall("update")).draft === true, "draft true sent");
  await rail().getByRole("button", { name: "Ready for review" }).waitFor();
});
await check("a change whose answer is lost on the way stays shown until GitHub's state is read", async () => {
  await open("#/pr/112");
  await detailReady();
  await rail().getByRole("button", { name: "Ready for review" }).waitFor();
  // The change reaches the server (and GitHub), but its answer never reaches the page.
  answerLost = true;
  await page.route(/\/api\/pr\/112$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await route.fetch();
    await route.abort("connectionreset");
  }, { times: 1 });
  // Every label the status card shows from here on.
  await page.evaluate(() => {
    const seen = (window.__seen = []);
    const read = () => {
      const label = [...document.querySelectorAll("[data-status-card] span[data-tip]")].map((s) => s.textContent.trim())[0];
      if (label && seen[seen.length - 1] !== label) seen.push(label);
    };
    read();
    window.__watch = setInterval(read, 10);
  });
  await rail().getByRole("button", { name: "Ready for review" }).click();
  await rail().getByRole("button", { name: "Ready for review" }).waitFor({ state: "detached" });
  await page.waitForTimeout(1500);
  const seen = await page.evaluate(() => (clearInterval(window.__watch), window.__seen));
  answerLost = false;
  expect(seen[0] === "Draft" && !seen.slice(1).includes("Draft"), `shown: ${seen.join(" → ")}`);
  expect(!(await rail().getByRole("button", { name: "Ready for review" }).count()), "still ready after the re-read");
  // (Back to a draft for the checks below.)
  await rail().getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Convert to draft" }).click();
  await toast("#112 is a draft again");
});
await check("a PR turned draft shows as draft on its stack's other pages at once", async () => {
  // #143 sits on #141; both pages seen (and cached, client and server) before the change.
  const entry141 = () => page.locator("[data-stack-entry='search/api']");
  await open("#/pr/143");
  await detailReady();
  await entry141().waitFor();
  expect(!(await entry141().innerText()).includes("Draft"), "#141 not a draft yet");
  await entry141().click();
  await page.waitForFunction(() => location.hash.startsWith("#/pr/141"));
  await rail().getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Convert to draft" }).click();
  await toast("#141 is a draft again");
  // Straight back to the page above (cached) and to one never opened: both say Draft.
  await page.locator("[data-stack-entry='search/api-tests']").click();
  await page.waitForFunction(() => location.hash.startsWith("#/pr/143"));
  expect((await entry141().innerText()).includes("Draft"), "cached page above shows Draft at once");
  await shot("stack entry follows a draft change");
  // Its next read goes past the server's cache, so it stays Draft after refetching too.
  await page.waitForTimeout(400);
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await page.waitForTimeout(600);
  expect((await entry141().innerText()).includes("Draft"), "still Draft after refetch");
  await page.locator("[data-stack-entry='search/ui-empty']").click();
  await page.waitForFunction(() => location.hash.startsWith("#/pr/145"));
  await entry141().waitFor();
  expect((await entry141().innerText()).includes("Draft"), "page opened after the change shows Draft");
  // Back to ready, and the page above follows again.
  await entry141().click();
  await page.waitForFunction(() => location.hash.startsWith("#/pr/141"));
  await rail().getByRole("button", { name: "Ready for review" }).click();
  await toast("#141 is ready for review");
  await page.locator("[data-stack-entry='search/api-tests']").click();
  await page.waitForFunction(() => location.hash.startsWith("#/pr/143"));
  expect(!(await entry141().innerText()).includes("Draft"), "ready again on the page above");
});
await check("a change made elsewhere shows within seconds once the server has re-read it", async () => {
  // #143's page is cached; #141 becomes a draft from somewhere else (another client).
  const entry141 = () => page.locator("[data-stack-entry='search/api']");
  await open("#/pr/143");
  await detailReady();
  await entry141().waitFor();
  expect(!(await entry141().innerText()).includes("Draft"), "#141 not a draft yet");
  await fetch(`${server.url}/api/pr/141`, { method: "PATCH", headers: { "x-pile-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ draft: true }) });
  await setState("refreshing=143&inboxLag=141");
  // Opened again (a new tab): the server's cached copy comes first, marked as being
  // refreshed, still without the change; the app asks again and shows it.
  await open("#/pr/143");
  await detailReady();
  await entry141().waitFor();
  expect(!(await entry141().innerText()).includes("Draft"), "cached copy first");
  await page.waitForFunction(() => document.querySelector("[data-stack-entry='search/api']")?.textContent?.includes("Draft"), null, { timeout: 4000 });
  await fetch(`${server.url}/api/pr/141`, { method: "PATCH", headers: { "x-pile-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ draft: false }) });
  await setState("inboxLag=0");
});
await check("a video in the description keeps playing across refetches (new signatures each time)", async () => {
  try {
  await setState("video=300");
  await open("#/pr/103");
  await detailReady();
  const video = page.locator("[data-test-video]");
  await video.waitFor();
  await video.evaluate((v) => {
    v.dataset.mark = "first";
    return v.play();
  });
  await page.waitForTimeout(2500);
  const before = await video.evaluate((v) => v.currentTime);
  // Two refreshes: two new signatures in the description.
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("Shift+R");
    await page.waitForTimeout(800);
  }
  const after = await video.evaluate((v) => ({ mark: v.dataset.mark, time: v.currentTime, paused: v.paused }));
  expect(after.mark === "first", "same video element (not rebuilt)");
  expect(after.time > before && !after.paused, `kept playing (${before.toFixed(1)}s → ${after.time.toFixed(1)}s)`);
  } finally {
    await setState("video=0");
  }
});
await check("links in a description take each new signature in place", async () => {
  try {
  await setState("video=300");
  await open("#/pr/103");
  await detailReady();
  const link = page.locator("[data-test-link]");
  await link.waitFor();
  const before = await link.getAttribute("href");
  await page.keyboard.press("Shift+R");
  await page.waitForFunction((old) => document.querySelector("[data-test-link]")?.getAttribute("href") !== old, before, { timeout: 4000 });
  expect((await link.getAttribute("href")).split("?")[0] === before.split("?")[0], "same file, new signature");
  } finally {
    await setState("video=0");
  }
});
await check("an image whose signature ran out asks for a current one and loads", async () => {
  mediaForbidden = true;
  try {
    // The page's first read comes with signatures that have already run out.
    const before = await fetch(`${server.url}/__media`).then((r) => r.json());
    await setState("video=300&expireNext=true");
    await open("#/pr/103");
    await detailReady();
    // No refresh: the stuck image asks for a re-read itself. (One in a <picture> too: its
    // <source> is the URL the browser chose.)
    await page.waitForFunction(() => document.querySelector("[data-test-image]")?.naturalWidth > 0, null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector("[data-test-picture]")?.naturalWidth > 0, null, { timeout: 5000 });
    // (It did fail first: recovery can be quicker than any look at the broken image.)
    const after = await fetch(`${server.url}/__media`).then((r) => r.json());
    expect(after.picRejected > before.picRejected, "the expired signature was refused first");
  } finally {
    await setState("video=0");
    // Away from the page, so nothing loads with a revoked signature any more; errors
    // from requests on their way may still arrive.
    await open("#/pr/101");
    await page.waitForTimeout(300);
    mediaForbidden = false;
  }
});
await check("an image that loads after its tries ran out isn't loaded again by the next read", async () => {
  mediaForbidden = true;
  try {
    await setState("video=300&picDown=true");
    await open("#/pr/103");
    await detailReady();
    const image = page.locator("[data-test-image]");
    await image.waitFor({ state: "attached" });
    // GitHub's down: each read's new signature is tried, three times, then it rests.
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Shift+R");
      await page.waitForTimeout(700);
    }
    // Back up; the browser loads it after all (another candidate, a retry of its own).
    await setState("picDown=false");
    await image.evaluate((img) => {
      const src = img.getAttribute("src");
      img.removeAttribute("src");
      img.setAttribute("src", src);
    });
    await page.waitForFunction(() => document.querySelector("[data-test-image]")?.naturalWidth > 0, null, { timeout: 5000 });
    const loadedWith = await image.getAttribute("src");
    const before = await fetch(`${server.url}/__media`).then((r) => r.json());
    await page.keyboard.press("Shift+R");
    await page.waitForTimeout(1500);
    const after = await fetch(`${server.url}/__media`).then((r) => r.json());
    expect((await image.getAttribute("src")) === loadedWith, "kept the signature it loaded with");
    // (The <picture>'s image rests too and is loaded by the read: only ours is counted.)
    expect(after.picRequests - before.picRequests <= 1, `loaded again: ${after.picRequests - before.picRequests} requests`);
  } finally {
    await setState("video=0&picDown=false");
    await open("#/pr/101");
    await page.waitForTimeout(300);
    mediaForbidden = false;
  }
});
await check("a video whose signature runs out mid-play carries on with the current one", async () => {
  mediaForbidden = true;
  try {
  await setState("video=300&revokedUpTo=0");
  await open("#/pr/103");
  await detailReady();
  const video = page.locator("[data-test-video]");
  await video.waitFor();
  const start = await fetch(`${server.url}/__media`).then((r) => r.json());
  await video.evaluate((v) => v.play());
  await page.waitForTimeout(1500);
  // Every signature so far runs out mid-play; the page's next read brings a current one.
  await setState("revoke=true");
  await page.waitForTimeout(800);
  await page.keyboard.press("Shift+R");
  await page.waitForFunction(() => {
    const v = document.querySelector("[data-test-video]");
    return v && v.ended;
  }, null, { timeout: 20000 }).catch(() => {});
  const end = await fetch(`${server.url}/__media`).then((r) => r.json());
  expect(end.rejected > start.rejected, "a signature did run out mid-play");
  expect(await video.evaluate((v) => v.ended), `played to the end (at ${(await video.evaluate((v) => v.currentTime)).toFixed(1)}s)`);
  } finally {
    await setState("video=0");
    // Away from the page, so nothing loads with a revoked signature any more; errors
    // from requests on their way may still arrive.
    await open("#/pr/101");
    await page.waitForTimeout(300);
    mediaForbidden = false;
  }
});
await check("optional checks failing don't block a merge: badge, merge button, required tags", async () => {
  await open("#/pr/117");
  await detailReady();
  expect((await text("[data-page=detail] header")).includes("Ready to merge"), "badge says Ready to merge");
  expect((await count("[data-required-check]")) === 2, "build and unit tests marked required");
  const warnings = page.locator("[data-merge-warnings]");
  await warnings.waitFor();
  expect((await warnings.innerText()).includes("1 optional check failing (not required to merge)"), "warning shown");
  expect(await rail().getByRole("button", { name: /Squash and merge|Merge #117/ }).first().isEnabled(), "merge button enabled");
  await shot("optional check failing, mergeable");
});
await check("someone else's PR can't be turned into a draft", async () => {
  await open("#/pr/101");
  await detailReady();
  await rail().getByRole("button", { name: "More actions" }).click();
  expect((await page.getByRole("menuitem", { name: "Convert to draft" }).count()) === 0, "no draft option on alice's PR");
  await page.keyboard.press("Escape");
});
await check("merge: blocked PRs say why and can't be merged", async () => {
  const card = page.locator("[data-status-card]");
  const button = card.getByRole("button", { name: /^Merge #101/ });
  expect(await button.isDisabled(), "disabled");
  const why = await card.getByRole("list", { name: "What blocks merging" }).innerText();
  expect(why.includes("CI checks failing (1/5 failed)") && why.includes("Changes requested"), why);
  await shot("merge blocked");
});
await check("merge: one PR, after confirming", async () => {
  await open("#/pr/120");
  await detailReady();
  const card = page.locator("[data-status-card]");
  await card.getByRole("button", { name: "Merge #120" }).click();
  expect((await card.innerText()).includes("Squash and merge #120 into main?"), await card.innerText());
  await shot("merge confirm");
  await card.getByRole("button", { name: "Cancel" }).click();
  expect((await calls()).every((c) => c.type !== "merge"), "cancel sends nothing");
  await card.getByRole("button", { name: "Merge #120" }).click();
  await card.getByRole("group", { name: "Confirm merge" }).getByRole("button", { name: "Merge" }).click();
  await toast("Merged #120");
  expect(JSON.stringify(await lastCall("merge")) === JSON.stringify({ type: "merge", pr: 120, stack: false }), JSON.stringify(await lastCall("merge")));
  await setState("reset=1");
});
await check("merge when ready: offered on a blocked PR, then on, then cancelled", async () => {
  await open("#/pr/101");
  await detailReady();
  const card = page.locator("[data-status-card]");
  await card.getByRole("button", { name: "Merge when ready" }).waitFor();
  expect((await card.locator("[data-auto-merge-on]").count()) === 0, "not on yet");
  await shot("merge when ready offered");
  await card.getByRole("button", { name: "Merge when ready" }).click();
  await toast("Auto-merge on for #101");
  const on = card.locator("[data-auto-merge-on]");
  await on.waitFor();
  const line = (await on.innerText()).replace(/\s+/g, " ");
  expect(line.startsWith("Auto-merge on: will squash when checks and reviews pass (by @you)"), line);
  expect((await card.getByRole("button", { name: "Merge when ready" }).count()) === 0, "the offer gives way to the on-state");
  expect(JSON.stringify(await lastCall("auto-merge")) === JSON.stringify({ type: "auto-merge", pr: 101, enabled: true }), JSON.stringify(await lastCall("auto-merge")));
  await shot("merge when ready on");
  // Still there after the page reads GitHub again.
  await page.reload();
  await detailReady();
  await page.locator("[data-status-card] [data-auto-merge-on]").waitFor();
  await card.getByRole("button", { name: "Cancel" }).click();
  await toast("Auto-merge off for #101");
  await card.getByRole("button", { name: "Merge when ready" }).waitFor();
  expect((await card.locator("[data-auto-merge-on]").count()) === 0, "back to the offer");
  expect((await lastCall("auto-merge")).enabled === false, "cancel turns it off");
  await setState("reset=1");
});
await check("merge when ready: not offered on a PR that can merge now", async () => {
  await open("#/pr/120");
  await detailReady();
  const card = page.locator("[data-status-card]");
  await card.getByRole("button", { name: "Merge #120" }).waitFor();
  expect((await card.getByRole("button", { name: "Merge when ready" }).count()) === 0, "nothing to wait for");
});
await check("merge when ready: GitHub's refusal shows as a message, and nothing turns on", async () => {
  await setState("autoMergeRefused=true");
  await open("#/pr/101");
  await detailReady();
  const card = page.locator("[data-status-card]");
  // (Settled either way, so a failure before it's awaited can't end the run.)
  const reread = page.waitForResponse((r) => r.request().method() === "GET" && /\/api\/pr\/101(\?|$)/.test(r.url()), { timeout: 5000 }).then(() => true, () => false);
  await card.getByRole("button", { name: "Merge when ready" }).click();
  await toast("Merge when ready is off for this repository");
  expect((await card.locator("[data-auto-merge-on]").count()) === 0, "still off");
  // The page was behind GitHub: it's read again at once, not at the next poll.
  expect(await reread, "the page is read again after the refusal");
  await setState("reset=1");
});
await check("merge when ready: says so when the repository has it turned off", async () => {
  await setState("autoMergeOff=101");
  await open("#/pr/101");
  await detailReady();
  const card = page.locator("[data-status-card]");
  const note = card.locator("[data-auto-merge-off]");
  await note.waitFor();
  expect((await note.innerText()).includes("Merge when ready is off for this repository"), await note.innerText());
  expect((await card.getByRole("button", { name: "Merge when ready" }).count()) === 0, "not offered");
  await shot("merge when ready off for the repository");
  // Not where it's on (set before the setting went off): that shows, and cancels.
  await fetch(`${server.url}/__auto-merge?pr=101`);
  await page.reload();
  await detailReady();
  await card.locator("[data-auto-merge-on]").waitFor();
  expect((await note.count()) === 0, "no note while it's on");
  await setState("reset=1");
});
await check("merge when ready: on a PR with conflicts, says it waits for them", async () => {
  await setState("dirty=101");
  await fetch(`${server.url}/__auto-merge?pr=101`);
  await open("#/pr/101");
  await detailReady();
  const on = page.locator("[data-status-card] [data-auto-merge-on]");
  await on.waitFor();
  const line = (await on.innerText()).replace(/\s+/g, " ");
  expect(line.startsWith("Auto-merge on: will squash when the conflicts are resolved and checks and reviews pass (by @alice)"), line);
  await setState("reset=1");
});
await check("merge when ready: the inbox marks PRs with it on", async () => {
  await open();
  await page.locator('[data-row="pr-101"]').waitFor();
  expect((await page.locator("[data-auto-merge]").count()) === 0, "no badge yet");
  await page.click('[data-row="pr-101"]');
  await detailReady();
  await page.locator("[data-status-card]").getByRole("button", { name: "Merge when ready" }).click();
  await page.locator("[data-status-card] [data-auto-merge-on]").waitFor();
  await page.goBack();
  await page.waitForSelector("[data-page=inbox]");
  const badge = page.locator('[data-row="pr-101"] [data-auto-merge]');
  await badge.waitFor();
  expect((await badge.innerText()) === "Auto-merge", await badge.innerText());
  const rows = await page.locator("[data-row]:has([data-auto-merge])").evaluateAll((els) => els.map((e) => e.getAttribute("data-row")));
  expect(rows.length > 0 && rows.every((r) => r === "pr-101"), `badge on ${rows.join(", ")}`);
  await shot("inbox auto-merge badge");
  await setState("reset=1");
});
await check("merge when ready: shown, and can be cancelled, where the card has no merge option", async () => {
  // #122 is built on other open PRs (only the stack could be merged); #112 is your draft (it shows "Ready for review").
  // (Neither is offered "Merge when ready": not into main, a draft. But if it's on, it shows and cancels.)
  for (const [number, offered] of [[122, "Merge stack (3)"], [112, "Ready for review"]]) {
    await setState("reset=1");
    await fetch(`${server.url}/__auto-merge?pr=${number}`);
    await open(`#/pr/${number}`);
    await detailReady();
    const card = page.locator("[data-status-card]");
    const on = card.locator("[data-auto-merge-on]");
    await on.waitFor();
    expect((await on.innerText()).replace(/\s+/g, " ").startsWith("Auto-merge on: will squash when checks and reviews pass (by @alice)"), await on.innerText());
    expect((await card.getByRole("button", { name: offered }).count()) === 1, `${offered} still offered`);
    expect((await card.getByRole("button", { name: "Merge when ready" }).count()) === 0, "no second offer while on");
    if (number === 112) await shot("auto-merge on a draft");
    await on.getByRole("button", { name: "Cancel" }).click();
    await toast(`Auto-merge off for #${number}`);
    await on.waitFor({ state: "detached" });
    expect((await lastCall("auto-merge")).enabled === false, "cancel sent");
  }
  await setState("reset=1");
});
await check("merge: the stack up to a PR, offered when the PR isn't on main", async () => {
  await open("#/pr/122");
  await detailReady();
  const card = page.locator("[data-status-card]");
  expect((await card.getByRole("button", { name: "Merge options" }).count()) === 0, "only one option: it's based on step 2");
  await card.getByRole("button", { name: "Merge stack (3)" }).click();
  await card.getByRole("group", { name: "Confirm merge" }).getByRole("button", { name: "Merge" }).click();
  await toast("Merged #120, #121, #122");
  expect((await lastCall("merge")).stack === true, "stack sent");
  await page.locator("[data-status-card]", { hasText: "Merged" }).waitFor();
  await setState("reset=1");
});
await check("merge: higher up, the stack is blocked by the PRs below", async () => {
  await open("#/pr/125");
  await detailReady();
  const why = await page.locator("[data-status-card]").getByRole("list", { name: "What blocks merging" }).innerText();
  expect(why.includes("#123: Changes requested by reviewer"), why);
});
await check("diverging stack in the inbox: one card, every branch on its own lane", async () => {
  await open();
  // It sits past the first ten of your PRs.
  const more = page.locator('[data-section="mine"]').getByRole("button", { name: /Show all/ });
  await page.waitForSelector("[data-page=inbox]:not([data-partial])");
  await more.click();
  const card = page.locator("div.rounded-\\[14px\\]", { hasText: "Index documents for search" });
  const header = (await card.innerText()).replace(/\s+/g, " ");
  expect(header.includes("Stack of 6 on main · 3 branches"), header.slice(0, 80));
  const order = await card.locator("[data-row]").evaluateAll((rows) => rows.map((r) => r.dataset.row));
  expect(order.join(",") === "pr-145,pr-144,pr-142,pr-143,pr-141,pr-140", order.join(","));
  expect((await card.locator(".rail-corner").count()) === 2, "two branch points");
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} editing - diverging inbox.png`) });
});
await check("diverging stack on a PR page: the whole tree, the current PR marked", async () => {
  await open("#/pr/142");
  await detailReady();
  const section = page.locator("[data-stack-lanes]").first();
  expect((await section.getAttribute("data-stack-lanes")) === "3", "three lanes");
  const text = (await page.locator("[data-page=detail]").innerText()).replace(/\s+/g, " ");
  expect(text.includes("Stack 6 PRs · 3 branches"), text.slice(0, 200));
  const entries = await section.locator("[data-stack-entry]").evaluateAll((rows) => rows.map((r) => r.dataset.stackEntry));
  expect(entries.length === 6, entries.join(","));
  await section.screenshot({ path: join(OUT, `${String(++shots).padStart(3, "0")} editing - diverging stack.png`) });
});
await check("diverging stack: merging up to a PR takes only its own branch, not its siblings", async () => {
  await open("#/pr/144");
  await detailReady();
  const card = page.locator("[data-status-card]");
  await card.getByRole("button", { name: "Merge stack (3)" }).click();
  expect((await card.innerText()).includes("Squash and merge 3 PRs"), await card.innerText());
  await card.getByRole("group", { name: "Confirm merge" }).getByRole("button", { name: "Merge" }).click();
  await toast("Merged #140, #142, #144");
  await setState("reset=1");
});
await check("notes: on your own PR, comments go to your agent by default", async () => {
  await open("#/pr/110");
  await detailReady();
  const file = page.locator(".file").first();
  await file.scrollIntoViewIfNeeded();
  const row = file.locator("tr", { has: page.locator("td.code") }).first();
  await row.locator("td.code").last().hover();
  await row.locator("button.add-comment:visible").click();
  const composer = file.locator("tr.thread");
  expect((await composer.getByRole("radio", { name: /Note for agent/ }).getAttribute("aria-checked")) === "true", "agent is the default on your own PR");
  await page.keyboard.type("Use the shared validator here.");
  await shot("note composer");
  await composer.getByRole("button", { name: /Save note/ }).click();
  await toast("Note saved for your agent");
  const call = (await calls()).filter((c) => c.type === "note").at(-1);
  expect(call.ref.number === 110 && call.side === "RIGHT" && call.body === "Use the shared validator here.", JSON.stringify(call));
  await file.locator("[data-note]").waitFor();
  // One Reply under a note on its own, the note's.
  expect((await file.locator("tr.thread").getByRole("button", { name: "Reply…" }).count()) === 1, "one Reply under a note");
  // The section lists it with where it is and how the agent gets it.
  const section = page.locator("[data-notes-section]");
  const text = (await section.innerText()).replace(/\s+/g, " ");
  expect(text.includes("1 open") && text.includes("Use the shared validator here.") && text.includes("pile notes"), text);
  expect(!text.includes("--branch"), "settings/schema is checked out, so no --branch");
  await section.scrollIntoViewIfNeeded();
  await shot("notes section");
  // A long path gives up its folders; label, file name, time and buttons stay on one line.
  const header = section.locator("[data-note] > div").first();
  const fits = await header.evaluate((row) => {
    const path = row.querySelector("button.font-mono");
    path.firstChild.textContent = "typescript/apps/registry/src/app/account/(dashboard)/certify/project/[projectId]/evidence/components/";
    return { height: row.getBoundingClientRect().height, file: path.lastChild.scrollWidth <= path.lastChild.clientWidth + 1, wrapped: [...row.children].some((c) => c.getBoundingClientRect().height > 28) };
  });
  expect(fits.height <= 26 && fits.file && !fits.wrapped, JSON.stringify(fits));
});
await check("notes: the agent's reply shows up live, and a follow-up reopens the note", async () => {
  const section = page.locator("[data-notes-section]");
  await fetch(`${server.url}/__agent-reply?done&body=${encodeURIComponent("Switched to validateSettings() from src/settings/schema.ts.")}`);
  await toast("Your agent resolved 1 note");
  await section.locator("[data-reply=agent]", { hasText: "validateSettings()" }).first().waitFor();
  expect((await section.innerText()).includes("all done"), "resolved by the agent");
  await section.scrollIntoViewIfNeeded();
  await shot("agent replied");
  await section.getByRole("button", { name: "Reply…" }).first().click();
  await page.keyboard.type("Also handle the empty object.");
  await page.keyboard.press("Meta+Enter");
  await section.locator("[data-reply=reviewer]", { hasText: "empty object" }).first().waitFor();
  await section.getByText("1 open").waitFor();
  expect((await calls()).some((c) => c.type === "note-reply" && c.body === "Also handle the empty object."), "reply sent");
});
await check("notes: done, reopen and delete", async () => {
  const section = page.locator("[data-notes-section]");
  await section.getByRole("button", { name: "Mark note done" }).click();
  await section.getByText("all done").waitFor();
  await section.getByRole("button", { name: "Reopen note" }).click();
  await section.getByText("1 open").waitFor();
  await section.getByRole("button", { name: "Delete note" }).first().click();
  await page.waitForFunction(() => document.querySelectorAll("[data-note]").length === 0);
  expect((await count("[data-notes-section]")) === 0, "section goes away on a PR with no notes");
});
await check("notes: on someone else's PR, a review comment by default; switch to a note, on old code too", async () => {
  await open("#/pr/101");
  await detailReady();
  const file = page.locator('.file[data-path="src/api/limit.ts"]');
  await file.scrollIntoViewIfNeeded();
  const row = file.locator("tr", { hasText: "removed = true" }).first();
  await row.locator("td.code").first().hover();
  await row.locator("button.add-comment:visible").click();
  const composer = file.locator("tr.thread", { has: page.locator("textarea") });
  expect((await composer.getByRole("radio", { name: /Review comment/ }).getAttribute("aria-checked")) === "true", "GitHub by default");
  await composer.getByRole("radio", { name: /Note for agent/ }).click();
  await page.keyboard.type("Keep this flag; the mobile app reads it.");
  await composer.getByRole("button", { name: /Save note/ }).click();
  await toast("Note saved for your agent");
  const call = (await calls()).filter((c) => c.type === "note").at(-1);
  expect(call.side === "LEFT" && call.ref.number === 101, JSON.stringify(call));
  const text = (await page.locator("[data-notes-section]").innerText()).replace(/\s+/g, " ");
  expect(text.includes("(old)") && text.includes("pile notes --branch api/rate-limit"), text);
  expect((await calls()).every((c) => c.type !== "review"), "nothing sent to GitHub");
});
// A note about the whole PR or branch: written in the discussion, switched to "Note for agent".
const noteInput = () => page.locator("textarea[placeholder^='Note for your agent about']");
async function writeGeneralNote(text) {
  // (The switch shows once the composer is open.)
  if (!(await noteInput().count())) {
    await page.locator("textarea[placeholder='Add to the discussion…']").click();
    await page.getByRole("radio", { name: "Note for agent" }).click();
  }
  await noteInput().click();
  await page.keyboard.type(text);
  await page.keyboard.press("Meta+Enter");
}
await check("notes: on a local branch, every comment is a note, and the branch takes general notes", async () => {
  await open("#/branch/spike%2Fparser-errors");
  await detailReady();
  const top = page.locator("[data-pr-notes]");
  // Not on GitHub: the discussion's composer writes notes only, with no switch.
  expect((await noteInput().count()) === 1 && (await page.getByRole("radio", { name: "Review comment" }).count()) === 0, "notes only");
  await writeGeneralNote("Add a test for the empty input.");
  await toast("Note saved for your agent");
  await top.locator("[data-note]", { hasText: "Add a test for the empty input." }).waitFor();
  // (The diff renders once it's near the screen; the draft editor above it pushes it further down.)
  await filesSection.scrollIntoViewIfNeeded();
  const file = page.locator(".file").first();
  const row = file.locator("tr", { has: page.locator("td.code") }).first();
  await row.locator("td.code").last().hover();
  await row.locator("button.add-comment:visible").click();
  const composer = file.locator("tr.thread", { has: page.locator("textarea") });
  expect((await composer.getByRole("radio").count()) === 0 && (await composer.innerText()).includes("Note for your agent"), "no GitHub option on a local branch");
  await page.keyboard.type("Split this function.");
  await page.keyboard.press("Meta+Enter");
  await page.waitForFunction(() => document.querySelectorAll("[data-notes-section] [data-note]").length === 1 && document.querySelectorAll("[data-pr-notes] [data-note]").length === 1);
  await setState("reset=1");
});
await check("notes: a PR-level note in the discussion: switch, add, list, edit, delete", async () => {
  await open("#/pr/110");
  await detailReady();
  const top = page.locator("[data-pr-notes]");
  // No panel of its own at the top: the discussion's composer has the switch, as inline.
  expect((await count("[data-pr-notes]")) === 0, "nothing listed yet, nothing shown");
  // Your own PR: notes first, as inline; the switch turns it into a comment on GitHub.
  await noteInput().click();
  await page.getByRole("radio", { name: "Review comment" }).click();
  expect((await count("textarea[placeholder='Add to the discussion…']")) === 1, "comment mode");
  await shot("discussion composer with the switch");
  await page.getByRole("radio", { name: "Note for agent" }).click();
  await writeGeneralNote("Check the migration order.");
  await toast("Note saved for your agent");
  const call = (await calls()).filter((c) => c.type === "note").at(-1);
  expect(call.ref.number === 110 && !call.path && call.body === "Check the migration order.", JSON.stringify(call));
  await top.locator("[data-note]", { hasText: "Check the migration order." }).waitFor();
  expect((await count("[data-notes-section]")) === 0, "no line notes, so no section below");
  // Listed in the discussion, below the description.
  const order = await page.evaluate(() => ({
    notes: document.querySelector("[data-pr-notes]")?.getBoundingClientRect().top ?? -1,
    description: [...document.querySelectorAll("h2, h3, button")].find((h) => h.textContent.trim() === "Description")?.getBoundingClientRect().top ?? Infinity,
  }));
  expect(order.notes > order.description, JSON.stringify(order));
  expect((await calls()).every((c) => c.type !== "comment" || !String(c.body ?? "").includes("migration")), "nothing sent to GitHub");
  await shot("pr note listed in the discussion");
  // Edit.
  await top.getByRole("button", { name: "Edit note" }).click();
  expect((await top.locator("textarea").inputValue()) === "Check the migration order.", "starts with the note's text");
  await top.locator("textarea").fill("Check the migration order, and the rollback.");
  await page.keyboard.press("Meta+Enter");
  await top.locator("textarea").waitFor({ state: "detached" });
  await top.locator("[data-note]", { hasText: "and the rollback." }).waitFor();
  expect((await calls()).some((c) => c.type === "note-edit" && c.body === "Check the migration order, and the rollback."), "edit sent");
  // Esc leaves an edit without saving.
  await top.getByRole("button", { name: "Edit note" }).click();
  await top.locator("textarea").fill("Lost");
  await page.keyboard.press("Escape");
  expect(!(await top.innerText()).includes("Lost"), "cancelled edit not shown");
  // Line notes stay with the diff and its section, not in the discussion.
  const file = page.locator(".file").first();
  await file.scrollIntoViewIfNeeded();
  const row = file.locator("tr", { has: page.locator("td.code") }).first();
  await row.locator("td.code").last().hover();
  await row.locator("button.add-comment:visible").click();
  await page.keyboard.type("A line note.");
  await file.locator("tr.thread").getByRole("button", { name: /Save note/ }).click();
  await file.locator("[data-note]").waitFor();
  expect((await top.locator("[data-note]").count()) === 1, "line notes are not listed in the discussion");
  // Delete.
  await top.scrollIntoViewIfNeeded();
  await top.getByRole("button", { name: "Delete note" }).click();
  await page.waitForFunction(() => document.querySelectorAll("[data-pr-notes] [data-note]").length === 0);
  await setState("reset=1");
});
await check("notes: a read already on its way when you save can't bring back what was there", async () => {
  await open("#/pr/110");
  await detailReady();
  const top = page.locator("[data-pr-notes]");
  await writeGeneralNote("First take.");
  await top.locator("[data-note]", { hasText: "First take." }).waitFor();
  // Reads of the notes now answer 2.5s late, with the file as it was when they arrived.
  await setState("notesReadDelay=2500");
  const reads = () => fetch(`${server.url}/__notes-reads`).then((r) => r.json()).then((r) => r.started);
  // Waits for the app's next poll to arrive (one comes every 4s).
  const readStarted = async () => {
    const before = await reads();
    for (const end = Date.now() + 8_000; (await reads()) === before; await page.waitForTimeout(50)) expect(Date.now() < end, "no poll of the notes");
  };
  // A reply saved while a poll is on its way stays.
  await readStarted();
  await top.getByRole("button", { name: "Reply…" }).click();
  await page.keyboard.type("Also the rollback.");
  await page.keyboard.press("Meta+Enter");
  await top.locator("[data-reply=reviewer]", { hasText: "Also the rollback." }).waitFor();
  await page.waitForTimeout(3_000);
  expect((await top.locator("[data-reply=reviewer]", { hasText: "Also the rollback." }).count()) === 1, "reply still shown after the late read");
  // So does an edit.
  await readStarted();
  await top.getByRole("button", { name: "Edit note" }).click();
  await top.locator("textarea").fill("Second take.");
  await page.keyboard.press("Meta+Enter");
  await top.locator("[data-note]", { hasText: "Second take." }).waitFor();
  await page.waitForTimeout(3_000);
  expect((await top.innerText()).includes("Second take.") && !(await top.innerText()).includes("First take."), "edited text stays");
  // And a new note.
  await readStarted();
  await writeGeneralNote("Another note.");
  await top.locator("[data-note]", { hasText: "Another note." }).waitFor();
  await page.waitForTimeout(3_000);
  expect((await top.locator("[data-note]", { hasText: "Another note." }).count()) === 1, "new note stays");
  await setState("reset=1");
});
await check("local branches have nothing to edit", async () => {
  await open("#/branch/spike%2Fparser-errors");
  await detailReady();
  expect((await count("aside button[aria-label^='Edit'], aside button[aria-label='Request reviewers'], aside button:has-text('To draft')")) === 0, "no edit controls");
  await setState("reset=1");
});

// =============================================================================
// The inbox designs being tried (src/components/inbox-variants). Each is reached with
// ?inbox=<name>; the current inbox stays the default. Delete a design's name here
// when you delete its folder.
section = "inbox variant";
log("\nInbox variants");
const VARIANTS = ["table", "focus", "kanban", "chains", "feed", "split", "composite"];
const variantUrl = (name, hash = "#/") => `${server.url}/?inbox=${name}${hash}`;
const variantReady = async (name) => {
  await page.goto(variantUrl(name));
  await page.waitForSelector(`[data-page=inbox][data-variant=${name}]:not([data-partial])`, { timeout: 10_000 });
  await page.waitForSelector(`[data-variant=${name}] [data-row]`);
  await page.waitForLoadState("networkidle");
};
await setState("reset=1");
await page.evaluate(() => localStorage.clear());
await page.emulateMedia({ colorScheme: "dark" });
await check("default: the current inbox, no switcher", async () => {
  await page.goto(`${server.url}/#/`);
  await page.waitForSelector("[data-page=inbox]:not([data-partial])");
  expect((await count("[data-variant]")) === 0 && (await count("[data-inbox-switcher]")) === 0, "variant or switcher shown by default");
});
await check("the server's flag picks a design, the URL overrides it, an unknown name falls back", async () => {
  await setState("inboxVariant=table");
  await load("#/");
  await page.waitForSelector("[data-variant=table]");
  expect((await count("[data-inbox-switcher]")) === 1, "switcher shows while the flag is set");
  await page.goto(`${server.url}/?inbox=kanban#/`);
  await page.waitForSelector("[data-variant=kanban]");
  await page.goto(`${server.url}/?inbox=default#/`);
  await page.waitForSelector("[data-page=inbox]:not([data-variant])");
  await page.goto(`${server.url}/?inbox=no-such-design#/`);
  await page.waitForSelector("[data-variant=table]");
  await setState("inboxVariant=nope");
  await load("#/");
  await page.waitForSelector("[data-page=inbox]:not([data-variant])");
  await setState("reset=1");
});
await check("the switcher flips between designs and the current inbox", async () => {
  await variantReady("table");
  await page.click("[data-variant-option=kanban]");
  await page.waitForSelector("[data-variant=kanban]");
  expect(page.url().includes("inbox=kanban"), page.url());
  await page.click("[data-variant-option=default]");
  await page.waitForSelector("[data-page=inbox]:not([data-variant])");
  await page.click("[data-variant-option=feed]");
  await page.waitForSelector("[data-variant=feed]");
});
for (const name of VARIANTS) {
  await check(`${name}: rows for the PRs, click or Enter opens one, screenshots`, async () => {
    await page.evaluate(() => localStorage.clear());
    await variantReady(name);
    // The fixture's three review requests are in every design, wherever it puts them.
    for (const id of ["pr-101", "pr-102", "pr-103"]) expect((await count(`[data-variant=${name}] [data-row="${id}"]`)) === 1, `${id} missing or twice`);
    expect(await noHorizontalScroll(), "scrolls sideways");
    await page.emulateMedia({ colorScheme: "light" });
    await shot(`${name} light`);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(name);
    // Clicking: opens the PR (the split designs select it for the preview first).
    const row = page.locator(`[data-variant=${name}] [data-row="pr-101"]`);
    await row.click();
    if (name === "split" || name === "composite") {
      await page.waitForSelector('[data-preview="pr-101"]');
      expect(!page.url().includes("/pr/101"), "a click only selects in the split designs");
      await page.keyboard.press("Enter");
    }
    await page.waitForURL(/#\/pr\/101$/);
    await detailReady();
    // Keyboard: j moves, Enter opens whatever is under the cursor.
    await variantReady(name);
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    await page.waitForURL(/#\/(pr|branch)\//);
    await detailReady();
  });
}
await check("split: the preview follows j / k and shows the PR's checks", async () => {
  await variantReady("split");
  const before = await page.locator("[data-preview]").getAttribute("data-preview");
  await page.keyboard.press("j");
  await page.waitForFunction((b) => document.querySelector("[data-preview]")?.getAttribute("data-preview") !== b, before);
  await page.locator("[data-preview] h3", { hasText: "Checks" }).first().waitFor({ timeout: 5000 });
});
await check("table: a header sorts, and again flips it", async () => {
  await variantReady("table");
  const first = () => page.locator("[data-variant=table] [data-row]").first().getAttribute("data-row");
  const initial = await first();
  await page.click("[role=columnheader]:has-text('Updated')");
  await page.waitForSelector("[aria-sort=descending]");
  const newest = await first();
  await page.click("[role=columnheader]:has-text('Updated')");
  await page.waitForSelector("[aria-sort=ascending]");
  expect((await first()) !== newest, "flipping the sort changes the first row");
  expect(typeof initial === "string", "rows before sorting");
});
await check("kanban: each PR sits in the column of who has the move", async () => {
  await variantReady("kanban");
  expect((await count('[data-column=review] [data-row="pr-101"]')) === 1, "#101 waits for your review");
  expect((await count('[data-column=draft] [data-row="pr-112"]')) === 1, "#112 is a draft");
});
await check("chains: a stack is drawn as one chain, in order", async () => {
  await variantReady("chains");
  expect((await count("[data-stack]")) >= 2, "stacks listed");
  const longest = page.locator("[data-stack='8']");
  expect((await longest.locator("[data-row]").count()) === 8, "all eight PRs of the billing stack");
});
await check("focus: cards for what needs you, the rest folded away", async () => {
  await variantReady("focus");
  expect((await count('[data-row="pr-112"]')) === 0, "a draft isn't a card");
  await page.click("[data-more]");
  await page.waitForSelector('[data-row="pr-112"]');
});
await page.evaluate(() => localStorage.clear());

// =============================================================================
section = "layout";
log("\nThemes and widths");
for (const scheme of ["light", "dark"]) {
  await check(`${scheme}: inbox, PR page and files render`, async () => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${server.url}/#/`);
    await page.waitForSelector("[data-page=inbox]:not([data-partial])");
    await shot(`${scheme} inbox`);
    await page.click('[data-row="pr-101"]');
    await detailReady();
    await shot(`${scheme} detail`);
    await filesSection.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    await shot(`${scheme} files`);
  });
}
for (const width of [1100, 900]) {
  await check(`${width}px wide: no horizontal scrolling, nav stays on one line, rail after the content`, async () => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${server.url}/#/`);
    await page.waitForSelector("[data-page=inbox]");
    expect(await noHorizontalScroll(), "inbox scrolls sideways");
    await shot(`${width} inbox`);
    await page.click('[data-row="pr-101"]');
    await detailReady();
    expect(await noHorizontalScroll(), "detail scrolls sideways");
    const navHeight = await page.locator("nav").evaluate((n) => n.getBoundingClientRect().height);
    const pagerLines = await page.locator("nav div.whitespace-nowrap").evaluate((d) => Math.round(d.getBoundingClientRect().height));
    expect(navHeight <= 53 && pagerLines <= 30, `nav ${navHeight}px, pager ${pagerLines}px`);
    if (width < 1080) {
      const titleTop = await page.locator("[data-page=detail] h1").evaluate((h) => h.getBoundingClientRect().top);
      const railTop = await page.locator("[data-page=detail] > aside").evaluate((a) => a.getBoundingClientRect().top);
      expect(titleTop < railTop, "title comes before the rail");
    }
    await shot(`${width} detail`);
  });
}
await page.setViewportSize({ width: 1440, height: 900 });

// =============================================================================
section = "looks";
log("\nLooks");
const lookOf = () => page.evaluate(() => document.documentElement.dataset.look ?? "original");
/** The look once it settles on `want` (a choice applies on the next render), or what it is after 2s. */
const lookBecomes = async (want) => {
  for (let i = 0; i < 20 && (await lookOf()) !== want; i++) await page.waitForTimeout(100);
  return lookOf();
};
const prefs = () => fetch(`${server.url}/api/preferences`, { headers: { "x-pile-token": TOKEN } }).then((r) => r.json());
for (const look of ["signal", "paper", "colour"]) {
  await check(`${look}: ?look= applies it, inbox and PR page render`, async () => {
    await page.goto(`${server.url}/?look=${look}#/`);
    await page.waitForSelector("[data-page=inbox]:not([data-partial])");
    expect((await lookOf()) === look, `look is ${await lookOf()}`);
    expect(await noHorizontalScroll(), "inbox scrolls sideways");
    await shot(`${look} inbox`);
    await page.click('[data-row="pr-101"]');
    await detailReady();
    expect((await lookOf()) === look, "kept on the PR page");
    expect((await page.locator("[data-page=detail]").getAttribute("data-tone")) === "red", "the page knows its state");
    await shot(`${look} detail`);
  });
}
await check("looks: chosen in the account menu, saved, and kept after a reload", async () => {
  await page.goto(`${server.url}/?look=signal#/`);
  await page.waitForSelector("[data-page=inbox]");
  await page.click('[aria-label="Account and settings"]');
  await page.locator("[data-look-picker] [role=radio]", { hasText: "Paper" }).click();
  expect((await lookBecomes("paper")) === "paper", "applied at once");
  expect(!page.url().includes("look="), "the URL no longer overrides it");
  for (let i = 0; i < 20 && (await prefs()).look !== "paper"; i++) await page.waitForTimeout(100);
  expect((await prefs()).look === "paper", "saved");
  await shot("menu with the look picker");
  // (A real reload: the query string makes it one even though the fragment is the same.)
  await load("#/");
  await page.waitForSelector("[data-page=inbox]");
  expect((await page.evaluate(() => document.documentElement.outerHTML.slice(0, 300))).includes('data-look="paper"'), "the server writes it into the page");
  expect((await lookOf()) === "paper", "kept after a reload");
  await page.click('[aria-label="Account and settings"]');
  await page.locator("[data-look-picker] [role=radio]", { hasText: "Original" }).click();
  expect((await lookBecomes("original")) === "original", "back to the original");
  for (let i = 0; i < 20 && (await prefs()).look !== "original"; i++) await page.waitForTimeout(100);
  await page.keyboard.press("Escape");
});
await check("looks: PILE_LOOK applies when none is saved; a saved one wins", async () => {
  const reload = async (q = "") => {
    await page.goto(`${server.url}/?reload=${++loads}${q}#/`);
    await page.waitForSelector("[data-page=inbox]");
  };
  await setState("clearLook=1&look=colour");
  await reload();
  expect((await lookOf()) === "colour", `PILE_LOOK applies, got ${await lookOf()}`);
  await fetch(`${server.url}/api/preferences`, { method: "PATCH", headers: { "x-pile-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify({ look: "original" }) });
  await reload();
  expect((await lookOf()) === "original", `a saved look wins, got ${await lookOf()}`);
  await setState("clearLook=1&look=");
  await reload();
  expect((await lookOf()) === "original", "no look without the flag");
  await reload("&look=nope");
  expect((await lookOf()) === "original", "an unknown name falls through");
});

await check("no console errors during the run", async () => {
  expect(consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
});

const failed = results.filter((r) => !r.ok);
writeFileSync(join(OUT, "results.json"), JSON.stringify({ results, consoleErrors }, null, 2));
log(`\n${results.length - failed.length}/${results.length} checks passed, ${shots} screenshots in ${OUT}`);
await browser.close();
await server.close();
process.exit(failed.length ? 1 : 0);
