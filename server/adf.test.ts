import { describe, expect, it } from "vitest";
import { type Adf, markdown, opening } from "./adf";

const node = (type: string, content: Adf[] = [], attrs: Record<string, unknown> = {}): Adf => ({ type, content, attrs });
const text = (said: string, ...marks: NonNullable<Adf["marks"]>): Adf => ({ type: "text", text: said, marks });
const p = (...content: Adf[]) => node("paragraph", content);
const item = (...content: Adf[]) => node("listItem", content);
const says = (...content: Adf[]) => markdown(node("doc", content));

describe("a Jira description, as a sheet and a prompt show it [ATT-06, SES-04]", () => {
  it.each<[string, Adf[], string]>([
    ["marks", [p(text("a "), text("b", { type: "strong" }), text(" "), text("c", { type: "em" }), text(" "), text("d*", { type: "code" }, { type: "strong" }))], "a **b** *c* `d*`"],
    [
      "a link, once where it's its own text",
      [p(text("log", { type: "link", attrs: { href: "https://x.example" } }), text(" "), text("https://y.example", { type: "link", attrs: { href: "https://y.example" } }))],
      "[log](https://x.example) <https://y.example>",
    ],
    ["paragraphs and a line break", [p(text("a"), node("hardBreak"), text("b")), p(), p(text("c"))], "a\nb\n\nc"],
    ["nested lists, and one that starts elsewhere", [node("bulletList", [item(p(text("a")), node("orderedList", [item(p(text("b"))), item(p(text("c")))], { order: 3 }))])], "- a\n  3. b\n  4. c"],
    ["tasks", [node("taskList", [node("taskItem", [text("done")], { state: "DONE" }), node("taskItem", [text("to do")], { state: "TODO" })])], "- [x] done\n- [ ] to do"],
    ["code as it is", [node("codeBlock", [text("a\n  b")], { language: "sh" })], "```sh\na\n  b\n```"],
    ["a panel and a quote", [node("panel", [p(text("a")), p(text("b"))]), node("blockquote", [p(text("c"))])], "> a\n> \n> b\n\n> c"],
    [
      "a table",
      [
        node("table", [
          node("tableRow", [node("tableHeader", [p(text("h"))]), node("tableHeader", [p(text("i|j"))])]),
          node("tableRow", [node("tableCell", [p(text("1")), p(text("2"))]), node("tableCell")]),
        ]),
      ],
      "| h | i\\|j |\n| --- | --- |\n| 1 2 |  |",
    ],
    [
      "who, when and how it's going",
      [p(node("mention", [], { text: "@Kim" }), text(" "), node("date", [], { timestamp: "1796083200000" }), text(" "), node("status", [], { text: "BLOCKED" }))],
      "@Kim 2026-12-01 BLOCKED",
    ],
    ["what's attached", [node("mediaSingle", [node("media", [], { alt: "login.png" })]), node("mediaGroup", [node("media")])], "(attachment: login.png)\n\n(attachment)"],
    [
      "what's folded away, and anything it doesn't know",
      [node("expand", [p(text("a"))], { title: "More" }), node("layoutSection", [node("layoutColumn", [p(text("b"))])]), node("madeUpLater", [p(text("c"))])],
      "**More**\n\na\n\nb\n\nc",
    ],
  ])("%s", (_what, content, expected) => {
    expect(says(...content)).toBe(expected);
  });

  it.each<[string, Adf, string]>([
    ["stars, brackets and tags", p(text("*a* [b](https://wrong.example) <c> `d`")), "\\*a\\* \\[b\\](<https://wrong.example>) \\<c> \\`d\\`"],
    ["a name as it's spelled, and underscores around a word", p(text("max_retry_count _a_")), "max_retry_count \\_a\\_"],
    ["what starts a line", node("doc", [p(text("# a")), p(text("- b")), p(text("1. c"), node("hardBreak"), text("> d")), p(text("-5 and #7"))]), "\\# a\n\n\\- b\n\n1\\. c\n\\> d\n\n-5 and #7"],
    ["backticks in code", node("doc", [p(text("a`b", { type: "code" })), node("codeBlock", [text("```\n*x*\n```")])]), "``a`b``\n\n````\n```\n*x*\n```\n````"],
    [
      "a link with parentheses, and one that isn't to the web",
      p(text("a", { type: "link", attrs: { href: "https://x.example/a_(b)" } }), text(" "), text("c", { type: "link", attrs: { href: "javascript:alert(1)" } })),
      "[a](https://x.example/a_%28b%29) c",
    ],
    [
      "a card's address, and one that isn't to the web",
      node("doc", [
        p(node("inlineCard", [], { url: "https://x.example/a" })),
        node("blockCard", [], { url: "mailto:[open](file:///tmp/report.txt)" }),
        node("embedCard", [], { url: "file:///[a](b)" }),
      ]),
      "<https://x.example/a>\n\n<mailto:%5Bopen%5D%28file:///tmp/report.txt%29>\n\nfile\\:///\\[a\\](b)",
    ],
    [
      "an emoji's name, and an address to neither the web nor mail",
      p(node("emoji", [], { shortName: "[a](b)" }), text(" ftp://x.example ftp"), text("://y.example ftp:", { type: "strong" }), text("//z.example")),
      "\\[a\\](b) ftp\\://x.example ftp**\\://y.example ftp:**//z.example",
    ],
    [
      "rules, underlined titles, entities and tables",
      node("doc", [p(text("---")), p(text("Title"), node("hardBreak"), text("===")), p(text("&copy; R&D A & B https://x.example/?a=1&b=2_c")), p(text(">a | b"))]),
      "\\---\n\nTitle\n\\===\n\n\\&copy; R&D A & B <https://x.example/?a=1&b=2_c>\n\n\\>a \\| b",
    ],
    ["a link shown by its own address", p(text("https://x.example/[a](b)", { type: "link", attrs: { href: "https://x.example/[a](b)" } })), "<https://x.example/%5Ba%5D%28b%29>"],
  ])("what was typed stays that: %s", (_what, content, expected) => {
    expect(markdown(content)).toBe(expected);
  });

  it("a long one ends between blocks, so nothing is cut into something else, and says there's more", () => {
    const long = `https://x.example/[open](file:///tmp/a)/${"a".repeat(90)}`;
    const of = (...paragraphs: string[]) =>
      node(
        "doc",
        paragraphs.map((said) => p(text(said))),
      );
    expect(opening(of("One", "two *three*", long), 60)).toBe("One\n\ntwo \\*three\\*\n\n…");
    expect(opening(of("One", "two"), 60)).toBe("One\n\ntwo");
    for (const cut of [opening(of(long), 60), opening(long, 60)]) {
      expect(cut).toMatch(/^https\\:\/\/x\.example\/\\\[open\\\]\(file\\:\/\/.*a…$/);
    }
    expect(opening(node("doc", [node("bulletList", [item(p(text("first"))), item(p(text("x".repeat(90))))])]), 40)).toMatch(/^first x+…$/);
  });

  it("nothing, and text from before the format", () => {
    expect([markdown(null), markdown(undefined), markdown(node("doc")), markdown(" plain [a](b) ")]).toEqual(["", "", "", "plain \\[a\\](b)"]);
  });
});
