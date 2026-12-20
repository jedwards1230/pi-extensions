import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { resolveConfig, type WebConfig } from "../config.ts";
import { checkUrl, fetchPage, formatPage, type Page, PageCache, sameHost } from "../fetch.ts";
import { type MockWeb, startMockWeb } from "./mock-web.ts";

const signal = () => new AbortController().signal;

describe("fetchPage", () => {
  let web: MockWeb;
  let cfg: WebConfig;
  let cache: PageCache;
  before(async () => {
    web = await startMockWeb();
  });
  after(() => web.close());
  beforeEach(() => {
    web.pages.clear();
    web.requests.length = 0;
    cfg = resolveConfig({ PI_WEB_FETCH_ALLOW_PRIVATE: "1" }, undefined);
    cache = new PageCache(cfg.fetchCacheTtlMs);
  });

  it("converts HTML and sends the configured user agent", async () => {
    web.pages.set("/p", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: "<title>T</title><main><h1>Hi</h1><p>there</p></main>",
    });
    const out = await fetchPage(cfg, `${web.url}/p#frag`, signal(), cache);
    assert.equal(out.kind, "page");
    if (out.kind !== "page") return;
    assert.equal(out.page.title, "T");
    assert.equal(out.page.text, "# Hi\n\nthere");
    assert.equal(out.page.url, `${web.url}/p`);
    assert.equal(web.requests[0]?.headers["user-agent"], cfg.fetchUserAgent);
    assert.match(String(web.requests[0]?.headers.accept), /text\/markdown/);
  });

  it("refuses private addresses by default", async () => {
    const strict = resolveConfig({}, undefined);
    await assert.rejects(fetchPage(strict, `${web.url}/p`, signal(), cache), /non-public address/);
  });

  it("returns text and JSON as-is and decodes the declared charset", async () => {
    web.pages.set("/t", { headers: { "content-type": "text/plain" }, body: "  plain text \n" });
    web.pages.set("/j", { headers: { "content-type": "application/vnd.api+json" }, body: '{"a":1}' });
    web.pages.set("/l", {
      headers: { "content-type": "text/plain; charset=iso-8859-1" },
      body: Buffer.from([0x63, 0x61, 0x66, 0xe9]),
    });
    const t = await fetchPage(cfg, `${web.url}/t`, signal(), cache);
    const j = await fetchPage(cfg, `${web.url}/j`, signal(), cache);
    const l = await fetchPage(cfg, `${web.url}/l`, signal(), cache);
    assert.equal(t.kind === "page" && t.page.text, "plain text");
    assert.equal(j.kind === "page" && j.page.text, '{"a":1}');
    assert.equal(l.kind === "page" && l.page.text, "café");
  });

  it("sniffs a missing content type and refuses binary", async () => {
    web.pages.set("/h", { body: "<p>sniffed</p>" });
    web.pages.set("/bin", { body: Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]) });
    web.pages.set("/pdf", { headers: { "content-type": "application/pdf" }, body: "%PDF-1.7" });
    const h = await fetchPage(cfg, `${web.url}/h`, signal(), cache);
    assert.equal(h.kind === "page" && h.page.text, "sniffed");
    await assert.rejects(fetchPage(cfg, `${web.url}/bin`, signal(), cache), /unsupported content type \(binary\)/);
    await assert.rejects(
      fetchPage(cfg, `${web.url}/pdf`, signal(), cache),
      /unsupported content type application\/pdf/,
    );
  });

  it("follows same-host redirects", async () => {
    web.pages.set("/old", { status: 301, headers: { location: "/new" } });
    web.pages.set("/new", { headers: { "content-type": "text/plain" }, body: "moved" });
    const out = await fetchPage(cfg, `${web.url}/old`, signal(), cache);
    assert.equal(out.kind === "page" && out.page.text, "moved");
    assert.equal(out.kind === "page" && out.page.url, `${web.url}/new`);
  });

  it("reports a cross-host redirect without following it", async () => {
    web.pages.set("/away", { status: 302, headers: { location: "https://other.example.com/x" } });
    const out = await fetchPage(cfg, `${web.url}/away`, signal(), cache);
    assert.deepEqual(out, {
      kind: "redirect",
      from: `${web.url}/away`,
      to: "https://other.example.com/x",
      status: 302,
    });
    assert.equal(web.requests.length, 1);
  });

  it("stops at the redirect limit", async () => {
    web.pages.set("/loop", { status: 302, headers: { location: "/loop" } });
    const limited = resolveConfig({ PI_WEB_FETCH_ALLOW_PRIVATE: "1", PI_WEB_FETCH_MAX_REDIRECTS: "2" }, undefined);
    await assert.rejects(fetchPage(limited, `${web.url}/loop`, signal(), cache), /stopped after 2 redirects/);
    assert.equal(web.requests.length, 3);
  });

  it("reports HTTP errors without the body", async () => {
    web.pages.set("/gone", { status: 410, body: "secret-body-text" });
    await assert.rejects(fetchPage(cfg, `${web.url}/gone`, signal(), cache), (e: Error) => {
      assert.equal(e.message, "HTTP 410");
      return true;
    });
  });

  it("serves repeat requests from the cache until the TTL passes", async () => {
    let now = 0;
    const timed = new PageCache(1000, () => now);
    web.pages.set("/c", { headers: { "content-type": "text/plain" }, body: "cached" });
    await fetchPage(cfg, `${web.url}/c`, signal(), timed);
    const second = await fetchPage(cfg, `${web.url}/c`, signal(), timed);
    assert.equal(second.kind === "page" && second.cached, true);
    assert.equal(web.requests.length, 1);
    now = 1000;
    await fetchPage(cfg, `${web.url}/c`, signal(), timed);
    assert.equal(web.requests.length, 2);
  });

  it("marks a body cut at the size limit", async () => {
    web.pages.set("/big", { headers: { "content-type": "text/plain" }, body: "y".repeat(5000) });
    const small = resolveConfig({ PI_WEB_FETCH_ALLOW_PRIVATE: "1", PI_WEB_FETCH_MAX_BYTES: "100" }, undefined);
    const out = await fetchPage(small, `${web.url}/big`, signal(), cache);
    assert.equal(out.kind === "page" && out.page.truncated, true);
    assert.equal(out.kind === "page" && out.page.text.length, 100);
  });
});

