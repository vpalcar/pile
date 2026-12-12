import { describe, expect, it } from "vitest";
import { assetReference, cursorAfter, localLinksToUrls, movedCursor, placeholder, renderDraft, withoutPlaceholders, withoutReference } from "../src/lib/draft";

const urlFor = (name: string) => `/api/draft/assets/${name}?branch=b&token=t`;

describe("local links in a draft", () => {
  it("point at the server for the draft's files, and nothing else", () => {
    const body = "![shot](./shot-a1.png) and [again](./shot-a1.png), [other](./other.png), ![remote](https://x.test/shot-a1.png)";
    expect(localLinksToUrls(body, ["shot-a1.png"], urlFor)).toBe(
      "![shot](/api/draft/assets/shot-a1.png?branch=b&token=t) and [again](/api/draft/assets/shot-a1.png?branch=b&token=t), [other](./other.png), ![remote](https://x.test/shot-a1.png)",
    );
  });

  it("match names exactly, dots and all", () => {
    expect(localLinksToUrls("![x](./a-b.png) ![y](./aXb.png)", ["a-b.png"], urlFor)).toContain("![y](./aXb.png)");
    expect(localLinksToUrls("![y](./aXpng)", ["a.png"], urlFor)).toBe("![y](./aXpng)");
  });
});

describe("the preview", () => {
  it("renders markdown with images from the draft and videos as players", () => {
    const html = renderDraft("# Title\n\nline one\nline two\n\n![shot](./shot.png)\n\n![demo](./demo.mp4)\n", ["shot.png", "demo.mp4"], urlFor);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("line one<br>line two");
    expect(html).toContain('<img src="/api/draft/assets/shot.png?branch=b&token=t"');
    expect(html).toContain('<video src="/api/draft/assets/demo.mp4?branch=b&token=t" controls');
  });

  it("leaves safety to the sanitizer but doesn't let an alt text or link break out of its attribute", () => {
    const html = renderDraft('![a" onerror="x](./s.png "t\\" onload=\\"y")', ["s.png"], urlFor);
    // Quotes in the text stay inside their attributes: the tag has only src, alt and title.
    expect(html.trim()).toMatch(/^<p><img src="[^"]*" alt="[^"]*" title="[^"]*"><\/p>$/);
  });
});

describe("references", () => {
  it("are plain for images and on their own lines for videos", () => {
    expect(assetReference({ name: "a.png", kind: "image" }, "My [shot]")).toBe("![My shot](./a.png)");
    expect(assetReference({ name: "a.mp4", kind: "video" }, "demo")).toBe("\n![demo](./a.mp4)\n");
  });

  it("go from the body with their file, without leaving a gap", () => {
    expect(withoutReference("one\n\n![shot](./a.png)\n\ntwo\n![x](./b.png)", "a.png")).toBe("one\n\ntwo\n![x](./b.png)");
    expect(withoutReference("![x](./a.png)", "b.png")).toBe("![x](./a.png)");
    expect(withoutReference("![x](./a.png)\ntext", "a.png")).toBe("text");
    expect(withoutReference("one\n\n![demo](./a.mp4)\n\ntwo", "a.mp4")).toBe("one\n\ntwo");
  });

  it("go from the middle of a sentence without splitting it", () => {
    expect(withoutReference("See ![x](./a.png) for the error.", "a.png")).toBe("See for the error.");
    expect(withoutReference("A\nB ![x](./a.png)\nC", "a.png")).toBe("A\nB\nC");
  });

  it("are the same however the file name is spelled in the regex", () => {
    expect(withoutReference("![x](./a.b.png) ![y](./aXb.png)", "a.b.png")).toBe(" ![y](./aXb.png)");
  });
});

describe("upload placeholders", () => {
  it("aren't part of the saved description", () => {
    expect(withoutPlaceholders("Intro\n![Uploading my $1 shot.png…](uploading-3)\nmore")).toBe("Intro\nmore");
    expect(withoutPlaceholders("![a](./a.png) and ![Uploading x.png…](uploading-1)")).toBe("![a](./a.png) and ");
  });
});

describe("movedCursor (the cursor through a change the page makes)", () => {
  it("stays put before the change, moves with the text after it, and lands after an insertion at it", () => {
    const before = "intro\n![Uploading a.png…](uploading-1)\nmore";
    const after = "intro\n![a](./a-123456.png)\nmore";
    // Typing at the end while the file goes up: the cursor stays at the end of "more".
    expect(movedCursor(before, after, before.length)).toBe(after.length);
    // In "intro", before the swap: unmoved.
    expect(movedCursor(before, after, 3)).toBe(3);
    // A placeholder inserted at the cursor: the cursor ends up after it.
    expect(movedCursor("ab", "a![x](uploading-1)\nb", 1)).toBe("a![x](uploading-1)\n".length);
    // Inside the replaced text: to the end of what changed.
    expect(movedCursor(before, after, 12)).toBe("intro\n![a](./a-123456.png".length);
  });
});

describe("upload placeholders", () => {
  it("are never saved, whatever the file is called", () => {
    for (const name of ["shot.png", "shot [final].png", "a]b.png", "[x].mp4", "two\nlines].png", "]].png"]) {
      const body = `Before\n${placeholder(name, 3)}\nAfter`;
      expect(withoutPlaceholders(body), name).toBe("Before\nAfter");
    }
    expect(placeholder("a]b [c].png", 1)).toBe("![Uploading a b  c .png…](uploading-1)");
  });
});

describe("cursorAfter", () => {
  it("leaves the cursor alone when the page's change changed nothing (a placeholder already deleted)", () => {
    expect(cursorAfter("typed on", "typed on", 3, 3)).toBeNull();
    expect(cursorAfter("a![x](uploading-1)\nb", "a![x](./x-1.png)\nb", 21, 21)).toEqual([19, 19]);
  });
});
