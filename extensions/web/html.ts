/**
 * A small, dependency-free HTML → Markdown converter for web_fetch. It aims for readable text
 * an LLM can use (headings, links, lists, code, tables), not a faithful rendering.
 *
 * Content selection: the first <main>, else the longest <article>, else <body> without
 * nav/header/footer/aside. Scripts, styles, forms and other non-content elements are dropped.
 */

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  zwj: "",
  zwnj: "",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  minus: "−",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  bull: "•",
  middot: "·",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  micro: "µ",
  para: "¶",
  sect: "§",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  le: "≤",
  ge: "≥",
  ne: "≠",
  asymp: "≈",
  infin: "∞",
  check: "✓",
  dagger: "†",
  prime: "′",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (match, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    const named = NAMED[ref.toLowerCase()];
    // Only decode a bare `&name` (no semicolon) for the common ones browsers also accept.
    if (named === undefined) return match;
    if (!match.endsWith(";") && !["amp", "lt", "gt", "quot", "nbsp"].includes(ref.toLowerCase())) return match;
    return named;
  });
}

/** Elements whose whole content is dropped. */
const DROP = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "iframe",
  "object",
  "embed",
  "canvas",
  "head",
  "select",
  "button",
  "textarea",
  "form",
  "dialog",
]);
/** Page chrome, dropped wherever it appears. */
const ALWAYS_CHROME = new Set(["nav", "aside"]);
/** Dropped only when converting a whole <body>: inside <main>/<article> they often hold the title. */
const BODY_CHROME = new Set(["header", "footer"]);
const CHROME_ROLES = /^(navigation|search|complementary|menu|menubar|dialog|banner|contentinfo)$/i;
/** class / id tokens that mark navigation and other non-content blocks. */
const CHROME_TOKENS =
  /(?:^|[\s_-])(skip-to-content|skip-link|skiplink|sr-only|visually-hidden|screen-reader-text|dropdown|navbar|sidebar|breadcrumbs?|cookie-?(?:banner|consent|notice))(?:[\s_-]|$)/i;
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const BLOCK = new Set([
  "address",
  "article",
  "aside",
  "body",
  "caption",
  "details",
  "div",
  "dl",
  "dd",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "header",
  "hgroup",
  "html",
  "main",
  "nav",
  "ol",
  "p",
  "section",
  "summary",
  "table",
  "tbody",
  "thead",
  "tfoot",
  "ul",
]);

interface Token {
  kind: "open" | "close" | "text";
  name: string;
  attrs: string;
  text: string;
  selfClosing: boolean;
}

const TAG =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;

/** Elements whose content is raw text up to their end tag (HTML's raw-text and RCDATA elements). */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes"]);

function tokenize(html: string): Token[] {
  const tokens: Token[] = [];
  const text = (t: string) => tokens.push({ kind: "text", name: "", attrs: "", text: t, selfClosing: false });
  const re = new RegExp(TAG.source, "g");
  let last = 0;
  for (let m = re.exec(html); m !== null; m = re.exec(html)) {
    const index = m.index;
    if (index > last) text(html.slice(last, index));
    last = index + m[0].length;
    if (m[2] === undefined) continue; // comment, doctype, CDATA, processing instruction
    const name = m[2].toLowerCase();
    const open = !m[1];
    tokens.push({ kind: open ? "open" : "close", name, attrs: m[3] ?? "", text: "", selfClosing: m[4] === "/" });
    // A <script> or <style> body is not markup: a "<template>" in a JS string or a "<percentage>"
    // in CSS must not open elements, or the skip depth of an enclosing element goes wrong.
    if (open && m[4] !== "/" && RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, "ig");
      close.lastIndex = last;
      const end = close.exec(html);
      const stop = end ? end.index : html.length;
      if (stop > last) text(html.slice(last, stop));
      if (end) tokens.push({ kind: "close", name, attrs: "", text: "", selfClosing: false });
      last = end ? end.index + end[0].length : html.length;
      re.lastIndex = last;
    }
  }
  if (last < html.length) text(html.slice(last));
  return tokens;
}

