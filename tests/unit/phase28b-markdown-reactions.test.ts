import { describe, expect, it } from "vitest";
import {
  extractMarkdownImageUrls,
  extractMentionIdentifiers,
  findMentionSpans,
  isSafeMarkdownHref,
  isValidReactionEmoji,
  REACTION_EMOJIS,
  stripMarkdownForSnippet,
  unescapeMentionMarkdown,
} from "@prood/domain";
import { toggleMarkdownChecklistLine } from "../../apps/web/src/markdown-render.js";

describe("Phase 28 PR-B: domain Markdown & reaction helpers", () => {
  it("validates only the fixed 8 reaction emojis", () => {
    expect(REACTION_EMOJIS).toHaveLength(8);
    for (const emoji of REACTION_EMOJIS) {
      expect(isValidReactionEmoji(emoji)).toBe(true);
    }
    expect(isValidReactionEmoji("👍")).toBe(false);
    expect(isValidReactionEmoji("fire")).toBe(false);
    expect(isValidReactionEmoji("")).toBe(false);
    expect(isValidReactionEmoji(null)).toBe(false);
    expect(isValidReactionEmoji(undefined)).toBe(false);
  });

  it("extracts Markdown image URLs while ignoring fenced and inline code", () => {
    const md = [
      'Intro ![first](/api/v1/attachments/att_001) and ![second](https://evil.example/x.png "Title").',
      "Angle ![third](</api/v1/attachments/att_002> 'hint')",
      "Inline `![ignored-inline](/api/v1/attachments/att_999)` here.",
      "```md",
      "![ignored-fence](https://evil.example/fence.png)",
      "```",
      "~~~",
      "![ignored-tilde](data:image/png;base64,abc)",
      "~~~",
      "Nested [label ![fourth](/api/v1/attachments/att_003)](https://example.com)",
      "After ![fifth](https://example.com/a_(b).png)",
      "Broken ![nope](unclosed",
    ].join("\n");

    expect(extractMarkdownImageUrls(md)).toEqual([
      "/api/v1/attachments/att_001",
      "https://evil.example/x.png",
      "/api/v1/attachments/att_002",
      "/api/v1/attachments/att_003",
      "https://example.com/a_(b).png",
    ]);
  });

  it("closes all 4 ADR-0004 parser-differential bypasses and reference-style images", () => {
    // 1. CR-only tilde fence
    expect(
      extractMarkdownImageUrls("~~~\r~~~\r![x](https://evil.example/cr.png)"),
    ).toEqual(["https://evil.example/cr.png"]);

    // 2. Inline code span cannot cross blank lines
    expect(
      extractMarkdownImageUrls("`a\n\n![x](https://evil.example/span.png)\n\nb`"),
    ).toEqual(["https://evil.example/span.png"]);

    // 3. Parenthesized titles and unquoted trailing tokens
    expect(
      extractMarkdownImageUrls(
        "![t](https://evil.example/p.png (title)) ![u](/api/v1/attachments/att_u foo)",
      ),
    ).toEqual(["https://evil.example/p.png", "/api/v1/attachments/att_u"]);

    // 4. Escaped ] before (
    expect(
      extractMarkdownImageUrls("![a\\](https://evil.example/esc.png)"),
    ).toEqual(["https://evil.example/esc.png"]);

    // 5. Reference-style image definitions
    expect(
      extractMarkdownImageUrls(
        "![logo][ref1]\n\n[ref1]: https://evil.example/ref.png",
      ),
    ).toEqual(["https://evil.example/ref.png"]);
  });

  it("scans pathological 60 KB unclosed Markdown strings in linear O(N) time", () => {
    const hostile = "![".repeat(30_000);
    const t0 = Date.now();
    expect(extractMarkdownImageUrls(hostile)).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(250);

    const t1 = Date.now();
    expect(typeof stripMarkdownForSnippet(hostile)).toBe("string");
    expect(Date.now() - t1).toBeLessThan(250);
  });

  it("allows only safe href schemes with valid hosts and rejects dangerous URLs", () => {
    expect(isSafeMarkdownHref("https://example.com/path?a=1")).toBe(true);
    expect(isSafeMarkdownHref("http://localhost:3000/test")).toBe(true);
    expect(isSafeMarkdownHref("mailto:alice@example.com")).toBe(true);
    expect(isSafeMarkdownHref("/api/v1/attachments/att_abc")).toBe(true);
    expect(isSafeMarkdownHref("#section-1")).toBe(true);

    expect(isSafeMarkdownHref("https://")).toBe(false);
    expect(isSafeMarkdownHref("https://a b")).toBe(false);
    expect(isSafeMarkdownHref("javascript:alert(1)")).toBe(false);
    expect(isSafeMarkdownHref("JAVASCRIPT:alert(1)")).toBe(false);
    expect(isSafeMarkdownHref("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeMarkdownHref("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeMarkdownHref("//evil.example/phish")).toBe(false);
    expect(isSafeMarkdownHref("/\\evil.example")).toBe(false);
    expect(isSafeMarkdownHref("https://example.com/\u0000bad")).toBe(false);
    expect(isSafeMarkdownHref("")).toBe(false);
  });

  it("unescapes underscore escapes inside @mentions including bold mentions while ignoring code", () => {
    const input = [
      "Ping @alice\\_bob@example.com, **@bold\\_user@example.com**, and @team\\_lead today.",
      "Keep literal \\_outside\\_ untouched.",
      "Keep `@code\\_user@example.com` untouched.",
      "```",
      "@fence\\_user@example.com",
      "```",
      "Bare email alice\\_bob@example.com stays untouched.",
    ].join("\n");

    expect(unescapeMentionMarkdown(input)).toBe(
      [
        "Ping @alice_bob@example.com, **@bold_user@example.com**, and @team_lead today.",
        "Keep literal \\_outside\\_ untouched.",
        "Keep `@code\\_user@example.com` untouched.",
        "```",
        "@fence\\_user@example.com",
        "```",
        "Bare email alice\\_bob@example.com stays untouched.",
      ].join("\n"),
    );
  });

  it("returns boundary-aware mention spans skipping bare email addresses", () => {
    const text = "Email bob@alice.com and ping @alice or **@carol@example.com**.";
    expect(findMentionSpans(text)).toEqual([
      { start: 29, end: 35, identifier: "alice" },
      { start: 41, end: 59, identifier: "carol@example.com" },
    ]);
    expect(
      extractMentionIdentifiers(
        "Email bob@alice.com, **@alice@example.com**, *@bob@example.com*, _@carol_, ~@dave~",
      ),
    ).toEqual(["alice@example.com", "bob@example.com", "carol", "dave"]);
  });

  it("ignores fenced code inside blockquotes while still validating images after the quote closes", () => {
    const quoted = [
      "> ```markdown",
      "> ![example](https://example.com/example.png)",
      "> ```",
      "",
      "> > ~~~",
      "> > ![nested](https://example.com/nested.png)",
      "> > ~~~",
      "",
      "> ```",
      "> ![unclosed-quoted](https://example.com/ignored.png)",
      "",
      "![real](https://evil.example/real.png)",
    ].join("\n");
    expect(extractMarkdownImageUrls(quoted)).toEqual([
      "https://evil.example/real.png",
    ]);
  });

  it("strips Markdown syntax cleanly while preserving snake_case identifiers", () => {
    const md =
      "# Heading\n\n> Quoted **bold** and _italic_ for @alice_bob check task_id_123 [docs](https://example.com) ![logo](/api/v1/attachments/att_1)\n- [x] Done item";
    expect(stripMarkdownForSnippet(md)).toBe(
      "Heading Quoted bold and italic for @alice_bob check task_id_123 docs logo Done item",
    );
  });

  it("toggles GFM checklist lines deterministically", () => {
    const md = "- [ ] First\n- [x] Second\nPlain line";
    expect(toggleMarkdownChecklistLine(md, 0, true)).toBe("- [x] First\n- [x] Second\nPlain line");
    expect(toggleMarkdownChecklistLine(md, 1, false)).toBe("- [ ] First\n- [ ] Second\nPlain line");
    expect(toggleMarkdownChecklistLine(md, 2, true)).toBe(md);
    expect(toggleMarkdownChecklistLine(md, 99, true)).toBe(md);
  });
});