describe("checkUrl", () => {
  const cfg = resolveConfig(
    {},
    { fetchBlockedDomains: ["bad.example"], fetchAllowedDomains: ["example.com", "bad.example"] },
  );
  it("enforces the domain lists", () => {
    assert.equal(checkUrl(cfg, "https://docs.example.com/a#b").toString(), "https://docs.example.com/a");
    assert.throws(() => checkUrl(cfg, "https://x.bad.example/"), /fetchBlockedDomains/);
    assert.throws(() => checkUrl(cfg, "https://example.org/"), /fetchAllowedDomains/);
  });
  it("rejects garbage and other schemes", () => {
    assert.throws(() => checkUrl(cfg, "example.com"), /not a valid absolute URL/);
    assert.throws(() => checkUrl(cfg, "ftp://example.com/"), /only http and https/);
  });
});

describe("sameHost", () => {
  it("ignores a leading www. only", () => {
    assert.equal(sameHost(new URL("https://example.com/a"), new URL("http://www.example.com/b")), true);
    assert.equal(sameHost(new URL("https://example.com/"), new URL("https://docs.example.com/")), false);
  });
});

describe("formatPage", () => {
  const page: Page = {
    url: "https://example.com/",
    title: "Ex",
    contentType: "text/html; charset=utf-8",
    text: "abcdefghij",
    truncated: false,
  };
  it("shows the whole page when it fits", () => {
    const out = formatPage(page, 0, 100);
    assert.match(
      out,
      /^URL: https:\/\/example.com\/\nTitle: Ex\nContent-Type: text\/html\nLength: 10 characters\n\n---\n\nabcdefghij$/,
    );
  });
  it("windows long pages and names the next offset", () => {
    const first = formatPage(page, 0, 4);
    assert.match(first, /Showing characters 0-4 of 10\./);
    assert.match(first, /offset=4/);
    assert.ok(first.endsWith("abcd"));
    const last = formatPage(page, 8, 4);
    assert.match(last, /Showing characters 8-10 of 10\./);
    assert.doesNotMatch(last, /More:/);
    assert.ok(last.endsWith("ij"));
  });
  it("notes truncation and empty pages", () => {
    assert.match(formatPage({ ...page, truncated: true }, 0, 100), /larger than the size limit/);
    assert.match(formatPage({ ...page, text: "" }, 0, 100), /no readable text/);
  });
});
