import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeEntities, htmlToMarkdown } from "../html.ts";

const md = (html: string, base = "https://example.com/dir/page") => htmlToMarkdown(html, base).markdown;

describe("decodeEntities", () => {
  it("decodes named, decimal and hex references", () => {
    assert.equal(decodeEntities("a &amp; b &lt;c&gt; &#39;d&#x27; &hellip; &nbsp;"), "a & b <c> 'd' …  ");
  });
  it("leaves unknown names and replaces invalid code points", () => {
    assert.equal(decodeEntities("&bogus; &#0; &#xD800;"), "&bogus; � �");
  });
  it("decodes the common entities without a semicolon only", () => {
    assert.equal(decodeEntities("a &amp b &copy"), "a & b &copy");
  });
});

describe("htmlToMarkdown", () => {
  it("extracts the title and prefers <main>", () => {
    const r = htmlToMarkdown(
      "<html><head><title> My  &amp; Page </title></head><body><nav>menu</nav><main><p>Body</p></main><footer>f</footer></body></html>",
    );
    assert.equal(r.title, "My & Page");
    assert.equal(r.markdown, "Body");
  });

  it("falls back to the longest <article>", () => {
    assert.equal(md("<article>short</article><article><p>the longer one</p></article>"), "the longer one");
  });

  it("drops page chrome from a plain <body>", () => {
    assert.equal(
      md("<body><header>h</header><nav>n</nav><p>text</p><aside>a</aside><footer>f</footer></body>"),
      "text",
    );
  });

  it("drops scripts, styles, forms, hidden and aria-hidden content", () => {
    const out = md(
      '<body><script>alert("<p>x</p>")</script><style>p{}</style><p>keep</p><div hidden>h</div><span aria-hidden="true">a</span><form><input><button>Go</button></form><noscript>n</noscript></body>',
    );
    assert.equal(out, "keep");
  });

  it("renders headings, emphasis and inline code", () => {
    assert.equal(
      md("<h2>Title</h2><p>a <strong>b</strong> <em>c</em> <code>d()</code></p>"),
      "## Title\n\na **b** _c_ `d()`",
    );
  });

  it("resolves links against the page URL and skips script links", () => {
    assert.equal(
      md('<p><a href="../x?a=1">rel</a> <a href="javascript:void(0)">js</a> <a href="#top">frag</a></p>'),
      "[rel](https://example.com/x?a=1) js frag",
    );
  });

  it("renders nested and ordered lists", () => {
    assert.equal(
      md('<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul><ol start="3"><li>x</li><li>y</li></ol>'),
      "- a\n- b\n  - c\n\n3. x\n4. y",
    );
  });

  it("keeps preformatted text verbatim in a fence", () => {
    assert.equal(md("<pre><code>a &lt; b\n  indented</code></pre>"), "```\na < b\n  indented\n```");
  });

  it("renders blockquotes with prefixes", () => {
    assert.equal(md("<blockquote><p>one</p><p>two</p></blockquote><p>after</p>"), "> one\n>\n> two\n\nafter");
  });

  it("renders tables with a header separator", () => {
    assert.equal(
      md("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>"),
      "| A | B |\n| --- | --- |\n| 1 | 2 |",
    );
  });

  it("renders images with alt text only", () => {
    assert.equal(
      md('<p><img src="a.png" alt="An image"><img src="b.png"></p>'),
      "![An image](https://example.com/dir/a.png)",
    );
  });

  it("collapses whitespace and keeps <br> as a line break", () => {
    assert.equal(md("<p>a\n   b<br>c</p>"), "a b  \nc");
  });

  it("drops navigation chrome wherever it appears", () => {
    assert.equal(
      md(
        '<main><nav>n</nav><div role="navigation">r</div><div class="vector-dropdown"><ul><li>lang</li></ul></div><a class="skip-to-content" href="#c">Skip</a><aside>a</aside><header><h1>Kept</h1></header><p>text</p></main>',
      ),
      "# Kept\n\ntext",
    );
  });

  it("removes heading self-anchors and keeps spaces outside emphasis", () => {
    assert.equal(md('<h2>DNS<a class="mark" href="#dns">#</a></h2>'), "## DNS");
    assert.equal(md("<p><b>Source: </b>x <em> y</em> <b></b>z</p>"), "**Source:** x _y_ z");
  });

  it("keeps an image inside a link", () => {
    assert.equal(
      md('<a href="/f"><img src="i.png" alt="icon"></a>'),
      "[![icon](https://example.com/dir/i.png)](https://example.com/f)",
    );
  });

  it("ends a bogus <?…> comment at the first > (MDN's server-rendered markers)", () => {
    // Regression: `<?>` used to run to the next `?>`, dropping MDN's intro, Syntax and Examples.
    const html =
      '<main><h1>Response: json() method</h1><?> <p>Intro text.</p><h2 id="syntax">Syntax</h2>' +
      '<pre><code>json()</code></pre><h2 id="examples">Examples</h2><p>Example text.</p>' +
      '<p><a href="/spec">Fetch<?></a></p><h2>Browser compatibility</h2></main>';
    assert.equal(
      md(html),
      "# Response: json() method\n\nIntro text.\n\n## Syntax\n\n```\njson()\n```\n\n## Examples\n\nExample text.\n\n[Fetch](https://example.com/spec)\n\n## Browser compatibility",
    );
  });

  it("treats script and style bodies as raw text", () => {
    // A tag-like string in a script or stylesheet must not open or close elements.
    const html =
      '<main><div class="sidebar"><script>const t = "<div><template>";</script><p>chrome</p></div>' +
      '<style>@property --x{syntax:"<percentage>"}</style><p>kept</p>' +
      '<template shadowrootmode="open"><script>x = "</template>"</script></template><p>also kept</p></main>';
    assert.equal(md(html), "kept\n\nalso kept");
  });

  it("tolerates malformed markup", () => {
    assert.equal(md("<p>unclosed <b>bold<p>next"), "unclosed **bold\n\nnext");
    assert.equal(md('<p title="a > b">gt in attr</p>'), "gt in attr");
  });
});
