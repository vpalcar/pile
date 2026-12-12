import type { HighlighterCore, ThemedToken } from "shiki/core";

/**
 * Syntax highlighting with Shiki's JavaScript regex engine (no WASM). Grammars load
 * on first use, each as its own chunk.
 */

const LANGS: Record<string, () => Promise<unknown>> = {
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  javascript: () => import("@shikijs/langs/javascript"),
  jsx: () => import("@shikijs/langs/jsx"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  json5: () => import("@shikijs/langs/json5"),
  css: () => import("@shikijs/langs/css"),
  scss: () => import("@shikijs/langs/scss"),
  less: () => import("@shikijs/langs/less"),
  html: () => import("@shikijs/langs/html"),
  vue: () => import("@shikijs/langs/vue"),
  svelte: () => import("@shikijs/langs/svelte"),
  markdown: () => import("@shikijs/langs/markdown"),
  mdx: () => import("@shikijs/langs/mdx"),
  yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"),
  ini: () => import("@shikijs/langs/ini"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  go: () => import("@shikijs/langs/go"),
  rust: () => import("@shikijs/langs/rust"),
  java: () => import("@shikijs/langs/java"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  swift: () => import("@shikijs/langs/swift"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  php: () => import("@shikijs/langs/php"),
  sql: () => import("@shikijs/langs/sql"),
  graphql: () => import("@shikijs/langs/graphql"),
  prisma: () => import("@shikijs/langs/prisma"),
  xml: () => import("@shikijs/langs/xml"),
  hcl: () => import("@shikijs/langs/hcl"),
  lua: () => import("@shikijs/langs/lua"),
  elixir: () => import("@shikijs/langs/elixir"),
  dart: () => import("@shikijs/langs/dart"),
  scala: () => import("@shikijs/langs/scala"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  makefile: () => import("@shikijs/langs/makefile"),
};

export const THEMES = { dark: "pile-dark", light: "pile-light" } as const;

let highlighter: Promise<HighlighterCore> | null = null;
const loaded = new Map<string, Promise<boolean>>();

function getHighlighter(): Promise<HighlighterCore> {
  // Shiki itself loads on first use, so it never delays the first paint.
  highlighter ??= Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    import("@shikijs/themes/one-dark-pro"),
    import("@shikijs/themes/one-light"),
  ]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, dark, light]) =>
    createHighlighterCore({
      themes: [
        // Keep the grammar colors, drop the theme background so the diff colors show.
        { ...dark.default, name: THEMES.dark, bg: "transparent" },
        { ...light.default, name: THEMES.light, bg: "transparent" },
      ],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    }),
  );
  return highlighter;
}

async function ensureLanguage(lang: string): Promise<boolean> {
  if (!LANGS[lang]) return false;
  if (!loaded.has(lang)) {
    loaded.set(
      lang,
      Promise.all([getHighlighter(), LANGS[lang]()])
        .then(async ([h, mod]) => {
          await h.loadLanguage((mod as { default: Parameters<HighlighterCore["loadLanguage"]>[0] }).default);
          return true;
        })
        .catch(() => false),
    );
  }
  return loaded.get(lang)!;
}

/**
 * In a diff, red means "deleted". Syntax themes color properties, tags and headings
 * red too, which reads as deletions on added lines, so those become amber.
 */
function calm(color: string | undefined, replacement: string): string | undefined {
  const m = color?.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
  if (!m) return color;
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min || max !== r) return color;
  const saturation = (max - min) / (1 - Math.abs(max + min - 1));
  const hue = (60 * ((g - b) / (max - min)) + 360) % 360;
  return saturation > 0.35 && (hue < 22 || hue > 335) ? replacement : color;
}

export type Token = { content: string; dark?: string; light?: string };

const toTokens = (line: ThemedToken[]): Token[] =>
  line.map((token) => ({
    content: token.content,
    dark: calm(token.htmlStyle?.["--shiki-dark"] ?? token.color, "#e5a56b"),
    light: calm(token.htmlStyle?.["--shiki-light"], "#a35f0a"),
  }));

/**
 * Tokens per line for a block of code. Lines are highlighted together so multi-line
 * constructs (strings, comments) color correctly. Returns null for plain text.
 */
export async function highlightLines(lines: string[], lang: string | null): Promise<Token[][] | null> {
  if (!lang || lines.length === 0 || !(await ensureLanguage(lang))) return null;
  const h = await getHighlighter();
  try {
    const result = h.codeToTokens(lines.join("\n"), {
      lang,
      themes: { dark: THEMES.dark, light: THEMES.light },
      defaultColor: false,
    });
    return result.tokens.map(toTokens);
  } catch {
    return null;
  }
}

/**
 * The same as highlightLines, a chunk at a time, with what's open carried from one chunk
 * to the next (the highlighter's grammar state), and `between` awaited before each: a
 * long file doesn't hold the page for one long stretch.
 */
export async function highlightLinesChunked(lines: string[], lang: string | null, between: () => Promise<void>, chunk = 200): Promise<Token[][] | null> {
  if (!lang || lines.length === 0 || !(await ensureLanguage(lang))) return null;
  const h = await getHighlighter();
  const out: Token[][] = [];
  let state: Parameters<HighlighterCore["codeToTokens"]>[1]["grammarState"];
  try {
    for (let i = 0; i < lines.length; i += chunk) {
      if (i > 0) await between();
      // (A CRLF line's "\r" off, as a one-pass highlight drops it.)
      const result = h.codeToTokens(lines.slice(i, i + chunk).map((l) => l.replace(/\r$/, "")).join("\n"), {
        lang,
        themes: { dark: THEMES.dark, light: THEMES.light },
        defaultColor: false,
        ...(state && { grammarState: state }),
      });
      // (No state to carry on with: starting the rest afresh would lose what's open,
      // so nothing; the caller highlights hunk by hunk.)
      if (!result.grammarState && i + chunk < lines.length) return null;
      state = result.grammarState;
      out.push(...result.tokens.map(toTokens));
    }
  } catch {
    return null;
  }
  return out;
}

/**
 * Tokens for separate blocks of one file (a diff's hunks), each highlighted on its own:
 * the lines between them aren't there, so state like an open comment must not carry
 * across (a comment closed in a hidden gap would color everything below it).
 */
export async function highlightBlocks(blocks: string[][], lang: string | null): Promise<Array<Token[][] | null>> {
  return Promise.all(blocks.map((lines) => highlightLines(lines, lang)));
}