const PRESENCE = new Map<string, RegExp>();
const VALUE = new Map<string, RegExp>();

function hasAttr(attrs: string, name: string): boolean {
  if (attrs === "") return false;
  let re = PRESENCE.get(name);
  if (!re) {
    re = new RegExp(`(?:^|\\s)${name}(?:\\s*=|\\s|$)`, "i");
    PRESENCE.set(name, re);
  }
  return re.test(attrs);
}

function attr(attrs: string, name: string): string | undefined {
  if (attrs === "") return undefined;
  let re = VALUE.get(name);
  if (!re) {
    re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
    VALUE.set(name, re);
  }
  const m = attrs.match(re);
  if (!m) return undefined;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

/** Index range [start, end) of the tokens inside the first matching element, or undefined. */
function elementRanges(tokens: Token[], name: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (t.kind !== "open" || t.name !== name || t.selfClosing) continue;
    let depth = 1;
    let j = i + 1;
    for (; j < tokens.length && depth > 0; j++) {
      const u = tokens[j] as Token;
      if (u.name !== name) continue;
      if (u.kind === "open" && !u.selfClosing) depth++;
      else if (u.kind === "close") depth--;
    }
    ranges.push([i + 1, depth === 0 ? j - 1 : j]);
    i = j - 1;
  }
  return ranges;
}

function textLength(tokens: Token[], [start, end]: [number, number]): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    const t = tokens[i] as Token;
    if (t.kind === "text") n += t.text.trim().length;
  }
  return n;
}

export interface Converted {
  title?: string;
  markdown: string;
}

export function htmlToMarkdown(html: string, baseUrl?: string): Converted {
  const all = tokenize(html);
  const titleRange = elementRanges(all, "title")[0];
  const title = titleRange
    ? decodeEntities(
        all
          .slice(...titleRange)
          .map((t) => t.text)
          .join(""),
      )
        .replace(/\s+/g, " ")
        .trim() || undefined
    : undefined;

  let tokens: Token[];
  let dropChrome = false;
  const main = elementRanges(all, "main")[0];
  const articles = elementRanges(all, "article");
  if (main && textLength(all, main) > 0) {
    tokens = all.slice(...main);
  } else if (articles.length > 0) {
    const best = articles.reduce((a, b) => (textLength(all, b) > textLength(all, a) ? b : a));
    tokens = all.slice(...best);
  } else {
    const body = elementRanges(all, "body")[0];
    tokens = body ? all.slice(...body) : all;
    dropChrome = true;
  }
  return { title, markdown: render(tokens, baseUrl, dropChrome) };
}

function isChrome(t: Token, atBody: boolean): boolean {
  if (DROP.has(t.name) || ALWAYS_CHROME.has(t.name) || (atBody && BODY_CHROME.has(t.name))) return true;
  if (t.attrs === "") return false;
  if (hasAttr(t.attrs, "hidden") || attr(t.attrs, "aria-hidden") === "true") return true;
  const role = attr(t.attrs, "role");
  if (role && CHROME_ROLES.test(role)) return true;
  const cls = attr(t.attrs, "class");
  const id = attr(t.attrs, "id");
  return (cls !== undefined && CHROME_TOKENS.test(cls)) || (id !== undefined && CHROME_TOKENS.test(id));
}

interface ListState {
  ordered: boolean;
  index: number;
}

