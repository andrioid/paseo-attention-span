// Atlassian's document format, by its published schema (@atlaskit/adf-schema), as Markdown for prompts and sheets. Pure.

export interface Adf {
  type?: string;
  text?: string;
  content?: Adf[];
  attrs?: Record<string, unknown>;
  marks?: { type?: string; attrs?: { href?: string } }[];
}

const children = ({ content }: Adf): Adf[] => content ?? [];
const text = (node: Adf, name: string): string => (typeof node.attrs?.[name] === "string" ? node.attrs[name] : "");
const indented = (block: string, by: string) => block.replace(/\n(?=.)/g, `\n${by}`);

const WRAPS = new Map([
  ["strong", "**"],
  ["em", "*"],
  ["strike", "~~"],
]);

// What someone typed, so that Markdown doesn't read it as its own: their stars are stars, and their brackets no link. Underscores
// within a word mean nothing to it, as in a name.
const escaped = (said: string) => said.replace(/[\\`*[\]<|~]|&(?=#?\w*(?:;|$))|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&").replace(/:(?=\/\/)|(?<=\bxmpp):|(?<=\bwww)\./gi, "\\$&");
// With the web's addresses as links, less what ends a sentence.
const literal = (said: string) =>
  said
    .split(/(https?:\/\/[^\s<>"`\\|[\]]*[^\s<>"`\\|[\]().,;:!?'*_~])/i)
    .map((part, at) => (at % 2 ? `<${part}>` : escaped(part)))
    .join("");
// The same at the start of a line, for what would be a heading, quote, list or rule there, or code by how far in it is.
const lineStarts = (block: string) =>
  block.replace(/^[^\S\n]+/gm, "").replace(/^(?:(\d{1,9})(?=[.)](?:\s|$))|(?=>|#{1,6}(?:\s|$)|[+-](?:\s|$)|[-=]+[^\S\n]*$))/gm, (_, number?: string) => `${number ?? ""}\\`);
// A name or address from a node's own attributes, on one line.
const label = (said: string) => literal(said.replace(/\s+/g, " ").trim());

// Around text that has backticks of its own, more of them.
const fence = (said: string, least: number) => "`".repeat(Math.max(least, ...(said.match(/`+/g) ?? []).map((run) => run.length + 1)));
function code(typed: string): string {
  const said = typed.replace(/\s*\n\s*/g, " ");
  const ticks = fence(said, 1);
  const pad = said.startsWith("`") || said.endsWith("`") ? " " : "";
  return `${ticks}${pad}${said}${pad}${ticks}`;
}

// Only to the web and to mail, with nothing left in it that Markdown reads.
const address = (href: string | undefined) =>
  href && /^(?:https?:|mailto:)/i.test(href) ? href.replace(/[\s()<>\\[\]`*|]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`) : undefined;

// A link shown by its address; one that leads elsewhere is just its text.
function card(node: Adf): string {
  const url = text(node, "url");
  const to = address(url);
  return to ? `<${to}>` : label(url);
}

// A run of text with its marks; code has no others within it.
function marked({ text: said = "", marks = [] }: Adf): string {
  const has = new Set(marks.map(({ type }) => type));
  const wraps = [...WRAPS].flatMap(([mark, wrap]) => (has.has(mark) && said.trim() ? [wrap] : []));
  const href = marks.find(({ type }) => type === "link")?.attrs?.href;
  const to = address(href);
  if (to && href === said) return `<${to}>`;
  const shown = has.has("code") ? code(said) : wraps.reduce((inner, wrap) => `${wrap}${inner}${wrap}`, to ? escaped(said) : literal(said));
  return to ? `[${shown}](${to})` : shown;
}

const day = (timestamp: string) => (Number.isFinite(Number(timestamp)) && timestamp ? new Date(Number(timestamp)).toISOString().slice(0, 10) : "");

// What stands in a line.
const INLINE = new Map<string, (node: Adf) => string>([
  ["text", marked],
  ["hardBreak", () => "\n"],
  ["mention", (node) => label(text(node, "text")) || "@someone"],
  ["emoji", (node) => label(text(node, "text") || text(node, "shortName"))],
  ["status", (node) => label(text(node, "text"))],
  ["date", (node) => day(text(node, "timestamp"))],
  ["inlineCard", card],
  ["mediaInline", (node) => `(attachment${text(node, "alt") ? `: ${label(text(node, "alt"))}` : ""})`],
]);

// Two runs make no address or code between them that neither is.
const seam = (before: string, next: string) => (before.endsWith("`") && next.startsWith("`") ? " " : /:\/?$/.test(before) && next.startsWith("/") ? "\\" : "");
const line = (nodes: Adf[]): string =>
  nodes.reduce((before, node) => {
    const next = INLINE.get(node.type ?? "")?.(node) ?? line(children(node));
    return `${before}${seam(before, next)}${next}`;
  }, "");

// A list's items, each with its blocks under its mark.
const list = (node: Adf, mark: (item: Adf, at: number) => string): string =>
  children(node)
    .map((item, at) => `${mark(item, at)} ${indented(blocks(children(item)).join("\n"), "  ")}`)
    .join("\n");
const ticked = (item: Adf) => `- [${item.attrs?.state === "DONE" || item.attrs?.state === "DECIDED" ? "x" : " "}]`;

function table(node: Adf): string {
  const rows = children(node).map((row) =>
    children(row).map((cell) =>
      blocks(children(cell))
        .join(" ")
        .replace(/\s*\n\s*/g, " ")
        .replace(/(?<!\\)\|/g, "\\|"),
    ),
  );
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const [head = [], ...rest] = rows;
  return [row(head), row(head.map(() => "---")), ...rest.map(row)].join("\n");
}

function codeBlock(node: Adf): string {
  const said = children(node)
    .map(({ text: run = "" }) => run)
    .join("");
  const ticks = fence(said, 3);
  return `${ticks}${text(node, "language").replace(/[\s`]/g, "")}\n${said}\n${ticks}`;
}

const quoted = (node: Adf) => blocks(children(node)).join("\n\n").replace(/^/gm, "> ");

// What stands on its own.
const BLOCK = new Map<string, (node: Adf) => string>([
  ["paragraph", (node) => lineStarts(line(children(node)))],
  ["heading", (node) => `${"#".repeat(Math.min(6, Math.max(1, Number(node.attrs?.level) || 1)))} ${line(children(node)).replace(/\s*\n\s*/g, " ")}`],
  ["bulletList", (node) => list(node, () => "-")],
  ["orderedList", (node) => list(node, (_, at) => `${(Number(node.attrs?.order) || 1) + at}.`)],
  ["taskList", (node) => list(node, ticked)],
  ["decisionList", (node) => list(node, ticked)],
  ["codeBlock", codeBlock],
  ["blockquote", quoted],
  ["panel", quoted],
  ["table", table],
  ["rule", () => "---"],
  ["blockCard", card],
  ["embedCard", card],
  ["media", (node) => `(attachment${text(node, "alt") ? `: ${label(text(node, "alt"))}` : ""})`],
]);

// Neighbours in a line make one block; a container it doesn't know, like a layout, is what's in it, under its title.
function blocks(nodes: Adf[]): string[] {
  const found: string[] = [];
  let run: Adf[] = [];
  const end = () => {
    if (run.length) found.push(lineStarts(line(run)));
    run = [];
  };
  for (const node of nodes) {
    const type = node.type ?? "";
    const block = BLOCK.get(type);
    if (INLINE.has(type)) {
      run.push(node);
      continue;
    }
    end();
    if (block) found.push(block(node));
    else found.push(text(node, "title") ? `**${label(text(node, "title"))}**` : "", ...blocks(children(node)));
  }
  end();
  return found.filter((block) => block.trim());
}

// Text from before the format is what was typed.
export function markdown(document: Adf | string | null | undefined): string {
  if (!document || typeof document === "string") return lineStarts(literal((document ?? "").trim()));
  return blocks([document]).join("\n\n").trim();
}

// What was typed, with nothing made of it.
const plain = (node: Adf): string =>
  node.text ??
  (node.type === "hardBreak"
    ? "\n"
    : children(node)
        .map(plain)
        .join(node.type === "paragraph" || node.type === "heading" ? "" : " "));

// Its start, in whole blocks: cut anywhere else, half a link or code would be read as something else. A first block that's too
// long is cut as typed.
export function opening(document: Adf | string | null | undefined, max: number): string {
  const whole = markdown(document);
  if (whole.length <= max || !document) return whole;
  const start = (said: string) => `${lineStarts(escaped(said.trim().slice(0, max).trimEnd()))}…`;
  if (typeof document === "string") return start(document);
  const fit: string[] = [];
  let room = max;
  for (const block of blocks([document])) {
    room -= block.length + 2;
    if (room < 0) break;
    fit.push(block);
  }
  return fit.length ? `${fit.join("\n\n")}\n\n…` : start(plain(document));
}