function render(tokens: Token[], baseUrl: string | undefined, dropChrome: boolean): string {
  let out = "";
  let skipDepth = 0;
  let skipName = "";
  let pre = 0;
  const lists: ListState[] = [];
  let quote = 0;
  const QUOTE_OPEN = "\uE000";
  const QUOTE_CLOSE = "\uE001";
  const links: { href?: string; start: number }[] = [];
  let row: string[] | undefined;
  let cell: number | undefined;
  let tableRows = 0;
  let rowHasHeader = false;

  const write = (s: string) => {
    out += s;
  };
  const breakLines = (n: number) => {
    // Ensure the output ends with at least n newlines (ignoring trailing spaces).
    // Work on the tail only: regexes anchored at the end of a long string are O(length).
    const cut = Math.max(0, out.length - 512);
    const head = out.slice(0, cut);
    let tail = out.slice(cut);
    // A pending blockquote opening belongs after the line breaks, not before them.
    const opens = tail.match(/\uE000*$/)?.[0] ?? "";
    tail = tail.slice(0, tail.length - opens.length).replace(/[ \t]*$/, "");
    if (head === "" && tail.replace(/[\uE000\uE001\s]/g, "").length === 0) {
      out = tail.replace(/[^\uE000\uE001]/g, "") + opens;
      return;
    }
    const have = tail.length - tail.replace(/\n+$/, "").length;
    out = head + tail + (have < n ? "\n".repeat(n - have) : "") + opens;
  };
  let opened = ""; // an emphasis marker written just now, before any text
  const emphasis = (marker: string, isOpen: boolean) => {
    if (isOpen) {
      write(marker);
      opened = marker;
      return;
    }
    if (out.endsWith(marker) && opened === marker) {
      out = out.slice(0, -marker.length); // empty: drop the pair
    } else if (out.endsWith(" ")) {
      out = `${out.slice(0, -1)}${marker} `; // keep the space outside the marker
    } else write(marker);
    opened = "";
  };
  const resolveUrl = (href: string | undefined): string | undefined => {
    if (!href) return undefined;
    const h = href.trim();
    if (/^(javascript|data|vbscript):/i.test(h) || h.startsWith("#")) return undefined;
    try {
      return baseUrl ? new URL(h, baseUrl).toString() : new URL(h).toString();
    } catch {
      return undefined;
    }
  };

  for (const t of tokens) {
    if (skipDepth > 0) {
      if (t.name === skipName) {
        if (t.kind === "open" && !t.selfClosing) skipDepth++;
        else if (t.kind === "close") skipDepth--;
      }
      continue;
    }
    if (t.kind === "text") {
      if (row && cell === undefined) continue; // whitespace between cells
      const text = decodeEntities(t.text);
      if (pre > 0) write(text);
      else {
        const collapsed = text.replace(/\s+/g, " ");
        let piece = collapsed;
        if (opened && piece.startsWith(" ")) {
          const before = out.slice(0, -opened.length);
          out = `${before}${before.endsWith(" ") || before.endsWith("\n") ? "" : " "}${opened}`; // space before the marker
          piece = piece.slice(1);
        }
        const last = out.at(-1);
        if (out === "" || last === " " || last === "\n" || last === "\uE000" || last === "\uE001")
          piece = piece.replace(/^ /, "");
        write(piece);
        if (piece !== "") opened = "";
      }
      continue;
    }
    const name = t.name;
    if (t.kind === "open" && isChrome(t, dropChrome)) {
      if (!t.selfClosing && !VOID.has(name)) {
        skipDepth = 1;
        skipName = name;
      }
      continue;
    }
    const open = t.kind === "open";

    switch (name) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        breakLines(2);
        if (open) write(`${"#".repeat(Number(name[1]))} `);
        continue;
      case "br":
        if (pre > 0) write("\n");
        else if (row) write(" ");
        else write("  \n");
        continue;
      case "hr":
        breakLines(2);
        write("---");
        breakLines(2);
        continue;
      case "pre":
        breakLines(2);
        if (open) {
          pre++;
          write("```\n");
        } else if (pre > 0) {
          pre--;
          out = out.replace(/\n*$/, "");
          write("\n```");
          breakLines(2);
        }
        continue;
      case "code":
      case "kbd":
      case "samp":
        if (pre === 0) write("`");
        continue;
      case "strong":
      case "b":
        if (pre === 0 && !row) emphasis("**", open);
        continue;
      case "em":
      case "i":
        if (pre === 0 && !row) emphasis("_", open);
        continue;
      case "blockquote":
        breakLines(2);
        if (open) {
          quote++;
          write(QUOTE_OPEN);
        } else if (quote > 0) {
          quote--;
          out = out.replace(/\s+$/, "");
          write(QUOTE_CLOSE);
          breakLines(2);
        }
        continue;
      case "ul":
      case "ol":
        if (open) {
          if (lists.length === 0) breakLines(2);
          lists.push({ ordered: name === "ol", index: Number(attr(t.attrs, "start") ?? 1) || 1 });
        } else {
          lists.pop();
          if (lists.length === 0) breakLines(2);
        }
        continue;
      case "li": {
        if (!open) continue;
        breakLines(1);
        const list = lists[lists.length - 1];
        const indent = "  ".repeat(Math.max(0, lists.length - 1));
        if (list?.ordered) write(`${indent}${list.index++}. `);
        else write(`${indent}- `);
        continue;
      }
      case "dt":
        breakLines(1);
        if (open) write("**");
        else write("**");
        continue;
      case "dd":
        breakLines(1);
        if (open) write(": ");
        continue;
      case "a": {
        if (open) links.push({ href: resolveUrl(attr(t.attrs, "href")), start: out.length });
        else {
          const link = links.pop();
          if (!link) continue;
          const text = out.slice(link.start).trim();
          if (!link.href && /^[#¶§🔗]$/u.test(text)) {
            out = out.slice(0, link.start).replace(/ $/, ""); // a heading's self-anchor
          } else if (link.href && text && pre === 0 && text !== link.href) {
            out = `${out.slice(0, link.start)}[${text}](${link.href.replace(/[()]/g, encodeURIComponent)})`;
          }
        }
        continue;
      }
      case "img": {
        const alt = attr(t.attrs, "alt")?.replace(/\s+/g, " ").trim();
        const src = resolveUrl(attr(t.attrs, "src"));
        if (alt && src && pre === 0)
          write(`![${alt.replace(/[[\]]/g, "")}](${src.replace(/[()]/g, encodeURIComponent)})`);
        continue;
      }
      case "table":
        breakLines(2);
        if (open) tableRows = 0;
        continue;
      case "tr":
        if (open) {
          breakLines(1);
          row = [];
          rowHasHeader = false;
          cell = undefined;
        } else if (row) {
          const cells = row.length;
          row = undefined;
          cell = undefined;
          if (cells > 0) {
            write(" |");
            tableRows++;
            if (tableRows === 1 && rowHasHeader) write(`\n${"| --- ".repeat(cells)}|`);
          }
          breakLines(1);
        }
        continue;
      case "td":
      case "th":
        if (!row) continue;
        if (open) {
          if (name === "th") rowHasHeader = true;
          write(row.length === 0 ? "| " : " | ");
          row.push("");
          cell = row.length;
        } else cell = undefined;
        continue;
      default:
        if (BLOCK.has(name) && !row) breakLines(name === "div" || name === "dd" || name === "dt" ? 1 : 2);
    }
  }

  return quoteLines(out)
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, (m) => (m === "  " ? m : "")))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s+|\s+$/g, "");
}

/** Turn the blockquote markers into "> " prefixes, line by line. */
function quoteLines(text: string): string {
  let depth = 0;
  return text
    .split("\n")
    .map((line) => {
      const start = depth;
      let peak = depth;
      for (const ch of line) {
        if (ch === "\uE000") peak = Math.max(peak, ++depth);
        else if (ch === "\uE001") depth = Math.max(0, depth - 1);
      }
      const body = line.replace(/[\uE000\uE001]/g, "");
      const level = body.trim() === "" ? Math.min(start, depth) : Math.max(start, peak);
      if (level === 0) return body;
      return `${"> ".repeat(level)}${body}`.replace(/ +$/, "");
    })
    .join("\n");
}
